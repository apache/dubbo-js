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

import type {
  UniversalClientFn,
  UniversalClientRequest,
  UniversalClientResponse,
  UniversalHandlerFn,
  UniversalServerRequest,
  UniversalServerResponse,
} from "./universal.js";
import { Code } from "../code.js";
import { DubboError } from "../dubbo-error.js";
import { requestHeadersWithTimeout } from "./request-timeout.js";

/**
 * Create a universal client function, a minimal abstraction of an HTTP client,
 * using the given fetch() implementation.
 */
export function createFetchClient(fetchFn: typeof fetch): UniversalClientFn {
  return async function fetchClient(
    request: UniversalClientRequest
  ): Promise<UniversalClientResponse> {
    const res: Response = await fetchFn(universalClientRequestToFetch(request));
    return universalClientResponseFromFetch(res);
  };
}

/**
 * FetchHandlerFn is a minimal abstraction of an HTTP handler with the fetch API
 * Request and Response types.
 */
type FetchHandlerFn = (req: Request) => Promise<Response>;

interface FetchHandlerOptions {
  httpVersion?: string;
}

/**
 * Convert a universal handler function to a fetch handler.
 */
export function createFetchHandler(
  uHandler: UniversalHandlerFn,
  options?: FetchHandlerOptions
): FetchHandlerFn {
  async function handleFetch(req: Request) {
    const uReq = universalServerRequestFromFetch(req, options ?? {});
    const uRes = await uHandler(uReq);
    return universalServerResponseToFetch(uRes);
  }

  return Object.assign(handleFetch, uHandler);
}

function universalClientRequestToFetch(req: UniversalClientRequest): Request {
  const body =
    req.body === undefined ? null : iterableToReadableStream(req.body);
  return new Request(req.url, {
    method: req.method,
    headers: requestHeadersWithTimeout(req.header, req.timeoutHeader, req.signal),
    signal: req.signal,
    body,
  });
}

function universalClientResponseFromFetch(
  res: Response
): UniversalClientResponse {
  return {
    status: res.status,
    header: res.headers,
    body: iterableFromReadableStream(res.body),
    trailer: new Headers(),
  };
}

function universalServerRequestFromFetch(
  req: Request,
  options: FetchHandlerOptions
): UniversalServerRequest {
  return {
    httpVersion: options.httpVersion ?? "",
    method: req.method,
    url: req.url,
    header: req.headers,
    body: iterableFromReadableStream(req.body),
    signal: req.signal,
  };
}

function universalServerResponseToFetch(
  res: UniversalServerResponse
): Response {
  let body: ReadableStream<Uint8Array> | null = null;
  if (res.body !== undefined) {
    body = iterableToReadableStream(res.body, res.onComplete);
  }
  const response = new Response(body, {
    status: res.status,
    headers: res.header,
  });
  if (!body) res.onComplete?.();
  return response;
}

function iterableToReadableStream(
  iterable: AsyncIterable<Uint8Array>,
  onComplete?: UniversalServerResponse["onComplete"]
): ReadableStream<Uint8Array> {
  const it = iterable[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>(<UnderlyingSource<Uint8Array>>{
    async pull(controller: ReadableByteStreamController) {
      try {
        const r = await it.next();
        if (r.done === true) {
          controller.close();
          onComplete?.();
          return;
        }
        controller.enqueue(r.value);
      } catch (reason) {
        onComplete?.(DubboError.from(reason, Code.Internal).code);
        throw reason;
      }
    },
    async cancel(reason) {
      onComplete?.(DubboError.from(reason, Code.Canceled).code);
      if (it.throw) {
        try {
          await it.throw(reason);
        } catch {
          // iterator.throw on a generator function rethrows unless the
          // body catches and swallows.
        }
      } else {
        await it.return?.();
      }
    },
  });
}

function iterableFromReadableStream(
  body: ReadableStream<Uint8Array> | null
): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
      let reader = body?.getReader();
      function release(current: ReadableStreamDefaultReader<Uint8Array>) {
        if (reader === current) {
          reader = undefined;
          current.releaseLock();
        }
      }
      async function cancel(reason?: unknown) {
        const current = reader;
        if (!current) return;
        try {
          return current.cancel(reason);
        } finally {
          release(current);
        }
      }
      return {
        async next() {
          const current = reader;
          if (!current) return { done: true, value: undefined };
          try {
            const result = await current.read();
            if (result.done) {
              release(current);
              return { done: true, value: undefined };
            }
            return result;
          } catch (error) {
            release(current);
            throw error;
          }
        },
        async return(value: unknown) {
          await cancel();
          return { done: true, value };
        },
        async throw(e: unknown) {
          await cancel(e);
          return {
            done: true,
            value: undefined,
          };
        },
      };
    },
  };
}
