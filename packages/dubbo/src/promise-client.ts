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
import type {
  PartialMessage,
  ServiceType,
  MethodInfo,
  MethodInfoBiDiStreaming,
  MethodInfoClientStreaming,
  MethodInfoServerStreaming,
  MethodInfoUnary,
} from "@bufbuild/protobuf";
import type { Transport } from "./transport.js";
import { makeAnyClient } from "./any-client.js";
import type { CallOptions } from "./call-options.js";
import { DubboError } from "./dubbo-error.js";
import { Code } from "./code.js";
import {
  createAsyncIterable,
  transformNormalizeMessage,
} from "./protocol/async-iterable.js";
import { notifyStreamHeader } from "./protocol/run-call.js";
import type { TripleClientServiceOptions } from './protocol-triple/client-service-options.js';

/** A generated method, with its input, output and per-call policy. */
export type ClientMethod<M, Options extends CallOptions> =
  M extends MethodInfoUnary<infer I, infer O> ? (request: PartialMessage<I>, options?: Options) => Promise<O>
  : M extends MethodInfoServerStreaming<infer I, infer O> ? (request: PartialMessage<I>, options?: Options) => AsyncIterable<O>
  : M extends MethodInfoClientStreaming<infer I, infer O> ? (request: AsyncIterable<PartialMessage<I>>, options?: Options) => Promise<O>
  : M extends MethodInfoBiDiStreaming<infer I, infer O> ? (request: AsyncIterable<PartialMessage<I>>, options?: Options) => AsyncIterable<O>
  : never;

type Capabilities<T extends Transport> = "capabilities" extends keyof T
  ? NonNullable<T["capabilities"]>
  : NonNullable<Transport["capabilities"]>;

/** Only expose methods and media supported by the selected transport. */
export type Client<S extends ServiceType, T extends Transport = Transport> = {
  [P in keyof S["methods"] as S["methods"][P]["kind"] extends Capabilities<T>["kinds"] ? P : never]:
    ClientMethod<S["methods"][P], Omit<CallOptions, "contentType"> & {
      contentType?: S["methods"][P]["kind"] extends MethodKind.Unary
        ? Capabilities<T>["unary"] : Capabilities<T>["streaming"]
    }>;
};

/** Create a typed client. Multiple clients can share the same transport. */
export function createClient<S extends ServiceType, T extends Transport>(
  service: S,
  transport: T,
  serviceOptions?: TripleClientServiceOptions
): Client<S, T>;
/** Non-IDL contracts supply their own binding without importing Node codecs into core. */
export function createClient<T extends { protocol: string }, C>(
  service: { bind(transport: T): C },
  transport: T
): C;
export function createClient(
  service: ServiceType | { bind(transport: { protocol: string }): unknown },
  transport: Transport | { protocol: string },
  serviceOptions?: TripleClientServiceOptions
): unknown {
  if ("bind" in service && "protocol" in transport) return service.bind(transport);
  if (!("typeName" in service) || !("unary" in transport)) {
    throw new DubboError("incompatible service and transport", Code.InvalidArgument);
  }
  return makeAnyClient(service, (method) => {
    switch (method.kind) {
      case MethodKind.Unary:
        return createUnaryFn(transport, service, method, serviceOptions);
      case MethodKind.ServerStreaming:
        return createServerStreamingFn(transport, service, method, serviceOptions);
      case MethodKind.ClientStreaming:
        return createClientStreamingFn(transport, service, method, serviceOptions);
      case MethodKind.BiDiStreaming:
        return createBiDiStreamingFn(transport, service, method, serviceOptions);
      default:
        return null;
    }
  });
}

/**
 * UnaryFn is the method signature for a unary method of a Client.
 */
type UnaryFn<I extends Message<I>, O extends Message<O>> = (
  request: PartialMessage<I>,
  options?: CallOptions
) => Promise<O>;

function createUnaryFn<I extends Message<I>, O extends Message<O>>(
  transport: Transport,
  service: ServiceType,
  method: MethodInfo<I, O>,
  serviceOptions?: TripleClientServiceOptions
): UnaryFn<I, O> {
  return async function (input, options) {
    const response = await transport.unary(
      service,
      method,
      options?.signal,
      options?.timeoutMs,
      options?.headers,
      input,
      serviceOptions,
      options
    );
    options?.onHeader?.(response.header);
    options?.onTrailer?.(response.trailer);
    return response.message;
  };
}

/**
 * ServerStreamingFn is the method signature for a server-streaming method of
 * a Client.
 */
type ServerStreamingFn<I extends Message<I>, O extends Message<O>> = (
  request: PartialMessage<I>,
  options?: CallOptions
) => AsyncIterable<O>;

export function createServerStreamingFn<
  I extends Message<I>,
  O extends Message<O>
>(
  transport: Transport,
  service: ServiceType,
  method: MethodInfo<I, O>,
  serviceOptions?: TripleClientServiceOptions
): ServerStreamingFn<I, O> {
  return async function* (input, options): AsyncIterable<O> {
    const inputMessage =
      input instanceof method.I ? input : new method.I(input);
    const response = await transport.stream<I, O>(
      service,
      method,
      options?.signal,
      options?.timeoutMs,
      options?.headers,
      createAsyncIterable([inputMessage]),
      serviceOptions,
      options
    );
    notifyStreamHeader(response, options);
    yield* response.message;
    options?.onTrailer?.(response.trailer);
  };
}

/**
 * ClientStreamFn is the method signature for a client streaming method of a
 * Client.
 */
type ClientStreamingFn<I extends Message<I>, O extends Message<O>> = (
  request: AsyncIterable<PartialMessage<I>>,
  options?: CallOptions
) => Promise<O>;

export function createClientStreamingFn<
  I extends Message<I>,
  O extends Message<O>
>(
  transport: Transport,
  service: ServiceType,
  method: MethodInfo<I, O>,
  serviceOptions?: TripleClientServiceOptions
): ClientStreamingFn<I, O> {
  return async function (
    request: AsyncIterable<PartialMessage<I>>,
    options?: CallOptions
  ): Promise<O> {
    const response = await transport.stream<I, O>(
      service,
      method,
      options?.signal,
      options?.timeoutMs,
      options?.headers,
      transformNormalizeMessage(method.I)(request),
      serviceOptions,
      options
    );
    notifyStreamHeader(response, options);
    let singleMessage: O | undefined;
    for await (const message of response.message) {
      singleMessage = message;
    }
    if (!singleMessage) {
      throw new DubboError(
        "protocol error: missing response message",
        Code.Internal
      );
    }
    options?.onTrailer?.(response.trailer);
    return singleMessage;
  };
}

/**
 * BiDiStreamFn is the method signature for a bi-directional streaming method
 * of a Client.
 */
type BiDiStreamingFn<I extends Message<I>, O extends Message<O>> = (
  request: AsyncIterable<PartialMessage<I>>,
  options?: CallOptions
) => AsyncIterable<O>;

export function createBiDiStreamingFn<
  I extends Message<I>,
  O extends Message<O>
>(
  transport: Transport,
  service: ServiceType,
  method: MethodInfo<I, O>,
  serviceOptions?: TripleClientServiceOptions
): BiDiStreamingFn<I, O> {
  return async function* (
    request: AsyncIterable<PartialMessage<I>>,
    options?: CallOptions
  ): AsyncIterable<O> {
    const response = await transport.stream<I, O>(
      service,
      method,
      options?.signal,
      options?.timeoutMs,
      options?.headers,
      transformNormalizeMessage(method.I)(request),
      serviceOptions,
      options
    );
    notifyStreamHeader(response, options);
    yield* response.message;
    options?.onTrailer?.(response.trailer);
  };
}
