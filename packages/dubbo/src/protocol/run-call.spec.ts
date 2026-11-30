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
  Int32Value,
  MethodKind,
  type ServiceType,
  StringValue,
} from "@bufbuild/protobuf";
import { runStreamingCall, runUnaryCall } from "./run-call.js";
import type {
  StreamRequest,
  StreamResponse,
  UnaryRequest,
  UnaryResponse,
} from "../interceptor.js";
import { createAsyncIterable } from "./async-iterable.js";
import { Code } from "../code.js";
import { DubboError } from "../dubbo-error.js";

const TestService = {
  typeName: "TestService",
  methods: {
    unary: {
      name: "Unary",
      I: Int32Value,
      O: StringValue,
      kind: MethodKind.Unary,
    },
    serverStreaming: {
      name: "ServerStreaming",
      I: Int32Value,
      O: StringValue,
      kind: MethodKind.ServerStreaming,
    },
  },
} satisfies ServiceType;

describe("runUnaryCall()", function () {
  function makeReq() {
    return {
      stream: false as const,
      service: TestService,
      method: TestService.methods.unary,
      url: `https://example.com/TestService/Unary`,
      init: {},
      header: new Headers(),
      message: new Int32Value({ value: 123 }),
    };
  }

  function makeRes(req: UnaryRequest<Int32Value, StringValue>) {
    return <UnaryResponse<Int32Value, StringValue>>{
      stream: false,
      service: TestService,
      method: TestService.methods.unary,
      header: new Headers(),
      message: new StringValue({ value: req.message.value.toString(10) }),
      trailer: new Headers(),
    };
  }
  it("should return the response", async function () {
    const res = await runUnaryCall<Int32Value, StringValue>({
      timeoutMs: undefined,
      signal: undefined,
      interceptors: [],
      req: makeReq(),
      async next(req) {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return makeRes(req);
      },
    });
    expect(res.message.value).toBe("123");
  });
  it("should trigger the signal when done", async function () {
    let signal: AbortSignal | undefined;
    await runUnaryCall<Int32Value, StringValue>({
      req: makeReq(),
      async next(req) {
        signal = req.signal;
        await new Promise((resolve) => setTimeout(resolve, 1));
        return makeRes(req);
      },
    });
    expect(signal?.aborted).toBeTrue();
  });
  it("should raise Code.Canceled on user abort", async function () {
    const userAbort = new AbortController();
    const resPromise = runUnaryCall<Int32Value, StringValue>({
      signal: userAbort.signal,
      req: makeReq(),
      async next(req) {
        for (;;) {
          await new Promise((resolve) => setTimeout(resolve, 1));
          req.signal.throwIfAborted();
        }
      },
    });
    userAbort.abort();
    await expectAsync(resPromise).toBeRejectedWithError(
      "[canceled] This operation was aborted"
    );
  });
  it("should raise Code.DeadlineExceeded on timeout", async function () {
    const resPromise = runUnaryCall<Int32Value, StringValue>({
      timeoutMs: 1,
      req: makeReq(),
      async next(req) {
        for (;;) {
          await new Promise((resolve) => setTimeout(resolve, 1));
          req.signal.throwIfAborted();
        }
      },
    });
    await expectAsync(resPromise).toBeRejectedWithError(
      "[deadline_exceeded] the operation timed out"
    );
  });
  it("expires while an interceptor is waiting and prevents late dispatch", async function () {
    const next = jasmine.createSpy("dispatch unary");
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const fallback = setTimeout(release, 200);
    try {
      const result = runUnaryCall<Int32Value, StringValue>({
        req: makeReq(),
        timeoutMs: 10,
        next,
        interceptors: [(invoke) => async (req) => {
          await waiting;
          return invoke(req);
        }],
      });
      await expectAsync(result).toBeRejectedWith(
        jasmine.objectContaining({ code: Code.DeadlineExceeded })
      );
      release();
      await waiting;
      expect(next).not.toHaveBeenCalled();
    } finally {
      clearTimeout(fallback);
      release();
    }
  });
  it("does not dispatch a pre-canceled call and retains the cancellation cause", async function () {
    const userAbort = new AbortController();
    const cause = new Error("request no longer needed");
    userAbort.abort(cause);
    const next = jasmine.createSpy("dispatch canceled unary");
    await expectAsync(runUnaryCall<Int32Value, StringValue>({
      req: makeReq(), signal: userAbort.signal, next,
    })).toBeRejectedWith(jasmine.objectContaining({
      code: Code.Canceled, rawMessage: cause.message, cause,
    }));
    expect(next).not.toHaveBeenCalled();
  });
});

describe("runStreamingCall()", function () {
  function makeReq() {
    return {
      stream: true as const,
      service: TestService,
      method: TestService.methods.serverStreaming,
      url: `https://example.com/TestService/ServerStreaming`,
      init: {},
      header: new Headers(),
      message: createAsyncIterable([new Int32Value({ value: 123 })]),
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  function makeRes(req: StreamRequest<Int32Value, StringValue>) {
    return <StreamResponse<Int32Value, StringValue>>{
      stream: true,
      service: TestService,
      method: TestService.methods.serverStreaming,
      header: new Headers(),
      message: createAsyncIterable([
        new StringValue({ value: "1" }),
        new StringValue({ value: "2" }),
        new StringValue({ value: "3" }),
      ]),
      trailer: new Headers(),
    };
  }

  it("records a late status only once, after response messages", async function () {
    const onComplete = jasmine.createSpy("completion");
    const opt = {
      req: makeReq(),
      onComplete,
      async next(req: StreamRequest<Int32Value, StringValue>) {
        return {
          ...makeRes(req),
          message: (async function* () {
            yield new StringValue({ value: "first" });
            throw new DubboError("late failure", Code.ResourceExhausted);
          })(),
        };
      },
    };
    const res = await runStreamingCall(opt);
    const body = res.message[Symbol.asyncIterator]();
    expect((await body.next()).value?.value).toBe("first");
    expect(onComplete).not.toHaveBeenCalled();
    await expectAsync(body.next()).toBeRejectedWith(
      jasmine.objectContaining({ code: Code.ResourceExhausted })
    );
    await body.return?.();
    expect(onComplete).toHaveBeenCalledOnceWith(
      Code.ResourceExhausted,
      jasmine.objectContaining({ code: Code.ResourceExhausted })
    );
  });

  it("records a deadline even when the caller leaves the response unread", async function () {
    const onComplete = jasmine.createSpy("completion");
    let signal: AbortSignal | undefined;
    const opt = {
      req: makeReq(),
      timeoutMs: 30,
      onComplete,
      async next(req: StreamRequest<Int32Value, StringValue>) {
        signal = req.signal;
        return makeRes(req);
      },
    };
    const res = await runStreamingCall(opt);
    if (!signal?.aborted) {
      await new Promise<void>((resolve) =>
        signal?.addEventListener("abort", () => resolve(), { once: true })
      );
    }
    expect(onComplete).toHaveBeenCalledOnceWith(
      Code.DeadlineExceeded,
      jasmine.objectContaining({ code: Code.DeadlineExceeded })
    );
    await expectAsync(
      res.message[Symbol.asyncIterator]().next()
    ).toBeRejectedWith(jasmine.objectContaining({ code: Code.DeadlineExceeded }));
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("records an explicitly abandoned response as canceled", async function () {
    const onComplete = jasmine.createSpy("completion");
    const opt = {
      req: makeReq(),
      onComplete,
      next: async (req: StreamRequest<Int32Value, StringValue>) => makeRes(req),
    };
    const res = await runStreamingCall(opt);
    const body = res.message[Symbol.asyncIterator]();
    await body.next();
    await body.return?.();
    await body.return?.();
    expect(onComplete).toHaveBeenCalledOnceWith(Code.Canceled, undefined);
  });

  it("records success once when the caller reads through the terminal response", async function () {
    const onComplete = jasmine.createSpy("completion");
    const res = await runStreamingCall({
      req: makeReq(),
      onComplete,
      next: async (req) => makeRes(req),
    });
    const body = res.message[Symbol.asyncIterator]();
    while (!(await body.next()).done) {
      expect(onComplete).not.toHaveBeenCalled();
    }
    await body.return?.();
    expect(onComplete).toHaveBeenCalledOnceWith(0, undefined);
  });

  for (const [responses, code] of [
    [0, Code.Internal],
    [2, Code.InvalidArgument],
  ]) {
    it(`reports a client-streaming protocol error for ${responses} replies`, async function () {
      const onComplete = jasmine.createSpy("completion");
      const req = makeReq();
      const res = await runStreamingCall({
        req: {
          ...req,
          method: { ...req.method, kind: MethodKind.ClientStreaming },
        },
        onComplete,
        next: async (req) => ({
          ...makeRes(req),
          message: createAsyncIterable(
            Array.from({ length: responses }, () => new StringValue())
          ),
        }),
      });
      const body = res.message[Symbol.asyncIterator]();
      if (responses > 0) await body.next();
      await expectAsync(body.next()).toBeRejectedWith(
        jasmine.objectContaining({ code })
      );
      expect(onComplete).toHaveBeenCalledOnceWith(
        code, jasmine.objectContaining({ code })
      );
    });
  }

  it("should return the response", async function () {
    const res = await runStreamingCall<Int32Value, StringValue>({
      timeoutMs: undefined,
      signal: undefined,
      interceptors: [],
      req: makeReq(),
      async next(req) {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return makeRes(req);
      },
    });
    const values: string[] = [];
    for await (const m of res.message) {
      values.push(m.value);
    }
    expect(values).toEqual(["1", "2", "3"]);
  });
  it("should trigger the signal when done", async function () {
    let signal: AbortSignal | undefined;
    const res = await runStreamingCall<Int32Value, StringValue>({
      req: makeReq(),
      async next(req) {
        signal = req.signal;
        await new Promise((resolve) => setTimeout(resolve, 1));
        return makeRes(req);
      },
    });
    for await (const m of res.message) {
      expect(m).toBeDefined();
    }
    expect(signal?.aborted).toBeTrue();
  });
  it("should trigger the signal when the response iterator is returned early", async function () {
    let signal: AbortSignal | undefined;
    const res = await runStreamingCall<Int32Value, StringValue>({
      req: makeReq(),
      async next(req) {
        signal = req.signal;
        return makeRes(req);
      },
    });
    const messages = res.message[Symbol.asyncIterator]();
    expect((await messages.next()).value).toEqual(new StringValue({ value: "1" }));
    await messages.return?.();
    expect(signal?.aborted).toBeTrue();
  });
  it("notifies an interceptor-supplied request source while a send is pending", async function () {
    const controller = new AbortController();
    const cause = new Error("stop request producer");
    let reading!: () => void;
    const pending = new Promise<void>((resolve) => {
      reading = resolve;
    });
    const fail = jasmine.createSpy("fail request source").and.callFake(
      () => new Promise<IteratorResult<Int32Value>>(() => undefined)
    );
    const message = {
      [Symbol.asyncIterator]() {
        return {
          next() {
            reading();
            return new Promise<IteratorResult<Int32Value>>(() => undefined);
          },
          throw: fail,
        };
      },
    };
    const call = runStreamingCall<Int32Value, StringValue>({
      req: makeReq(),
      signal: controller.signal,
      interceptors: [(next) => (req) =>
        req.stream ? next({ ...req, message }) : next(req)],
      async next(req) {
        await req.message[Symbol.asyncIterator]().next();
        return makeRes(req);
      },
    });
    const canceled = expectAsync(call).toBeRejectedWith(
      jasmine.objectContaining({ code: Code.Canceled, cause })
    );
    await pending;
    controller.abort(cause);
    await canceled;
    expect(fail).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({ code: Code.Canceled, cause })
    );
  });
  it("should raise Code.Canceled on user abort", async function () {
    const userAbort = new AbortController();
    const resPromise = runStreamingCall<Int32Value, StringValue>({
      signal: userAbort.signal,
      req: makeReq(),
      async next(req) {
        for (;;) {
          await new Promise((resolve) => setTimeout(resolve, 1));
          req.signal.throwIfAborted();
        }
      },
    });
    userAbort.abort();
    await expectAsync(resPromise).toBeRejectedWithError(
      "[canceled] This operation was aborted"
    );
  });
  it("should raise Code.DeadlineExceeded on timeout", async function () {
    const resPromise = runStreamingCall<Int32Value, StringValue>({
      timeoutMs: 1,
      req: makeReq(),
      async next(req) {
        for (;;) {
          await new Promise((resolve) => setTimeout(resolve, 1));
          req.signal.throwIfAborted();
        }
      },
    });
    await expectAsync(resPromise).toBeRejectedWithError(
      "[deadline_exceeded] the operation timed out"
    );
  });
});
