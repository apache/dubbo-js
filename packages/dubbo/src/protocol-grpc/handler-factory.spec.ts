// Copyright 2021-2023 Buf Technologies, Inc.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//      http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import type { MethodInfo, ServiceType } from "@bufbuild/protobuf";
import { Int32Value, MethodKind, StringValue } from "@bufbuild/protobuf";
import type { MethodImpl } from "../implementation.js";
import { createMethodImplSpec } from "../implementation.js";
import type { UniversalHandlerOptions } from "../protocol/index.js";
import {
  abortWithReason,
  createAsyncIterable,
  createUniversalHandlerClient,
  getAbortSignalReason,
  encodeEnvelope,
  pipeTo,
  sinkAll,
} from "../protocol/index.js";
import { withMockDeadlineClock } from "../protocol/mock-deadline-clock.spec.js";
import { createHandlerFactory } from "./handler-factory.js";
import { createTransport } from "./transport.js";
import { requestHeader } from "./request-header.js";
import { Code, DubboError } from "../index.js";

describe("createHandlerFactory()", function () {
  const testService = {
    typeName: "TestService",
    methods: {
      unary: {
        name: "Unary",
        I: Int32Value,
        O: StringValue,
        kind: MethodKind.Unary,
      },
      serverStreaming: {
        name: "ServerStreaming",
        I: Int32Value,
        O: StringValue,
        kind: MethodKind.ServerStreaming,
      },
    },
  } satisfies ServiceType;

  function setupTestHandler<M extends MethodInfo>(
    method: M,
    opt: Partial<UniversalHandlerOptions>,
    impl: MethodImpl<M>
  ) {
    const h = createHandlerFactory(opt)(
      createMethodImplSpec(testService, method, impl)
    );
    const t = createTransport({
      httpClient: createUniversalHandlerClient([h]),
      baseUrl: "https://example.com",
      readMaxBytes: 0xffffff,
      writeMaxBytes: 0xffffff,
      compressMinBytes: 0xffffff,
      useBinaryFormat: true,
      interceptors: [],
      acceptCompression: [],
      sendCompression: null,
    });
    return {
      service: testService,
      method: method,
      handler: h,
      transport: t,
    };
  }

  describe("returned handler", function () {
    it("should reject reserved wire flags before invoking the implementation", async function () {
      const impl = jasmine.createSpy("impl").and.returnValue({ value: "ok" });
      const { handler, service, method } = setupTestHandler(
        testService.methods.unary,
        {},
        impl
      );
      const frame = encodeEnvelope(0x02, new Int32Value({ value: 1 }).toBinary());
      const readPayload = jasmine.createSpy("read payload");
      async function* requestBody() {
        yield frame.subarray(0, 5);
        readPayload();
        yield frame.subarray(5);
      }
      const response = await handler({
        httpVersion: "2.0",
        method: "POST",
        url: `https://example.com/${service.typeName}/${method.name}`,
        header: requestHeader(true, undefined, undefined),
        body: requestBody(),
        signal: new AbortController().signal,
      });
      if (response.body) await pipeTo(response.body, sinkAll());
      expect(impl).not.toHaveBeenCalled();
      expect(readPayload).not.toHaveBeenCalled();
      expect(response.trailer?.get("grpc-status")).toBe(
        String(Code.InvalidArgument)
      );
    });
    it("should surface headers for unary", async function () {
      const { transport, service, method } = setupTestHandler(
        testService.methods.unary,
        {},
        (req, ctx) => {
          ctx.responseHeader.set("implementation-called", "yes");
          return { value: req.value.toString(10) };
        }
      );
      const r = await transport.unary(
        service,
        method,
        undefined,
        undefined,
        undefined,
        new Int32Value({ value: 123 })
      );
      expect(r.header.get("implementation-called")).toBe("yes");
      expect(r.message.value).toBe("123");
    });

    it("should surface headers for server-streaming", async function () {
      const { transport, service, method } = setupTestHandler(
        testService.methods.serverStreaming,
        {},
        // eslint-disable-next-line @typescript-eslint/require-await
        async function* (req, ctx) {
          ctx.responseHeader.set("implementation-called", "yes");
          yield { value: req.value.toString(10) };
        }
      );
      const r = await transport.stream(
        service,
        method,
        undefined,
        undefined,
        undefined,
        createAsyncIterable([new Int32Value({ value: 123 })])
      );
      expect(r.header.get("implementation-called")).toBe("yes");
      const all = await pipeTo(r.message, sinkAll());
      expect(all.length).toBe(1);
      expect(all[0].value).toBe("123");
    });
  });

  describe("deadlines", function () {
    it("should trigger handler context signal", async function () {
      await withMockDeadlineClock(async (advance) => {
        const timeoutMs = 1;
        let entered!: (signal: AbortSignal) => void;
        const started = new Promise<AbortSignal>((resolve) => {
          entered = resolve;
        });
        const { handler, service, method } = setupTestHandler(
          testService.methods.unary,
          {},
          async (_request, context) => {
            entered(context.signal);
            return new Promise<never>(() => undefined);
          }
        );
        const response = handler({
          httpVersion: "2.0",
          method: "POST",
          url: `https://example.com/${service.typeName}/${method.name}`,
          header: requestHeader(true, timeoutMs, undefined),
          body: createAsyncIterable([encodeEnvelope(0, new Uint8Array(0))]),
          signal: new AbortController().signal,
        });
        const signal = await Promise.race([
          started,
          response.then(() => {
            throw new Error("deadline response before handler started");
          }),
        ]);
        expect(signal.aborted).toBeFalse();
        advance(timeoutMs);
        expect(signal.aborted).toBeTrue();
        const reason = getAbortSignalReason(signal);
        expect(reason).toBeInstanceOf(DubboError);
        expect(DubboError.from(reason).message).toBe(
          "[deadline_exceeded] the operation timed out"
        );
        await response;
      });
    });
    describe("exceeding configured maxTimeoutMs", function () {
      it("should raise an error with code INVALID_ARGUMENT", async function () {
        const maxTimeoutMs = 1000;
        const timeoutMs = 2000;
        let implementationCalled = false;
        const { transport, service, method } = setupTestHandler(
          testService.methods.unary,
          {
            maxTimeoutMs,
          },
          async () => {
            implementationCalled = true;
            return Promise.resolve(new StringValue());
          }
        );
        try {
          await transport.unary(
            service,
            method,
            undefined,
            timeoutMs,
            undefined,
            new Int32Value()
          );
          fail("expected error");
        } catch (e) {
          expect(e).toBeInstanceOf(DubboError);
          const error = DubboError.from(e);
          expect(error.code).toBe(Code.InvalidArgument);
          expect(error.rawMessage).toMatch(/^timeout \d+ms must be <= 1000$/);
        }
        expect(implementationCalled)
          .withContext("did not expect implementation to be called")
          .toBeFalse();
      });
    });
  });

  describe("shutdown", function () {
    it("should raise the abort reason", async function () {
      const shutdown = new AbortController();
      const { transport, service, method } = setupTestHandler(
        testService.methods.unary,
        {
          shutdownSignal: shutdown.signal,
        },
        async (_req, ctx) => {
          abortWithReason(shutdown, new DubboError("shutting down", Code.Unavailable));
          expect(ctx.signal.aborted).toBeTrue();
          if (ctx.signal.aborted) throw getAbortSignalReason(ctx.signal);
          return Promise.resolve(new StringValue());
        }
      );
      try {
        await transport.unary(
          service,
          method,
          undefined,
          undefined,
          undefined,
          new Int32Value()
        );
        fail("expected error");
      } catch (e) {
        expect(e).toBeInstanceOf(DubboError);
        expect(DubboError.from(e).message).toBe(
          "[unavailable] shutting down"
        );
      }
    });
  });

  describe("request abort signal", function () {
    it("should trigger handler context signal", async function () {
      let entered!: (signal: AbortSignal) => void;
      const started = new Promise<AbortSignal>((resolve) => {
        entered = resolve;
      });
      const { handler, service, method } = setupTestHandler(
        testService.methods.unary,
        {},
        async (req, ctx) => {
          entered(ctx.signal);
          return new Promise<never>(() => undefined);
        }
      );
      const ac = new AbortController();
      const resPromise = handler({
        httpVersion: "2.0",
        method: "POST",
        url: `https://example.com/${service.typeName}/${method.name}`,
        header: requestHeader(true, undefined, undefined),
        body: createAsyncIterable([encodeEnvelope(0, new Uint8Array(0))]),
        signal: ac.signal,
      });
      const handlerContextSignal = await started;
      abortWithReason(ac, "test-reason");
      await resPromise;
      expect(handlerContextSignal).toBeDefined();
      expect(handlerContextSignal?.aborted).toBeTrue();
      expect(handlerContextSignal && getAbortSignalReason(handlerContextSignal)).toBe("test-reason");
    });
  });
});
