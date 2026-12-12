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
import { Code, DubboError } from "@apachedubbo/dubbo";
import { getAbortSignalReason, prepareRequestTimeout } from "@apachedubbo/dubbo/protocol";
import type { ClientRequestDispatch, RequestTimeoutHeader } from "@apachedubbo/dubbo/protocol";
import {
  dubboErrorFromNodeReason,
  getNodeErrorProps,
  Http2StreamLimitError,
} from "./node-error.js";
import { waitForConnection } from "./wait-for-connection.js";

const deferSingleStreamReuse = process.versions.node.startsWith("26.");

export interface Http2SessionOptions {
  /** Time to establish the connection and receive the peer's first SETTINGS. */
  connectTimeoutMs?: number;
  /**
   * Maximum requests waiting for the peer's HTTP/2 stream limit to allow a new
   * stream. Defaults to 1024. Use 0 to reject immediately when the peer is full.
   */
  maxPendingRequests?: number;
  onGoAway?: (errorCode: number, lastStreamId: number) => void;

  /**
   * The interval to send PING frames to keep a connection alive. The interval
   * is reset whenever a stream receives data. If a PING frame is not responded
   * to within pingTimeoutMs, the connection and all open streams close.
   *
   * By default, no PING frames are sent. If a value is provided, PING frames
   * are sent only for connections that have open streams, unless
   * pingIdleConnections is enabled.
   *
   * Sensible values can be between 10 seconds and 2 hours, depending on your
   * infrastructure.
   *
   * This option is equivalent to GRPC_ARG_KEEPALIVE_TIME_MS in gRPC Core.
   */
  pingIntervalMs?: number;

  /**
   * Enable PING frames for connections that are have no open streams.
   * This option is only effective if a value for pingIntervalMs is provided.
   *
   * Note that it may not be necessary to enable this option. If a request is
   * made on a connection that has not been used for longer than pingIntervalMs,
   * a PING frame is sent to verify that the connection is still alive, and a
   * new connection is opened transparently if necessary.
   *
   * Defaults to false.
   *
   * This option is equivalent to GRPC_ARG_KEEPALIVE_PERMIT_WITHOUT_CALLS in
   * gRPC Core.
   */
  pingIdleConnection?: boolean;

  /**
   * Timeout for PING frames. If a PING is not answered within this time, the
   * connection is considered dead.
   *
   * Defaults to 15 seconds. This option is only used if a value for
   * pingIntervalMs is provided.
   *
   * This option is equivalent to GRPC_ARG_KEEPALIVE_TIME_MS in gRPC Core.
   */
  pingTimeoutMs?: number;

  /**
   * Automatically close a connection if the time since the last request stream
   * exceeds this value.
   *
   * Defaults to 15 minutes.
   *
   * This option is equivalent to GRPC_ARG_CLIENT_IDLE_TIMEOUT_MS of gRPC core.
   */
  idleConnectionTimeoutMs?: number;
}

/**
 * Manage a single HTTP/2 connection and keep it alive with PING frames.
 *
 * The logic is based on "Basic Keepalive" described in
 * https://github.com/grpc/proposal/blob/0ba0c1905050525f9b0aee46f3f23c8e1e515489/A8-client-side-keepalive.md#basic-keepalive
 * as well as the client channel arguments described in
 * https://github.com/grpc/grpc/blob/8e137e524a1b1da7bbf4603662876d5719563b57/doc/keepalive.md
 *
 */
export class Http2SessionManager {
  /**
   * The host this session manager connect to.
   */
  authority: string;

  /**
   * The current state of the connection:
   *
   * - "closed"
   *   The connection is closed, or no connection has been opened yet.
   * - connecting
   *   Currently establishing a connection.
   *
   * - "open"
   *   A connection is open and has open streams. PING frames are sent every
   *   pingIntervalMs, unless a stream received data.
   *   If a PING frame is not responded to within pingTimeoutMs, the connection
   *   and all open streams close.
   *
   * - "idle"
   *   A connection is open, but it does not have any open streams.
   *   If pingIdleConnection is enabled, PING frames are used to keep the
   *   connection alive, similar to an "open" connection.
   *   If a connection is idle for longer than idleConnectionTimeoutMs, it closes.
   *   If a request is made on an idle connection that has not been used for
   *   longer than pingIntervalMs, the connection is verified.
   *
   * - "verifying"
   *   Verifying a connection after a long period of inactivity before issuing a
   *   request. A PING frame is sent, and if it times out within pingTimeoutMs, a
   *   new connection is opened.
   *
   * - "draining"
   *   The peer sent GOAWAY. Existing streams can continue, and the next
   *   request opens a replacement connection.
   *
   * - "error"
   *   The connection is closed because of a transient error. A connection
   *   may have failed to reach the host, or the connection may have died,
   *   or it may have been aborted.
   */
  state():
    | "closed"
    | "connecting"
    | "open"
    | "idle"
    | "verifying"
    | "draining"
    | "error" {
    if (this.s.t == "ready") {
      if (this.s.conn.destroyed) return "error";
      return this.s.streamCount() > 0 ? "open" : "idle";
    }
    if (this.s.t === "closed" && this.draining.size > 0) return "draining";
    return this.s.t;
  }

  /**
   * Returns the error object if the connection is in the "error" state,
   * `undefined` otherwise.
   */
  error(): unknown {
    if (this.s.t == "error") {
      return this.s.reason;
    }
    return undefined;
  }

  /** Whether another request can join the queue, open a stream, or reconnect. */
  hasRequestCapacity(): boolean {
    const state = this.s;
    const session = state.t === "verifying" ? state.previous : state;
    return session.t !== "ready" || session.conn.closed ||
      session.conn.destroyed || session.hasRequestCapacity();
  }

  /** Can a managed caller open a stream without queuing behind another call? */
  hasImmediateCapacity(activeCalls: number): boolean {
    const state = this.s;
    const session = state.t === "verifying" ? state.previous : state;
    return session.t === "ready" && session.hasImmediateCapacity(activeCalls);
  }

  private s:
    | StateClosed
    | StateError
    | StateConnecting
    | StateVerifying
    | StateReady = closed();
  private readonly draining = new Set<StateReady>();
  private cancellation: { reason?: Error } = {};

  private readonly http2SessionOptions:
    | http2.ClientSessionOptions
    | http2.SecureClientSessionOptions
    | undefined;

  private readonly options: Required<Http2SessionOptions>;

  public constructor(
    authority: URL | string,
    pingOptions?: Http2SessionOptions,
    http2SessionOptions?:
      | http2.ClientSessionOptions
      | http2.SecureClientSessionOptions,
    private readonly onRequestAvailable?: () => void
  ) {
    this.authority = new URL(authority).origin;
    this.http2SessionOptions = http2SessionOptions;
    this.options = {
      connectTimeoutMs: pingOptions?.connectTimeoutMs ?? 10_000,
      maxPendingRequests: pingOptions?.maxPendingRequests ?? 1024,
      onGoAway: pingOptions?.onGoAway ?? (() => undefined),
      pingIntervalMs: pingOptions?.pingIntervalMs ?? Number.POSITIVE_INFINITY,
      pingTimeoutMs: pingOptions?.pingTimeoutMs ?? 1000 * 15,
      pingIdleConnection: pingOptions?.pingIdleConnection ?? false,
      idleConnectionTimeoutMs:
        pingOptions?.idleConnectionTimeoutMs ?? 1000 * 60 * 15,
    };
    if (
      !Number.isSafeInteger(this.options.maxPendingRequests) ||
      this.options.maxPendingRequests < 0
    ) {
      throw new RangeError(
        "maxPendingRequests must be a non-negative safe integer"
      );
    }
  }

  /**
   * Open a connection if none exists, verify an existing connection if
   * necessary.
   */
  async connect(): Promise<"open" | "idle" | "error"> {
    try {
      const ready = await this.gotoReady();
      return ready.streamCount() > 0 ? "open" : "idle";
    } catch (e) {
      return "error";
    }
  }

  /**
   * Issue a request.
   *
   * This method automatically opens a connection if none exists, and verifies
   * an existing connection if necessary. It calls http2.ClientHttp2Session.request(),
   * and keeps track of all open http2.ClientHttp2Stream.
   *
   * The signal prevents stream creation for a canceled call. The caller is
   * responsible for closing streams that were already created.
   *
   * Clients must call notifyResponseByteRead() whenever they successfully read
   * data from the http2.ClientHttp2Stream.
   */
  async request(
    method: string,
    path: string,
    headers: http2.OutgoingHttpHeaders,
    options: Omit<http2.ClientSessionRequestOptions, "signal">,
    signal?: AbortSignal,
    timeoutHeader?: RequestTimeoutHeader,
    dispatch?: ClientRequestDispatch
  ): Promise<http2.ClientHttp2Stream> {
    const cancellation = this.cancellation;
    const requestHeaders: http2.OutgoingHttpHeaders = {
      ...headers,
      ":method": method,
      ":path": path,
    };
    const sessionOptions = this.http2SessionOptions;
    const originalTimeout = timeoutHeader && requestHeaders[timeoutHeader];
    const timeout = timeoutHeader && prepareRequestTimeout(
      timeoutHeader,
      signal,
      typeof originalTimeout === "string" ? originalTimeout : null
    );
    if (
      this.authority.includes("[") &&
      requestHeaders[":authority"] === undefined &&
      requestHeaders.host === undefined &&
      !(
        sessionOptions &&
        "servername" in sessionOptions &&
        sessionOptions.servername
      )
    ) {
      // Node removes the IPv6 brackets when constructing its default :authority.
      const url = new URL(this.authority);
      const port = url.port || (url.protocol === "https:" ? "443" : "80");
      requestHeaders[":authority"] = `${url.hostname}:${port}`;
    }
    let replacedSession = false;
    for (;;) {
      if (cancellation !== this.cancellation) throw this.cancellation.reason;
      const ready = await this.gotoReady(signal);
      if (cancellation !== this.cancellation) throw this.cancellation.reason;
      if (signal?.aborted) throw getAbortSignalReason(signal);
      const slot = ready.takeStreamSlot(signal);
      const release = typeof slot === "function" ? slot : await slot;
      if (release === undefined) continue;
      let stream: http2.ClientHttp2Stream | undefined;
      let openError: unknown;
      try {
        // Reserve the slot first so FIFO ordering and zero-queue semantics
        // remain intact. Recheck cancellation and GOAWAY after yielding.
        const barrier = ready.reuseBarrier;
        if (barrier) await (signal ? waitForConnection(barrier, signal) : barrier);
        if (cancellation !== this.cancellation) throw this.cancellation.reason;
        if (signal?.aborted) throw getAbortSignalReason(signal);
        if (!ready.canStartStream()) continue;
        if (timeoutHeader && timeout) requestHeaders[timeoutHeader] = timeout();
        dispatch?.beforeDispatch();
        try {
          stream = ready.conn.request(requestHeaders, options);
        } catch (reason) {
          const { code } = getNodeErrorProps(reason);
          if (
            code !== "ERR_HTTP2_GOAWAY_SESSION" &&
            code !== "ERR_HTTP2_INVALID_SESSION"
          ) {
            throw reason;
          }
          openError = reason;
        }
        if (stream) {
          if (!stream.pending || (!ready.conn.closed && !ready.conn.destroyed)) {
            ready.registerRequest(stream);
            dispatch?.onDispatch();
            return stream;
          }
          // Newer Node releases report these session errors on an unassigned stream.
          stream.once("error", () => undefined);
          stream.destroy();
        }
        // No stream was assigned on the wire, so switching sessions is safe.
        this.retire(ready);
      } finally {
        release();
      }
      if (replacedSession) {
        throw new DubboError(
          "HTTP/2 session closed while opening a stream",
          Code.Unavailable,
          undefined,
          undefined,
          openError
        );
      }
      replacedSession = true;
    }
  }

  /**
   * Notify the manager of a successful read from a http2.ClientHttp2Stream.
   *
   * Clients must call this function whenever they successfully read data from
   * a http2.ClientHttp2Stream obtained from request(). This informs the
   * keep-alive logic that the connection is alive, and prevents it from sending
   * unnecessary PING frames.
   */
  notifyResponseByteRead(stream: http2.ClientHttp2Stream): void {
    if (this.s.t == "ready") {
      this.s.responseByteRead(stream);
    }
  }

  /**
   * If there is an open connection, close it. This also closes any open streams.
   */
  abort(reason?: Error): void {
    const err = reason ?? new DubboError("connection aborted", Code.Canceled);
    this.cancellation = { reason: err };
    this.s.abort?.(err);
    this.setState(closedOrError(err));
    for (const ready of this.draining) {
      ready.abort?.(err);
      ready.onExitState?.();
    }
    this.draining.clear();
  }

  private async gotoReady(signal?: AbortSignal) {
    if (signal?.aborted) throw getAbortSignalReason(signal);
    const cancellation = this.cancellation;
    if (this.s.t === "error") {
      this.setState(
        connect(
          this.authority,
          this.http2SessionOptions,
          this.options.connectTimeoutMs
        )
      );
    }
    for (;;) {
      if (cancellation !== this.cancellation) throw this.cancellation.reason;
      if (signal?.aborted) throw getAbortSignalReason(signal);
      const state = this.s;
      switch (state.t) {
        case "closed":
          this.setState(
            connect(
              this.authority,
              this.http2SessionOptions,
              this.options.connectTimeoutMs
            )
          );
          break;
        case "error":
          throw state.reason;
        case "connecting":
        case "verifying": {
          const operation = state.t === "connecting" ? state.conn : state.verified;
          await (signal ? waitForConnection(operation, signal) : operation);
          break;
        }
        case "ready":
          if (state.conn.destroyed) {
            this.setState(closed());
          } else if (state.conn.closed) {
            this.retire(state);
          } else if (state.requiresVerify()) {
            this.setState(verify(state));
          } else {
            return state;
          }
          break;
      }
    }
  }

  private retire(state: StateReady): void {
    const current = this.s;
    if (
      current !== state &&
      (current.t !== "verifying" || current.previous !== state)
    )
      return;
    state.stopAdmission();
    this.draining.add(state);
    state.onClose = () => this.draining.delete(state);
    state.onError = state.onClose;
    state.onDrain = undefined;
    this.setState(closed());
    state.conn.close();
    this.onRequestAvailable?.();
  }

  private setState(
    this: Http2SessionManager,
    state:
      | StateClosed
      | StateError
      | StateConnecting
      | StateVerifying
      | StateReady
  ): void {
    const previous = this.s;
    const lastReady =
      previous.t === "verifying"
        ? previous.previous
        : previous.t === "ready"
        ? previous
        : undefined;
    if (!lastReady) {
      previous.onExitState?.();
    } else if (
      (state.t !== "verifying" || state.previous !== lastReady) &&
      state !== lastReady &&
      !this.draining.has(lastReady)
    ) {
      lastReady.onExitState?.();
    }
    this.s = state;
    switch (state.t) {
      case "connecting":
        state.conn.then(
          (value) => {
            if (this.s === state)
              this.setState(ready(value, this.options, this.onRequestAvailable));
          },
          (reason) => {
            if (this.s === state) this.setState(closedOrError(reason));
          }
        );
        break;
      case "verifying":
        void state.verified.then((alive) => {
          if (this.s !== state) return;
          if (alive) {
            this.setState(state.previous);
            return;
          }
          state.previous.abort?.();
          try {
            this.setState(
              connect(
                this.authority,
                this.http2SessionOptions,
                this.options.connectTimeoutMs
              )
            );
          } catch (reason) {
            this.setState(closedOrError(reason));
          }
        });
        break;
      case "ready":
        state.onClose = () => {
          if (this.s !== state) return;
          this.setState(closed());
          this.onRequestAvailable?.();
        };
        state.onError = (err) => {
          if (this.s !== state) return;
          this.setState(closedOrError(err));
          this.onRequestAvailable?.();
        };
        state.onDrain = () => this.retire(state);
        break;
      case "closed":
        break;
      case "error":
        break;
    }
  }
}

interface StateCommon {
  /**
   * A unique string that serves as a discriminator for each state type.
   */
  readonly t: string;
  /**
   * Abort this state, cancelling any work, and terminating any connection.
   */
  abort?: (reason?: Error) => void;
  /**
   * Called when the manager is leaving this state.
   */
  onExitState?: () => void;
}

/**
 * The connection is closed, or no connection has been opened yet.
 */
interface StateClosed extends StateCommon {
  readonly t: "closed";
}

function closed(): StateClosed {
  return {
    t: "closed",
  };
}

/**
 * The connection is closed because of a transient error.
 * A connection may have failed to reach the host, or the connection may have
 * died, or it may have been aborted.
 */
interface StateError extends StateCommon {
  readonly t: "error";
  /**
   * The error.
   */
  readonly reason: unknown;
}

function error(reason: unknown): StateError {
  return {
    t: "error",
    reason,
  };
}

function closedOrError(reason: unknown) {
  const isCancel =
    reason instanceof DubboError &&
    DubboError.from(reason).code == Code.Canceled;
  return isCancel ? closed() : error(reason);
}

/**
 * The manager is currently establishing a connection.
 */
interface StateConnecting extends StateCommon {
  readonly t: "connecting";

  /**
   * A promise for the new connection that resolves if the connection was
   * established, but rejects if the connection failed or the state was aborted.
   */
  readonly conn: Promise<http2.ClientHttp2Session>;
}

function connect(
  authority: string,
  http2SessionOptions:
    | http2.ClientSessionOptions
    | http2.SecureClientSessionOptions
    | undefined,
  timeoutMs: number
): StateConnecting {
  let resolve: ((value: http2.ClientHttp2Session) => void) | undefined;
  let reject: ((reason: unknown) => void) | undefined;
  const conn = new Promise<http2.ClientHttp2Session>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const newConn = http2.connect(authority, http2SessionOptions);
  const deadline = setTimeout(() => {
    const reason = Object.assign(
      new Error(`HTTP/2 handshake with ${authority} timed out`),
      {
        code: "ETIMEDOUT",
      }
    );
    onError(new DubboError(reason.message, Code.Unavailable, undefined, undefined, reason));
    newConn.destroy();
  }, timeoutMs).unref();
  newConn.once("remoteSettings", onConnect);
  newConn.once("error", onError);
  newConn.once("close", onClose);

  function onConnect() {
    resolve?.(newConn);
    cleanup();
  }

  function onError(err: unknown) {
    reject?.(dubboErrorFromNodeReason(err));
    cleanup();
  }

  function onClose() {
    onError(
      new DubboError(
        "connection closed before HTTP/2 SETTINGS",
        Code.Unavailable
      )
    );
  }

  function cleanup() {
    clearTimeout(deadline);
    newConn.off("remoteSettings", onConnect);
    newConn.off("error", onError);
    newConn.off("close", onClose);
  }

  return {
    t: "connecting",
    conn,
    abort(reason) {
      if (!newConn.destroyed) {
        newConn.destroy(undefined, http2.constants.NGHTTP2_CANCEL);
      }
      // Reject immediately even if Node has not emitted close yet.
      reject?.(reason);
    },
    onExitState() {
      cleanup();
    },
  } satisfies StateConnecting;
}

interface StateVerifying extends StateCommon {
  readonly t: "verifying";

  /**
   * The existing connection (StateReady) if it has been successfully verified
   * with a PING frame. A new connection otherwise.
   */
  readonly verified: Promise<boolean>;
  readonly previous: StateReady;
}

function verify(stateReady: StateReady): StateVerifying {
  return {
    t: "verifying",
    verified: stateReady.ping(),
    previous: stateReady,
    abort(reason) {
      stateReady.abort?.(reason);
    },
  };
}

interface StateReady extends StateCommon {
  readonly t: "ready";

  /**
   * The open connection that is ready to use, but might require verification.
   */
  readonly conn: http2.ClientHttp2Session;

  /**
   * Returns the number of open streams.
   */
  streamCount(): number;
  reuseBarrier?: Promise<void>;
  takeStreamSlot(
    signal?: AbortSignal
  ): StreamSlot | Promise<StreamSlot | undefined> | undefined;
  canStartStream(): boolean;
  hasImmediateCapacity(activeCalls: number): boolean;
  hasRequestCapacity(): boolean;
  stopAdmission(): void;

  /**
   * Returns true if the connection should be verified before use, because it
   * has not received a PING response or response bytes for longer than
   * pingIntervalMs.
   */
  requiresVerify(): boolean;

  /**
   * Register a stream, so that we can keep track of open streams, and keep the
   * connection alive with PING frames while streams are open.
   */
  registerRequest(stream: http2.ClientHttp2Stream): void;

  /**
   * Notify the keep-alive logic about received response bytes. A received byte
   * is proof that the connection is alive, resets the interval for PING frames.
   */
  responseByteRead(stream: http2.ClientHttp2Stream): void;

  /**
   * Send a PING frame, resolve to true if it is responded to in time, resolve
   * to false otherwise (and closes the connection).
   */
  ping(): Promise<boolean>;

  /**
   * Called when the connection closes without error.
   */
  onClose: (() => void) | undefined;

  /**
   * Called when the connection closes with an error.
   */
  onError: ((err: Error) => void) | undefined;
  onDrain: (() => void) | undefined;
}

type StreamSlot = () => void;

function ready(
  conn: http2.ClientHttp2Session,
  options: Required<Http2SessionOptions>,
  onRequestAvailable?: () => void
): StateReady {
  // the last time we were sure that the connection is alive, via a PING
  // response, or via received response bytes
  let lastAliveAt = Date.now();
  // how many streams are currently open on this session
  let streamCount = 0;
  let reservedSlots = 0;
  let accepting = true;
  let maxConcurrentStreams = conn.remoteSettings.maxConcurrentStreams ?? Infinity;
  const pending = new Set<(release?: StreamSlot) => void>();
  let resetSlots = 0;
  let confirmingResets = false;
  // timer for the keep-alive interval
  let pingIntervalId: ReturnType<typeof setTimeout> | undefined;
  // timer for waiting for a PING response
  let pingTimeoutId: ReturnType<typeof setTimeout> | undefined;
  // keep track of GOAWAY with ENHANCE_YOUR_CALM and with debug data too_many_pings
  let receivedGoAwayEnhanceYourCalmTooManyPings = false;
  // timer for closing connections without open streams, must be initialized
  let idleTimeoutId: ReturnType<typeof setTimeout> | undefined;
  resetIdleTimeout();

  const state: StateReady = {
    t: "ready",
    conn,
    streamCount() {
      return streamCount;
    },
    takeStreamSlot(signal) {
      if (!isAccepting()) return;
      if (pending.size === 0 && hasStreamSlot()) {
        reservedSlots++;
        return releaseStreamSlot;
      }
      if (pending.size >= options.maxPendingRequests) {
        throw new Http2StreamLimitError();
      }
      stopIdleTimeout();
      return new Promise<StreamSlot | undefined>((resolve, reject) => {
        function cleanupWaiter() {
          pending.delete(finish);
          signal?.removeEventListener("abort", onAbort);
        }
        function finish(release?: StreamSlot) {
          cleanupWaiter();
          resolve(release);
        }
        function onAbort() {
          const wasFull = !hasRequestCapacity();
          cleanupWaiter();
          reject(signal && getAbortSignalReason(signal));
          capacityChanged(wasFull);
          if (idle()) resetIdleTimeout();
        }
        pending.add(finish);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    canStartStream() {
      return isAccepting() && streamCount < maxConcurrentStreams;
    },
    hasImmediateCapacity(activeCalls) {
      // Include calls admitted by the pool that have not taken their stream slot yet.
      return pending.size === 0 && activeCalls < maxConcurrentStreams && hasStreamSlot();
    },
    hasRequestCapacity,
    stopAdmission,
    requiresVerify(): boolean {
      const elapsedMs = Date.now() - lastAliveAt;
      return elapsedMs > options.pingIntervalMs;
    },
    onClose: undefined,
    onError: undefined,
    onDrain: undefined,
    registerRequest(stream: http2.ClientHttp2Stream): void {
      streamCount++;
      if (streamCount == 1) {
        resetPingInterval(); // reset to ping with the appropriate interval for "open"
        stopIdleTimeout();
      }
      stream.once("response", () => {
        lastAliveAt = Date.now();
        resetPingInterval();
      });
      // Recycle the peer's stream slot after native close. The readable and
      // writable sides can finish before the HTTP/2 session releases it.
      stream.once("close", () => {
        if (
          stream.rstCode === http2.constants.NGHTTP2_CANCEL &&
          streamCount + reservedSlots >= maxConcurrentStreams &&
          isAccepting()
        ) {
          // When the peer is at its stream limit, let it process RST_STREAM
          // before sending replacement HEADERS for the released slot.
          resetSlots++;
          if (!confirmingResets) {
            confirmingResets = true;
            setImmediate(confirmResetSlots);
          }
        } else {
          // With a one-stream peer and an early response, Node 26 can emit
          // close before native stream accounting settles. If another call
          // immediately needs this slot, confirm peer progress before sending
          // HEADERS. An idle connection does not need an extra PING.
          if (deferSingleStreamReuse && maxConcurrentStreams === 1 &&
              stream.rstCode === http2.constants.NGHTTP2_NO_ERROR && isAccepting()) {
            state.reuseBarrier = new Promise<void>((resolve) => {
              const finish = () => {
                state.reuseBarrier = undefined;
                resolve();
              };
              setImmediate(() => {
                if (reservedSlots > 0) confirmPeerProgress(finish);
                else finish();
              });
            });
          }
          releaseClosedSlots(1);
        }
      });
    },
    responseByteRead(stream: http2.ClientHttp2Stream) {
      if (stream.session !== conn) {
        return;
      }
      if (conn.closed || conn.destroyed) {
        return;
      }
      if (streamCount <= 0) {
        return;
      }
      lastAliveAt = Date.now();
      resetPingInterval();
    },
    ping() {
      return new Promise<boolean>((resolve) => {
        const finish = (success: boolean) => {
          conn.off("close", failed);
          conn.off("error", failed);
          conn.off("goaway", failed);
          resolve(success);
        };
        const failed = () => finish(false);
        conn.once("close", failed);
        conn.once("error", failed);
        conn.once("goaway", failed);
        commonPing(() => finish(true), failed);
      });
    },
    abort(reason) {
      if (!conn.destroyed) {
        conn.destroy(reason, http2.constants.NGHTTP2_CANCEL);
      }
    },
    onExitState() {
      cleanup();
      this.onError = undefined;
      this.onClose = undefined;
      this.onDrain = undefined;
    },
  };

  function isAccepting(): boolean {
    return accepting && !conn.closed && !conn.destroyed;
  }

  function releaseClosedSlots(count: number): void {
    const wasFull = !hasRequestCapacity();
    streamCount -= count;
    capacityChanged(wasFull);
    if (streamCount === 0) {
      resetPingInterval();
      resetIdleTimeout();
    }
  }

  function confirmResetSlots(): void {
    const count = resetSlots;
    resetSlots = 0;
    confirmPeerProgress(() => {
      releaseClosedSlots(count);
      confirmingResets = resetSlots > 0;
      if (confirmingResets) setImmediate(confirmResetSlots);
    });
  }

  function confirmPeerProgress(done: () => void): void {
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    if (!isAccepting()) return finish(false);
    timeout = safeSetTimeout(() => finish(false), options.pingTimeoutMs);
    try {
      conn.ping((error) => finish(error === null));
    } catch {
      finish(false);
    }

    function finish(confirmed: boolean): void {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (!confirmed && isAccepting()) state.onDrain?.();
      done();
    }
  }

  function hasStreamSlot(): boolean {
    return isAccepting() && streamCount + reservedSlots < maxConcurrentStreams;
  }

  function hasRequestCapacity(): boolean {
    return isAccepting() && (pending.size < options.maxPendingRequests ||
      (pending.size === 0 && hasStreamSlot()));
  }

  function admitPending() {
    if (pending.size === 0) return;
    for (const finish of pending) {
      if (!hasStreamSlot()) break;
      reservedSlots++;
      finish(releaseStreamSlot);
    }
  }

  function releaseStreamSlot() {
    const wasFull = !hasRequestCapacity();
    reservedSlots--;
    capacityChanged(wasFull);
    if (idle()) resetIdleTimeout();
  }

  function stopAdmission() {
    accepting = false;
    for (const finish of pending) finish();
  }

  function updateStreamLimit(settings: http2.Settings) {
    const wasFull = !hasRequestCapacity();
    maxConcurrentStreams = settings.maxConcurrentStreams ?? maxConcurrentStreams;
    capacityChanged(wasFull);
  }

  function capacityChanged(wasFull: boolean) {
    admitPending();
    if (wasFull && hasRequestCapacity()) onRequestAvailable?.();
  }

  function idle() {
    return streamCount === 0 && reservedSlots === 0 && pending.size === 0;
  }

  // start or restart the ping interval
  function resetPingInterval() {
    stopPingInterval();
    if (
      !conn.closed &&
      !conn.destroyed &&
      (streamCount > 0 || options.pingIdleConnection)
    ) {
      pingIntervalId = safeSetTimeout(onPingInterval, options.pingIntervalMs);
    }
  }

  function stopPingInterval() {
    clearTimeout(pingIntervalId);
    clearTimeout(pingTimeoutId);
  }

  function onPingInterval() {
    commonPing(resetPingInterval);
  }

  function commonPing(onSuccess: () => void, onFailure?: () => void) {
    clearTimeout(pingTimeoutId);
    pingTimeoutId = safeSetTimeout(() => {
      conn.destroy(
        new DubboError("PING timed out", Code.Unavailable),
        http2.constants.NGHTTP2_CANCEL
      );
    }, options.pingTimeoutMs);
    conn.ping((err, duration) => {
      clearTimeout(pingTimeoutId);
      if (err !== null) {
        // We will receive an ERR_HTTP2_PING_CANCEL here if we destroy the
        // connection with a pending ping.
        // We might also see other errors, but they should be picked up by the
        // "error" event listener.
        onFailure?.();
        return;
      }
      if (duration > options.pingTimeoutMs) {
        // setTimeout is not precise, and HTTP/2 pings take less than 1ms in
        // tests.
        conn.destroy(
          new DubboError("PING timed out", Code.Unavailable),
          http2.constants.NGHTTP2_CANCEL
        );
        return;
      }
      lastAliveAt = Date.now();
      onSuccess();
    });
  }

  function stopIdleTimeout() {
    clearTimeout(idleTimeoutId);
  }

  function resetIdleTimeout() {
    stopIdleTimeout();
    if (!idle() || !accepting || conn.closed || conn.destroyed) return;
    idleTimeoutId = safeSetTimeout(
      onIdleTimeout,
      options.idleConnectionTimeoutMs
    );
  }

  function onIdleTimeout() {
    conn.close();
    onClose(); // trigger a state change right away so we are not open to races
  }

  function onGoaway(
    errorCode: number,
    lastStreamID: number,
    opaqueData?: Buffer
  ) {
    try {
      options.onGoAway(errorCode, lastStreamID);
    } catch {
      // Observers cannot change how a GOAWAY frame is processed.
    }
    if (errorCode === http2.constants.NGHTTP2_NO_ERROR) {
      stopPingInterval();
      stopIdleTimeout();
      state.onDrain?.();
      return;
    }
    const tooManyPingsAscii = Buffer.from("too_many_pings", "ascii");
    if (
      errorCode === http2.constants.NGHTTP2_ENHANCE_YOUR_CALM &&
      opaqueData?.equals(tooManyPingsAscii)
    ) {
      // double pingIntervalMs, following the last paragraph of https://github.com/grpc/proposal/blob/0ba0c1905050525f9b0aee46f3f23c8e1e515489/A8-client-side-keepalive.md#basic-keepalive
      options.pingIntervalMs = options.pingIntervalMs * 2;
      receivedGoAwayEnhanceYourCalmTooManyPings = true;
    }
  }

  function onClose() {
    cleanup();
    conn.off("error", onError);
    state.onClose?.();
  }

  function onError(err: Error) {
    const report = state.onError;
    if (!report) return;
    cleanup();
    if (receivedGoAwayEnhanceYourCalmTooManyPings) {
      // We cannot prevent node from destroying session and streams with its own
      // error that does not carry debug data, but at least we can wrap the error
      // we surface on the manager.
      const ce = new DubboError(
        `http/2 connection closed with error code ENHANCE_YOUR_CALM (0x${http2.constants.NGHTTP2_ENHANCE_YOUR_CALM.toString(
          16
        )}), too_many_pings, doubled the interval`,
        Code.ResourceExhausted
      );
      report(ce);
    } else {
      report(dubboErrorFromNodeReason(err));
    }
  }

  function cleanup() {
    stopAdmission();
    stopPingInterval();
    stopIdleTimeout();
    conn.off("goaway", onGoaway);
    conn.off("remoteSettings", updateStreamLimit);
  }

  // Node can emit a session error after the stream error has caused a state exit.
  conn.on("error", onError);
  conn.once("close", onClose);
  conn.on("goaway", onGoaway);
  conn.on("remoteSettings", updateStreamLimit);

  return state;
}

/**
 * setTimeout(), but simply ignores values larger than the maximum supported
 * value (signed 32-bit integer) instead of calling the callback right away.
 */
function safeSetTimeout(
  callback: () => void,
  ms: number
): ReturnType<typeof setTimeout> | undefined {
  if (ms > 0x7fffffff) {
    return;
  }
  return setTimeout(callback, ms);
}
