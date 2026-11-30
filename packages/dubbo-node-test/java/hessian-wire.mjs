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
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  decodeHessian,
  encodeHessian,
} from "../../dubbo-node/dist/esm/java-hessian.js";

const listType = "java.util.List";
const setType = "java.util.LinkedHashSet";
const setSchema = { kind: "set", element: "int" };
const stringType = "java.lang.String";
const decimalSchema = {
  kind: "list",
  element: { kind: "object", className: "java.math.BigDecimal" },
};

const hex = (value) => Buffer.from(value.replaceAll(/\s/g, ""), "hex");
const joinBytes = (...parts) =>
  Buffer.concat(
    parts.map((part) => (typeof part === "string" ? hex(part) : part))
  );
const setTypeBytes = Buffer.from([setType.length, ...Buffer.from(setType)]);
const ascii = Buffer.alloc(32767, "a");
const unicodeSuffix = "eda0bd edb880 e6b189 c3a9";
const binary = Buffer.from(Array.from({ length: 8200 }, (_, i) => i % 251));

const map = new Map();
map.set("self", map);

function samples() {
  return [
    {
      name: "compact-int",
      value: [
        -2147483648, -262145, -262144, -2049, -2048, -17, -16, 47, 48, 2047,
        2048, 262143, 262144, 2147483647,
      ],
      type: listType,
      bytes: hex(
        "58 9e 4980000000 49fffbffff d00000 d3f7ff c000 c7ef 80 bf c830 cfff d40800 d7ffff 4900040000 497fffffff"
      ),
    },
    {
      name: "compact-long",
      value: [
        -(2n ** 63n),
        -2147483649n,
        -2147483648n,
        -262145n,
        -262144n,
        -2049n,
        -2048n,
        -9n,
        -8n,
        15n,
        16n,
        2047n,
        2048n,
        262143n,
        262144n,
        2147483647n,
        2147483648n,
        2n ** 63n - 1n,
      ],
      type: listType,
      bytes: hex(
        "58 a2 4c8000000000000000 4cffffffff7fffffff 5980000000 59fffbffff 380000 3bf7ff f000 f7f7 d8 ef f810 ffff 3c0800 3fffff 5900040000 597fffffff 4c0000000080000000 4c7fffffffffffffff"
      ),
    },
    {
      name: "signed-double-list",
      value: [Number.NaN, -0],
      type: listType,
      bytes: hex("7a 447ff8000000000000 448000000000000000"),
      javaBytes: hex("7a 447ff8000000000000 5b"),
      javaValue: [Number.NaN, 0],
    },
    {
      name: "signed-double",
      value: -0,
      type: "double",
      bytes: hex("448000000000000000"),
      javaBytes: hex("5b"),
      javaValue: 0,
    },
    {
      name: "dubbo-compact-double",
      value: 1.25,
      type: "double",
      bytes: hex("5f000004e2"),
    },
    {
      name: "caucho-compact-float",
      // Caucho §4.4.5 describes this as binary32 1.25. Dubbo uses millis.
      bytes: hex("5f3fa00000"),
      value: 1_067_450.368,
    },
    {
      name: "dubbo-int32-long",
      type: "long",
      value: 300_000n,
      bytes: hex("59000493e0"),
    },
    {
      name: "caucho-int32-long",
      // §4.7.4 uses 4c with four payload bytes. The grammar uses 59.
      bytes: hex("4c000493e0"),
      rejected: true,
    },
    {
      name: "unicode",
      value: "é汉😀\0",
      type: stringType,
      bytes: hex("05 c3a9 e6b189 eda0bd edb880 00"),
    },
    {
      name: "chunked-unicode",
      value: "a".repeat(32767) + "😀汉é",
      type: stringType,
      bytes: joinBytes("527fff", ascii, "04", unicodeSuffix),
    },
    {
      name: "utf8-supplementary-codepoint",
      // Both readers expect the two encoded UTF-16 surrogate code units.
      bytes: hex("02 f09f9880"),
      rejected: true,
    },
    {
      name: "chunked-binary",
      value: binary,
      type: "[B",
      bytes: joinBytes(
        "410ffd",
        binary.subarray(0, 4093),
        "410ffd",
        binary.subarray(4093, 8186),
        "2e",
        binary.subarray(8186)
      ),
      javaBytes: joinBytes(
        "411ffd",
        binary.subarray(0, 8189),
        "2b",
        binary.subarray(8189)
      ),
    },
    {
      name: "dubbo-binary-chunks",
      bytes: hex("410003616263 42000164"),
      value: Buffer.from("abcd"),
      javaBytes: hex("2461626364"),
    },
    {
      name: "caucho-binary-chunks",
      // §4.1 uses b (62) for this continuation. The grammar uses A (41).
      bytes: hex("620003616263 42000164"),
      rejected: true,
    },
    {
      name: "fixed-list",
      value: [1, 2, 3, 4, 5, 6, 7, 8],
      type: listType,
      bytes: hex("5898 91 92 93 94 95 96 97 98"),
    },
    {
      name: "fixed-typed-list",
      value: new Set([1, 2, 3, 4, 5, 6, 7, 8]),
      type: setType,
      schema: setSchema,
      bytes: joinBytes("56", setTypeBytes, "98 91 92 93 94 95 96 97 98"),
    },
    {
      name: "variable-list",
      value: [1, 2],
      bytes: hex("57 91 92 5a"),
      javaBytes: hex("57 91 92 5a"),
    },
    {
      name: "variable-typed-list",
      value: [1, 2],
      bytes: hex("55 045b696e74 91 92 5a"),
      javaBytes: hex("55 045b696e74 91 92 5a"),
    },
    {
      name: "variable-set",
      value: new Set([1, 2]),
      schema: setSchema,
      bytes: joinBytes("55", setTypeBytes, "91 92 5a"),
      javaBytes: joinBytes("55", setTypeBytes, "91 92 5a"),
    },
    {
      name: "variable-list-references",
      bytes: hex("7b 55 045b696e74 91 92 5a 5191 719093"),
      javaBytes: hex("7b 55 045b696e74 91 92 5a 5191 719093"),
      verify(value) {
        assert.deepEqual(value, [[1, 2], [1, 2], [3]]);
        assert.equal(value[0], value[1]);
      },
    },
    {
      name: "value-reference",
      value: [map, map],
      type: listType,
      bytes: hex("7a 48 0473656c66 5191 5a 5191"),
      verify(value) {
        assert.equal(value.length, 2);
        assert.equal(value[0].self, value[0]);
        assert.equal(value[0], value[1]);
      },
    },
    {
      name: "class-reference",
      value: [{ value: "1.20" }, { value: "2.30" }],
      type: listType,
      schema: decimalSchema,
      bytes: hex(
        "7a 43146a6176612e6d6174682e426967446563696d616c 910576616c7565 6004312e3230 6004322e3330"
      ),
    },
    {
      name: "type-reference",
      value: [new Set([1, 2]), new Set([3])],
      type: listType,
      schema: { kind: "list", element: setSchema },
      bytes: joinBytes("7a 72", setTypeBytes, "91 92 71 90 93"),
    },
  ];
}

export function registerHessianWireTests(runJava, getBuildDirectory) {
  test("Hessian2 byte vectors interoperate with the Dubbo Java serializer", async (t) => {
    const directory = await mkdtemp(join(getBuildDirectory(), "hessian-wire-"));
    try {
      const vectors = samples();
      for (const vector of vectors) {
        let bytes = vector.bytes;
        if (vector.type !== undefined) {
          bytes = Buffer.from(
            encodeHessian(vector.value, vector.type, vector.schema)
          );
          assertBytes(bytes, vector.bytes, vector.name + " JS encoding");
        }
        await writeFile(join(directory, "js-" + vector.name), bytes);
      }
      await runJava(directory);

      for (const vector of vectors) {
        await t.test(vector.name, async () => {
          const decode = (bytes) => decodeHessian(bytes, vector.schema);
          if (vector.rejected) {
            assert.throws(() => decode(vector.bytes));
            return;
          }
          const verify =
            vector.verify ?? ((value) => assert.deepEqual(value, vector.value));
          verify(decode(vector.bytes));

          if (vector.type !== undefined || vector.javaBytes !== undefined) {
            const bytes = await readFile(
              join(directory, "java-" + vector.name)
            );
            assertBytes(
              bytes,
              vector.javaBytes ?? vector.bytes,
              "Java encoding"
            );
            if ("javaValue" in vector) {
              assert.deepEqual(decode(bytes), vector.javaValue);
            } else {
              verify(decode(bytes));
            }
          }
        });
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}

function assertBytes(actual, expected, label) {
  if (actual.equals(expected)) return;
  const mismatch = actual.findIndex((byte, index) => byte !== expected[index]);
  const offset = mismatch === -1 ? actual.length : mismatch;
  const fragment = (bytes) =>
    bytes.subarray(offset, offset + 12).toString("hex");
  assert.fail(
    `${label} differs at offset ${offset}\n` +
      `Actual ${fragment(actual)}, expected ${fragment(expected)}`
  );
}
