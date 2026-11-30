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

import {
  abortWithReason,
  createCallDeadlineSignal,
  createDeadlineSignal,
  createLinkedAbortController,
  getAbortSignalReason,
  getSignalDeadline,
  runWithSignal,
} from "./signals.js";
import { DubboError } from "../dubbo-error.js";
import { Code } from "../code.js";

describe("createLinkedAbortController()", function () {
  it("should create an AbortController without any input", function () {
    const ac = createLinkedAbortController();
    expect(ac.signal.aborted).toBeFalse();
  });
  it("should be aborted if one of the inputs is already aborted", function () {
    const aborted = new AbortController();
    abortWithReason(aborted, "test-reason");
    const nonAborted = new AbortController().signal;
    const ac = createLinkedAbortController(aborted.signal, nonAborted);
    expect(ac.signal.aborted).toBeTrue();
    expect(getAbortSignalReason(ac.signal)).toBe("test-reason");
  });
  it("should abort if one of the inputs aborts", function () {
    const a = new AbortController();
    const b = new AbortController();
    const c = new AbortController();
    const ac = createLinkedAbortController(a.signal, b.signal, c.signal);
    expect(ac.signal.aborted).toBeFalse();
    b.abort();
    expect(ac.signal.aborted).toBeTrue();
  });
  it("should use the abort reason", function () {
    const a = new AbortController();
    const deadline = createDeadlineSignal(1000);
    try {
      const ac = createLinkedAbortController(deadline.signal, a.signal);
      expect(ac.signal.aborted).toBeFalse();
      abortWithReason(a, "test-reason");
      expect(ac.signal.aborted).toBeTrue();
      expect(getAbortSignalReason(ac.signal)).toBe("test-reason");
    } finally {
      deadline.cleanup();
    }
  });
  it("reports an elapsed deadline when transport cancellation arrives before its timer", function () {
    const deadline = createDeadlineSignal(10);
    const transport = new AbortController();
    const call = createLinkedAbortController(deadline.signal, transport.signal);
    try {
      const expiresAt = getSignalDeadline(call.signal)!;
      while (performance.now() < expiresAt) { /* Delay delivery of the timer. */ }
      expect(deadline.signal.aborted).toBeFalse();
      abortWithReason(transport, new DubboError("stream canceled", Code.Canceled));
      expect(getAbortSignalReason(call.signal)).toEqual(
        jasmine.objectContaining({ code: Code.DeadlineExceeded })
      );
    } finally {
      deadline.cleanup();
    }
  });
  it("should inherit the earliest deadline through successive links", function () {
    const early = createDeadlineSignal(1000);
    const late = createDeadlineSignal(2000);
    try {
      const parent = createLinkedAbortController(late.signal, early.signal);
      const child = createLinkedAbortController(parent.signal);
      expect(getSignalDeadline(child.signal)).toBe(getSignalDeadline(early.signal));
      child.abort();
      parent.abort();
    } finally {
      early.cleanup();
      late.cleanup();
    }
  });
});

describe("getAbortSignalReason()", function () {
  it("should convert a TimeoutError to a deadline status", function () {
    const controller = new AbortController();
    const timeout = new Error("timed out");
    timeout.name = "TimeoutError";
    abortWithReason(controller, timeout);
    const reason = getAbortSignalReason(controller.signal);
    expect(reason).toBeInstanceOf(DubboError);
    expect(DubboError.from(reason).code).toBe(Code.DeadlineExceeded);
    expect(DubboError.from(reason).cause).toBe(timeout);
  });
});

describe("createDeadlineSignal()", function () {
  describe("initially", function () {
    it("should not be aborted", function () {
      const d = createDeadlineSignal(100);
      expect(d.signal.aborted).toBeFalse();
    });
    it("should not be aborted initially", function () {
      const d = createDeadlineSignal(100);
      expect(d.signal).toBeDefined();
      expect(d.cleanup).toBeDefined();
    });
  });
  describe("with 0 timeout", function () {
    it("should be aborted immediately", function () {
      const d = createDeadlineSignal(0);
      expect(d.signal.aborted).toBeTrue();
    });
  });
  describe("with -1 timeout", function () {
    it("should be aborted immediately", function () {
      const d = createDeadlineSignal(-1);
      expect(d.signal.aborted).toBeTrue();
    });
  });
  describe("with undefined timeout", function () {
    it("should still return a signal", function () {
      const d = createDeadlineSignal(undefined);
      expect(d.signal.aborted).toBeFalse();
    });
  });
  it("should be aborted after timeout", async function () {
    const timeoutMs = 5;
    const d = createDeadlineSignal(timeoutMs);
    await new Promise((resolve) => setTimeout(resolve, timeoutMs + 25));
    expect(d.signal.aborted).toBeTrue();
    expect(String(getAbortSignalReason(d.signal))).toEqual(
      "DubboError: [deadline_exceeded] the operation timed out"
    );
  });
});

describe("call deadlines", function () {
  it("only arms a child timer for a shorter timeout", function () {
    const parent = createDeadlineSignal(5000);
    const shorter = createCallDeadlineSignal(1000, parent.signal);
    try {
      expect(createCallDeadlineSignal(undefined, parent.signal)).toBeUndefined();
      expect(createCallDeadlineSignal(6000, parent.signal)).toBeUndefined();
      expect(shorter).toBeDefined();
      expect(getSignalDeadline(shorter?.signal)).toBeLessThan(
        getSignalDeadline(parent.signal)!
      );
    } finally {
      shorter?.cleanup();
      parent.cleanup();
    }
  });

  it("checks the clock after synchronous work before the timer can fire", async function () {
    const deadline = createDeadlineSignal(10);
    try {
      await expectAsync(runWithSignal(deadline.signal, () => {
        const end = performance.now() + 20;
        while (performance.now() < end) { /* Simulate synchronous work. */ }
        expect(deadline.signal.aborted).toBeFalse();
        return "late response";
      })).toBeRejectedWith(jasmine.objectContaining({ code: Code.DeadlineExceeded }));
    } finally {
      deadline.cleanup();
    }
  });
});
