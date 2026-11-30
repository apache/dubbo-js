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

import assert from "node:assert/strict";
import { test } from "node:test";
import { Code } from "@apachedubbo/dubbo";
import {
  createJavaInterfaceClient,
  defineJavaInterface,
  javaUnary,
} from "@apachedubbo/dubbo-node";

const serviceName = "org.apache.dubbo.js.interop.HessianTypesService";
const statusType = serviceName + "$Status";
const valuesType = serviceName + "$Values";
const entryType = serviceName + "$Entry";
const decimalType = "java.math.BigDecimal";
const integerType = "java.math.BigInteger";
const instantType = "java.time.Instant";
const statusSchema = { kind: "enum", className: statusType };
const limitFields = { threshold: decimalType };
const entrySchema = {
  kind: "polymorphic",
  discriminator: "kind",
  variants: {
    limit: {
      kind: "object",
      className: serviceName + "$Limit",
      fields: limitFields,
    },
    schedule: {
      kind: "object",
      className: serviceName + "$Schedule",
      fields: { startsAt: instantType, repetitions: integerType },
    },
  },
};
limitFields.next = entrySchema;
const valuesSchema = {
  kind: "object",
  className: valuesType,
  fields: {
    concrete: entrySchema.variants.limit,
    status: statusSchema,
    decimal: decimalType,
    integer: integerType,
    instant: instantType,
    longs: "[[J",
    names: "[[[Ljava.lang.String;",
    decimals: "[[Ljava.math.BigDecimal;",
    entries: {
      kind: "array",
      className: "[[L" + entryType + ";",
      element: {
        kind: "array",
        className: "[L" + entryType + ";",
        element: entrySchema,
      },
    },
    primary: entrySchema,
    secondary: entrySchema,
  },
};

const service = defineJavaInterface(serviceName, {
  echoStatus: echo("echoStatus", statusType, statusSchema),
  echoDecimal: echo("echoDecimal", decimalType),
  echoDecimalLegacy: javaUnary({
    method: "echoDecimal",
    parameterTypes: [decimalType],
    returnType: decimalType,
  }),
  echoInteger: echo("echoInteger", integerType),
  echoInstant: echo("echoInstant", instantType),
  echoInts: echo("echoInts", "[[I"),
  echoValues: echo("echoValues", valuesType, valuesSchema),
  javaValues: javaUnary({
    method: "javaValues",
    parameterTypes: [],
    returnType: valuesType,
    returnSchema: valuesSchema,
  }),
});

export function registerHessianTypeTests(connection) {
  const client = () =>
    createJavaInterfaceClient(service, {
      ...connection(),
      encoding: "wrapper",
      timeoutMs: 5000,
    });

  test("Hessian2 Java types round-trip enums by constant name", async () => {
    const sdk = client();
    assert.equal(await sdk.echoStatus("PAUSED"), "PAUSED");
    assert.equal(await sdk.echoStatus("READY"), "READY");
    assert.equal(await sdk.echoStatus(null), null);
    await assert.rejects(sdk.echoStatus(1), { code: Code.InvalidArgument });
  });

  test("Hessian2 Java types round-trip scaled BigDecimal strings", async () => {
    const sdk = client();
    const decimal = "-12345678901234567890.001200";
    assert.equal(await sdk.echoDecimal(decimal), decimal);
    assert.deepEqual(
      await sdk.echoDecimalLegacy({
        $class: decimalType,
        $: { value: decimal },
      }),
      { value: decimal }
    );
    await assert.rejects(sdk.echoDecimal("0x123"), {
      code: Code.InvalidArgument,
    });
  });

  test("Hessian2 Java types round-trip BigInteger magnitudes and signs", async () => {
    const sdk = client();
    for (const value of [
      0n,
      1n,
      0xffffffffn,
      (1n << 160n) + 0x80000000n,
      -((1n << 160n) + 0xffffffffn),
    ]) {
      assert.equal(await sdk.echoInteger(value), value);
    }
  });

  test("Hessian2 Java types round-trip nanosecond Instant values", async () => {
    const sdk = client();
    for (const value of [
      { epochSecond: 1704067200n, nano: 1 },
      { epochSecond: -123n, nano: 987654321 },
      { epochSecond: -31557014167219200n, nano: 0 },
      { epochSecond: 31556889864403199n, nano: 999999999 },
    ]) {
      assert.deepEqual(await sdk.echoInstant(value), value);
    }
    await assert.rejects(sdk.echoInstant({ epochSecond: 1n, nano: 1e9 }), {
      code: Code.InvalidArgument,
    });
  });

  test("Hessian2 Java types round-trip ragged multidimensional arrays", async () => {
    const sdk = client();
    const row = [1, -2, 3];
    const matrix = [row, [], null, [-2147483648, 2147483647], row];
    const result = await sdk.echoInts(matrix);
    assert.deepEqual(result, matrix);
    assert.equal(result[0], result[4]);
  });

  test("Hessian2 Java types resolve interface DTO variants inside values and arrays", async () => {
    const sdk = client();
    const expected = values();
    const fromJava = await sdk.javaValues();
    assert.deepEqual(fromJava, expected);
    assertGraph(fromJava);

    expected.status = "PAUSED";
    expected.decimals.push(["230.000", null]);
    expected.primary.threshold = "41.020";
    expected.secondary.repetitions = -(1n << 110n);
    const echoed = await sdk.echoValues(expected);
    assert.deepEqual(echoed, expected);
    assertGraph(echoed);
    await assert.rejects(
      sdk.echoValues({ ...expected, primary: { kind: "unknown" } }),
      {
        code: Code.InvalidArgument,
      }
    );
  });
}

function values() {
  const limit = { kind: "limit", threshold: "34.00" };
  limit.next = limit;
  const schedule = {
    kind: "schedule",
    startsAt: { epochSecond: 1704067200n, nano: 123 },
    repetitions: 1n << 100n,
  };
  return {
    concrete: limit,
    status: "READY",
    decimal: "1.20E+22",
    integer: -12345678901234567890123456789n,
    instant: { epochSecond: -123n, nano: 987654321 },
    longs: [[-(1n << 63n), (1n << 63n) - 1n], [], null],
    names: [[["A", "界"], null], []],
    decimals: [["0.0000"], null],
    primary: limit,
    secondary: schedule,
    entries: [[limit, schedule], [], null],
  };
}

function echo(method, type, schema = type) {
  return javaUnary({
    method,
    parameterTypes: [type],
    parameterSchemas: [schema],
    returnType: type,
    returnSchema: schema,
  });
}

function assertGraph(result) {
  assert.equal(result.primary.next, result.primary);
  assert.equal(result.concrete, result.primary);
  assert.equal(result.entries[0][0], result.primary);
  assert.equal(result.entries[0][1], result.secondary);
}
