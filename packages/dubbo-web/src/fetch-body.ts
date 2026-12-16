// Licensed to the Apache Software Foundation (ASF) under one or more
// contributor license agreements.  See the NOTICE file distributed with
// this work for additional information regarding copyright ownership.
// The ASF licenses this file to You under the Apache License, Version 2.0
// (the "License"); you may not use this file except in compliance with
// the License.  You may obtain a copy of the License at
//
//      http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import type { Message, MethodInfo } from "@bufbuild/protobuf";
import { MethodKind } from "@bufbuild/protobuf";
import { Code, DubboError } from "@apachedubbo/dubbo";
import {
  type CommonTransportOptions,
  createClientMethodSerializers,
  type ReadableBody,
  createEnvelopeReadableStream,
  encodeEnvelope,
  getAbortSignalReason,
} from "@apachedubbo/dubbo/protocol";

export function createServerStreamingCodec<I extends Message<I>, O extends Message<O>>(
  method: MethodInfo<I, O>,
  useBinaryFormat: boolean,
  options: Pick<CommonTransportOptions, "jsonOptions" | "binaryOptions">,
  limits: { readMaxBytes: number; writeMaxBytes: number }
) {
  if (method.kind !== MethodKind.ServerStreaming) {
    throw new DubboError(
      "the browser transport supports only unary and server-streaming RPCs",
      Code.Unimplemented
    );
  }
  const { serialize, parse } = createClientMethodSerializers(
    method,
    useBinaryFormat,
    options.jsonOptions,
    options.binaryOptions,
    limits
  );
  return {
    parse,
    async encodeRequest(input: AsyncIterable<I>) {
      const request = await input[Symbol.asyncIterator]().next();
      if (request.done) {
        throw "missing request message";
      }
      return encodeEnvelope(0, serialize(request.value));
    },
  };
}

export async function* iterateFetchBody<T>(
  body: ReadableBody<T> | null,
  signal: AbortSignal
): AsyncGenerator<T, void, undefined> {
  if (!body) return;
  const { reader, close } = openFetchReader(body, signal);
  try {
    for (;;) {
      const result = await reader.read();
      if (signal.aborted) throw getAbortSignalReason(signal);
      if (result.done) {
        return;
      }
      yield result.value;
    }
  } finally {
    close();
  }
}

export function openFetchEnvelopeReader(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  allowedFlags: number,
  readMaxBytes: number
) {
  return openFetchReader(
    createEnvelopeReadableStream(body, allowedFlags, readMaxBytes),
    signal
  );
}

function openFetchReader<T>(body: ReadableBody<T>, signal: AbortSignal) {
  const reader = body.getReader();
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    signal.removeEventListener("abort", close);
    // A custom Fetch implementation can return a slow cancellation promise.
    // Calling cancel after EOF is a no-op.
    void reader.cancel(getAbortSignalReason(signal)).catch(() => undefined);
    reader.releaseLock();
  }
  if (signal.aborted) {
    close();
  } else {
    signal.addEventListener("abort", close, { once: true });
  }
  return { reader, close };
}

export function validateFetchResponse<T>(
  response: Response,
  signal: AbortSignal,
  validate: (status: number, headers: Headers) => T
): T {
  try {
    if (signal.aborted) throw getAbortSignalReason(signal);
    return validate(response.status, response.headers);
  } catch (reason) {
    void response.body?.cancel(reason).catch(() => undefined);
    throw reason;
  }
}
