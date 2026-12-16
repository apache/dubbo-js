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

import { rejectDnsLookup, useNodeServer } from "./use-node-server-helper.spec.js";
import * as http2 from "http2";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { Http2SessionManager } from "./http2-session-manager.js";
import { Code, DubboError } from "@apachedubbo/dubbo";
import { createDeadlineSignal } from "@apachedubbo/dubbo/protocol";

it("reports a timeout before peer HTTP/2 SETTINGS as a connection failure", async () => {
  const peer = createServer((socket) => socket.resume());
  await once(peer.listen(0, "127.0.0.1"), "listening");
  const address = peer.address();
  if (!address || typeof address === "string") {
    peer.close();
    throw new Error("test server has no TCP address");
  }
  const manager = new Http2SessionManager(`http://127.0.0.1:${address.port}`, {
    connectTimeoutMs: 50,
  });
  try {
    expect(await manager.connect()).toBe("error");
    expect(manager.error()).toEqual(jasmine.objectContaining({
      code: Code.Unavailable,
      cause: jasmine.objectContaining({ code: "ETIMEDOUT" }),
    }));
  } finally {
    manager.abort();
    await new Promise<void>((resolve) => peer.close(() => resolve()));
  }
});

it("cancels request admission before peer HTTP/2 SETTINGS without aborting the shared handshake", async () => {
  const peer = createServer((socket) => socket.resume());
  await once(peer.listen(0, "127.0.0.1"), "listening");
  const address = peer.address();
  if (!address || typeof address === "string") {
    peer.close();
    throw new Error("test server has no TCP address");
  }
  const manager = new Http2SessionManager(`http://127.0.0.1:${address.port}`, {
    connectTimeoutMs: 4_000,
  });
  try {
    const connected = once(peer, "connection");
    const controller = new AbortController();
    const request = manager.request("POST", "/canceled", {}, {}, controller.signal);
    const canceled = request.catch((error: unknown) => error);
    const shared = manager.connect();
    const deadline = createDeadlineSignal(60);
    const expired = manager.request("POST", "/expired", {}, {}, deadline.signal)
      .catch((error: unknown) => error);
    await connected;
    controller.abort();
    try {
      expect(await Promise.race([canceled, delay(500, "still waiting")]))
        .toEqual(jasmine.objectContaining({ name: "AbortError" }));
      expect(await Promise.race([expired, delay(500, "still waiting")]))
        .toEqual(jasmine.objectContaining({ code: Code.DeadlineExceeded }));
      expect(manager.state()).toBe("connecting");
    } finally {
      deadline.cleanup();
    }
    manager.abort();
    expect(await shared).toBe("error");
  } finally {
    manager.abort();
    await new Promise<void>((resolve) => peer.close(() => resolve()));
  }
});

describe("Http2SessionManager", function () {
  const serverSessions: http2.ServerHttp2Session[] = [];
  const serverReceivedPings: Buffer[] = [];
  let onStream:
    | ((
        stream: http2.ServerHttp2Stream,
        headers: http2.IncomingHttpHeaders
      ) => void)
    | undefined;
  const server = useNodeServer(() => {
    serverSessions.splice(0);
    serverReceivedPings.splice(0);
    onStream = undefined;
    return http2
      .createServer()
      .on("session", (s) => serverSessions.push(s))
      .on("session", (s) =>
        s.on("ping", (payload: Buffer) => serverReceivedPings.push(payload))
      )
      .on("stream", (stream, headers) => onStream?.(stream, headers))
      .on("request", () => {
        // without the listener, node cancels streams
      });
  });

  it("should initially be closed", function () {
    const sm = new Http2SessionManager(server.getUrl());
    expect(sm.state()).toBe("closed");
  });

  it("should be closed after calling abort()", function () {
    const sm = new Http2SessionManager(server.getUrl());
    sm.abort();
    expect(sm.state()).toBe("closed");
  });

  it("should be error after calling abort() with an error", function () {
    const sm = new Http2SessionManager(server.getUrl());
    sm.abort(new DubboError("foo"));
    expect(sm.state()).toBe("error");
    expect(String(sm.error())).toBe("DubboError: [unknown] foo");
  });

  describe("first request", function () {
    it("should preserve IPv6 brackets and explicit HTTP/2 authority", async function () {
      const { port } = new URL(server.getUrl());
      const sm = new Http2SessionManager(`http://[::1]:${port}`);
      const received: http2.IncomingHttpHeaders[] = [];
      onStream = (stream, headers) => {
        received.push(headers);
        stream.respond({ ":status": 204 });
        stream.end();
      };
      try {
        for (const headers of [
          {},
          { ":authority": "other.example" },
          { host: "host.example" },
        ]) {
          const request = await sm.request("POST", "/", headers, {});
          await new Promise<void>((resolve, reject) => {
            request.once("error", reject);
            request.once("end", resolve);
            request.resume();
            request.end();
          });
        }
        expect(
          received.map((headers) => headers[":authority"] ?? headers.host)
        ).toEqual([`[::1]:${port}`, "other.example", "host.example"]);
      } finally {
        sm.abort();
      }
    });
    it("should update state to 'connecting', 'open', and close cleanly after closing the stream", async function () {
      const sm = new Http2SessionManager(server.getUrl());
      const reqPromise = sm.request("POST", "/", {}, {});
      expect(sm.state()).toBe("connecting");
      const req = await reqPromise;
      expect(sm.state()).toBe("open");
      await new Promise<void>((resolve) =>
        req.close(http2.constants.NGHTTP2_NO_ERROR, resolve)
      );
      sm.abort();
      expect(sm.state()).toBe("closed");
    });
    it("should update state to 'idle', when closing the stream", async function () {
      const sm = new Http2SessionManager(server.getUrl());
      const req = await sm.request("POST", "/", {}, {});
      await new Promise<void>((resolve) =>
        req.close(http2.constants.NGHTTP2_NO_ERROR, resolve)
      );
      expect(sm.state()).toBe("idle");
      sm.abort();
      expect(sm.state()).toBe("closed");
    });
    it("should reject if manager is aborted while connecting", async function () {
      const sm = new Http2SessionManager(server.getUrl());
      const reqPromise = sm.request("POST", "/", {}, {});
      expect(sm.state()).toBe("connecting");
      sm.abort();
      await expectAsync(reqPromise).toBeRejectedWithError(
        /\[canceled] connection aborted/
      );
      expect(sm.state()).toBe("closed");
    });
    it("should error if manager aborts", async function () {
      const sm = new Http2SessionManager(server.getUrl());
      const req = await sm.request("POST", "/", {}, {});
      expect(sm.state()).toBe("open");
      let reqError: unknown;
      req.on("error", (err: unknown) => {
        reqError = err;
      });
      expect(req.destroyed).toBeFalse();
      sm.abort();
      // wait for next tick
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(req.destroyed).toBeTrue();
      expect(String(reqError)).toBe(
        "DubboError: [canceled] connection aborted"
      );
      expect(sm.state()).toBe("closed");
    });
  });

  describe("second request", function () {
    it("should re-use the existing connection", async function () {
      const sm = new Http2SessionManager(server.getUrl());
      const req1 = await sm.request("POST", "/", {}, {});
      const req2 = await sm.request("POST", "/", {}, {});
      expect(req1.session === req2.session)
        .withContext(
          "session for second request is re-using connection from first request"
        )
        .toBeTrue();

      // clean up
      await new Promise<void>((resolve) =>
        req1.close(http2.constants.NGHTTP2_NO_ERROR, resolve)
      );
      await new Promise<void>((resolve) =>
        req2.close(http2.constants.NGHTTP2_NO_ERROR, resolve)
      );
      sm.abort();
    });
    it("should verify idle connection", async function () {
      const sm = new Http2SessionManager(server.getUrl(), {
        pingIntervalMs: 10, // intentionally short to trigger verification in tests
      });

      // issue a request and close it, then wait for more than pingIntervalMs to trigger a verification
      const req1 = await sm.request("POST", "/", {}, {});
      const req1Session = req1.session;
      await new Promise<void>((resolve) =>
        req1.close(http2.constants.NGHTTP2_NO_ERROR, resolve)
      );
      expect(sm.state())
        .withContext("connection state after issuing a request and closing it")
        .toBe("idle");
      await new Promise<void>((resolve) => setTimeout(resolve, 30));

      // issue another request, which should verify the connection first with successful PING within timeout
      serverReceivedPings.splice(0);
      const req2Promise = sm.request("POST", "/", {}, {});
      expect(sm.state())
        .withContext("connection unused for more than verifyAgeMs")
        .toBe("verifying");
      const req2 = await req2Promise;
      expect(serverReceivedPings.length)
        .withContext("server received ping for verification")
        .toBeGreaterThan(0);
      expect(sm.state())
        .withContext("connection after verification")
        .toBe("open");
      expect(req1Session === req2.session)
        .withContext(
          "connection for second request is re-using connection from first request"
        )
        .toBeTrue();

      // clean up
      await new Promise<void>((resolve) =>
        req2.close(http2.constants.NGHTTP2_NO_ERROR, resolve)
      );
      sm.abort();
      expect(sm.state()).toBe("closed");
    });
    it("cancels a request while another caller waits for the same HTTP/2 PING", async () => {
      const sm = new Http2SessionManager(server.getUrl(), {
        pingIntervalMs: 10,
        pingTimeoutMs: 4000,
      });
      try {
        const initial = await sm.request("POST", "/initial", {}, {});
        const session = initial.session!;
        await new Promise<void>((resolve) => initial.close(0, resolve));
        type PingCallback = (err: Error | null, duration: number, payload: Buffer) => void;
        const callbacks: PingCallback[] = [];
        spyOn(session, "ping").and.callFake((payload: NodeJS.ArrayBufferView | PingCallback, callback?: PingCallback) => {
          const acknowledge = typeof payload === "function" ? payload : callback;
          if (acknowledge) callbacks.push(acknowledge);
          return true;
        });
        await delay(30);

        const abort = new AbortController();
        const canceled = sm.request("POST", "/cancel", {}, {}, abort.signal)
          .catch((error: unknown) => error);
        const continuing = sm.request("POST", "/continue", {}, {});
        void continuing.catch(() => undefined);
        expect(sm.state()).toBe("verifying");
        abort.abort();
        expect(await Promise.race([canceled, delay(500, "still waiting")]))
          .toEqual(jasmine.objectContaining({ name: "AbortError" }));
        expect(callbacks.length).toBe(1);
        const [acknowledge] = callbacks;
        acknowledge(null, 1, Buffer.alloc(8));
        const response = await continuing;
        response.on("error", () => undefined);
        expect(response.session === session).toBeTrue();
        await new Promise<void>((resolve) => response.close(0, resolve));
      } finally {
        sm.abort();
      }
    });
    it("should open a new connection if verification for the old one fails", async function () {
      const sm = new Http2SessionManager(server.getUrl(), {
        pingTimeoutMs: 60,
        pingIntervalMs: 10, // intentionally short to trigger verification in tests
      });

      // issue a request and close it, then wait for more than pingIntervalMs to trigger a verification
      const req1 = await sm.request("POST", "/", {}, {});
      const req1Session = req1.session;
      await new Promise<void>((resolve) =>
        req1.close(http2.constants.NGHTTP2_NO_ERROR, resolve)
      );
      expect(sm.state())
        .withContext("connection state after issuing a request and closing it")
        .toBe("idle");
      spyOn(req1Session!, "ping").and.returnValue(false);
      await new Promise<void>((resolve) => setTimeout(resolve, 30)); // intentionally longer than pingIntervalMs

      // issue another request, which should verify the connection first
      const req2Promise = sm.request("POST", "/", {}, {});
      expect(sm.state())
        .withContext("connection unused for more than verifyAgeMs")
        .toBe("verifying");
      const req2 = await req2Promise;
      expect(sm.state())
        .withContext("connection after verification")
        .toBe("open");
      expect(req1Session !== req2.session)
        .withContext(
          "connection for second request is using a new connection instead of the one from the first request"
        )
        .toBeTrue();

      // clean up
      await new Promise<void>((resolve) =>
        req2.close(http2.constants.NGHTTP2_NO_ERROR, resolve)
      );
      sm.abort();
      expect(sm.state()).toBe("closed");
    });
  });

  it("uses a new session after normal GOAWAY without interrupting an accepted stream", async function () {
    const sm = new Http2SessionManager(server.getUrl());
    const accepted = new Promise<void>((resolve) => {
      onStream = () => resolve();
    });
    try {
      const first = await sm.request("POST", "/", {}, {});
      first.on("error", () => undefined);
      await accepted;
      const original = first.session;
      if (!original) throw new Error("first stream lost its session");
      const received = new Promise<void>((resolve) =>
        original.once("goaway", () => resolve())
      );
      serverSessions[0].goaway(http2.constants.NGHTTP2_NO_ERROR, first.id);
      await received;
      expect(sm.state()).toBe("draining");
      const replacement = await sm.request("POST", "/", {}, {});
      replacement.on("error", () => undefined);
      expect(replacement.session === original).toBeFalse();
      expect(first.destroyed).toBeFalse();
      const retired = new Promise<void>((resolve) =>
        original.once("close", () => resolve())
      );
      first.close();
      await retired;
      expect(sm.state()).toBe("open");
    } finally {
      sm.abort();
    }
  });

  it("uses a new session when the current one closes during stream allocation", async function () {
    const sm = new Http2SessionManager(server.getUrl());
    const accepted = new Promise<void>((resolve) => {
      onStream = () => resolve();
    });
    try {
      const first = await sm.request("POST", "/", {}, {});
      first.on("error", () => undefined);
      await accepted;
      const original = first.session as http2.ClientHttp2Session | undefined;
      if (!original) throw new Error("first stream lost its session");
      const request = original.request.bind(original);
      spyOn(original, "request").and.callFake((headers, options) => {
        original.close();
        return request(headers, options);
      });

      const replacement = await sm.request("POST", "/", {}, {});
      replacement.on("error", () => undefined);
      expect(replacement.session === original).toBeFalse();
      expect(original.request).toHaveBeenCalledTimes(1);
      expect(first.destroyed).toBeFalse();
    } finally {
      sm.abort();
    }
  });

  describe("receiving a GOAWAY frame with error ENHANCE_YOUR_CALM and debug data too_many_pings", function () {
    it("should use double the original pingIntervalMs for a second connection", async function () {
      const sm = new Http2SessionManager(server.getUrl(), {
        pingIntervalMs: 20, // intentionally small for faster tests
      });

      // issue a request to open a connection
      let req1Error: unknown;
      const req1 = await sm.request("POST", "/", {}, {});
      req1.on("error", (err) => (req1Error = err as unknown));
      expect(sm.state())
        .withContext("connection state after issuing a request and closing it")
        .toBe("open");
      await new Promise<void>((resolve) => setTimeout(resolve, 10)); // wait for server to receive request

      // on the server, send a GOAWAY frame with code ENHANCE_YOUR_CALM and ASCII debug data "too_many_pings"
      expect(serverSessions.length).toBe(1);
      const tooManyPingsAscii = Buffer.from("too_many_pings", "ascii");
      serverSessions[0].goaway(
        http2.constants.NGHTTP2_ENHANCE_YOUR_CALM,
        undefined,
        tooManyPingsAscii
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 10));

      // expect client session and stream to close
      expect(String(req1Error))
        .withContext("node automatically destroys streams on GOAWAY")
        .toBe(
          "Error [ERR_HTTP2_SESSION_ERROR]: Session closed with error code 11"
        );
      expect(sm.state())
        .withContext("connection state after receiving GOAWAY")
        .toBe("error");
      expect(String(sm.error()))
        .withContext("connect error wrapped by us with additional information")
        .toBe(
          "DubboError: [resource_exhausted] http/2 connection closed with error code ENHANCE_YOUR_CALM (0xb), too_many_pings, doubled the interval"
        );

      // second connection should use double pingIntervalMs
      const req2 = await sm.request("POST", "/", {}, {});
      serverReceivedPings.splice(0);
      await new Promise<void>((resolve) => setTimeout(resolve, 20 + 10)); // original pingIntervalMs + leeway
      expect(serverReceivedPings.length)
        .withContext("pings sent within original pingIntervalMs + leeway")
        .toBe(0);

      // ideally, we should assert that a ping is sent within double pingIntervalMs,
      // but it makes the test very flaky

      // clean up
      await new Promise<void>((resolve) =>
        req2.close(http2.constants.NGHTTP2_NO_ERROR, resolve)
      );
      sm.abort();
    });
  });

  describe("ping frames", function () {
    describe("for open streams", function () {
      it("should be sent", async function () {
        const sm = new Http2SessionManager(server.getUrl(), {
          pingIntervalMs: 5, // intentionally short for faster tests
        });
        const req = await sm.request("POST", "/", {}, {});
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
        expect(serverReceivedPings.length).toBeGreaterThanOrEqual(2);
        await new Promise<void>((resolve) =>
          req.close(http2.constants.NGHTTP2_NO_ERROR, resolve)
        );
        sm.abort();
        expect(sm.state()).toBe("closed");
      });
      it("should not be sent while client is receiving data", async function () {
        const sm = new Http2SessionManager(server.getUrl(), {
          pingIntervalMs: 10, // intentionally short for faster tests
        });
        const req = await sm.request("POST", "/", {}, {});
        for (let i = 0; i < 30; i++) {
          await new Promise<void>((resolve) => setTimeout(resolve, 1));
          sm.notifyResponseByteRead(req);
        }
        expect(serverReceivedPings.length).toBe(0);

        // clean up
        await new Promise<void>((resolve) =>
          req.close(http2.constants.NGHTTP2_NO_ERROR, resolve)
        );
        sm.abort();
        expect(sm.state()).toBe("closed");
      });
      it("should destroy the connection if not answered in time", async function () {
        const sm = new Http2SessionManager(server.getUrl(), {
          pingIntervalMs: 5, // intentionally short for faster tests
          pingTimeoutMs: 0, // intentionally unsatisfiable
        });
        const req = await sm.request("POST", "/", {}, {});
        const reqErrors: unknown[] = [];
        req.on("error", (err) => reqErrors.push(err));
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
        expect(reqErrors.length).toBe(1);
        expect(String(reqErrors[0])).toBe(
          "DubboError: [unavailable] PING timed out"
        );
        expect(sm.state()).toBe("error");
        expect(String(sm.error())).toBe(
          "DubboError: [unavailable] PING timed out"
        );
      });
    });

    describe("for connections without open streams", function () {
      it("should not be sent by default", async function () {
        const sm = new Http2SessionManager(server.getUrl(), {
          pingIntervalMs: 5, // intentionally short for faster tests
        });
        const req = await sm.request("POST", "/", {}, {});
        await new Promise<void>((resolve) =>
          req.close(http2.constants.NGHTTP2_NO_ERROR, resolve)
        );
        expect(sm.state()).toBe("idle");
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
        expect(serverReceivedPings.length).toBe(0);
        sm.abort();
      });
      it("should be sent if pingIdleConnection is enabled", async function () {
        const sm = new Http2SessionManager(server.getUrl(), {
          pingIntervalMs: 1, // intentionally short for faster tests
          pingIdleConnection: true,
        });
        const req = await sm.request("POST", "/", {}, {});
        await new Promise<void>((resolve) =>
          req.close(http2.constants.NGHTTP2_NO_ERROR, resolve)
        );
        expect(sm.state()).toBe("idle");
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
        expect(serverReceivedPings.length).toBeGreaterThan(0);

        // cleanup
        sm.abort();
        expect(sm.state()).toBe("closed");
      });
      it("should destroy the connection if not answered in time", async function () {
        const sm = new Http2SessionManager(server.getUrl(), {
          pingIntervalMs: 5, // intentionally short for faster tests
          pingTimeoutMs: 0, // intentionally unsatisfiable
          pingIdleConnection: true,
        });
        const req = await sm.request("POST", "/", {}, {});
        await new Promise<void>((resolve) =>
          req.close(http2.constants.NGHTTP2_NO_ERROR, resolve)
        );
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
        expect(sm.state()).toBe("error");
        expect(String(sm.error())).toBe(
          "DubboError: [unavailable] PING timed out"
        );
      });
    });
  });

  describe("idle timeout", function () {
    it("should close the connection", async function () {
      const sm = new Http2SessionManager(
        server.getUrl(),
        {
          idleConnectionTimeoutMs: 1, // intentionally small for faster tests
        },
        {}
      );

      const req = await sm.request("POST", "/", {}, {});
      expect(sm.state()).toBe("open");
      await new Promise<void>((resolve) =>
        req.close(http2.constants.NGHTTP2_NO_ERROR, resolve)
      );
      expect(sm.state()).toBe("idle");
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      expect(sm.state()).toBe("closed");
    });
  });

  describe("request against unresolvable host", function () {
    it("should reject", async function () {
      const sm = new Http2SessionManager(
        "https://unresolvable-host.invalid",
        undefined,
        { lookup: rejectDnsLookup }
      );
      const reqPromise = sm.request("POST", "/", {}, {});
      expect(sm.state()).toBe("connecting");
      await expectAsync(reqPromise).toBeRejectedWithError(
        /getaddrinfo ENOTFOUND unresolvable-host\.invalid/
      );
      expect(sm.state()).toBe("error");
    });
    it("should reject if manager is aborted while connecting", async function () {
      const sm = new Http2SessionManager(
        "https://unresolvable-host.invalid",
        undefined,
        { lookup: rejectDnsLookup }
      );
      const reqPromise = sm.request("POST", "/", {}, {});
      expect(sm.state()).toBe("connecting");
      sm.abort();
      await expectAsync(reqPromise).toBeRejectedWithError(
        /\[canceled] connection aborted/
      );
      expect(sm.state()).toBe("closed");
    });
  });

  describe("connect", function () {
    it("should go from closed to idle", async function () {
      const sm = new Http2SessionManager(server.getUrl());
      expect(sm.state()).toBe("closed");
      await expectAsync(sm.connect()).toBeResolvedTo("idle");
      sm.abort();
    });
    it("should go from error to idle", async function () {
      const sm = new Http2SessionManager(server.getUrl());
      sm.abort(new DubboError("foo"));
      expect(sm.state()).toBe("error");
      await expectAsync(sm.connect()).toBeResolvedTo("idle");
      sm.abort();
    });
    it("should go from idle to idle", async function () {
      const sm = new Http2SessionManager(server.getUrl());
      await expectAsync(sm.connect()).toBeResolvedTo("idle");
      await expectAsync(sm.connect()).toBeResolvedTo("idle");
      sm.abort();
    });
    it("should go from open to open", async function () {
      const sm = new Http2SessionManager(server.getUrl());
      const req = await sm.request("POST", "/", {}, {});
      expect(sm.state()).toBe("open");
      await expectAsync(sm.connect()).toBeResolvedTo("open");

      // cleanup
      await new Promise<void>((resolve) =>
        req.close(http2.constants.NGHTTP2_NO_ERROR, resolve)
      );
      sm.abort();
    });
  });
});

describe("HTTP/2 stream admission", function () {
  let peer: http2.Http2Server;
  const server = useNodeServer(() => {
    peer = http2.createServer({ settings: { maxConcurrentStreams: 1 } });
    peer.on("stream", (stream) => {
      stream.on("error", () => undefined);
      // These peers use the stream API. Consume the POST before recycling the slot.
      stream.resume();
    });
    return peer;
  });

  function closeStream(stream: http2.ClientHttp2Stream): Promise<void> {
    return new Promise((resolve) =>
      stream.close(http2.constants.NGHTTP2_NO_ERROR, resolve)
    );
  }

  async function finishStream(
    client: http2.ClientHttp2Stream,
    server: http2.ServerHttp2Stream
  ) {
    const closed = once(client, "close");
    const uploaded = once(server, "end");
    client.resume();
    client.end();
    await uploaded;
    server.respond({ ":status": 204 });
    server.end();
    await closed;
  }

  it("bounds the queue, removes canceled requests, and admits the rest in order", async function () {
    const available = jasmine.createSpy("request available");
    const manager = new Http2SessionManager(
      server.getUrl(),
      { maxPendingRequests: 2 },
      undefined,
      available
    );
    const abort = new AbortController();
    try {
      const firstObserved = once(peer, "stream");
      const first = await manager.request("POST", "/first", {}, {});
      const [peerFirst] = await firstObserved;
      const canceled = manager.request("POST", "/cancel", {}, {}, abort.signal);
      const second = manager.request("POST", "/second", {}, {});
      await expectAsync(
        manager.request("POST", "/overflow", {}, {})
      ).toBeRejectedWithError(DubboError, /resource_exhausted/);
      expect(manager.hasRequestCapacity()).toBeFalse();
      expect(available).not.toHaveBeenCalled();

      abort.abort();
      await expectAsync(canceled).toBeRejected();
      expect(manager.hasRequestCapacity()).toBeTrue();
      expect(available).toHaveBeenCalledOnceWith();
      expect(first.closed).toBeFalse();
      const third = manager.request("POST", "/third", {}, {});
      const original = first.session;
      const secondObserved = once(peer, "stream");
      await finishStream(first, peerFirst);
      const secondStream = await second;
      expect(secondStream.session === original).toBeTrue();
      const [peerSecond, secondHeaders] = await secondObserved;
      expect(secondHeaders[":path"]).toBe("/second");

      const thirdObserved = once(peer, "stream");
      await finishStream(secondStream, peerSecond);
      const thirdStream = await third;
      expect(thirdStream.session === original).toBeTrue();
      const [peerThird, thirdHeaders] = await thirdObserved;
      expect(thirdHeaders[":path"]).toBe("/third");
      await finishStream(thirdStream, peerThird);
    } finally {
      manager.abort();
    }
  });

  it("preserves cancellation and zero queue capacity on immediate single-stream reuse", async function () {
    const manager = new Http2SessionManager(server.getUrl(), { maxPendingRequests: 0 });
    const controller = new AbortController();
    try {
      const observed = once(peer, "stream");
      const first = await manager.request("POST", "/first", {}, {});
      const original = first.session;
      const [remote] = await observed;
      const remoteSession = remote.session;
      const paths: string[] = [];
      peer.on("stream", (_stream, headers) => paths.push(String(headers[":path"])));
      const closed = once(first, "close");
      first.resume();
      first.end();
      remote.respond({ ":status": 204 });
      remote.end();
      await closed;
      // Abort after the peer observes our PING but before its ACK can
      // admit HEADERS. The canceled request must free its reservation.
      remoteSession.once("ping", () => controller.abort());
      await expectAsync(manager.request("POST", "/canceled", {}, {}, controller.signal))
        .toBeRejected();
      expect(controller.signal.aborted).toBeTrue();
      const next = once(peer, "stream");
      const second = await manager.request("POST", "/second", {}, {});
      expect(second.session === original).toBeTrue();
      const [peerSecond] = await next;
      await finishStream(second, peerSecond);
      expect(paths).toEqual(["/second"]);
    } finally {
      manager.abort();
    }
  });

  it("reuses an idle single-stream session without extra PINGs", async function () {
    const manager = new Http2SessionManager(server.getUrl());
    try {
      const observed = once(peer, "stream");
      const first = await manager.request("POST", "/first", {}, {});
      const original = first.session;
      const [remote] = await observed;
      const ping = jasmine.createSpy("idle PING");
      remote.session.on("ping", ping);
      await finishStream(first, remote);
      // Leave the newly freed slot idle through the next event-loop turn.
      await new Promise<void>((resolve) => setImmediate(resolve));
      const next = once(peer, "stream");
      const second = await manager.request("POST", "/second", {}, {});
      expect(second.session === original).toBeTrue();
      const [peerSecond] = await next;
      await finishStream(second, peerSecond);
      expect(ping).not.toHaveBeenCalled();
    } finally {
      manager.abort();
    }
  });

  it("admits a queued request after resetting the active stream", async function () {
    const manager = new Http2SessionManager(server.getUrl(), {
      maxPendingRequests: 1,
    });
    try {
      const firstObserved = once(peer, "stream");
      const first = await manager.request("POST", "/first", {}, {});
      const originalSession = first.session;
      await firstObserved;
      const observed = once(peer, "stream");
      const queued = manager.request("POST", "/queued", {}, {});
      await expectAsync(
        manager.request("POST", "/overflow", {}, {})
      ).toBeRejectedWithError(DubboError, /resource_exhausted/);
      const closed = once(first, "close");
      first.close(http2.constants.NGHTTP2_CANCEL);
      await closed;
      const replacement = await queued;
      expect(replacement.session === originalSession).toBeTrue();
      const [peerReplacement, headers] = await observed;
      expect(headers[":path"]).toBe("/queued");
      await finishStream(replacement, peerReplacement);
    } finally {
      manager.abort();
    }
  });

  it("reconnects when it cannot confirm a reset on a saturated session", async function () {
    const manager = new Http2SessionManager(
      server.getUrl(),
      { maxPendingRequests: 1 },
      { maxOutstandingPings: 0 }
    );
    try {
      const firstObserved = once(peer, "stream");
      const first = await manager.request("POST", "/first", {}, {});
      const originalSession = first.session;
      await firstObserved;
      const observed = once(peer, "stream");
      const queued = manager.request("POST", "/queued", {}, {});
      const closed = once(first, "close");
      first.close(http2.constants.NGHTTP2_CANCEL);
      await closed;
      const replacement = await queued;
      expect(replacement.session === originalSession).toBeFalse();
      const [peerReplacement] = await observed;
      await finishStream(replacement, peerReplacement);
    } finally {
      manager.abort();
    }
  });

  it("owns a peer GOAWAY error when the manager is aborted from a stream error", async function () {
    const manager = new Http2SessionManager(server.getUrl());
    try {
      const opened = once(peer, "session");
      const observed = once(peer, "stream");
      const stream = await manager.request("POST", "/aborted", {}, {});
      const [peerSession] = (await opened) as [http2.ServerHttp2Session];
      await observed;
      peerSession.on("error", () => undefined);
      const session = stream.session;
      if (!session) throw new Error("missing HTTP/2 session");
      // events.once() would install an error handler and mask the regression.
      const sessionClosed = new Promise<void>((resolve) =>
        session.once("close", resolve)
      );
      const streamError = new Promise<Error>((resolve) => {
        stream.once("error", (error) => {
          manager.abort();
          resolve(error);
        });
      });
      peerSession.goaway(http2.constants.NGHTTP2_INTERNAL_ERROR);
      expect(await streamError).toBeInstanceOf(Error);
      await sessionClosed;
      expect(manager.state()).toBe("closed");

      const nextObserved = once(peer, "stream");
      const next = await manager.request("POST", "/next", {}, {});
      next.on("error", () => undefined);
      const [nextPeer, headers] = await nextObserved;
      expect(next.session === session).toBeFalse();
      expect(headers[":path"]).toBe("/next");
      await finishStream(next, nextPeer);
    } finally {
      manager.abort();
    }
  });

  it("waits for capacity to reopen after peer SETTINGS set the limit to zero", async function () {
    const manager = new Http2SessionManager(server.getUrl());
    try {
      const firstObserved = once(peer, "stream");
      const first = await manager.request("POST", "/first", {}, {});
      const peerStream: http2.ServerHttp2Stream = (await firstObserved)[0];
      const peerSession = peerStream.session;
      if (!peerSession) throw new Error("missing peer session");
      const updateSettings = (settings: http2.Settings) =>
        new Promise<void>((resolve, reject) => {
          peerSession.settings(settings, (error) => {
            if (error) reject(error);
            else resolve();
          });
        });
      await updateSettings({ maxConcurrentStreams: 0 });
      expect(first.closed).toBeFalse();
      await closeStream(first);
      await updateSettings({ maxHeaderListSize: 4096 });
      const deadline = createDeadlineSignal(25);
      try {
        await expectAsync(
          manager.request("POST", "/deadline", {}, {}, deadline.signal)
        ).toBeRejectedWith(
          jasmine.objectContaining({ code: Code.DeadlineExceeded })
        );
      } finally {
        deadline.cleanup();
      }
      const secondObserved = once(peer, "stream");
      const second = manager.request("POST", "/second", {}, {});
      await updateSettings({ maxConcurrentStreams: 1 });
      const secondStream = await second;
      expect((await secondObserved)[1][":path"]).toBe("/second");
      await closeStream(secondStream);
    } finally {
      manager.abort();
    }
  });

  it("opens a queued request on a replacement session after normal GOAWAY", async function () {
    const manager = new Http2SessionManager(server.getUrl());
    try {
      const firstObserved = once(peer, "stream");
      const first = await manager.request("POST", "/first", {}, {});
      const clientSession = first.session;
      const peerStream: http2.ServerHttp2Stream = (await firstObserved)[0];
      const waiting = manager.request("POST", "/waiting", {}, {});
      const deadline = createDeadlineSignal(25);
      try {
        await expectAsync(
          manager.request("POST", "/cancel", {}, {}, deadline.signal)
        ).toBeRejected();
      } finally {
        deadline.cleanup();
      }
      peerStream.session?.goaway(http2.constants.NGHTTP2_NO_ERROR, peerStream.id);
      const replacement = await waiting;
      expect(replacement.session === clientSession).toBeFalse();
      expect(first.closed).toBeFalse();
      await Promise.all([closeStream(first), closeStream(replacement)]);
    } finally {
      manager.abort();
    }
  });

  it("rejects queued requests without reconnecting when the manager is aborted", async function () {
    const manager = new Http2SessionManager(server.getUrl(), {
      maxPendingRequests: 1,
    });
    let sessions = 0;
    peer.on("session", () => sessions++);
    try {
      const first = await manager.request("POST", "/first", {}, {});
      first.on("error", () => undefined);
      const waiting = manager.request("POST", "/waiting", {}, {});
      await expectAsync(
        manager.request("POST", "/overflow", {}, {})
      ).toBeRejectedWithError(DubboError, /resource_exhausted/);
      manager.abort();
      await expectAsync(waiting).toBeRejectedWithError(DubboError, /canceled/);
      expect(manager.state()).toBe("closed");
      expect(sessions).toBe(1);
    } finally {
      manager.abort();
    }
  });
});
