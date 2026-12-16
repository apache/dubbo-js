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
import * as https from "https";
import type * as net from "net";
import { Code, DubboError } from "@apachedubbo/dubbo";
import {
  nodeHeaderToWebHeader,
  webHeaderToNodeHeaders,
} from "./node-universal-header.js";
import {
  dubboErrorFromH2ResetCode,
  dubboErrorFromNodeReason,
  getNodeErrorProps,
  H2Code,
  Http2RequestUnprocessedError,
  Http2ResponseStartedError,
  Http2SessionClosedError,
  unwrapNodeErrorChain,
} from "./node-error.js";
import type {
  ClientRequestDispatch,
  UniversalClientFn,
  UniversalClientRequest,
  UniversalClientResponse,
  RequestTimeoutHeader,
} from "@apachedubbo/dubbo/protocol";
import { abortSignalError, checkCallSignal, prepareRequestTimeout } from "@apachedubbo/dubbo/protocol";
import { Http2SessionManager } from "./http2-session-manager.js";

/**
 * Options for creating an UniversalClientFn using the Node.js `http`, `https`,
 * or `http2` module.
 */
type NodeHttpClientOptions =
  | {
      /**
       * Use the Node.js `http` or `https` module.
       */
      httpVersion: "1.1";

      /**
       * Options passed to the request() call of the Node.js built-in
       * http or https module.
       */
      nodeOptions?:
        | Omit<http.RequestOptions, "signal">
        | Omit<https.RequestOptions, "signal">;
    }
  | {
      /**
       * Use the Node.js `http2` module.
       */
      httpVersion: "2";

      /**
       * A function that must return a session manager for the given authority.
       * The session manager may be taken from a pool.
       * By default, a new Http2SessionManager is created for every request.
       */
      sessionProvider?: (authority: string) => NodeHttp2ClientSessionManager;
    };

/**
 * Create a universal client function, a minimal abstraction of an HTTP client,
 * using the Node.js `http`, `https`, or `http2` module.
 *
 * @private Internal code, does not follow semantic versioning.
 */
export function createNodeHttpClient(options: NodeHttpClientOptions) {
  return scopedHttpClient(options);
}

type RequestScope = Set<(reason: unknown) => void>;

/** Track until the response body finishes, including queued and streaming calls. */
export function scopedHttpClient(options: NodeHttpClientOptions, scope?: RequestScope) {
  if (options.httpVersion == "1.1") {
    return createNodeHttp1Client(options.nodeOptions, scope);
  }
  const sessionProvider =
    options.sessionProvider ??
    ((authority: string) => new Http2SessionManager(authority));
  return createNodeHttp2Client(sessionProvider, scope);
}

/**
 * Manager for a HTTP/2 session.
 */
export interface NodeHttp2ClientSessionManager {
  /**
   * The host this session manager connect to.
   */
  authority: string;

  /**
   * Issue a request. The signal can prevent opening a stream for a canceled call.
   */
  request(
    method: string,
    path: string,
    headers: http2.OutgoingHttpHeaders,
    options: Omit<http2.ClientSessionRequestOptions, "signal">,
    signal?: AbortSignal,
    timeoutHeader?: RequestTimeoutHeader,
    dispatch?: ClientRequestDispatch
  ): Promise<http2.ClientHttp2Stream>;

  /**
   * Notify the manager of a successful read from a http2.ClientHttp2Stream.
   */
  notifyResponseByteRead(stream: http2.ClientHttp2Stream): void;
}

/**
 * Create an HTTP client using the Node.js `http` or `https` package.
 *
 * The HTTP client is a simple function conforming to the type UniversalClientFn.
 * It takes an UniversalClientRequest as an argument, and returns a promise for
 * an UniversalClientResponse.
 */
function createNodeHttp1Client(
  httpOptions:
    | Omit<http.RequestOptions, "signal">
    | Omit<https.RequestOptions, "signal">
    | undefined,
  scope?: RequestScope
): UniversalClientFn {
  return async function request(
    req: UniversalClientRequest
  ): Promise<UniversalClientResponse> {
    const sentinel = createSentinel(req.signal, scope);
    const timeoutHeader = req.timeoutHeader;
    const timeout = timeoutHeader && prepareRequestTimeout(
      timeoutHeader, req.signal, req.header.get(timeoutHeader)
    );
    return new Promise<UniversalClientResponse>((resolve, reject) => {
      sentinel.catch((e) => {
        reject(e);
      });

      h1Request(
        sentinel,
        req.url,
        {
          ...httpOptions,
          headers: webHeaderToNodeHeaders(req.header),
          method: req.method,
        },
        (request) => {
          void sinkRequest(req, request, sentinel);
          request.on("response", (response) => {
            response.on("error", sentinel.reject);
            sentinel.catch((reason) =>
              response.destroy(dubboErrorFromNodeReason(reason))
            );
            const trailer = new Headers();
            resolve({
              status: response.statusCode ?? 0,
              header: nodeHeaderToWebHeader(response.headers),
              body: h1ResponseIterable(sentinel, response, trailer),
              trailer,
            });
          });
        },
        timeoutHeader && timeout
          ? (request) => request.setHeader(timeoutHeader, timeout())
          : undefined,
        req.dispatch
      );
    });
  };
}

/**
 * Create an HTTP client using the Node.js `http2` package.
 *
 * The HTTP client is a simple function conforming to the type UniversalClientFn.
 * It takes an UniversalClientRequest as an argument, and returns a promise for
 * an UniversalClientResponse.
 */
function createNodeHttp2Client(
  sessionProvider: (authority: string) => NodeHttp2ClientSessionManager,
  scope?: RequestScope
): UniversalClientFn {
  return function request(
    req: UniversalClientRequest
  ): Promise<UniversalClientResponse> {
    const sentinel = createSentinel(req.signal, scope);
    const sessionManager = sessionProvider(req.url);
    return new Promise<UniversalClientResponse>((resolve, reject) => {
      sentinel.catch((e) => {
        reject(e);
      });
      h2Request(
        sentinel,
        sessionManager,
        req.url,
        req.method,
        webHeaderToNodeHeaders(req.header),
        req.signal,
        req.timeoutHeader,
        req.dispatch,
        (stream, closed) => {
          void sinkRequest(req, stream, sentinel);
          stream.on("response", (headers) => {
            const response: UniversalClientResponse = {
              status: headers[":status"] ?? 0,
              header: nodeHeaderToWebHeader(headers),
              body: h2ResponseIterable(sentinel, stream, closed, sessionManager),
              trailer: h2ResponseTrailer(stream),
              onBodyError(listener) {
                void sentinel.catch((error: DubboError) => {
                  if (!req.signal?.aborted) listener(error);
                });
              },
            };
            resolve(response);
          });
        }
      );
    });
  };
}

function h1Request(
  sentinel: Sentinel,
  url: string,
  options:
    | Omit<http.RequestOptions, "signal">
    | Omit<https.RequestOptions, "signal">,
  onRequest: (request: http.ClientRequest) => void,
  prepareHeaders?: (request: http.ClientRequest) => void,
  dispatch?: ClientRequestDispatch
): void {
  if (sentinel.isRejected()) return;
  let request: http.ClientRequest;
  if (new URL(url).protocol.startsWith("https")) {
    request = https.request(url, options);
  } else {
    request = http.request(url, options);
  }
  sentinel.catch((reason) =>
    request.destroy(dubboErrorFromNodeReason(reason))
  );
  request.on("error", sentinel.reject);
  request.on("socket", function onRequestSocket(socket: net.Socket) {
    function onSocketConnect() {
      if (sentinel.isRejected()) return;
      try {
        prepareHeaders?.(request);
        dispatch?.beforeDispatch();
        // Send headers before reading the body. Waiting for the socket keeps
        // a call canceled during socket assignment from queuing a write.
        request.flushHeaders();
        dispatch?.onDispatch();
      } catch (error) {
        sentinel.reject(error);
        return;
      }
      onRequest(request);
    }

    // If readyState is open, then socket is already open due to keepAlive, so
    // the 'connect' event will never fire so call onRequest explicitly
    if (
      prepareHeaders && "encrypted" in socket && socket.encrypted &&
      (socket.connecting || ("secureConnecting" in socket && socket.secureConnecting))
    ) {
      socket.once("secureConnect", onSocketConnect);
    } else if (socket.readyState === "open") {
      onSocketConnect();
    } else {
      socket.once("connect", onSocketConnect);
    }
  });
}

function h1ResponseIterable(
  sentinel: Sentinel,
  response: http.IncomingMessage,
  trailer: Headers
): AsyncIterable<Uint8Array> {
  const inner: AsyncIterator<Uint8Array> = response[Symbol.asyncIterator]();
  return {
    [Symbol.asyncIterator]() {
      return {
        async next(): Promise<IteratorResult<Uint8Array>> {
          if (sentinel.isResolved()) return { done: true, value: undefined };
          const r = await sentinel.waitForRead(inner.next());
          if (r.done === true) {
            nodeHeaderToWebHeader(response.trailers).forEach((value, key) => {
              trailer.set(key, value);
            });
            sentinel.resolve();
            await sentinel;
          }
          return r;
        },
        throw(e?: unknown): Promise<IteratorResult<Uint8Array>> {
          sentinel.reject(e);
          throw e;
        },
      };
    },
  };
}

const http2Sessions = new WeakMap<
  http2.Http2Session,
  { lastStreamId: number; requests: Set<Sentinel["reject"]> }
>();

function h2Request(
  sentinel: Sentinel,
  sm: NodeHttp2ClientSessionManager,
  url: string,
  method: string,
  headers: http2.OutgoingHttpHeaders,
  signal: AbortSignal | undefined,
  timeoutHeader: RequestTimeoutHeader | undefined,
  dispatch: ClientRequestDispatch | undefined,
  onStream: (stream: http2.ClientHttp2Stream, closed: Promise<void>) => void
): void {
  if (sentinel.isRejected()) return;
  const requestUrl = new URL(url, sm.authority);
  if (requestUrl.origin !== sm.authority) {
    const message = `cannot make a request to ${requestUrl.origin}: the http2 session is connected to ${sm.authority}`;
    sentinel.reject(new DubboError(message, Code.Internal));
    return;
  }
  const path = requestUrl.pathname + requestUrl.search;
  sm.request(method, path, headers, {}, signal, timeoutHeader, dispatch).then(
    (stream) => {
      const session = stream.session;
      let receivedResponse = false;
      let state = session && http2Sessions.get(session);
      if (session) {
        if (state === undefined) {
          const requests = new Set<Sentinel["reject"]>();
          const sessionState = { lastStreamId: Infinity, requests };
          http2Sessions.set(session, sessionState);
          session.on("goaway", (_, lastStreamId) => {
            sessionState.lastStreamId = Math.min(
              sessionState.lastStreamId, lastStreamId
            );
          });
          session.on("error", (reason) => {
            const failure = h2ConnectionFailure(reason);
            for (const reject of requests) reject(failure);
          });
          state = sessionState;
        }
        const { requests } = state;
        requests.add(sentinel.reject);
        stream.once("close", () => requests.delete(sentinel.reject));
      }

      sentinel.mapError = (reason) => {
        const error = dubboErrorFromNodeReason(reason);
        if (signal?.aborted) return error;
        if (receivedResponse) return new Http2ResponseStartedError(error);
        if (stream.rstCode === H2Code.REFUSED_STREAM) {
          const reset = dubboErrorFromH2ResetCode(H2Code.REFUSED_STREAM);
          return new Http2RequestUnprocessedError(
            reset?.rawMessage ?? error.rawMessage,
            error
          );
        }
        if (state && stream.id !== undefined && stream.id > state.lastStreamId) {
          return new Http2RequestUnprocessedError(
            "http/2 peer sent GOAWAY before processing the request",
            error
          );
        }
        return error;
      };

      sentinel
        .catch((reason) => {
          if (stream.closed) {
            return;
          }
          // Node.js http2 streams that are aborted via an AbortSignal close with
          // an RST_STREAM with code INTERNAL_ERROR.
          // To comply with the mapping between gRPC and HTTP/2 codes, we need to
          // close with code CANCEL.
          // See https://github.com/grpc/grpc/blob/master/doc/PROTOCOL-HTTP2.md#errors
          // See https://www.rfc-editor.org/rfc/rfc7540#section-7
          const canceled =
            reason instanceof DubboError &&
            (reason.code === Code.Canceled ||
              reason.code === Code.DeadlineExceeded);
          const rstCode = canceled ? H2Code.CANCEL : H2Code.INTERNAL_ERROR;
          return new Promise<void>((resolve) => stream.close(rstCode, resolve));
        })
        .catch(() => {
          // We intentionally swallow sentinel rejection - errors must
          // propagate through the request or response iterables.
        });

      stream.once("response", () => {
        receivedResponse = true;
      });
      stream.on("error", function h2StreamError(e: unknown) {
        if (
          stream.writableEnded &&
          unwrapNodeErrorChain(e)
            .map(getNodeErrorProps)
            .some((p) => p.code == "ERR_STREAM_WRITE_AFTER_END")
        ) {
          return;
        }
        if (getNodeErrorProps(e).code === "ERR_HTTP2_STREAM_ERROR") {
          // Node emits this error before close. Preserve the peer's reset status.
          const reset = dubboErrorFromH2ResetCode(stream.rstCode);
          if (reset) {
            reset.cause = e;
            sentinel.reject(reset);
            return;
          }
        }
        sentinel.reject(h2ConnectionFailure(e));
      });

      stream.on("close", function h2StreamClose() {
        // Node can tear down pending streams with CANCEL or NO_ERROR when the session goes away.
        if (
          (session?.destroyed ||
            (session?.closed && session.socket?.destroyed)) &&
          (stream.rstCode === H2Code.CANCEL ||
            (stream.rstCode === 0 && !stream.readableEnded))
        ) {
          const reason: Error = new Http2SessionClosedError();
          sentinel.reject(reason);
          return;
        }
        const err = dubboErrorFromH2ResetCode(stream.rstCode);
        if (err) {
          sentinel.reject(err);
        } else if (
          stream.rstCode === http2.constants.NGHTTP2_NO_ERROR &&
          !receivedResponse
        ) {
          sentinel.reject(
            new DubboError(
              "http/2 stream closed with NO_ERROR before response headers",
              Code.Internal
            )
          );
        }
      });
      if (!sentinel.isRejected()) {
        const closed = new Promise<void>((resolve) => stream.once("close", resolve));
        onStream(stream, closed);
      }
    },
    (reason) => {
      sentinel.reject(reason);
    }
  );
}

function h2ConnectionFailure(reason: unknown): unknown {
  // Node can emit the TCP error on the stream before closing the session.
  const { code } = getNodeErrorProps(reason);
  return code === "ECONNRESET" || code === "ETIMEDOUT" || code === "EPIPE"
    ? new Http2SessionClosedError(reason)
    : reason;
}

function h2ResponseTrailer(response: http2.ClientHttp2Stream): Headers {
  const trailer = new Headers();
  response.on(
    "trailers",
    (args: http2.IncomingHttpHeaders & http2.IncomingHttpStatusHeader) => {
      nodeHeaderToWebHeader(args).forEach((value, key) => {
        trailer.set(key, value);
      });
    }
  );
  return trailer;
}

function h2ResponseIterable(
  sentinel: Sentinel,
  response: http2.ClientHttp2Stream,
  closed: Promise<void>,
  sm?: NodeHttp2ClientSessionManager
): AsyncIterable<Uint8Array> {
  const inner: AsyncIterator<Uint8Array> = response[Symbol.asyncIterator]();
  return {
    [Symbol.asyncIterator]() {
      return {
        async next(): Promise<IteratorResult<Uint8Array>> {
          if (sentinel.isResolved()) return { done: true, value: undefined };
          const r = await sentinel.waitForRead(inner.next());
          if (r.done === true) {
            // Once the upload finishes, wait for native stream credit before
            // reporting EOF to a caller that may immediately issue another RPC.
            if (response.writableFinished) await sentinel.waitForRead(closed);
            sentinel.resolve();
            await sentinel;
          }
          sm?.notifyResponseByteRead(response);
          return r;
        },
        throw(e?: unknown): Promise<IteratorResult<Uint8Array>> {
          sentinel.reject(e);
          throw e;
        },
      };
    },
  };
}

function sinkRequest(
  request: UniversalClientRequest,
  nodeRequest: http.ClientRequest | http2.ClientHttp2Stream,
  sentinel: Sentinel
) {
  if (sentinel.isRejected() || sentinel.isResolved()) return;
  if (request.body === undefined) {
    nodeRequest.end();
    return;
  }
  let it: AsyncIterator<Uint8Array>;
  try {
    if (request.signal) checkCallSignal(request.signal);
    it = request.body[Symbol.asyncIterator]();
  } catch (reason) {
    sentinel.reject(reason);
    return;
  }
  let finished = false;

  function stop(reason: unknown) {
    if (finished) return;
    finished = true;
    void closeBody(reason).catch(() => undefined);
  }

  async function closeBody(reason: unknown) {
    if (it.throw !== undefined) {
      await it.throw(reason);
    } else {
      await it.return?.();
    }
  }

  void sentinel
    .then(() => {
      if (finished) return;
      stop(new DubboError("response ended before the request body", Code.Canceled));
      if (!nodeRequest.writableEnded && !nodeRequest.destroyed) {
        nodeRequest.end();
      }
    }, stop)
    .catch(sentinel.reject);

  void writeNext();
  async function writeNext() {
    if (finished || sentinel.isRejected() || sentinel.isResolved()) return;
    try {
      if (request.signal) checkCallSignal(request.signal);
      const result = await it.next();
      if (finished || sentinel.isRejected() || sentinel.isResolved()) return;
      if (request.signal) checkCallSignal(request.signal);
      if (result.done === true) {
        finished = true;
        nodeRequest.end();
        return;
      }
      nodeRequest.write(result.value, "binary", (error) => {
        if (!error) {
          void writeNext();
          return;
        }
        if (
          nodeRequest.writableEnded &&
          unwrapNodeErrorChain(error)
            .map(getNodeErrorProps)
            .some((p) => p.code === "ERR_STREAM_WRITE_AFTER_END")
        ) {
          // The peer may still have a valid response buffered on the read side.
          stop(new DubboError("stream closed", Code.Aborted));
          return;
        }
        sentinel.reject(error);
      });
    } catch (reason) {
      sentinel.reject(reason);
    }
  }
}

type Sentinel = Promise<void> & {
  /**
   * Resolve the sentinel.
   */
  resolve(): void;

  isResolved(): boolean;

  /**
   * Reject the sentinel. All errors are converted to DubboError via
   * DubboError.from().
   */
  reject: (reason: DubboError | unknown) => void;

  mapError?: (reason: unknown) => DubboError;

  isRejected(): boolean;

  /**
   * Wait for the native stream read or reject when the call fails.
   */
  waitForRead<T>(read: Promise<T>): Promise<T>;
};

function createSentinel(signal?: AbortSignal, active?: RequestScope): Sentinel {
  let res: (() => void) | undefined;
  let rej: ((reason: DubboError | unknown) => void) | undefined;
  let resolved = false;
  let failure: DubboError | undefined;
  const pendingReads = new Set<(reason: DubboError) => void>();
  const p = new Promise<void>((resolve, reject) => {
    res = resolve;
    rej = reject;
  });
  const c: Pick<
    Sentinel,
    "resolve" | "isResolved" | "reject" | "isRejected" | "waitForRead"
  > = {
    resolve(): void {
      if (!resolved && !failure) {
        active?.delete(c.reject);
        resolved = true;
        res?.();
      }
    },
    isResolved() {
      return resolved;
    },
    reject(reason): void {
      if (!resolved && !failure) {
        active?.delete(c.reject);
        failure = s.mapError?.(reason) ?? dubboErrorFromNodeReason(reason);
        rej?.(failure);
        for (const reject of pendingReads) reject(failure);
        pendingReads.clear();
      }
    },
    isRejected() {
      return failure !== undefined;
    },
    waitForRead(read) {
      if (failure) {
        void read.catch(() => undefined);
        return Promise.reject(failure);
      }
      if (resolved) return read;
      return new Promise((resolve, reject) => {
        // Keep only pending reads. Racing each read against the lifetime
        // promise retains one reaction per chunk until the response ends.
        pendingReads.add(reject);
        void read.then(
          (value) => {
            pendingReads.delete(reject);
            resolve(value);
          },
          (reason) => {
            pendingReads.delete(reject);
            reject(reason);
          }
        );
      });
    },
  };
  const s: Sentinel = Object.assign(p, c);
  // The sentinel already spans admission, headers and response consumption.
  // Reuse it without creating a second AbortController on every HTTP call.
  active?.add(c.reject);

  function onSignalAbort(this: AbortSignal) {
    c.reject(abortSignalError(this));
  }

  if (signal) {
    if (signal.aborted) {
      c.reject(abortSignalError(signal));
    } else {
      signal.addEventListener("abort", onSignalAbort);
    }
    p.finally(() => signal.removeEventListener("abort", onSignalAbort)).catch(
      () => {
        // We intentionally swallow sentinel rejection - errors must
        // propagate through the request or response iterables.
      }
    );
  }
  return s;
}
