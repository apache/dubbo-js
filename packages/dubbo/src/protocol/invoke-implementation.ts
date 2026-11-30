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

import { Message, MethodKind } from "@bufbuild/protobuf";
import type { PartialMessage } from "@bufbuild/protobuf";
import { DubboError } from "../dubbo-error.js";
import { Code } from "../code.js";
import type { HandlerContext, MethodImplSpec } from "../implementation.js";
import type { AsyncIterableTransform } from "./async-iterable.js";
import { iterateWithSignal, runWithSignal } from "./signals.js";

/**
 * Invoke a user-provided implementation of a unary RPC. Returns a normalized
 * output message.
 *
 * @private Internal code, does not follow semantic versioning.
 */
export async function invokeUnaryImplementation<
  I extends Message<I>,
  O extends Message<O>
>(
  spec: MethodImplSpec<I, O> & { kind: MethodKind.Unary },
  context: HandlerContext,
  input: I
): Promise<O> {
  const output = await runWithSignal(context.signal, () =>
    spec.impl(input, context)
  );
  return normalizeOutput(spec, output);
}

/**
 * Return an AsyncIterableTransform that invokes a user-provided implementation,
 * giving it input from an asynchronous iterable, and returning its output as an
 * asynchronous iterable.
 *
 * @private Internal code, does not follow semantic versioning.
 */
export function transformInvokeImplementation<
  I extends Message<I>,
  O extends Message<O>
>(
  spec: MethodImplSpec<I, O>,
  context: HandlerContext
): AsyncIterableTransform<I, O> {
  const { signal } = context;
  switch (spec.kind) {
    case MethodKind.Unary:
    case MethodKind.ServerStreaming: {
      return async function* (input: AsyncIterable<I>) {
        const requests = iterateWithSignal(() => input, signal);
        const kind =
          spec.kind === MethodKind.Unary ? "unary" : "server-streaming";
        try {
          const first = await requests.next();
          if (first.done === true) {
            throw new DubboError(
              `protocol error: missing input message for ${kind} method`,
              Code.InvalidArgument
            );
          }
          if (spec.kind === MethodKind.Unary) {
            yield await invokeUnaryImplementation(spec, context, first.value);
          } else {
            const responses = iterateWithSignal(
              () => spec.impl(first.value, context),
              signal
            );
            for await (const response of responses) {
              yield normalizeOutput(spec, response);
            }
          }
          if (!(await requests.next()).done) {
            throw new DubboError(
              `protocol error: received extra input message for ${kind} method`,
              Code.InvalidArgument
            );
          }
        } finally {
          await requests.return();
        }
      };
    }
    case MethodKind.ClientStreaming: {
      return async function* clientStreaming(input: AsyncIterable<I>) {
        const requests = iterateWithSignal(() => input, signal);
        const response = await runWithSignal(signal, () =>
          spec.impl(requests, context)
        );
        yield normalizeOutput(spec, response);
      };
    }
    case MethodKind.BiDiStreaming:
      return async function* biDiStreaming(input: AsyncIterable<I>) {
        const requests = iterateWithSignal(() => input, signal);
        const responses = iterateWithSignal(
          () => spec.impl(requests, context),
          signal
        );
        for await (const response of responses) {
          yield normalizeOutput(spec, response);
        }
      };
  }
}

function normalizeOutput<I extends Message<I>, O extends Message<O>>(
  spec: MethodImplSpec<I, O>,
  message: O | PartialMessage<O>
) {
  if (message instanceof Message) {
    return message;
  }
  try {
    return new spec.method.O(message);
  } catch (e) {
    throw new DubboError(
      `failed to normalize message ${spec.method.O.typeName}`,
      Code.Internal,
      undefined,
      undefined,
      e
    );
  }
}
