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

import * as http2 from "http2";
import * as http from "http";
import { once } from "node:events";
import * as net from "node:net";
import { Code, DubboError } from "@apachedubbo/dubbo";
import {
  abortWithReason,
  createAsyncIterable,
  createDeadlineSignal,
} from "@apachedubbo/dubbo/protocol";
import { Http2SessionManager } from "./http2-session-manager.js";
import { getNodeErrorProps } from "./node-error.js";
import { createNodeHttpClient } from "./node-universal-client.js";
import { rejectDnsLookup, useNodeServer } from "./use-node-server-helper.spec.js";

// Polyfill the Headers API for Node versions < 18
import "./node-headers-polyfill.js";

describe("node http/2 client closing with RST_STREAM with code CANCEL", function () {
  let serverReceivedRstCode: number | undefined;
  const server = useNodeServer(() =>
    http2.createServer().on("stream", (stream) => {
      stream.on("close", () => (serverReceivedRstCode = stream.rstCode));
    })
  );
  it("should send RST_STREAM frame to the server", async function () {
    return new Promise<void>((resolve) => {
      http2.connect(server.getUrl(), (session: http2.ClientHttp2Session) => {
        const stream = session.request(
          {
            ":method": "POST",
            ":path": "/",
          },
          {}
        );
        setTimeout(() => {
          stream.close(http2.constants.NGHTTP2_CANCEL, () => {
            // We are seeing a race condition in Node v16.20.0, where closing
            // the session right after closing a stream with an RST code
            // _sometimes_ sends an INTERNAL_ERROR code.
            // Simply delaying the session close until the next tick like
            // we do here seems to work around the issue.
            // We do _not_ guard against this case in the universal client,
            // since we were not able to reproduce the issue there.
            setTimeout(() => session.close(resolve), 0);
          });
        }, 0);
      });
    });

    while (serverReceivedRstCode === undefined) {
      // wait for the server to see the reset code
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(serverReceivedRstCode).toBe(http2.constants.NGHTTP2_CANCEL);
  });
});

describe("universal node http client", function () {
  describe("HTTP/2 upload deadline", function () {
    let receivedBytes: number;
    let finished: () => void;
    const server = useNodeServer(() =>
      http2.createServer().on("stream", (stream) => {
        stream.on("error", () => undefined);
        stream.on("data", (chunk: Buffer) => { receivedBytes += chunk.length; });
        stream.once("close", () => finished());
      })
    );

    it("does not write a chunk produced after the deadline", async function () {
      receivedBytes = 0;
      const peerClosed = new Promise<void>((resolve) => { finished = resolve; });
      const authority = server.getUrl();
      const sessionManager = new Http2SessionManager(authority);
      const client = createNodeHttpClient({
        httpVersion: "2",
        sessionProvider: () => sessionManager,
      });
      expect(await sessionManager.connect()).toBe("idle");
      const deadline = createDeadlineSignal(300);
      let produced = false;
      try {
        await expectAsync(client({
          url: authority,
          method: "POST",
          header: new Headers(),
          signal: deadline.signal,
          body: {
            async *[Symbol.asyncIterator]() {
              const end = performance.now() + 350;
              while (performance.now() < end) { /* Synchronous encoding work. */ }
              produced = true;
              yield new Uint8Array([1]);
            },
          },
        })).toBeRejectedWith(jasmine.objectContaining({ code: Code.DeadlineExceeded }));
        expect(produced).toBeTrue();
        await peerClosed;
        expect(receivedBytes).toBe(0);
      } finally {
        deadline.cleanup();
        sessionManager.abort();
      }
    });
  });

  describe("HTTP/1.1 response while the request body is pending", function () {
    const server = useNodeServer(() =>
      http.createServer((request, response) => {
        request.resume();
        response.statusCode = 404;
        response.end("missing service");
      })
    );

    it("sends headers and preserves the early response", async function () {
      const client = createNodeHttpClient({
        httpVersion: "1.1",
        nodeOptions: { agent: false },
      });
      let finishRead: ((result: IteratorResult<Uint8Array>) => void) | undefined;
      const done = { done: true, value: undefined } as const;
      const stop = jasmine.createSpy("release the producer").and.callFake(async () => {
        finishRead?.(done);
        return done;
      });
      const response = await client({
        url: server.getUrl(),
        method: "POST",
        header: new Headers(),
        body: {
          [Symbol.asyncIterator]: () => ({
            next: () => new Promise((resolve) => { finishRead = resolve; }),
            return: stop,
          }),
        },
      });
      const chunks: Uint8Array[] = [];
      for await (const chunk of response.body) chunks.push(chunk);
      expect(response.status).toBe(404);
      expect(Buffer.concat(chunks).toString()).toBe("missing service");
      expect(stop).toHaveBeenCalledTimes(1);
    });
  });

  describe("HTTP/2 completion while the request body is pending", function () {
    for (const outcome of ["response", "deadline"] as const) {
      describe(outcome, function () {
        let onStream: (stream: http2.ServerHttp2Stream) => void;
        const server = useNodeServer(() =>
          http2.createServer().on("stream", (stream) => {
            stream.on("error", () => undefined);
            stream.resume();
            onStream(stream);
          })
        );

        it("stops the producer and releases the stream", async function () {
          const authority = server.getUrl();
          const sm = new Http2SessionManager(authority);
          const client = createNodeHttpClient({
            httpVersion: "2",
            sessionProvider: () => sm,
          });
          const opened = new Promise<http2.ServerHttp2Stream>((resolve) => {
            onStream = resolve;
          });
          const controller = new AbortController();
          let finishRead: ((result: IteratorResult<Uint8Array>) => void) | undefined;
          const stopped = jasmine.createSpy("stop producer");
          const body: AsyncIterable<Uint8Array> = {
            [Symbol.asyncIterator]() {
              return {
                next: () =>
                  new Promise((resolve) => {
                    finishRead = resolve;
                  }),
                throw: async (reason) => {
                  stopped(reason);
                  finishRead?.({ done: true, value: undefined });
                  return { done: true, value: undefined };
                },
              };
            },
          };
          let cleanupClose: (() => void) | undefined;
          try {
            const response = client({
              url: authority,
              method: "POST",
              header: new Headers(),
              body,
              signal: controller.signal,
            });
            const stream = await opened;
            expect(finishRead).toBeDefined();
            const closeDeadline = createDeadlineSignal(500);
            cleanupClose = closeDeadline.cleanup;
            const closed = once(stream, "close", { signal: closeDeadline.signal });
            let expectedCode: Code;
            if (outcome === "response") {
              stream.respond({ ":status": 200 });
              const received = await response;
              const reader = received.body[Symbol.asyncIterator]();
              const reads = Promise.all([reader.next(), reader.next()]);
              stream.end();
              const end = { done: true, value: undefined } as const;
              expect(await reads).toEqual([end, end]);
              expectedCode = Code.Canceled;
            } else {
              const deadline = new DubboError("test deadline", Code.DeadlineExceeded);
              abortWithReason(controller, deadline);
              await expectAsync(response).toBeRejectedWith(deadline);
              expectedCode = Code.DeadlineExceeded;
            }
            await closed;
            expect(stopped).toHaveBeenCalledOnceWith(
              jasmine.objectContaining({ code: expectedCode })
            );
            expect(stream.rstCode).toBe(
              outcome === "response"
                ? http2.constants.NGHTTP2_NO_ERROR
                : http2.constants.NGHTTP2_CANCEL
            );
          } finally {
            cleanupClose?.();
            sm.abort();
            finishRead?.({ done: true, value: undefined });
          }
        });
      });
    }
  });

  describe("cancellation while waiting for HTTP/2 SETTINGS", function () {
    let paths: string[];
    const server = useNodeServer(() => {
      paths = [];
      return http2.createServer().on("stream", (stream, headers) => {
        paths.push(headers[":path"] ?? "");
        stream.on("error", () => undefined);
        stream.respond({ ":status": 200 });
        stream.end();
      });
    });

    it("does not open the canceled stream and keeps the connection available", async function () {
      const authority = server.getUrl();
      const sm = new Http2SessionManager(authority);
      const client = createNodeHttpClient({
        httpVersion: "2",
        sessionProvider: () => sm,
      });
      try {
        const controller = new AbortController();
        const canceled = client({
          url: authority + "/canceled",
          method: "POST",
          header: new Headers(),
          signal: controller.signal,
        });
        expect(sm.state()).toBe("connecting");
        abortWithReason(controller, new DubboError("test deadline", Code.DeadlineExceeded));
        const live = client({
          url: authority + "/live",
          method: "POST",
          header: new Headers(),
        });
        await expectAsync(canceled).toBeRejectedWith(
          jasmine.objectContaining({ code: Code.DeadlineExceeded })
        );
        const response = await live;
        expect(response.status).toBe(200);
        expect(await response.body[Symbol.asyncIterator]().next()).toEqual({
          done: true,
          value: undefined,
        });
        expect(paths).toEqual(["/live"]);
      } finally {
        sm.abort();
      }
    });
  });

  describe("HTTP/2 streams reset before response headers", function () {
    for (const [reset, expectedCode, reason] of [
      [http2.constants.NGHTTP2_NO_ERROR, Code.Internal, "NO_ERROR"],
      [http2.constants.NGHTTP2_REFUSED_STREAM, Code.Unavailable, "REFUSED_STREAM"],
    ] as const) {
      describe(reason, function () {
        const server = useNodeServer(() =>
          http2.createServer().on("stream", (stream) => {
            stream.on("error", () => undefined);
            stream.close(reset);
          })
        );
        it("settles the request with the HTTP/2 status", async function () {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 500);
          try {
            await expectAsync(
              server.getClient()({
                url: server.getUrl(),
                method: "POST",
                header: new Headers(),
                signal: controller.signal,
              })
            ).toBeRejectedWith(
              jasmine.objectContaining({
                code: expectedCode,
                rawMessage: jasmine.stringMatching(reason),
              })
            );
          } finally {
            clearTimeout(timer);
          }
        });
      });
    }
  });

  describe("concurrent streams on one HTTP/2 session", function () {
    const streamCount = 16;
    let received: Promise<void>;
    const server = useNodeServer(() =>
      http2.createServer().on("stream", (stream) => {
        stream.on("error", () => undefined);
        if (++arrivals === streamCount) allReceived();
      })
    );
    let arrivals: number;
    let allReceived: () => void;

    beforeEach(() => {
      arrivals = 0;
      received = new Promise((resolve) => {
        allReceived = resolve;
      });
    });

    function clientOn(session: http2.ClientHttp2Session, authority: string) {
      return createNodeHttpClient({
        httpVersion: "2",
        sessionProvider: () => ({
          authority,
          request: async (method, path, headers) =>
            session.request({ ...headers, ":method": method, ":path": path }),
          notifyResponseByteRead: () => undefined,
        }),
      });
    }

    for (const disconnectError of [
      undefined,
      new Error("test session disconnect"),
    ]) {
      const reason = disconnectError ? "with an error" : "without an error";
      it(`shares the session error listener and settles every request on disconnect ${reason}`, async function () {
        const authority = server.getUrl();
        const session = http2.connect(authority);
        const client = clientOn(session, authority);
        try {
          const results = Promise.allSettled(
            Array.from({ length: streamCount }, () =>
              client({ url: authority, method: "POST", header: new Headers() })
            )
          );
          await received;
          expect(session.listenerCount("error")).toBe(1);
          session.destroy(disconnectError);
          const failures = (await results).map((result) =>
            result.status === "rejected"
              ? DubboError.from(result.reason).code
              : undefined
          );
          if (disconnectError) expect(failures).not.toContain(undefined);
          else {
            expect(failures).toEqual(Array(streamCount).fill(Code.Unavailable));
          }
        } finally {
          session.destroy();
        }
      });
    }

    it("reports a lost socket as unavailable for every pending stream", async function () {
      const backend = new URL(server.getUrl());
      const sockets = new Set<net.Socket>();
      const proxy = net.createServer((socket) => {
        sockets.add(socket);
        const upstream = net.connect(Number(backend.port), backend.hostname);
        socket.on("error", () => upstream.destroy());
        upstream.on("error", () => socket.destroy());
        socket.once("close", () => {
          sockets.delete(socket);
          upstream.destroy();
        });
        socket.pipe(upstream).pipe(socket);
      });
      proxy.listen(0, "127.0.0.1");
      await once(proxy, "listening");
      const address = proxy.address() as net.AddressInfo;
      const authority = `http://127.0.0.1:${address.port}`;
      const session = http2.connect(authority);
      const client = clientOn(session, authority);
      try {
        const calls = Array.from({ length: streamCount }, () =>
          expectAsync(
            client({ url: authority, method: "POST", header: new Headers() })
          ).toBeRejectedWith(
            jasmine.objectContaining({ code: Code.Unavailable })
          )
        );
        await received;
        expect(sockets.size).toBe(1);
        for (const socket of sockets) socket.destroy();
        await Promise.all(calls);
      } finally {
        session.destroy();
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
      }
    });
  });

  describe("against an unresolvable host", function () {
    for (const httpVersion of ["2", "1.1"] as const) {
      describe(`over http ${httpVersion}`, function () {
        it("should raise Code.Unavailable", async function () {
          const client = httpVersion === "1.1"
            ? createNodeHttpClient({ httpVersion, nodeOptions: { lookup: rejectDnsLookup } })
            : createNodeHttpClient({
              httpVersion,
              sessionProvider: (authority) =>
                new Http2SessionManager(authority, undefined, { lookup: rejectDnsLookup }),
            });
          await expectAsync(client({
            url: "https://unresolvable-host.invalid",
            method: "POST",
            header: new Headers(),
          })).toBeRejectedWithError(
            DubboError,
            "[unavailable] getaddrinfo ENOTFOUND unresolvable-host.invalid"
          );
        });
      });
    }
  });

  describe("against a server that closes immediately", function () {
    describe("over http/2", function () {
      let serverReceivedRequest = false;
      const server = useNodeServer(() =>
        http2.createServer((request, response) => {
          serverReceivedRequest = true;
          response.stream.close(http2.constants.NGHTTP2_CANCEL);
        })
      );
      it("should reject the response promise with Code.Canceled", async function () {
        const client = server.getClient();
        try {
          await client({
            url: server.getUrl(),
            method: "POST",
            header: new Headers(),
          });
          fail("expected error");
        } catch (e) {
          expect(e).toBeInstanceOf(DubboError);
          expect(DubboError.from(e).message).toBe(
            "[canceled] http/2 stream closed with error code CANCEL (0x8)"
          );
        }
        expect(serverReceivedRequest).toBeTrue();
      });
    });
    describe("over http/1.1", function () {
      let serverReceivedRequest = false;
      const server = useNodeServer(() =>
        http.createServer((req, res) => {
          serverReceivedRequest = true;
          res.destroy();
        })
      );
      it("should reject the response promise", async function () {
        const client = server.getClient();
        try {
          await client({
            url: server.getUrl(),
            method: "POST",
            header: new Headers(),
          });
          fail("expected error");
        } catch (e) {
          expect(e).toBeInstanceOf(DubboError);
          const error = DubboError.from(e);
          expect(error.code).toBe(Code.Aborted);
          expect(getNodeErrorProps(error.cause).code).toBe("ECONNRESET");
        }
        expect(serverReceivedRequest).toBeTrue();
      });
    });
  });

  describe("against a server that closes before the first response byte", function () {
    describe("over http/2", function () {
      let serverStream: http2.ServerHttp2Stream;
      const server = useNodeServer(() =>
        http2.createServer().on("stream", (stream) => {
          serverStream = stream;
          stream.respond({ ":status": 200 });
        })
      );
      it("reports the peer reset before a response body read", async function () {
        const client = server.getClient();
        // Node 16 can finish a half-closed stream with END_STREAM before
        // sending CANCEL. Keep the upload open so the client receives the reset.
        let finishUpload: (() => void) | undefined;
        const upload = new Promise<void>((resolve) => (finishUpload = resolve));
        try {
          const res = await client({
            url: server.getUrl(),
            method: "POST",
            header: new Headers(),
            body: {
              async *[Symbol.asyncIterator]() {
                await upload;
              },
            },
          });
          expect(res.onBodyError).toBeDefined();
          const failure = new Promise<DubboError>((resolve) =>
            res.onBodyError?.(resolve)
          );
          serverStream.close(http2.constants.NGHTTP2_CANCEL);
          const error = await failure;
          expect(error.message).toBe(
            "[canceled] http/2 stream closed with error code CANCEL (0x8)"
          );
          await expectAsync(
            res.body[Symbol.asyncIterator]().next()
          ).toBeRejectedWith(error);
        } finally {
          finishUpload?.();
        }
      });
    });
    describe("over http/1.1", function () {
      const server = useNodeServer(() =>
        http.createServer((req, res) => {
          res.writeHead(200);
          res.flushHeaders();
          res.destroy();
        })
      );
      it("should reject the response promise", async function () {
        const client = server.getClient();
        const res = await client({
          url: server.getUrl(),
          method: "POST",
          header: new Headers(),
        });
        try {
          for await (const chunk of res.body) {
            expect(chunk)
              .withContext("response body iterable should be empty")
              .toBeUndefined();
          }
          fail("expected error");
        } catch (e) {
          expect(e).toBeInstanceOf(DubboError);
          expect(DubboError.from(e).code).toBe(Code.Aborted);
        }
      });
    });
  });

  describe("against a server that closes mid request", function () {
    describe("over http/2", function () {
      let serverReceivedBytes = 0;
      const server = useNodeServer(() =>
        http2.createServer((req, res) => {
          void (async () => {
            for await (const chunk of req) {
              serverReceivedBytes += (chunk as Uint8Array).byteLength;
              res.stream.close(http2.constants.NGHTTP2_CANCEL);
              break;
            }
          })();
        })
      );
      it("should reject the response promise with Code.Canceled", async function () {
        const client = server.getClient();

        async function* body() {
          yield new Uint8Array(32);
          await new Promise<void>(() => {
            // never resolves
          });
        }

        try {
          await client({
            url: server.getUrl(),
            method: "POST",
            header: new Headers(),
            body: body(),
          });
          fail("expected error");
        } catch (e) {
          expect(e).toBeInstanceOf(DubboError);
          expect(DubboError.from(e).message).toBe(
            "[canceled] http/2 stream closed with error code CANCEL (0x8)"
          );
        }
        expect(serverReceivedBytes).toBe(32);
      });
    });
    describe("over http/1.1", function () {
      let serverReceivedBytes = 0;
      const server = useNodeServer(() =>
        http.createServer((req, res) => {
          void (async () => {
            for await (const chunk of req) {
              serverReceivedBytes += (chunk as Uint8Array).byteLength;
              res.destroy();
              break;
            }
          })();
        })
      );
      it("should reject the response promise", async function () {
        const client = server.getClient();

        async function* body() {
          yield new Uint8Array(32);
          await new Promise<void>(() => {
            // never resolves
          });
        }

        try {
          await client({
            url: server.getUrl(),
            method: "POST",
            header: new Headers(),
            body: body(),
          });
          fail("expected error");
        } catch (e) {
          expect(e).toBeInstanceOf(DubboError);
          const error = DubboError.from(e);
          expect(error.code).toBe(Code.Aborted);
          expect(getNodeErrorProps(error.cause).code).toBe("ECONNRESET");
        }
        expect(serverReceivedBytes).toBe(32);
      });
    });
  });

  describe("against a server that closes mid response", function () {
    describe("over http/2", function () {
      let serverSentBytes = 0;
      const server = useNodeServer(() =>
        http2.createServer((req, res) => {
          void (async () => {
            res.writeHead(200);
            await new Promise<void>((resolve, reject) =>
              res.write(new Uint8Array(64), (e: Error | undefined) =>
                e ? reject(e) : resolve()
              )
            );
            serverSentBytes += 64;
            res.stream.close(http2.constants.NGHTTP2_CANCEL);
          })();
        })
      );
      it("should reject the response promise with Code.Canceled", async function () {
        const client = server.getClient();
        const res = await client({
          url: server.getUrl(),
          method: "POST",
          header: new Headers(),
        });
        try {
          for await (const chunk of res.body) {
            expect(chunk.byteLength).toBe(64);
          }
          fail("expected error");
        } catch (e) {
          expect(e).toBeInstanceOf(DubboError);
          expect(e).toBeInstanceOf(DubboError);
          expect(DubboError.from(e).message).toBe(
            "[canceled] http/2 stream closed with error code CANCEL (0x8)"
          );
        }
        expect(serverSentBytes).toBe(64);
      });
    });
    describe("over http/1.1", function () {
      let serverSentBytes = 0;
      const server = useNodeServer(() =>
        http.createServer((req, res) => {
          void (async () => {
            res.writeHead(200);
            await new Promise<void>((resolve, reject) =>
              res.write(new Uint8Array(64), (e) => (e ? reject(e) : resolve()))
            );
            serverSentBytes += 64;
            res.destroy();
          })();
        })
      );
      it("should reject the response promise", async function () {
        const client = server.getClient();
        const res = await client({
          url: server.getUrl(),
          method: "POST",
          header: new Headers(),
        });
        try {
          for await (const chunk of res.body) {
            expect(chunk.byteLength).toBe(64);
          }
          fail("expected error");
        } catch (e) {
          expect(e).toBeInstanceOf(DubboError);
          expect(DubboError.from(e).message).toMatch(
            /\[aborted] (aborted|read ECONNRESET)/
          );
        }
        expect(serverSentBytes).toBe(64);
      });
    });
  });

  describe("with a signal that is already aborted", function () {
    describe("over http/2", function () {
      let serverReceivedRequest = false;
      const server = useNodeServer(() =>
        http2.createServer(() => (serverReceivedRequest = true))
      );
      it("should raise error with Code.Canceled and never hit the server", async function () {
        const client = server.getClient();
        const signal = AbortSignal.abort();
        // client should raise error
        try {
          await client({
            url: server.getUrl(),
            method: "POST",
            header: new Headers(),
            signal,
          });
          fail("expected error");
        } catch (e) {
          expect(e).toBeInstanceOf(DubboError);
          expect(DubboError.from(e).message).toBe(
            "[canceled] This operation was aborted"
          );
        }
        // request should never hit the server
        expect(serverReceivedRequest).toBeFalse();
      });
    });
    describe("over http/1.1", function () {
      let serverReceivedRequest = false;
      const server = useNodeServer(() =>
        http.createServer(() => (serverReceivedRequest = true))
      );
      it("should raise error with Code.Canceled and never hit the server", async function () {
        const client = server.getClient();
        const signal = AbortSignal.abort();
        // client should raise error
        try {
          await client({
            url: server.getUrl(),
            method: "POST",
            header: new Headers(),
            signal,
          });
          fail("expected error");
        } catch (e) {
          expect(e).toBeInstanceOf(DubboError);
          expect(DubboError.from(e).message).toBe(
            "[canceled] This operation was aborted"
          );
        }
        // request should never hit the server
        expect(serverReceivedRequest).toBeFalse();
      });
    });

    describe("over a pooled http/1.1 connection", function () {
      const paths: string[] = [];
      const sockets = new Set<net.Socket>();
      const server = useNodeServer(() =>
        http.createServer((request, response) => {
          paths.push(request.url ?? "");
          sockets.add(request.socket);
          response.end("ok");
        })
      );

      it("keeps calls canceled before dispatch off the wire", async function () {
        const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
        const client = createNodeHttpClient({
          httpVersion: "1.1",
          nodeOptions: { agent },
        });
        const send = (path: string, signal?: AbortSignal) =>
          client({
            url: server.getUrl() + path,
            method: "POST",
            header: new Headers(),
            signal,
          });
        async function sendAndRelease(path: string) {
          const released = once(agent, "free");
          const response = await send(path);
          for await (const _ of response.body) {
            // Drain the response so the agent can reuse the socket.
          }
          await released;
        }

        try {
          await sendAndRelease("/warm");
          const canceled = new Promise((resolve, reject) => {
            setImmediate(() => {
              void send("/canceled", AbortSignal.abort()).then(resolve, reject);
            });
          });
          await expectAsync(canceled).toBeRejectedWith(
            jasmine.objectContaining({ code: Code.Canceled })
          );
          await sendAndRelease("/after");
          expect(paths).toEqual(["/warm", "/after"]);
          expect(sockets.size).toBe(1);

          const duringAssignment = new Promise((resolve, reject) => {
            setImmediate(() => {
              const controller = new AbortController();
              const result = send("/pending", controller.signal);
              controller.abort();
              void result.then(resolve, reject);
            });
          });
          await expectAsync(duringAssignment).toBeRejectedWith(
            jasmine.objectContaining({ code: Code.Canceled })
          );
          await sendAndRelease("/done");
          expect(paths).toEqual(["/warm", "/after", "/done"]);
        } finally {
          agent.destroy();
        }
      });
    });
  });

  describe("with a signal aborting before first request byte", function () {
    describe("over http/2", function () {
      let serverReceivedRstCode: number | undefined;
      let serverReceivedBytes = 0;
      const server = useNodeServer(() =>
        http2.createServer((req, res) => {
          res.stream.on(
            "close",
            () => (serverReceivedRstCode = res.stream.rstCode)
          );
          void (async () => {
            for await (const chunk of req) {
              serverReceivedBytes += (chunk as Uint8Array).byteLength;
            }
          })();
        })
      );
      it("should raise error with code canceled and send RST_STREAM with code CANCEL", async function () {
        // set up a client that aborts while still streaming the request body
        const client = server.getClient();
        const ac = new AbortController();

        async function* body() {
          await new Promise<void>((resolve) => setTimeout(resolve, 50));
          ac.abort();
          yield new Uint8Array(32);
        }

        // client should raise error
        try {
          await client({
            url: server.getUrl(),
            method: "POST",
            header: new Headers(),
            body: body(),
            signal: ac.signal,
          });
          fail("expected error");
        } catch (e) {
          expect(e).toBeInstanceOf(DubboError);
          expect(DubboError.from(e).message).toBe(
            "[canceled] This operation was aborted"
          );
        }

        // server should receive chunks until client cancelled
        while (serverReceivedRstCode === undefined) {
          // wait for the server to see the reset code
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        expect(serverReceivedRstCode).toBe(http2.constants.NGHTTP2_CANCEL);
        expect(serverReceivedBytes).toBe(0);
      });
    });
    describe("over http/1.1", function () {
      let serverReceivedRequest = false;
      let serverReceivedBytes = 0;
      let serverRequestClosed = false;
      let serverResponseClosed = false;
      let serverRequestEmittedAborted = false;
      let serverRequestEmittedError: (Error & { code?: string }) | undefined;
      let serverRequestIterableErrored: (Error & { code?: string }) | undefined;
      const server = useNodeServer(() =>
        http.createServer((req, res) => {
          serverReceivedRequest = true;
          req.on("aborted", () => (serverRequestEmittedAborted = true));
          req.on("error", (e) => (serverRequestEmittedError = e));
          req.on("close", () => (serverRequestClosed = true));
          res.on("close", () => (serverResponseClosed = true));
          void (async () => {
            try {
              for await (const chunk of req) {
                serverReceivedBytes += (chunk as Uint8Array).byteLength;
              }
            } catch (e) {
              serverRequestIterableErrored = e as Error & { code?: string };
            }
          })();
        })
      );
      it("should raise error with code canceled", async function () {
        // set up a client that aborts while still streaming the request body
        const client = server.getClient();
        const ac = new AbortController();

        async function* body() {
          await new Promise<void>((resolve) => setTimeout(resolve, 50));
          ac.abort();
          yield new Uint8Array(32);
        }

        // client should raise error
        try {
          await client({
            url: server.getUrl(),
            method: "POST",
            header: new Headers(),
            body: body(),
            signal: ac.signal,
          });
          fail("expected error");
        } catch (e) {
          expect(e).toBeInstanceOf(DubboError);
          expect(DubboError.from(e).message).toBe(
            "[canceled] This operation was aborted"
          );
        }

        // server should receive chunks until client cancelled
        expect(serverReceivedRequest)
          .withContext("serverReceivedRequest")
          .toBeTrue();
        while (!serverResponseClosed) {
          // wait for the server to see the response being closed
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        expect(serverRequestClosed).toBeTrue();
        expect(serverResponseClosed).toBeTrue();
        expect(serverRequestEmittedAborted).toBeTrue();
        expect(serverRequestEmittedError?.code).toBe("ECONNRESET");
        expect(serverRequestIterableErrored?.code).toBe("ECONNRESET");
        expect(serverReceivedBytes).toBe(0);
      });
    });
  });

  describe("with a signal aborting mid request", function () {
    describe("over http/2", function () {
      let serverReceivedRstCode: number | undefined;
      let serverReceivedBytes = 0;
      const server = useNodeServer(() =>
        http2.createServer((req, res) => {
          res.stream.on(
            "close",
            () => (serverReceivedRstCode = res.stream.rstCode)
          );
          void (async () => {
            for await (const chunk of req) {
              serverReceivedBytes += (chunk as Uint8Array).byteLength;
            }
          })();
        })
      );
      it("should raise error with code canceled and send RST_STREAM with code CANCEL", async function () {
        // set up a client that aborts while still streaming the request body
        const client = server.getClient();
        const ac = new AbortController();

        async function* body() {
          yield new Uint8Array(32);
          await new Promise<void>((resolve) => setTimeout(resolve, 50));
          ac.abort();
          yield new Uint8Array(32);
        }

        // client should raise error
        try {
          await client({
            url: server.getUrl(),
            method: "POST",
            header: new Headers(),
            body: body(),
            signal: ac.signal,
          });
          fail("expected error");
        } catch (e) {
          expect(e).toBeInstanceOf(DubboError);
          expect(DubboError.from(e).message).toBe(
            "[canceled] This operation was aborted"
          );
        }

        // server should receive chunks until client cancelled
        while (serverReceivedRstCode === undefined) {
          // wait for the server to see the reset code
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        expect(serverReceivedRstCode).toBe(http2.constants.NGHTTP2_CANCEL);
        expect(serverReceivedBytes).toBe(32);
      });
    });
    describe("over http/1.1", function () {
      let serverReceivedRequest = false;
      let serverReceivedBytes = 0;
      let serverRequestClosed = false;
      let serverResponseClosed = false;
      let serverRequestEmittedAborted = false;
      let serverRequestEmittedError: (Error & { code?: string }) | undefined;
      let serverRequestIterableErrored: (Error & { code?: string }) | undefined;
      const server = useNodeServer(() =>
        http.createServer((req, res) => {
          serverReceivedRequest = true;
          req.on("aborted", () => (serverRequestEmittedAborted = true));
          req.on("error", (e) => (serverRequestEmittedError = e));
          req.on("close", () => (serverRequestClosed = true));
          res.on("close", () => (serverResponseClosed = true));
          void (async () => {
            try {
              for await (const chunk of req) {
                serverReceivedBytes += (chunk as Uint8Array).byteLength;
              }
            } catch (e) {
              serverRequestIterableErrored = e as Error & { code?: string };
            }
          })();
        })
      );
      it("should raise error with code canceled", async function () {
        // set up a client that aborts while still streaming the request body
        const client = server.getClient();
        const ac = new AbortController();

        async function* body() {
          yield new Uint8Array(32);
          await new Promise<void>((resolve) => setTimeout(resolve, 50));
          ac.abort();
          yield new Uint8Array(32);
        }

        // client should raise error
        try {
          await client({
            url: server.getUrl(),
            method: "POST",
            header: new Headers(),
            body: body(),
            signal: ac.signal,
          });
          fail("expected error");
        } catch (e) {
          expect(e).toBeInstanceOf(DubboError);
          expect(DubboError.from(e).message).toBe(
            "[canceled] This operation was aborted"
          );
        }

        // server should receive chunks until client cancelled
        expect(serverReceivedRequest).toBeTrue();
        while (!serverResponseClosed) {
          // wait for the server to see the response being closed
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        expect(serverRequestClosed).toBeTrue();
        expect(serverResponseClosed).toBeTrue();
        expect(serverRequestEmittedAborted).toBeTrue();
        expect(serverRequestEmittedError?.code).toBe("ECONNRESET");
        expect(serverRequestIterableErrored?.code).toBe("ECONNRESET");
        expect(serverReceivedBytes).toBe(32);
      });
    });
  });

  describe("with a signal aborting mid response", function () {
    describe("over http/2", function () {
      let serverReceivedRstCode: number | undefined;
      let serverSentBytes = 0;
      const server = useNodeServer(() =>
        http2.createServer((req, res) => {
          res.stream.on(
            "close",
            () => (serverReceivedRstCode = res.stream.rstCode)
          );
          void (async () => {
            res.writeHead(200);
            res.write(new Uint8Array(64));
            serverSentBytes += 64;
            await new Promise<void>(() => {
              // never resolves
            });
          })();
        })
      );
      it("should raise error with code canceled and send RST_STREAM with code CANCEL", async function () {
        // set up a client that aborts while still streaming the request body
        const client = server.getClient();
        const ac = new AbortController();

        const res = await client({
          url: server.getUrl(),
          method: "POST",
          header: new Headers(),
          body: createAsyncIterable([]),
          signal: ac.signal,
        });

        // should raise error with code canceled
        try {
          for await (const chunk of res.body) {
            expect(chunk.byteLength).toBe(64);
            ac.abort();
          }
          fail("expected error");
        } catch (e) {
          expect(e).toBeInstanceOf(DubboError);
          expect(DubboError.from(e).message).toBe(
            "[canceled] This operation was aborted"
          );
        }

        // server should receive RST_STREAM with code CANCEL
        while (serverReceivedRstCode === undefined) {
          // wait for the server to see the reset code
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        expect(serverReceivedRstCode).toBe(http2.constants.NGHTTP2_CANCEL);
        expect(serverSentBytes).toBe(64);
      });
    });
    describe("over http/1.1", function () {
      let serverSentBytes = 0;
      let serverRequestClosed = false;
      let serverResponseClosed = false;
      const server = useNodeServer(() =>
        http.createServer((req, res) => {
          req.on("close", () => (serverRequestClosed = true));
          res.on("close", () => (serverResponseClosed = true));
          void (async () => {
            res.writeHead(200);
            res.write(new Uint8Array(64));
            serverSentBytes += 64;
            await new Promise<void>(() => {
              // never resolves
            });
          })();
        })
      );
      it("should raise error with code canceled", async function () {
        // set up a client that aborts while still streaming the request body
        const client = server.getClient();
        const ac = new AbortController();

        const res = await client({
          url: server.getUrl(),
          method: "POST",
          header: new Headers(),
          body: createAsyncIterable([]),
          signal: ac.signal,
        });

        // should raise error with code canceled
        try {
          for await (const chunk of res.body) {
            expect(chunk.byteLength).toBe(64);
            ac.abort();
          }
          fail("expected error");
        } catch (e) {
          expect(e).toBeInstanceOf(DubboError);
          expect(DubboError.from(e).message).toBe(
            "[canceled] This operation was aborted"
          );
        }

        // server should see request close
        while (!serverResponseClosed) {
          // wait for the server to see the response being closed
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        expect(serverRequestClosed).toBeTrue();
        expect(serverResponseClosed).toBeTrue();
        expect(serverSentBytes).toBe(64);
      });
    });
  });
});
