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

import { useNodeServer } from "./use-node-server-helper.spec.js";
import * as http2 from "http2";
import * as http from "http";
import {
  universalRequestFromNodeRequest,
  universalResponseToNodeResponse,
} from "./node-universal-handler.js";
import type { NodeHandlerFn } from "./node-universal-handler.js";
import { Code, DubboError } from "@apachedubbo/dubbo";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { getNodeErrorProps } from "./node-error.js";
import {
  assertByteStreamRequest,
  getAbortSignalReason,
  readAllBytes,
  type UniversalServerRequest,
} from "@apachedubbo/dubbo/protocol";

// Polyfill the Headers API for Node versions < 18
import "./node-headers-polyfill.js";

describe("universalResponseToNodeResponse()", function () {
  for (const version of ["1.1", "2"] as const) {
    describe(`over HTTP/${version}`, function () {
      let completion: Promise<unknown>;
      let returned = false;
      let pulls = 0;
      const onComplete = jasmine.createSpy("response completion");
      const server = useNodeServer(() => {
        returned = false;
        pulls = 0;
        onComplete.calls.reset();
        const handle: NodeHandlerFn = (request, response) => {
          const blocked =
            request.url === "/blocked" || request.url === "/timed";
          const payload = blocked
            ? new Uint8Array(8 * 1024 * 1024)
            : new Uint8Array([42]);
          async function* body() {
            try {
              pulls++;
              yield payload;
              if (blocked) {
                pulls++;
                yield payload;
              }
            } finally {
              returned = true;
            }
          }
          const result = {
            status: 200,
            body: body(),
            writeDeadline:
              request.url === "/timed" ? performance.now() + 400 : undefined,
            onComplete,
          };
          completion = universalResponseToNodeResponse(result, response).then(
            () => "finished",
            (error: unknown) => error
          );
        };
        return version === "2"
          ? http2.createServer({}, handle)
          : http.createServer(handle);
      });

      it("settles after writing the response", async function () {
        const response = await server.getClient()({
          url: server.getUrl(),
          method: "GET",
          header: new Headers(version === "1.1" ? { connection: "close" } : {}),
        });
        expect(await readAllBytes(response.body, 1)).toEqual(
          new Uint8Array([42])
        );
        expect(await Promise.race([completion, delay(250, "pending")])).toBe(
          "finished"
        );
        expect(returned).toBeTrue();
        expect(onComplete).toHaveBeenCalledOnceWith();
      });

      it("returns the body iterator when a paused client disconnects", async function () {
        const url = `${server.getUrl()}/blocked`;
        async function verifyAbort() {
          const error = await Promise.race([completion, delay(250, "pending")]);
          expect(error).toBeInstanceOf(DubboError);
          const failure = DubboError.from(error);
          expect(failure.code)
            .withContext(`${failure.message}; cause ${String(failure.cause)}`)
            .toBe(Code.Aborted);
          expect(returned).toBeTrue();
          expect(pulls).toBe(1);
          expect(onComplete).toHaveBeenCalledOnceWith(Code.Canceled);
        }
        if (version === "2") {
          const session = http2.connect(url);
          try {
            const request = session.request({ ":path": "/blocked" });
            await once(request, "response");
            expect(pulls).toBe(1);
            request.close(http2.constants.NGHTTP2_CANCEL);
            await verifyAbort();
            const next = session.request({ ":path": "/" });
            expect(await readAllBytes(next, 1)).toEqual(new Uint8Array([42]));
          } finally {
            session.destroy();
          }
        } else {
          const request = http.get(url, { agent: false });
          const response: http.IncomingMessage = (
            await once(request, "response")
          )[0];
          expect(pulls).toBe(1);
          response.destroy();
          await verifyAbort();
        }
      });

      if (version === "1.1") {
        it("closes the HTTP/1.1 connection when the response misses its write deadline", async function () {
          const request = http.get(`${server.getUrl()}/timed`, { agent: false });
          const response: http.IncomingMessage = (
            await once(request, "response")
          )[0];
          try {
            const error = await Promise.race([
              completion,
              delay(2000, "pending"),
            ]);
            expect(error).toBeInstanceOf(DubboError);
            expect(DubboError.from(error).rawMessage).toBe(
              "response write deadline expired"
            );
            expect(returned).toBeTrue();
            expect(pulls).toBe(1);
            expect(onComplete).toHaveBeenCalledOnceWith(Code.DeadlineExceeded);
          } finally {
            response.destroy();
          }
        });
      }
    });
  }
});

describe("universalRequestFromNodeRequest()", function () {
  describe("with HTTP/2 stream closed with an RST code", function () {
    let serverRequest: UniversalServerRequest | undefined;
    const server = useNodeServer(() => {
      serverRequest = undefined;
      return http2.createServer(function (request, response) {
        serverRequest = universalRequestFromNodeRequest(request, undefined);
        response.stream.respond({ ":status": 200 });
      });
    });
    async function request(rstCode: number) {
      const session = http2.connect(server.getUrl());
      try {
        const stream = session.request({ ":method": "POST", ":path": "/" });
        // Wait until the server has received the request before sending RST.
        await once(stream, "response");
        stream.on("error", () => {
          // Some reset codes also raise ERR_HTTP2_STREAM_ERROR on the sender.
        });
        const signal = serverRequest!.signal;
        const aborted = signal.aborted ? Promise.resolve() : once(signal, "abort");
        await Promise.all([
          aborted,
          new Promise<void>((resolve) => stream.close(rstCode, resolve)),
        ]);
      } finally {
        session.destroy();
      }
    }
    it("should abort request signal with DubboError and Code.Canceled for NO_ERROR", async function () {
      await request(http2.constants.NGHTTP2_NO_ERROR);
      expect(serverRequest?.signal).toBeInstanceOf(AbortSignal);
      expect(serverRequest?.signal.aborted).toBeTrue();
      const reason = serverRequest && getAbortSignalReason(serverRequest.signal);
      expect(reason).toBeInstanceOf(Error);
      if (reason instanceof Error) {
        expect(reason.name).toBe("AbortError");
        expect(reason.message).toBe("This operation was aborted");
      }
    });
    it("should silently end request body stream for NO_ERROR", async function () {
      await request(http2.constants.NGHTTP2_NO_ERROR);
      expect(serverRequest).toBeDefined();
      if (serverRequest !== undefined) {
        assertByteStreamRequest(serverRequest);
        const it = serverRequest.body[Symbol.asyncIterator]();
        const r = await it.next();
        expect(r.done).toBeTrue();
      }
    });
    it("should abort request signal with DubboError and Code.Canceled for CANCEL", async function () {
      await request(http2.constants.NGHTTP2_CANCEL);
      expect(serverRequest?.signal).toBeInstanceOf(AbortSignal);
      expect(serverRequest?.signal.aborted).toBeTrue();
      const reason = serverRequest && getAbortSignalReason(serverRequest.signal);
      expect(reason).toBeInstanceOf(DubboError);
      const ce = DubboError.from(reason);
      expect(ce.message).toBe(
        "[canceled] http/2 stream closed with error code CANCEL (0x8)"
      );
    });
    it("should silently end request body stream for CANCEL", async function () {
      await request(http2.constants.NGHTTP2_CANCEL);
      expect(serverRequest).toBeDefined();
      if (serverRequest !== undefined) {
        assertByteStreamRequest(serverRequest);
        const it = serverRequest.body[Symbol.asyncIterator]();
        const r = await it.next();
        expect(r.done).toBeTrue();
      }
    });
    it("should abort request signal with DubboError and Code.ResourceExhausted for ENHANCE_YOUR_CALM", async function () {
      await request(http2.constants.NGHTTP2_ENHANCE_YOUR_CALM);
      expect(serverRequest?.signal).toBeInstanceOf(AbortSignal);
      expect(serverRequest?.signal.aborted).toBeTrue();
      const reason = serverRequest && getAbortSignalReason(serverRequest.signal);
      expect(reason).toBeInstanceOf(DubboError);
      const ce = DubboError.from(reason);
      expect(ce.message).toBe(
        "[resource_exhausted] http/2 stream closed with error code ENHANCE_YOUR_CALM (0xb)"
      );
    });
    it("should silently end request body stream for ENHANCE_YOUR_CALM", async function () {
      await request(http2.constants.NGHTTP2_ENHANCE_YOUR_CALM);
      expect(serverRequest).toBeDefined();
      if (serverRequest !== undefined) {
        assertByteStreamRequest(serverRequest);
        const it = serverRequest.body[Symbol.asyncIterator]();
        const r = await it.next();
        expect(r.done).toBeTrue();
      }
    });
    it("should abort request signal with DubboError and Code.Internal for FRAME_SIZE_ERROR", async function () {
      await request(http2.constants.NGHTTP2_FRAME_SIZE_ERROR);
      expect(serverRequest?.signal).toBeInstanceOf(AbortSignal);
      expect(serverRequest?.signal.aborted).toBeTrue();
      const reason = serverRequest && getAbortSignalReason(serverRequest.signal);
      expect(reason).toBeInstanceOf(DubboError);
      const ce = DubboError.from(reason);
      expect(ce.message).toBe(
        "[internal] http/2 stream closed with error code FRAME_SIZE_ERROR (0x6)"
      );
    });
    it("should silently end request body stream for FRAME_SIZE_ERROR", async function () {
      await request(http2.constants.NGHTTP2_FRAME_SIZE_ERROR);
      expect(serverRequest).toBeDefined();
      if (serverRequest !== undefined) {
        assertByteStreamRequest(serverRequest);
        const it = serverRequest.body[Symbol.asyncIterator]();
        const r = await it.next();
        expect(r.done).toBeTrue();
      }
    });
  });
  describe("with HTTP/1.1 ECONNRESET", function () {
    let serverRequest: UniversalServerRequest | undefined;
    let onRequest: () => void;
    const server = useNodeServer(() => {
      serverRequest = undefined;
      const s = http.createServer(
        {
          // We want to test behavior when a connection is dropped, and we do
          // not want to wait for the default check interval of 30 seconds,
          // because it would make our test suite idle for 30 seconds, so we
          // set it to a very low interval.
          //
          // Node 18 also enabled two timeouts by default: headersTimeout and
          // requestTimeout, which are 60s and 5 mins respectively.
          // https://github.com/nodejs/node/pull/41263
          //
          // However, this change seems to be buggy:
          // https://github.com/nodejs/node/issues/44228
          // https://github.com/b3nsn0w/koa-easy-ws/issues/36
          //
          // And coupled with our low check interval, it seems to be causing
          // intermittent timeouts in our test server. So, we are disabling
          // them by default.
          //
          connectionsCheckingInterval: 1,
          requestTimeout: 0,
        },
        function (request) {
          serverRequest = universalRequestFromNodeRequest(request, undefined);
          onRequest();
        }
      );
      // For some reason, the type definitions for ServerOptions do not include
      // headersTimeout:
      // https://github.com/DefinitelyTyped/DefinitelyTyped/blob/master/types/node/http.d.ts
      // So, it must be added to the server property after construction.
      s.headersTimeout = 0;
      return s;
    });
    async function request() {
      const received = new Promise<void>((resolve) => {
        onRequest = resolve;
      });
      const request = http.request(server.getUrl(), { method: "POST" });
      request.on("error", () => {
        // destroy() deliberately resets the client connection.
      });
      try {
        request.flushHeaders();
        await received;
      } finally {
        request.destroy();
      }
    }
    it("should abort request signal with DubboError and Code.Aborted", async function () {
      await request();
      const signal = serverRequest?.signal;
      if (!signal) throw new Error("server did not receive the request");
      if (!signal.aborted) await once(signal, "abort");
      const reason = getAbortSignalReason(signal);
      expect(reason).toBeInstanceOf(DubboError);
      expect(DubboError.from(reason).message).toBe("[aborted] aborted");
    });
    it("should error request body stream with ECONNRESET", async function () {
      await request();
      expect(serverRequest).toBeDefined();
      if (serverRequest !== undefined) {
        assertByteStreamRequest(serverRequest);
        const it = serverRequest.body[Symbol.asyncIterator]();
        try {
          await it.next();
          fail("expected error");
        } catch (e) {
          expect(e).toBeInstanceOf(Error);
          expect(e).not.toBeInstanceOf(DubboError);
          if (e instanceof Error) {
            expect(e.message).toBe("aborted");
            expect(getNodeErrorProps(e)).toEqual({
              code: "ECONNRESET",
            });
          }
        }
      }
    });
  });
  describe("with HTTP/1.1 request finishing without error", function () {
    let serverRequest: UniversalServerRequest | undefined;
    const server = useNodeServer(() => {
      const s = http.createServer(
        {
          // We want to test behavior when a connection is dropped, and we do
          // not want to wait for the default check interval of 30 seconds,
          // because it would make our test suite idle for 30 seconds, so we
          // set it to a very low interval.
          //
          // Node 18 also enabled two timeouts by default: headersTimeout and
          // requestTimeout, which are 60s and 5 mins respectively.
          // https://github.com/nodejs/node/pull/41263
          //
          // However, this change seems to be buggy:
          // https://github.com/nodejs/node/issues/44228
          // https://github.com/b3nsn0w/koa-easy-ws/issues/36
          //
          // And coupled with our low check interval, it seems to be causing
          // intermittent timeouts in our test server. So, we are disabling
          // them by default.
          //
          connectionsCheckingInterval: 1,
          requestTimeout: 0,
        },
        function (request, response) {
          serverRequest = universalRequestFromNodeRequest(request, undefined);
          response.writeHead(200);
          response.end();
        }
      );
      // For some reason, the type definitions for ServerOptions do not include
      // headersTimeout:
      // https://github.com/DefinitelyTyped/DefinitelyTyped/blob/master/types/node/http.d.ts
      // So, it must be added to the server property after construction.
      s.headersTimeout = 0;
      return s;
    });
    async function request() {
      return new Promise<void>((resolve) => {
        const request = http.request(server.getUrl(), {
          method: "POST",
          // close TCP connection after we're done so that the server shuts down cleanly
          agent: new http.Agent({ keepAlive: false }),
        });
        request.flushHeaders();
        request.end();
        request.on("response", (response) => {
          void readAllBytes(response, Number.MAX_SAFE_INTEGER).then(() =>
            resolve()
          );
        });
      });
    }
    it("should abort request signal with AbortError", async function () {
      await request();
      expect(serverRequest?.signal).toBeInstanceOf(AbortSignal);
      expect(serverRequest?.signal.aborted).toBeTrue();
      const reason = serverRequest && getAbortSignalReason(serverRequest.signal);
      expect(reason).toBeInstanceOf(Error);
      if (reason instanceof Error) {
        expect(reason.name).toBe("AbortError");
        expect(reason.message).toBe("This operation was aborted");
      }
    });
    it("should silently end request body stream", async function () {
      await request();
      expect(serverRequest).toBeDefined();
      if (serverRequest !== undefined) {
        assertByteStreamRequest(serverRequest);
        const it = serverRequest.body[Symbol.asyncIterator]();
        const r = await it.next();
        expect(r.done).toBeTrue();
      }
    });
  });
});
