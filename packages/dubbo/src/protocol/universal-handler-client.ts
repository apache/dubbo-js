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

import { Code } from "../code.js";
import { DubboError } from "../dubbo-error.js";
import { createAsyncIterable } from "./async-iterable.js";
import type { UniversalHandler } from "./universal-handler.js";
import type { UniversalClientFn } from "./universal.js";
import { abortSignalError, raceSignal } from "./signals.js";
import { requestHeadersWithTimeout } from "./request-timeout.js";

/**
 * An in-memory UniversalClientFn that can be used to route requests to a DubboRouter
 * bypassing network calls. Useful for testing and calling in-process services.
 */
export function createUniversalHandlerClient(
  uHandlers: UniversalHandler[]
): UniversalClientFn {
  const handlerMap = new Map<string, UniversalHandler>();
  for (const handler of uHandlers) {
    handlerMap.set(handler.requestPath, handler);
  }
  return async (uClientReq) => {
    const pathname = new URL(uClientReq.url).pathname;
    const handler = handlerMap.get(pathname);
    if (!handler) {
      throw new DubboError(
        `RouterHttpClient: no handler registered for ${pathname}`,
        Code.Unimplemented
      );
    }
    const reqSignal = uClientReq.signal ?? new AbortController().signal;
    const uServerRes = await raceSignal(
      reqSignal,
      handler({
        body: uClientReq.body ?? createAsyncIterable([]),
        httpVersion: "2.0",
        method: uClientReq.method,
        url: uClientReq.url,
        header: requestHeadersWithTimeout(uClientReq.header, uClientReq.timeoutHeader, reqSignal),
        signal: reqSignal,
      }).then((response) => {
        // An abort can win the race before the server builds its error response.
        if (reqSignal.aborted) {
          response.onComplete?.(abortSignalError(reqSignal).code);
        }
        return response;
      })
    );
    const body = uServerRes.body ?? createAsyncIterable([]);
    const trailer = new Headers();
    let pendingComplete = uServerRes.onComplete;
    function complete(deliveryError?: Code) {
      const callback = pendingComplete;
      if (!callback) return;
      pendingComplete = undefined;
      reqSignal.removeEventListener("abort", cancel);
      callback(deliveryError);
    }
    function cancel() {
      complete(abortSignalError(reqSignal).code);
    }
    if (reqSignal.aborted) cancel();
    else if (pendingComplete) {
      reqSignal.addEventListener("abort", cancel, { once: true });
    }
    function finish() {
      uServerRes.trailer?.forEach((value, name) => trailer.set(name, value));
      complete();
    }
    if (uServerRes.body === undefined) finish();

    return {
      body: {
        [Symbol.asyncIterator]() {
          const it = body[Symbol.asyncIterator]();
          return {
            async next() {
              try {
                const result = await raceSignal(reqSignal, it.next());
                if (result.done) finish();
                return result;
              } catch (reason) {
                complete(DubboError.from(reason, Code.Internal).code);
                throw reason;
              }
            },
            async return(value: unknown) {
              complete(Code.Canceled);
              return it.return?.(value) ?? { done: true, value };
            },
            async throw(reason: unknown) {
              complete(DubboError.from(reason, Code.Canceled).code);
              if (it.throw) return it.throw(reason);
              await it.return?.();
              throw reason;
            },
          };
        },
      },
      header: new Headers(uServerRes.header),
      status: uServerRes.status,
      trailer,
    };
  };
}
