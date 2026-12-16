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

import type { ServiceType } from "@bufbuild/protobuf";
import { Int32Value, MethodKind, StringValue } from "@bufbuild/protobuf";
import {
  negotiateProtocol,
  validateUniversalHandlerOptions,
} from "./universal-handler.js";
import type {
  UniversalHandler,
  UniversalHandlerOptions,
} from "./universal-handler.js";
import type { Compression } from "./compression.js";
import { contentTypeMatcher } from "./content-type-matcher.js";
import { Headers } from "undici";
import { createRpcMetrics, ProviderMeterCollector } from "@apachedubbo/dubbo-observable";
import { Code } from "../code.js";
import { DubboError } from "../dubbo-error.js";
import { createDubboRouter } from "../router.js";
import { createAsyncIterable, readAllBytes } from "./async-iterable.js";
import { encodeEnvelope } from "./envelope.js";
import { createUniversalHandlerClient } from "./universal-handler-client.js";

describe("validateUniversalHandlerOptions()", function () {
  it("should set defaults", function () {
    const o = validateUniversalHandlerOptions({});
    expect(o).toEqual({
      acceptCompression: [],
      compressMinBytes: 1024,
      readMaxBytes: 0xffffffff,
      writeMaxBytes: 0xffffffff,
      jsonOptions: undefined,
      binaryOptions: undefined,
      maxTimeoutMs: Number.MAX_SAFE_INTEGER,
      shutdownSignal: undefined,
      requireConnectProtocolHeader: false,
    });
  });
  it("should accept inputs", function () {
    const fakeCompression: Compression = {
      name: "fake",
      compress: (bytes) => Promise.resolve(bytes),
      decompress: (bytes) => Promise.resolve(bytes),
    };
    const i: UniversalHandlerOptions = {
      acceptCompression: [fakeCompression],
      compressMinBytes: 444,
      readMaxBytes: 777,
      writeMaxBytes: 666,
      jsonOptions: {
        ignoreUnknownFields: true,
        emitDefaultValues: true,
      },
      binaryOptions: {
        readUnknownFields: true,
        writeUnknownFields: false,
      },
      maxTimeoutMs: 888,
      shutdownSignal: new AbortController().signal,
      requireConnectProtocolHeader: true,
    };
    const o = validateUniversalHandlerOptions(i);
    expect(o).toEqual(i);
  });
});

describe("negotiateProtocol()", function () {
  const testService: ServiceType = {
    typeName: "TestService",
    methods: {
      foo: {
        name: "Foo",
        I: Int32Value,
        O: StringValue,
        kind: MethodKind.Unary,
      },
      bar: {
        name: "Bar",
        I: Int32Value,
        O: StringValue,
        kind: MethodKind.Unary,
      },
    },
  } as const;

  function stubHandler(o: Partial<UniversalHandler>): UniversalHandler {
    return Object.assign(
      function () {
        return Promise.resolve({
          status: 200,
          header: new Headers({ "stub-handler": "1" }),
        });
      },
      {
        protocolNames: ["protocol-x"],
        service: testService,
        method: testService.methods.foo,
        requestPath: `/${testService.typeName}/${testService.methods.foo.name}`,
        allowedMethods: ["POST"],
        supportedContentType: contentTypeMatcher(/application\/x/),
        ...o,
      }
    );
  }

  it("should require at least one handler", function () {
    expect(() => negotiateProtocol([])).toThrowError(
      "[internal] at least one protocol is required"
    );
  });

  it("should require all handlers to be for the same RPC", function () {
    const foo = stubHandler({ method: testService.methods.foo });
    const bar = stubHandler({ method: testService.methods.bar });
    expect(() => negotiateProtocol([foo, bar])).toThrowError(
      "[internal] cannot negotiate protocol for different RPCs"
    );
  });

  it("should require all handlers to have the same request path", function () {
    const a = stubHandler({ requestPath: `/a` });
    const b = stubHandler({ requestPath: `/b` });
    expect(() => negotiateProtocol([a, b])).toThrowError(
      "[internal] cannot negotiate protocol for different requestPaths"
    );
  });

  it("should merge protocolNames", function () {
    const h = negotiateProtocol([
      stubHandler({ protocolNames: ["x"] }),
      stubHandler({ protocolNames: ["y", "z"] }),
    ]);
    expect(h.protocolNames).toEqual(["x", "y", "z"]);
  });

  it("should merge allowedMethods", function () {
    const h = negotiateProtocol([
      stubHandler({ allowedMethods: ["POST", "PUT"] }),
      stubHandler({ allowedMethods: ["POST", "GET"] }),
    ]);
    expect(h.allowedMethods).toEqual(["POST", "PUT", "GET"]);
  });

  describe("negotiating handler", function () {
    const h = negotiateProtocol([stubHandler({})]);
    it("should return HTTP 415 for unsupported request content-type", async function () {
      const r = await h({
        httpVersion: "1.1",
        method: "POST",
        url: "https://example.com",
        header: new Headers({ "Content-Type": "UNSUPPORTED" }),
        body: null,
        signal: new AbortController().signal,
      });
      expect(r.status).toBe(415);
    });
    it("should return HTTP 405 for matching request content-type but unsupported method", async function () {
      const r = await h({
        httpVersion: "1.1",
        method: "UNSUPPORTED",
        url: "https://example.com",
        header: new Headers({ "Content-Type": "application/x" }),
        body: null,
        signal: new AbortController().signal,
      });
      expect(r.status).toBe(405);
    });
    it("should call implementation for matching content-type and method", async function () {
      const r = await h({
        httpVersion: "1.1",
        method: "POST",
        url: "https://example.com",
        header: new Headers({ "Content-Type": "application/x" }),
        body: null,
        signal: new AbortController().signal,
      });
      expect(r.status).toBe(200);
      expect(r.header?.get("stub-handler")).toBe("1");
    });
    it("should call implementation for matching method if no content-type is set", async function () {
      const r = await h({
        httpVersion: "1.1",
        method: "POST",
        url: "https://example.com",
        header: new Headers(),
        body: null,
        signal: new AbortController().signal,
      });
      expect(r.status).toBe(200);
      expect(r.header?.get("stub-handler")).toBe("1");
    });

    describe("for bidi stream", function () {
      const h = negotiateProtocol([
        stubHandler({
          method: {
            ...testService.methods.foo,
            kind: MethodKind.BiDiStreaming,
          },
        }),
      ]);
      it("should return HTTP 505 for HTTP 1.1", async function () {
        const r = await h({
          httpVersion: "1.1",
          method: "POST",
          url: "https://example.com",
          header: new Headers({ "Content-Type": "application/x" }),
          body: null,
          signal: new AbortController().signal,
        });
        expect(r.status).toBe(505);
        expect(r.header?.get("Connection")).toBe("close");
        expect(r.body).toBeUndefined();
      });
      it("should require HTTP/2", async function () {
        const r = await h({
          httpVersion: "2",
          method: "POST",
          url: "https://example.com",
          header: new Headers({ "Content-Type": "application/x" }),
          body: null,
          signal: new AbortController().signal,
        });
        expect(r.status).toBe(200);
        expect(r.header?.get("stub-handler")).toBe("1");
      });
    });
  });

  describe("provider outcomes", function () {
    for (const contentType of [
      "application/grpc+proto",
      "application/grpc-web+proto",
      "application/connect+proto",
    ]) {
      it(`records a late ${contentType} error only once the stream ends`, async function () {
        const succeed = spyOn(
          ProviderMeterCollector.prototype,
          "providerRequestSucceed"
        );
        const failed = spyOn(
          ProviderMeterCollector.prototype,
          "providerRequestFailed"
        );
        const duration = spyOn(
          ProviderMeterCollector.prototype,
          "providerRequestDuration"
        );
        const method = {
          ...testService.methods.foo,
          kind: MethodKind.ServerStreaming,
        } as const;
        const router = createDubboRouter({metrics:createRpcMetrics()}).rpc(
          testService,
          method,
          async function* () {
            yield new StringValue({ value: "first" });
            throw new DubboError(
              "tenant id and request details",
              Code.PermissionDenied
            );
          },
          { serviceGroup: "fixtures" }
        );
        const client = createUniversalHandlerClient(router.handlers);
        const response = await client({
          method: "POST",
          url: `http://localhost/${testService.typeName}/${method.name}`,
          header: new Headers({
            "content-type": contentType,
            "tri-service-group": "caller-group",
          }),
          body: createAsyncIterable([
            encodeEnvelope(0, new Int32Value({ value: 5 }).toBinary()),
          ]),
        });
        const body = response.body[Symbol.asyncIterator]();
        expect((await body.next()).done).toBeFalse();
        expect(succeed).not.toHaveBeenCalled();
        expect(failed).not.toHaveBeenCalled();
        expect(duration).not.toHaveBeenCalled();
        const afterFirst = performance.now();
        await new Promise((resolve) => setTimeout(resolve, 10));
        const waited = performance.now() - afterFirst;
        while (!(await body.next()).done) {
          /* Read through the terminal status. */
        }
        expect(succeed).not.toHaveBeenCalled();
        expect(failed).toHaveBeenCalledOnceWith(
          jasmine.objectContaining({
            "rpc.status_code": "PERMISSION_DENIED",
            serviceGroup: "fixtures",
          })
        );
        expect(failed.calls.mostRecent()?.args[0]?.error).toBeUndefined();
        expect(duration.calls.count()).toBe(1);
        expect(duration.calls.mostRecent()?.args[0]).toBeGreaterThanOrEqual(
          waited
        );
        if (contentType === "application/grpc+proto") {
          expect(response.trailer.get("grpc-status")).toBe(
            String(Code.PermissionDenied)
          );
        }
      });
    }

    it("records the exact RPC status for unary JSON errors", async function () {
      const succeed = spyOn(
        ProviderMeterCollector.prototype,
        "providerRequestSucceed"
      );
      const failed = spyOn(
        ProviderMeterCollector.prototype,
        "providerRequestFailed"
      );
      const method = testService.methods.foo;
      const router = createDubboRouter({metrics:createRpcMetrics()}).rpc(testService, method, () => {
        throw new DubboError("quota exhausted", Code.ResourceExhausted);
      });
      const response = await createUniversalHandlerClient(router.handlers)({
        method: "POST",
        url: `http://localhost/${testService.typeName}/${method.name}`,
        header: new Headers({ "content-type": "application/json" }),
        body: createAsyncIterable([new TextEncoder().encode("5")]),
      });
      expect(response.status).toBe(429);
      await readAllBytes(response.body, 1024);
      expect(succeed).not.toHaveBeenCalled();
      expect(failed).toHaveBeenCalledOnceWith(
        jasmine.objectContaining({
          "rpc.status_code": "RESOURCE_EXHAUSTED",
          protocol: "connect",
        })
      );
    });

    it("records cancellation once when the caller leaves its response unread", async function () {
      const failed = spyOn(
        ProviderMeterCollector.prototype,
        "providerRequestFailed"
      );
      const method = {
        ...testService.methods.foo,
        kind: MethodKind.ServerStreaming,
      } as const;
      const router = createDubboRouter({metrics:createRpcMetrics()}).rpc(
        testService,
        method,
        async function* () {
          yield new StringValue({ value: "first" });
        }
      );
      const abort = new AbortController();
      const response = await createUniversalHandlerClient(router.handlers)({
        method: "POST",
        url: `http://localhost/${testService.typeName}/${method.name}`,
        header: new Headers({ "content-type": "application/connect+proto" }),
        body: createAsyncIterable([
          encodeEnvelope(0, new Int32Value({ value: 5 }).toBinary()),
        ]),
        signal: abort.signal,
      });
      const body = response.body[Symbol.asyncIterator]();
      expect((await body.next()).done).toBeFalse();
      abort.abort();
      await body.return?.();
      expect(failed).toHaveBeenCalledOnceWith(
        jasmine.objectContaining({
          "rpc.status_code": "CANCELED",
        })
      );
    });
  });

});
