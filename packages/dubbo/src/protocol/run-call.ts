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

import type { AnyMessage, Message } from "@bufbuild/protobuf";
import { MethodKind } from "@bufbuild/protobuf";
import type {
  Interceptor,
  StreamRequest,
  StreamResponse,
  UnaryRequest,
  UnaryResponse,
} from "../interceptor.js";
import { DubboError } from "../dubbo-error.js";
import { Code } from "../code.js";
import type { CallOptions } from "../call-options.js";
import { transformNormalizeMessage } from "./async-iterable.js";
import {
  abortSignalError,
  abortWithReason,
  createCallDeadlineSignal,
  createLinkedAbortController,
  getAbortSignalReason,
  raceSignal,
  runWithSignal,
} from "./signals.js";

/** @private Internal code, does not follow semantic versioning. */
export type CallCompletion = (code: Code | 0, error?: DubboError) => void;

/**
 * UnaryFn represents the client-side invocation of a unary RPC - a method
 * that takes a single input message, and responds with a single output
 * message.
 * A Transport implements such a function, and makes it available to
 * interceptors.
 */
type UnaryFn<
  I extends Message<I> = AnyMessage,
  O extends Message<O> = AnyMessage
> = (req: UnaryRequest<I, O>) => Promise<UnaryResponse<I, O>>;

/**
 * Runs a unary method with the given interceptors. Note that this function
 * is only used when implementing a Transport.
 */
export async function runUnaryCall<I extends Message<I>, O extends Message<O>>(opt: {
  req: Omit<UnaryRequest<I, O>, "signal">;
  next: UnaryFn<I, O>;
  timeoutMs?: number;
  signal?: AbortSignal;
  interceptors?: Interceptor[];
  onComplete?: CallCompletion;
}): Promise<UnaryResponse<I, O>> {
  const [signal, fail, done] = setupSignal(opt);
  const req = {
    ...opt.req,
    signal,
  };
  try {
    if (signal.aborted) throw getAbortSignalReason(signal);
    const next = applyInterceptors<UnaryFn<I, O>>((request) => {
      // The interceptor can resume after the caller has already timed out.
      if (signal.aborted) return Promise.reject(getAbortSignalReason(signal));
      return opt.next(request);
    }, opt.interceptors);
    const res = await runWithSignal(signal, () => next(req));
    done();
    return res;
  } catch (reason) {
    throw fail(reason);
  }
}

/**
 * StreamingFn represents the client-side invocation of a streaming RPC - a
 * method that takes zero or more input messages, and responds with zero or
 * more output messages.
 * A Transport implements such a function, and makes it available to
 * interceptors.
 */
type StreamingFn<
  I extends Message<I> = AnyMessage,
  O extends Message<O> = AnyMessage
> = (req: StreamRequest<I, O>) => Promise<StreamResponse<I, O>>;

/**
 * Runs a server-streaming method with the given interceptors. Note that this
 * function is only used when implementing a Transport.
 */
export async function runStreamingCall<
  I extends Message<I>,
  O extends Message<O>
>(opt: {
  req: Omit<StreamRequest<I, O>, "signal">;
  next: (
    request: StreamRequest<I, O>,
    onBodyError: (error: DubboError) => void
  ) => Promise<StreamResponse<I, O>>;
  timeoutMs?: number;
  signal?: AbortSignal;
  interceptors?: Interceptor[];
  onComplete?: CallCompletion;
}): Promise<StreamResponse<I, O>> {
  const [signal, fail, done] = setupSignal(opt);
  let responseFinished = false;
  const unaryResponse = opt.req.method.kind === MethodKind.ClientStreaming;
  function finish(code: Code | 0 = 0, error?: DubboError) {
    responseFinished = true;
    done(code, error);
  }
  function track(message: AsyncIterable<I>) {
    return trackRequestStream(
      transformNormalizeMessage(opt.req.method.I)(message),
      signal,
      () => responseFinished
    );
  }
  const req = {
    ...opt.req,
    signal,
    message: track(opt.req.message),
  };
  try {
    if (signal.aborted) throw getAbortSignalReason(signal);
    const next = applyInterceptors<StreamingFn<I, O>>((request) => {
      if (signal.aborted) return Promise.reject(getAbortSignalReason(signal));
      return opt.next(
        request.message === req.message
          ? request
          : { ...request, message: track(request.message) },
        fail
      );
    }, opt.interceptors);
    const res = await runWithSignal(signal, () => next(req));
    return {
      ...res,
      message: {
        [Symbol.asyncIterator]() {
          let it: AsyncIterator<O>;
          try {
            it = res.message[Symbol.asyncIterator]();
          } catch (reason) {
            const error = DubboError.from(reason);
            finish(error.code, error);
            throw reason;
          }
          let finished = false;
          let receivedMessage = false;
          const w: AsyncIterator<O> = {
            async next() {
              if (finished) return { done: true, value: undefined };
              try {
                const result = await runWithSignal(signal, () => it.next());
                if (unaryResponse) {
                  if (result.done && !receivedMessage) {
                    throw new DubboError(
                      "protocol error: missing response message",
                      Code.Internal
                    );
                  }
                  if (!result.done && receivedMessage) {
                    throw new DubboError(
                      "protocol error: received extra response message",
                      Code.InvalidArgument
                    );
                  }
                  receivedMessage = true;
                }
                if (result.done === true) {
                  finished = true;
                  finish();
                }
                return result;
              } catch (reason) {
                if (finished) return { done: true, value: undefined };
                finished = true;
                const failure = fail(reason);
                void closeIterator(it);
                throw failure;
              }
            },
            async return(value?: unknown) {
              // A consumer can stop reading before the peer ends the call.
              if (finished) return { done: true, value };
              finished = true;
              finish(Code.Canceled);
              if (it.return !== undefined) {
                return it.return(value);
              }
              return { done: true, value };
            },
          };
          const throwIntoIterator = it.throw?.bind(it);
          if (throwIntoIterator) {
            w.throw = async (reason: unknown) => {
              if (finished) throw reason;
              try {
                const result = await runWithSignal(signal, () =>
                  throwIntoIterator(reason)
                );
                if (result.done) {
                  finished = true;
                  finish(Code.Canceled);
                }
                return result;
              } catch (error) {
                finished = true;
                const failure = fail(error);
                void closeIterator(it);
                throw failure;
              }
            };
          }
          return w;
        },
      },
    };
  } catch (reason) {
    throw fail(reason);
  }
}

/**
 * Keep the producer reachable independently of the serialization pipeline.
 * A pending next() in an async generator can hold up a return() in that same
 * generator, so call the producer's cleanup without waiting for the pipeline.
 */
function trackRequestStream<T>(
  input: AsyncIterable<T>,
  signal: AbortSignal,
  responseFinished: () => boolean
): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<T> {
      if (signal.aborted) throw abortSignalError(signal);
      const source = input[Symbol.asyncIterator]();
      let finished = false;
      function finish(): boolean {
        if (finished) return false;
        finished = true;
        signal.removeEventListener("abort", onAbort);
        return true;
      }
      async function close(
        value?: unknown,
        failure?: { reason: unknown }
      ): Promise<IteratorResult<T>> {
        if (finish()) {
          if (failure && source.throw) return source.throw(failure.reason);
          if (source.return) return source.return(value);
          if (source.throw) {
            return source.throw(
              new DubboError("request stream closed", Code.Canceled)
            );
          }
        }
        return { done: true, value };
      }
      function onAbort() {
        const failure = responseFinished()
          ? undefined
          : { reason: abortSignalError(signal) };
        void close(undefined, failure).catch(() => undefined);
      }
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
      return {
        async next() {
          if (signal.aborted) throw abortSignalError(signal);
          if (finished) return { done: true, value: undefined };
          const result = await raceSignal(signal, source.next());
          if (finished) return { done: true, value: undefined };
          if (result.done) finish();
          return result;
        },
        return: (value) => close(value),
        throw: (reason) => close(undefined, { reason }),
      };
    },
  };
}

/**
 * Ask an abandoned iterator to release its resources while preserving the
 * original call or callback error.
 */
async function closeIterator(iterator: AsyncIterator<unknown>) {
  try {
    await iterator.return?.();
  } catch {
    // The original failure is reported by the caller.
  }
}

export function notifyStreamHeader(
  response: { header: Headers; message: AsyncIterable<unknown> },
  options: Pick<CallOptions, "onHeader"> | undefined
) {
  try {
    options?.onHeader?.(response.header);
  } catch (error) {
    try {
      void closeIterator(response.message[Symbol.asyncIterator]());
    } catch {
      // Preserve the callback error if the transport cannot open its iterator.
    }
    throw error;
  }
}

/**
 * Create an AbortSignal for Transport implementations. The signal is available
 * in UnaryRequest and StreamingRequest, and is triggered when the call is
 * aborted (via a timeout or explicit cancellation), errored (e.g. when reading
 * an error from the server from the wire), or finished successfully.
 *
 * Transport implementations can pass the signal to HTTP clients to ensure that
 * there are no unused connections leak.
 *
 * Returns a tuple:
 * [0]: The signal, which is also aborted if the optional deadline is reached.
 * [1]: Function to terminate the call with a transport or protocol error.
 * [2]: Function to call when response consumption ends or is abandoned.
 */
function setupSignal(opt: {
  timeoutMs?: number;
  signal?: AbortSignal;
  onComplete?: CallCompletion;
}): [
  AbortSignal,
  (reason: unknown) => DubboError,
  (code?: Code | 0, error?: DubboError) => void
] {
  const deadline = createCallDeadlineSignal(opt.timeoutMs, opt.signal);
  const controller = createLinkedAbortController(opt.signal, deadline?.signal);
  let onComplete = opt.onComplete;
  function takeObserver() {
    const observe = onComplete;
    if (observe) {
      onComplete = undefined;
      controller.signal.removeEventListener("abort", observeAbort);
    }
    return observe;
  }
  function observeAbort() {
    const error = abortSignalError(controller.signal);
    takeObserver()?.(error.code, error);
  }
  if (controller.signal.aborted) {
    deadline?.cleanup();
    if (onComplete) observeAbort();
  } else {
    if (deadline)
      controller.signal.addEventListener("abort", deadline.cleanup, { once: true });
    if (onComplete) {
      controller.signal.addEventListener("abort", observeAbort, { once: true });
    }
  }
  return [
    controller.signal,
    function fail(reason: unknown): DubboError {
      // Fetch or the socket can report a different error during cancellation.
      const e = controller.signal.aborted
        ? abortSignalError(controller.signal)
        : DubboError.from(reason);
      const observe = takeObserver();
      abortWithReason(controller, e);
      observe?.(e.code, e);
      return e;
    },
    function done(code: Code | 0 = 0, error?: DubboError) {
      const observe = takeObserver();
      controller.abort();
      observe?.(code, error);
    },
  ];
}

/**
 * applyInterceptors takes the given UnaryFn or ServerStreamingFn, and wraps
 * it with each of the given interceptors, returning a new UnaryFn or
 * ServerStreamingFn.
 */
function applyInterceptors<T>(
  next: T,
  interceptors: Interceptor[] | undefined
): T {
  return (
    (interceptors
      ?.concat()
      .reverse()
      .reduce(
        // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
        (n, i) => i(n),
        next as any // eslint-disable-line @typescript-eslint/no-explicit-any
      ) as T) ?? next
  );
}
