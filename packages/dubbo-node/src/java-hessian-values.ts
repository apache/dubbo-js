// Licensed to the Apache Software Foundation (ASF) under one or more
// contributor license agreements. See the NOTICE file distributed with
// this work for additional information regarding copyright ownership.
// The ASF licenses this file to you under the Apache License, Version 2.0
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

/** Java Instant with nanosecond precision. */
export interface JavaInstant {
  readonly epochSecond: bigint;
  readonly nano: number;
}

const instantHandle = "com.alibaba.com.caucho.hessian.io.java8.InstantHandle";
const bigDecimal = "java.math.BigDecimal";
const bigInteger = "java.math.BigInteger";
const instant = "java.time.Instant";
const zero = BigInt(0);
const int32Min = -(2 ** 31);
const int32Limit = 2 ** 31;
const uint32Limit = 2 ** 32;
const minInstantSecond = BigInt("-31557014167219200");
const maxInstantSecond = BigInt("31556889864403199");

export function typedValue($class: string, $: unknown) {
  return { $class, $ };
}

export function encodeJavaValue(type: string | undefined, input: unknown) {
  if (type === bigDecimal && typeof input === "string") {
    return typedValue(type, { value: decimal(input) });
  }
  if (type === bigInteger && typeof input === "bigint") {
    const signum = input < zero ? -1 : input > zero ? 1 : 0;
    const hex = (signum < 0 ? -input : input).toString(16);
    const words: number[] = [];
    if (signum !== 0) {
      for (let end = hex.length; end > 0; end -= 8) {
        const word = Number.parseInt(hex.slice(Math.max(0, end - 8), end), 16);
        words.push(word < int32Limit ? word : word - uint32Limit);
      }
    }
    return typedValue(type, {
      signum,
      mag: typedValue("[int", words.reverse()),
    });
  }
  if (
    type === instant &&
    input !== null &&
    typeof input === "object" &&
    "epochSecond" in input
  ) {
    const value = javaInstant(
      input.epochSecond,
      "nano" in input ? input.nano : undefined
    );
    return typedValue(instantHandle, {
      seconds: typedValue("long", value.epochSecond.toString()),
      nanos: value.nano,
    });
  }
  return undefined;
}

export function decodeJavaValue(type: string | undefined, input: unknown) {
  const fields = input as Record<string, unknown>;
  switch (type) {
    case bigDecimal:
      return decimal(fields?.value);
    case bigInteger: {
      const { signum, mag } = fields ?? {};
      if (
        (signum !== -1 && signum !== 0 && signum !== 1) ||
        !Array.isArray(mag) ||
        (signum === 0) !== (mag.length === 0)
      ) {
        throw new TypeError("invalid Java BigInteger");
      }
      if (signum === 0) return zero;
      const hex = mag
        .map((word: unknown) => {
          if (
            typeof word !== "number" ||
            !Number.isInteger(word) ||
            word < int32Min ||
            word >= int32Limit
          ) {
            throw new TypeError("invalid Java BigInteger magnitude");
          }
          return (word >>> 0).toString(16).padStart(8, "0");
        })
        .join("");
      const magnitude = BigInt("0x" + hex);
      return signum === -1 ? -magnitude : magnitude;
    }
    case instant:
      return javaInstant(fields?.seconds, fields?.nanos);
    default:
      return undefined;
  }
}

function decimal(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)
  ) {
    throw new TypeError("expected a Java BigDecimal decimal string");
  }
  return value;
}

function javaInstant(epochSecond: unknown, nano: unknown): JavaInstant {
  if (
    typeof epochSecond !== "bigint" ||
    epochSecond < minInstantSecond ||
    epochSecond > maxInstantSecond ||
    typeof nano !== "number" ||
    !Number.isInteger(nano) ||
    nano < 0 ||
    nano >= 1_000_000_000
  ) {
    throw new TypeError("expected Java Instant epochSecond and nano");
  }
  return { epochSecond, nano };
}
