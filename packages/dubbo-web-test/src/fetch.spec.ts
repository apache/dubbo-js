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

import { TestService } from "./gen/grpc/testing/test_dubbo.js";
import {
  SimpleRequest,
  SimpleResponse,
  StreamingOutputCallResponse,
} from "./gen/grpc/testing/messages_pb.js";
import { createDubboTransport, createGrpcWebTransport } from "@apachedubbo/dubbo-web";
import { Code, createCallbackClient, createPromiseClient } from "@apachedubbo/dubbo";
import { encodeEnvelope, encodeEnvelopes } from "@apachedubbo/dubbo/protocol";
import { trailerFlag, trailerSerialize } from "@apachedubbo/dubbo/protocol-grpc-web";
import { endStreamFlag } from "@apachedubbo/dubbo/protocol-triple";

describe("custom fetch", function () {
  for (const protocol of ["grpc-web", "triple"] as const) {
    it(`sends the remaining ${protocol} deadline after interceptors`, async function () {
      const web = protocol === "grpc-web";
      let advertised = "";
      const response = new SimpleResponse({ username: "deadline" });
      const options = {
        baseUrl: "https://example.com",
        interceptors: [
          (next) => async (request) => {
            await new Promise((resolve) => setTimeout(resolve, 60));
            return next(request);
          },
        ],
        fetch: async (_url, init) => {
          advertised =
            new Headers(init?.headers).get(
              web ? "grpc-timeout" : "tri-service-timeout"
            ) ?? "";
          return web
            ? new Response(
                encodeEnvelopes(
                  { flags: 0, data: response.toBinary() },
                  {
                    flags: trailerFlag,
                    data: trailerSerialize(new Headers({ "grpc-status": "0" })),
                  }
                ),
                { headers: { "content-type": "application/grpc-web+proto" } }
              )
            : new Response(response.toJsonString(), {
                headers: { "content-type": "application/json" },
              });
        },
      } satisfies Parameters<typeof createGrpcWebTransport>[0];
      const transport = web
        ? createGrpcWebTransport(options)
        : createDubboTransport(options);
      const client = createPromiseClient(TestService, transport);
      expect((await client.unaryCall({}, { timeoutMs: 1000 })).username).toBe(
        "deadline"
      );
      const remaining = Number(web ? advertised.replace(/m$/, "") : advertised);
      expect(remaining).toBeGreaterThan(0);
      expect(remaining).toBeLessThanOrEqual(960);
    });
  }

  it("keeps custom codecs on POST even for cacheable methods and limits the encoded bytes", async () => {
    const contentType = "application/vnd.triple.reverse";
    let requests = 0;
    const client = createPromiseClient(TestService, createDubboTransport({
      baseUrl: "https://example.com",
      contentType,
      codecs: [{
        contentType,
        serialize: message => message.toBinary().reverse(),
        parse: (type, bytes) => type.fromBinary(bytes.slice().reverse()),
      }],
      useHttpGet: true,
      readMaxBytes: 16,
      fetch: async (_url, init) => {
        requests++;
        expect(init?.method).toBe("POST");
        expect(new Headers(init?.headers).get("content-type")).toBe(contentType);
        const input = SimpleRequest.fromBinary(new Uint8Array(await new Response(init?.body).arrayBuffer()).reverse());
        const reply = new SimpleResponse({ username: "x".repeat(input.responseSize) });
        return new Response(reply.toBinary().reverse(), { headers: { "content-type": contentType } });
      },
    }));
    await expectAsync(client.cacheableUnaryCall({ responseSize: 20 }))
      .toBeRejectedWith(jasmine.objectContaining({ code: Code.ResourceExhausted }));
    expect((await client.cacheableUnaryCall({ responseSize: 2 })).username).toBe("xx");
    expect(requests).toBe(2);
  });

  it("selects gRPC-Web JSON and validates the actual framed reply", async () => {
    const contentType = "application/grpc-web+json";
    const client = createPromiseClient(TestService, createGrpcWebTransport({
      baseUrl: "https://example.com",
      contentType,
      fetch: async (_url, init) => {
        expect(new Headers(init?.headers).get("content-type")).toBe(contentType);
        const response = new SimpleResponse({ username: "json" });
        return new Response(encodeEnvelopes(
          { flags: 0, data: new TextEncoder().encode(response.toJsonString()) },
          { flags: trailerFlag, data: trailerSerialize(new Headers({ "grpc-status": "0" })) }
        ), { headers: { "content-type": contentType } });
      },
    }));
    expect((await client.unaryCall({})).username).toBe("json");
  });

  describe("framed response completion", function () {
    const payload = new SimpleResponse({ username: "browser" }).toBinary();
    const message = { flags: 0, data: payload };
    const trailer = {
      flags: trailerFlag,
      data: trailerSerialize(new Headers({ "grpc-status": "0" })),
    };

    for (const [name, envelopes, code] of [
      ["data after trailers", [trailer, message], Code.InvalidArgument],
      [
        "trailer missing status",
        [message, { flags: trailerFlag, data: new Uint8Array(0) }],
        Code.Unknown,
      ],
      ["reserved flags", [{ flags: 0x02, data: payload }, trailer], Code.InvalidArgument],
    ] as const) {
      it(`should reject gRPC-Web ${name}`, async function () {
        const client = createPromiseClient(
          TestService,
          createGrpcWebTransport({
            baseUrl: "https://example.com",
            fetch: async () => new Response(encodeEnvelopes(...envelopes), {
              headers: { "content-type": "application/grpc-web+proto" },
            }),
          })
        );
        await expectAsync(client.unaryCall({})).toBeRejectedWith(
          jasmine.objectContaining({ code })
        );
      });
    }

    it("should reject Connect data after EndStreamResponse", async function () {
      const client = createPromiseClient(
        TestService,
        createDubboTransport({
          baseUrl: "https://example.com",
          useBinaryFormat: true,
          fetch: async () => new Response(
            encodeEnvelopes(
              { flags: endStreamFlag, data: new TextEncoder().encode("{}") },
              message
            ),
            { headers: { "content-type": "application/connect+proto" } }
          ),
        })
      );
      await expectAsync(
        client.streamingOutputCall({})[Symbol.asyncIterator]().next()
      ).toBeRejectedWith(jasmine.objectContaining({ code: Code.InvalidArgument }));
    });
  });

  describe("message limits and body cleanup", function () {
    const baseUrl = "https://example.com";
    const readMaxBytes = 64;
    const resourceExhausted = jasmine.objectContaining({
      code: Code.ResourceExhausted,
    });

    for (const [contentType, status] of [
      ["application/json", 200],
      ["application/proto", 200],
      ["application/json", 403],
    ] as const) {
      it(`bounds a Triple ${status} ${contentType} response before EOF`, async function () {
        const cancel = jasmine.createSpy("cancel oversized unary body");
        let source!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            source = controller;
            controller.enqueue(new Uint8Array(readMaxBytes));
            controller.enqueue(new Uint8Array(1));
          },
          cancel,
        });
        const close = setTimeout(() => {
          if (!cancel.calls.any()) source.close();
        }, 500);
        try {
          const transport = createDubboTransport({
            baseUrl,
            readMaxBytes,
            useBinaryFormat: contentType === "application/proto",
            fetch: async () =>
              new Response(body, {
                status,
                headers: { "content-type": contentType },
              }),
          });
          await expectAsync(
            createPromiseClient(TestService, transport).unaryCall({})
          ).toBeRejectedWith(resourceExhausted);
          expect(cancel).toHaveBeenCalledTimes(1);
          expect(body.locked).toBeFalse();
        } finally {
          clearTimeout(close);
        }
      });
    }

    for (const useBinaryFormat of [false, true]) {
      it(`reads a Triple ${
        useBinaryFormat ? "binary" : "JSON"
      } response at the decoded limit`, async function () {
        const message = new SimpleResponse({ username: "用户" });
        const bytes = useBinaryFormat
          ? message.toBinary()
          : new TextEncoder().encode(message.toJsonString());
        const transport = createDubboTransport({
          baseUrl,
          useBinaryFormat,
          readMaxBytes: bytes.byteLength,
          fetch: async () =>
            new Response(bytes, {
              headers: {
                "content-type": useBinaryFormat
                  ? "application/proto"
                  : "application/json",
                "content-length": String(bytes.byteLength + 50),
                "content-encoding": "gzip",
              },
            }),
        });
        const client = createPromiseClient(TestService, transport);
        expect((await client.unaryCall({})).username).toBe(message.username);
      });
    }

    for (const protocol of ["grpc-web", "triple"] as const) {
      const web = protocol === "grpc-web";
      const createTransport = web
        ? createGrpcWebTransport
        : createDubboTransport;
      const responseHeaders = {
        "content-type": web
          ? "application/grpc-web+proto"
          : "application/connect+proto",
      };

      for (const unary of web ? [true, false] : [false]) {
        it(`rejects oversized ${protocol} ${
          unary ? "unary" : "stream"
        } frames on the length prefix`, async function () {
          const cancel = jasmine.createSpy("cancel oversized frame");
          let source!: ReadableStreamDefaultController<Uint8Array>;
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              source = controller;
              const envelope = encodeEnvelope(
                0,
                new Uint8Array(readMaxBytes + 1)
              );
              controller.enqueue(envelope.subarray(0, 2));
              controller.enqueue(envelope.subarray(2, 5));
            },
            cancel,
          });
          const close = setTimeout(() => {
            if (!cancel.calls.any()) source.close();
          }, 500);
          try {
            const transport = createTransport({
              baseUrl,
              useBinaryFormat: true,
              readMaxBytes,
              fetch: async () =>
                new Response(body, { headers: responseHeaders }),
            });
            const client = createPromiseClient(TestService, transport);
            const call: Promise<unknown> = unary
              ? client.unaryCall({})
              : client.streamingOutputCall({})[Symbol.asyncIterator]().next();
            await expectAsync(call).toBeRejectedWith(resourceExhausted);
            expect(cancel).toHaveBeenCalledTimes(1);
            expect(body.locked).toBeFalse();
          } finally {
            clearTimeout(close);
          }
        });
      }

      it(`releases a ${protocol} response body when the caller stops reading`, async function () {
        const response = new StreamingOutputCallResponse({
          payload: { body: new Uint8Array([42]) },
        });
        const cancel = jasmine.createSpy("cancel unread response");
        cancel.and.returnValue(new Promise<void>(() => undefined));
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encodeEnvelope(0, response.toBinary()));
          },
          cancel,
        });
        const client = createPromiseClient(
          TestService,
          createTransport({
            baseUrl,
            useBinaryFormat: true,
            readMaxBytes,
            fetch: async () => new Response(body, { headers: responseHeaders }),
          })
        );
        const iterator = client.streamingOutputCall({})[Symbol.asyncIterator]();
        const first = await iterator.next();
        expect(first.done).toBeFalse();
        expect(first.value.payload?.body).toEqual(new Uint8Array([42]));
        await iterator.return?.();
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(body.locked).toBeFalse();
      });

      it(`applies the ${protocol} read limit per frame and releases the body at EOF`, async function () {
        const payload = new Uint8Array(40).fill(42);
        const data = new StreamingOutputCallResponse({
          payload: { body: payload },
        }).toBinary();
        const message = { flags: 0, data };
        const terminal = web
          ? {
              flags: trailerFlag,
              data: trailerSerialize(new Headers({ "grpc-status": "0" })),
            }
          : {
              flags: endStreamFlag,
              data: new TextEncoder().encode("{}"),
            };
        const cancel = jasmine.createSpy("cancel completed response");
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encodeEnvelopes(message, message, terminal));
            controller.close();
          },
          cancel,
        });
        const client = createPromiseClient(
          TestService,
          createTransport({
            baseUrl,
            useBinaryFormat: true,
            readMaxBytes: data.byteLength,
            fetch: async () => new Response(body, { headers: responseHeaders }),
          })
        );
        const received: (Uint8Array | undefined)[] = [];
        for await (const response of client.streamingOutputCall({})) {
          received.push(response.payload?.body);
        }
        expect(received).toEqual([payload, payload]);
        expect(cancel).not.toHaveBeenCalled();
        expect(body.locked).toBeFalse();
      });

      it(`cancels the ${protocol} response when HTTP headers carry an error`, async function () {
        const cancel = jasmine.createSpy("cancel invalid response");
        const body = new ReadableStream<Uint8Array>({ cancel });
        const client = createPromiseClient(
          TestService,
          createTransport({
            baseUrl,
            fetch: async () =>
              new Response(body, {
                status: 503,
                headers: responseHeaders,
              }),
          })
        );
        await expectAsync(
          client.streamingOutputCall({})[Symbol.asyncIterator]().next()
        ).toBeRejectedWith(
          jasmine.objectContaining({ code: Code.Unavailable })
        );
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(body.locked).toBeFalse();
      });

      it(`rejects oversized ${protocol} requests before calling Fetch`, async function () {
        const fetch = jasmine.createSpy<typeof globalThis.fetch>("fetch");
        const client = createPromiseClient(
          TestService,
          createTransport({
            baseUrl,
            useBinaryFormat: true,
            writeMaxBytes: 8,
            fetch,
          })
        );
        const payload = { body: new Uint8Array(9) };
        await expectAsync(client.unaryCall({ payload })).toBeRejectedWith(
          resourceExhausted
        );
        await expectAsync(
          client.streamingOutputCall({ payload })[Symbol.asyncIterator]().next()
        ).toBeRejectedWith(resourceExhausted);
        expect(fetch).not.toHaveBeenCalled();
      });
    }

    it("applies the Triple write limit before encoding a GET request", async function () {
      const fetch = jasmine.createSpy<typeof globalThis.fetch>("fetch");
      const client = createPromiseClient(
        TestService,
        createDubboTransport({
          baseUrl,
          writeMaxBytes: 8,
          useHttpGet: true,
          fetch,
        })
      );
      await expectAsync(
        client.cacheableUnaryCall({ responseSize: 123 })
      ).toBeRejectedWith(resourceExhausted);
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  describe("stream cancellation", function () {
    for (const protocol of ["grpc-web", "triple"] as const) {
      const web = protocol === "grpc-web";
      const createTransport = web
        ? createGrpcWebTransport
        : createDubboTransport;
      const headers = {
        "content-type": web
          ? "application/grpc-web+proto"
          : "application/connect+proto",
      };
      const baseUrl = "https://example.com";

      it(`cancels the ${protocol} body when onHeader throws before reading it`, async () => {
        const cancel = jasmine.createSpy("cancel unread response");
        const body = new ReadableStream<Uint8Array>({ cancel });
        const client = createPromiseClient(
          TestService,
          createTransport({
            baseUrl,
            fetch: async () => new Response(body, { headers }),
          })
        );
        const failure = new Error("header callback failed");
        const output = client
          .streamingOutputCall(
            {},
            {
              onHeader() {
                throw failure;
              },
            }
          )
          [Symbol.asyncIterator]();
        await expectAsync(output.next()).toBeRejectedWith(failure);
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(body.locked).toBeFalse();
      });

      it(`cancels the ${protocol} body when a message callback throws`, async () => {
        const cancel = jasmine.createSpy("cancel after callback failure");
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encodeEnvelope(0, new Uint8Array(0)));
          },
          cancel,
        });
        const client = createCallbackClient(
          TestService,
          createTransport({
            baseUrl,
            fetch: async () => new Response(body, { headers }),
            useBinaryFormat: true,
          })
        );
        const failure = new Error("message callback failed");
        const closed = new Promise((resolve) => {
          client.streamingOutputCall(
            {},
            () => {
              throw failure;
            },
            resolve
          );
        });
        const error = await closed;
        expect(error).toEqual(
          jasmine.objectContaining({
            code: Code.Internal,
            rawMessage: failure.message,
          })
        );
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(body.locked).toBeFalse();
      });

      it(`cancels the ${protocol} body when an interceptor throws after Fetch`, async () => {
        const cancel = jasmine.createSpy("cancel intercepted response");
        const body = new ReadableStream<Uint8Array>({ cancel });
        const client = createPromiseClient(
          TestService,
          createTransport({
            baseUrl,
            fetch: async () => new Response(body, { headers }),
            interceptors: [
              (next) => async (request) => {
                await next(request);
                throw new Error("interceptor failed");
              },
            ],
          })
        );
        const output = client.streamingOutputCall({})[Symbol.asyncIterator]();
        await expectAsync(output.next()).toBeRejectedWithError(
          /\[unknown] interceptor failed/
        );
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(body.locked).toBeFalse();
      });

      it(`unblocks a pending ${protocol} body read when the caller aborts`, async () => {
        const abort = new AbortController();
        const cancel = jasmine.createSpy("cancel pending response");
        let reading!: () => void;
        const pulling = new Promise<void>((resolve) => {
          reading = resolve;
        });
        let source!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              source = controller;
              reading();
            },
            cancel,
          },
          { highWaterMark: 0 }
        );
        const client = createPromiseClient(
          TestService,
          createTransport({
            baseUrl,
            fetch: async () => new Response(body, { headers }),
          })
        );
        const output = client
          .streamingOutputCall(
            {},
            {
              signal: abort.signal,
            }
          )
          [Symbol.asyncIterator]();
        const result = expectAsync(output.next()).toBeRejectedWith(
          jasmine.objectContaining({ code: Code.Canceled })
        );
        await pulling;
        const fallback = setTimeout(() => {
          if (!cancel.calls.any()) source.close();
        }, 250);
        try {
          abort.abort();
          await result;
          expect(cancel).toHaveBeenCalledTimes(1);
          expect(body.locked).toBeFalse();
        } finally {
          clearTimeout(fallback);
        }
      });

      it(`rejects an expired ${protocol} call and cancels a late Fetch response`, async () => {
        const cancel = jasmine.createSpy("cancel late response");
        let source!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            source = controller;
          },
          cancel,
        });
        let deliver!: (response: Response) => void;
        const response = new Promise<Response>((resolve) => {
          deliver = resolve;
        });
        const client = createPromiseClient(
          TestService,
          createTransport({
            baseUrl,
            fetch: () => response,
          })
        );
        const output = client
          .streamingOutputCall(
            {},
            {
              timeoutMs: 20,
            }
          )
          [Symbol.asyncIterator]();
        const late = new Response(body, { headers });
        const fallback = setTimeout(() => {
          deliver(late);
          if (!cancel.calls.any()) source.close();
        }, 500);
        try {
          await expectAsync(output.next()).toBeRejectedWith(
            jasmine.objectContaining({ code: Code.DeadlineExceeded })
          );
          deliver(late);
          await response;
          expect(cancel).toHaveBeenCalledTimes(1);
          expect(body.locked).toBeFalse();
        } finally {
          clearTimeout(fallback);
        }
      });
    }
  });

  describe("unary cancellation", function () {
    const baseUrl = "https://example.com";
    for (const [format, contentType, useBinaryFormat, readMaxBytes] of [
      ["Triple JSON", "application/json", false, undefined],
      ["bounded Triple JSON", "application/json", false, 64],
      ["Triple Protobuf", "application/proto", true, undefined],
      ["gRPC-Web", "application/grpc-web+proto", true, undefined],
    ] as const) {
      const createTransport =
        format === "gRPC-Web" ? createGrpcWebTransport : createDubboTransport;

      it(`cancels a pending ${format} unary body with the caller's reason`, async () => {
        const controller = new AbortController();
        const cancel = jasmine.createSpy("cancel partial unary response");
        let source!: ReadableStreamDefaultController<Uint8Array>;
        let requested!: () => void;
        const reading = new Promise<void>((resolve) => {
          requested = resolve;
        });
        const body = new ReadableStream<Uint8Array>(
          {
            pull(stream) {
              source = stream;
              requested();
            },
            cancel,
          },
          { highWaterMark: 0 }
        );
        const client = createPromiseClient(
          TestService,
          createTransport({
            baseUrl,
            useBinaryFormat,
            readMaxBytes,
            fetch: async () =>
              new Response(body, { headers: { "content-type": contentType } }),
          })
        );
        const cause = new Error("caller canceled unary");
        const result = expectAsync(
          client.unaryCall(
            {},
            {
              signal: controller.signal,
            }
          )
        ).toBeRejectedWith(
          jasmine.objectContaining({
            code: Code.Canceled,
            rawMessage: cause.message,
            cause,
          })
        );
        await reading;
        const fallback = setTimeout(() => {
          if (!cancel.calls.any()) source.close();
        }, 300);
        try {
          controller.abort(cause);
          await result;
          expect(cancel).toHaveBeenCalledTimes(1);
          expect(body.locked).toBeFalse();
        } finally {
          clearTimeout(fallback);
        }
      });
    }

    for (const [format, createTransport, contentType] of [
      ["Triple", createDubboTransport, "application/json"],
      ["gRPC-Web", createGrpcWebTransport, "application/grpc-web+proto"],
    ] as const) {
      it(`finishes a canceled ${format} unary before Fetch returns and discards a late body`, async () => {
        const controller = new AbortController();
        const cancel = jasmine.createSpy("discard late unary response");
        let source!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({
          start(stream) {
            source = stream;
          },
          cancel,
        });
        const late = new Response(body, {
          headers: { "content-type": contentType },
        });
        let deliver!: (response: Response) => void;
        const response = new Promise<Response>((resolve) => {
          deliver = resolve;
        });
        let started!: () => void;
        const startedFetch = new Promise<void>((resolve) => {
          started = resolve;
        });
        const client = createPromiseClient(
          TestService,
          createTransport({
            baseUrl,
            fetch() {
              started();
              return response;
            },
          })
        );
        const result = expectAsync(
          client.unaryCall(
            {},
            {
              signal: controller.signal,
            }
          )
        ).toBeRejectedWith(jasmine.objectContaining({ code: Code.Canceled }));
        await startedFetch;
        const fallback = setTimeout(() => {
          deliver(late);
          if (!cancel.calls.any()) source.close();
        }, 300);
        try {
          controller.abort();
          await result;
          deliver(late);
          await response;
          expect(cancel).toHaveBeenCalledTimes(1);
          expect(body.locked).toBeFalse();
        } finally {
          clearTimeout(fallback);
        }
      });
    }
  });

  describe("with Connect transport", () => {
    it("should only call Response#json with the JSON format", async function () {
      const response = new Response(
        new SimpleResponse({ username: "donald" }).toJsonString(),
        {
          headers: {
            "Content-Type": "application/json",
          },
        }
      );
      spyOn(response, "arrayBuffer").and.callThrough();
      spyOn(response, "json").and.callThrough();
      const transport = createDubboTransport({
        baseUrl: "https://example.com",
        fetch: () => Promise.resolve(response),
      });
      await transport.unary(
        TestService,
        TestService.methods.unaryCall,
        undefined,
        undefined,
        undefined,
        new SimpleRequest()
      );
      expect(response.json).toHaveBeenCalledTimes(1); // eslint-disable-line @typescript-eslint/unbound-method
      expect(response.arrayBuffer).toHaveBeenCalledTimes(0); // eslint-disable-line @typescript-eslint/unbound-method
    });
    it("should only call Response#arrayBuffer with the binary format on the happy path", async function () {
      const response = new Response(
        new SimpleResponse({ username: "donald" }).toBinary(),
        {
          headers: {
            "Content-Type": "application/proto",
          },
        }
      );
      spyOn(response, "arrayBuffer").and.callThrough();
      spyOn(response, "json").and.callThrough();
      const transport = createDubboTransport({
        fetch: () => Promise.resolve(response),
        baseUrl: "https://example.com",
        useBinaryFormat: true,
      });
      await transport.unary(
        TestService,
        TestService.methods.unaryCall,
        undefined,
        undefined,
        undefined,
        new SimpleRequest()
      );
      expect(response.json).toHaveBeenCalledTimes(0); // eslint-disable-line @typescript-eslint/unbound-method
      expect(response.arrayBuffer).toHaveBeenCalledTimes(1); // eslint-disable-line @typescript-eslint/unbound-method
    });
    it("should call Response#json with the binary format for an error response", async function () {
      const response = new Response(
        JSON.stringify({
          status: Code.PermissionDenied,
          message: "foobar",
        }),
        {
          status: 403,
          headers: {
            "Content-Type": "application/json",
          },
        }
      );
      spyOn(response, "arrayBuffer").and.callThrough();
      spyOn(response, "json").and.callThrough();
      const transport = createDubboTransport({
        fetch: () => Promise.resolve(response),
        baseUrl: "https://example.com",
        useBinaryFormat: true,
      });
      await expectAsync(
        transport.unary(
          TestService,
          TestService.methods.unaryCall,
          undefined,
          undefined,
          undefined,
          new SimpleRequest()
        )
      ).toBeRejectedWithError(/\[permission_denied] foobar/);
      expect(response.json).toHaveBeenCalledTimes(1); // eslint-disable-line @typescript-eslint/unbound-method
      expect(response.arrayBuffer).toHaveBeenCalledTimes(0); // eslint-disable-line @typescript-eslint/unbound-method
    });
  });
});
