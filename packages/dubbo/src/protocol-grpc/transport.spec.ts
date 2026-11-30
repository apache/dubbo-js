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

import { Int32Value, MethodKind, StringValue } from "@bufbuild/protobuf";
import type { Transport } from "../transport.js";
import { createTransport } from "./transport.js";
import type {
  UniversalClientRequest,
  UniversalClientResponse,
} from "../protocol/index.js";
import {
  createAsyncIterable,
  encodeEnvelope,
  pipeTo,
  sinkAll,
} from "../protocol/index.js";
import { DubboError } from "../dubbo-error.js";
import { Code } from "../code.js";

const TestService = {
  typeName: "TestService",
  methods: {
    unary: {
      name: "Unary",
      I: Int32Value,
      O: StringValue,
      kind: MethodKind.Unary,
    },
    server: {
      name: "Server",
      I: Int32Value,
      O: StringValue,
      kind: MethodKind.ServerStreaming,
    },
    client: {
      name: "Client",
      I: Int32Value,
      O: StringValue,
      kind: MethodKind.ClientStreaming,
    },
    biDi: {
      name: "BiDi",
      I: Int32Value,
      O: StringValue,
      kind: MethodKind.BiDiStreaming,
    },
  },
} as const;

describe("gRPC transport", function () {
  const defaultOptions = {
    baseUrl: "http://example.com",
    interceptors: [],
    acceptCompression: [],
    compressMinBytes: 0,
    readMaxBytes: 0xffffff,
    sendCompression: null,
    useBinaryFormat: true,
    writeMaxBytes: 0xffffff,
  };
  describe("response framing", function () {
    const binary = new StringValue({ value: "abc" }).toBinary();

    for (const [name, flags, header, trailer, code] of [
      ["missing status", 0, {}, {}, Code.Unknown],
      [
        "reserved flags",
        0x02,
        {},
        { "grpc-status": "0" },
        Code.InvalidArgument,
      ],
      [
        "body after trailers-only headers",
        0,
        { "grpc-status": "0" },
        { "grpc-status": "0" },
        Code.InvalidArgument,
      ],
    ] as const) {
      it(`should reject ${name} for unary and streaming responses`, async function () {
        const transport = createTransport({
          ...defaultOptions,
          httpClient: async () => ({
            status: 200,
            header: new Headers({
              ...header,
              "content-type": "application/grpc+proto",
            }),
            body: createAsyncIterable([encodeEnvelope(flags, binary)]),
            trailer: new Headers(trailer),
          }),
        });
        await expectAsync(
          transport.unary(
            TestService,
            TestService.methods.unary,
            undefined,
            undefined,
            undefined,
            {}
          )
        ).toBeRejectedWith(jasmine.objectContaining({ code }));
        const response = await transport.stream(
          TestService,
          TestService.methods.server,
          undefined,
          undefined,
          undefined,
          createAsyncIterable([])
        );
        await expectAsync(pipeTo(response.message, sinkAll())).toBeRejectedWith(
          jasmine.objectContaining({ code })
        );
      });
    }

    it("should accept an empty stream with grpc-status in the response headers", async function () {
      const transport = createTransport({
        ...defaultOptions,
        httpClient: async () => ({
          status: 200,
          header: new Headers({
            "content-type": "application/grpc+proto",
            "grpc-status": "0",
          }),
          body: createAsyncIterable([]),
          trailer: new Headers(),
        }),
      });
      const response = await transport.stream(
        TestService,
        TestService.methods.server,
        undefined,
        undefined,
        undefined,
        createAsyncIterable([])
      );
      expect(
        (await response.message[Symbol.asyncIterator]().next()).done
      ).toBeTrue();
    });

    it("reports a body failure before a read unless the gRPC status has arrived", async function () {
      const transportError = new DubboError("socket reset", Code.Unavailable);
      for (const grpcStatus of [undefined, Code.ResourceExhausted]) {
        const trailer = new Headers();
        let reportBodyError: ((error: DubboError) => void) | undefined;
        const complete = jasmine.createSpy("complete");
        const transport = createTransport({
          ...defaultOptions,
          httpClient: async () => ({
            status: 200,
            header: new Headers({ "content-type": "application/grpc+proto" }),
            body: createAsyncIterable([]),
            trailer,
            onBodyError: (listener) => {
              reportBodyError = listener;
            },
          }),
        });
        const response = await transport.stream(
          TestService,
          TestService.methods.server,
          undefined,
          undefined,
          undefined,
          createAsyncIterable([]),
          { onStreamComplete: complete }
        );
        if (grpcStatus !== undefined) {
          trailer.set("grpc-status", String(grpcStatus));
        }
        expect(reportBodyError).toBeDefined();
        reportBodyError?.(transportError);
        if (grpcStatus === undefined) {
          expect(complete).toHaveBeenCalledOnceWith(
            Code.Unavailable,
            transportError
          );
        } else {
          expect(complete).not.toHaveBeenCalled();
        }
        const code = grpcStatus ?? Code.Unavailable;
        await expectAsync(response.message[Symbol.asyncIterator]().next())
          .toBeRejectedWith(jasmine.objectContaining({ code }));
        expect(complete).toHaveBeenCalledOnceWith(
          code,
          jasmine.objectContaining({ code })
        );
      }
    });
  });
  describe("against server responding with an error", function () {
    let httpRequestAborted = false;
    let transport: Transport = null as unknown as Transport;
    beforeEach(function () {
      httpRequestAborted = false;
      transport = createTransport({
        httpClient(
          request: UniversalClientRequest
        ): Promise<UniversalClientResponse> {
          request.signal?.addEventListener(
            "abort",
            () => (httpRequestAborted = true)
          );
          return Promise.resolve({
            status: 200,
            header: new Headers({
              "Content-Type": "application/grpc+proto",
            }),
            body: createAsyncIterable([
              encodeEnvelope(0, new StringValue({ value: "abc" }).toBinary()),
            ]),
            trailer: new Headers({
              "grpc-status": Code.ResourceExhausted.toString(),
              "grpc-message": "foo",
            }),
          });
        },
        ...defaultOptions,
      });
    });

    it("should cancel the HTTP request for unary", async function () {
      try {
        await transport.unary(
          TestService,
          TestService.methods.unary,
          undefined,
          undefined,
          undefined,
          {}
        );
        fail("expected error");
      } catch (e) {
        expect(e).toBeInstanceOf(DubboError);
        expect(DubboError.from(e).message).toBe("[resource_exhausted] foo");
      }
      expect(httpRequestAborted).toBeTrue();
    });

    it("should cancel the HTTP request for server-streaming", async function () {
      const res = await transport.stream(
        TestService,
        TestService.methods.server,
        undefined,
        undefined,
        undefined,
        createAsyncIterable([])
      );
      const messagesReceived: StringValue[] = [];
      try {
        for await (const m of res.message) {
          messagesReceived.push(m);
        }
        fail("expected error");
      } catch (e) {
        expect(e).toBeInstanceOf(DubboError);
        expect(DubboError.from(e).message).toBe("[resource_exhausted] foo");
      }
      expect(messagesReceived.length).toBe(1);
      expect(httpRequestAborted).toBeTrue();
    });
  });
});
