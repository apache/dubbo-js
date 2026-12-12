// Licensed to the Apache Software Foundation (ASF) under one or more
// contributor license agreements. See the NOTICE file distributed with
// this work for additional information regarding copyright ownership.
// The ASF licenses this file to You under the Apache License, Version 2.0
// (the "License"); you may not use this file except in compliance with
// the License. You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import type {
  AnyMessage,
  Message,
  MessageType,
  MethodInfo,
} from "@bufbuild/protobuf";
import { DubboError } from "../dubbo-error.js";
import { Code } from "../code.js";
import { customType, type CustomContentType } from "./content-type.js";
import {
  limitSerialization,
  type MethodSerializationLookup,
} from "./serialization.js";

/** A synchronous codec for a single IDL message in a Triple HTTP POST. */
export interface TripleCodec {
  readonly contentType: CustomContentType;
  serialize(message: AnyMessage): Uint8Array;
  parse<T extends Message<T>>(type: MessageType<T>, bytes: Uint8Array): T;
}

/** A local snapshot. No process-wide registry and no lookup by a module name from the wire. */
export function registerTripleCodecs(codecs?: readonly TripleCodec[]) {
  const result = new Map<CustomContentType, TripleCodec>();
  for (const codec of codecs ?? []) {
    const type = customType(codec?.contentType);
    if (
      !type ||
      typeof codec.serialize !== "function" ||
      typeof codec.parse !== "function" ||
      result.has(type)
    )
      throw new DubboError(
        "invalid or duplicate Triple codec",
        Code.InvalidArgument
      );
    result.set(
      type,
      Object.freeze({
        contentType: type,
        serialize: codec.serialize.bind(codec),
        parse: codec.parse.bind(codec),
      })
    );
  }
  return result;
}

export function requireTripleCodec(
  codecs: ReadonlyMap<CustomContentType, TripleCodec>,
  type: CustomContentType
): TripleCodec {
  const codec = codecs.get(type);
  if (!codec)
    throw new DubboError(
      "unregistered Triple codec: " + type,
      Code.InvalidArgument
    );
  return codec;
}

export function codecSerializers<I extends Message<I>, O extends Message<O>>(
  method: MethodInfo<I, O>,
  codec: TripleCodec,
  limits: { readMaxBytes: number; writeMaxBytes: number }
): MethodSerializationLookup<I, O> {
  function bind<T extends Message<T>>(type: MessageType<T>, input: boolean) {
    const serializer = limitSerialization<T>(
      {
        serialize(message) {
          try {
            const bytes = codec.serialize(message);
            if (!(bytes instanceof Uint8Array))
              throw new TypeError("expected Uint8Array");
            return bytes;
          } catch (reason) {
            throw new DubboError(
              "Triple codec encoding failed",
              Code.Internal,
              undefined,
              undefined,
              reason
            );
          }
        },
        parse(bytes) {
          try {
            const value = codec.parse(type, bytes);
            if (!(value instanceof type))
              throw new TypeError("unexpected Protobuf message");
            return value;
          } catch (reason) {
            throw new DubboError(
              "Triple codec decoding failed",
              input ? Code.InvalidArgument : Code.DataLoss,
              undefined,
              undefined,
              reason
            );
          }
        },
      },
      limits
    );
    return () => serializer;
  }
  return { getI: bind(method.I, true), getO: bind(method.O, false) };
}
