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

import { DubboError } from "../dubbo-error.js";
import { Code } from "../code.js";

// Keep timing state alongside signals without changing the AbortSignal API.
const deadlines = new WeakMap<AbortSignal, number>();
const abortReasons = new WeakMap<AbortSignal, unknown>();

/** @private Internal code, does not follow semantic versioning. */
export function abortWithReason(controller: AbortController, reason?: unknown): void {
  const { signal } = controller;
  if (signal.aborted) return;
  const deadline = deadlines.get(signal);
  if (
    deadline !== undefined && performance.now() >= deadline &&
    !(reason instanceof DubboError && reason.code === Code.DeadlineExceeded)
  ) {
    // A transport close can arrive before the timer even after the deadline.
    reason = new DubboError("the operation timed out", Code.DeadlineExceeded, undefined, undefined, reason);
  }
  if (reason !== undefined && !("reason" in signal)) {
    // Node.js before 16.14 accepts abort() but discards its argument.
    abortReasons.set(signal, reason);
  }
  controller.abort(reason);
}

/** @private Internal code, does not follow semantic versioning. */
export function getSignalDeadline(signal: AbortSignal | undefined): number | undefined {
  return signal && deadlines.get(signal);
}

/**
 * Create an AbortController that is automatically aborted if one of the given
 * signals is aborted.
 *
 * For convenience, the linked AbortSignals can be undefined.
 *
 * If the controller or any of the signals is aborted, all event listeners are
 * removed.
 *
 * @private Internal code, does not follow semantic versioning.
 */
export function createLinkedAbortController(
  ...signals: (AbortSignal | undefined)[]
): AbortController {
  const controller = new AbortController();

  const sa = signals
    .filter((s) => s !== undefined)
    .concat(controller.signal) as AbortSignal[];

  let earliestDeadline = Infinity;
  for (const signal of sa) {
    earliestDeadline = Math.min(earliestDeadline, deadlines.get(signal) ?? Infinity);
    if (signal.aborted) {
      onAbort.apply(signal);
      break;
    }
    signal.addEventListener("abort", onAbort);
  }
  if (earliestDeadline < Infinity) deadlines.set(controller.signal, earliestDeadline);

  function onAbort(this: AbortSignal) {
    if (!controller.signal.aborted) {
      abortWithReason(controller, getAbortSignalReason(this));
    }
    for (const signal of sa) {
      signal.removeEventListener("abort", onAbort);
    }
  }

  return controller;
}

interface DeadlineSignal {
  signal: AbortSignal;
  cleanup: () => void;
}

/**
 * Create a deadline signal. The returned object contains an AbortSignal, but
 * also a cleanup function to stop the timer, which must be called once the
 * calling code is no longer interested in the signal.
 *
 * Ideally, we would simply use AbortSignal.timeout(), but it is not widely
 * available yet.
 *
 * @private Internal code, does not follow semantic versioning.
 */
export function createDeadlineSignal(timeoutMs: number | undefined): DeadlineSignal {
  return createDeadlineSignalAt(
    timeoutMs === undefined ? undefined : performance.now() + timeoutMs
  );
}

/** @private Arm a timer for a deadline on the monotonic performance clock. */
export function createDeadlineSignalAt(deadline: number | undefined): DeadlineSignal {
  const controller = new AbortController();
  const listener = () => {
    abortWithReason(
      controller,
      new DubboError("the operation timed out", Code.DeadlineExceeded)
    );
  };
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  if (deadline !== undefined && deadline !== Infinity) {
    const deadlineAt = Number.isNaN(deadline) ? -Infinity : deadline;
    deadlines.set(controller.signal, deadlineAt);
    function armTimer() {
      const remaining = deadlineAt - performance.now();
      if (remaining > 0) {
        // Node and browsers limit each timer to a signed 32-bit delay.
        timeoutId = setTimeout(armTimer, Math.min(Math.ceil(remaining), 2_147_483_647));
      } else {
        listener();
      }
    }
    armTimer();
  }
  return {
    signal: controller.signal,
    cleanup: () => clearTimeout(timeoutId),
  };
}

/** @private Only add a timer when the local timeout shortens the inherited deadline. */
export function createCallDeadlineSignal(
  timeoutMs: number | undefined,
  signal: AbortSignal | undefined
): DeadlineSignal | undefined {
  if (timeoutMs === undefined || timeoutMs === Infinity) return;
  const deadline = performance.now() + timeoutMs;
  if (deadline >= (getSignalDeadline(signal) ?? Infinity)) return;
  return createDeadlineSignalAt(deadline);
}

/**
 * Returns the reason why an AbortSignal was aborted. Returns undefined if the
 * signal has not been aborted.
 *
 * The property AbortSignal.reason is not widely available. This function
 * returns an AbortError if the signal is aborted, but reason is undefined.
 *
 * @private Internal code, does not follow semantic versioning.
 */
export function getAbortSignalReason(signal: AbortSignal): unknown {
  if (!signal.aborted) {
    return undefined;
  }
  const nativeReason: unknown = signal.reason;
  const reason = nativeReason === undefined ? abortReasons.get(signal) : nativeReason;
  if (reason instanceof Error && reason.name === "TimeoutError") {
    return new DubboError(
      reason.message,
      Code.DeadlineExceeded,
      undefined,
      undefined,
      reason
    );
  }
  if (reason !== undefined) {
    return reason;
  }
  const e = new Error("This operation was aborted");
  e.name = "AbortError";
  return e;
}

/**
 * Convert a triggered signal into its RPC status while retaining the cause.
 *
 * @private Internal code, does not follow semantic versioning.
 */
export function abortSignalError(signal: AbortSignal): DubboError {
  const reason = getAbortSignalReason(signal);
  if (reason instanceof DubboError) return reason;
  return new DubboError(
    reason instanceof Error ? reason.message : String(reason),
    Code.Canceled,
    undefined,
    undefined,
    reason
  );
}

/** @private Check the clock as well as the signal after synchronous work. */
export function checkCallSignal(signal: AbortSignal): void {
  if (signal.aborted) throw abortSignalError(signal);
  const deadline = getSignalDeadline(signal);
  if (deadline !== undefined && performance.now() >= deadline)
    throw new DubboError("the operation timed out", Code.DeadlineExceeded);
}

/**
 * Reject promptly on cancellation and remove the listener when either settles.
 */
export function raceSignal<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
  let cleanup: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    const onAbort = () => reject(getAbortSignalReason(signal));
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
      cleanup = () => signal.removeEventListener("abort", onAbort);
    }
  });
  return Promise.race([aborted, promise]).finally(cleanup);
}

export async function runWithSignal<T>(
  signal: AbortSignal,
  start: () => T | Promise<T>
): Promise<T> {
  checkCallSignal(signal);
  try {
    const result = await raceSignal(signal, Promise.resolve(start()));
    checkCallSignal(signal);
    return result;
  } catch (reason) {
    checkCallSignal(signal);
    throw reason;
  }
}

export async function* iterateWithSignal<T>(
  start: () => AsyncIterable<T>,
  signal: AbortSignal
): AsyncGenerator<T, void, undefined> {
  if (signal.aborted) throw abortSignalError(signal);
  const iterator = start()[Symbol.asyncIterator]();
  let closed = false;
  const onAbort = () => {
    if (closed) return;
    closed = true;
    // An iterator can remain parked in next(). Do not wait for its
    // queued return() before the transport sends status or closes the stream.
    void release().catch(() => undefined);
  };
  async function release() {
    await iterator.return?.();
  }
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      const result = await runWithSignal(signal, () => iterator.next());
      if (result.done === true) {
        closed = true;
        return;
      }
      yield result.value;
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    onAbort();
  }
}
