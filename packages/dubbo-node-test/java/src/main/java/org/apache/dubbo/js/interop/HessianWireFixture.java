/*
 * Licensed to the Apache Software Foundation (ASF) under one or more
 * contributor license agreements.  See the NOTICE file distributed with
 * this work for additional information regarding copyright ownership.
 * The ASF licenses this file to You under the Apache License, Version 2.0
 * (the "License"); you may not use this file except in compliance with
 * the License.  You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

package org.apache.dubbo.js.interop;

import com.alibaba.com.caucho.hessian.io.Hessian2Input;
import com.alibaba.com.caucho.hessian.io.Hessian2Output;

import org.apache.dubbo.common.serialize.hessian2.Hessian2ObjectInput;
import org.apache.dubbo.common.serialize.hessian2.Hessian2ObjectOutput;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;

final class HessianWireFixture {
    private HessianWireFixture() {}

    static void verify(Path directory) throws IOException {
        System.out.println("HESSIAN_LITE_VERSION " + Hessian2Input.class.getPackage().getImplementationVersion());
        exchange(directory, "compact-int", new ArrayList<>(List.of(
                Integer.MIN_VALUE, -262145, -262144, -2049, -2048, -17, -16, 47, 48, 2047,
                2048, 262143, 262144, Integer.MAX_VALUE)));
        exchange(directory, "compact-long", new ArrayList<>(List.of(
                Long.MIN_VALUE, -2147483649L, -2147483648L, -262145L, -262144L, -2049L, -2048L, -9L,
                -8L, 15L, 16L, 2047L, 2048L, 262143L, 262144L, 2147483647L, 2147483648L, Long.MAX_VALUE)));
        exchange(directory, "signed-double-list", new ArrayList<>(List.of(Double.NaN, -0.0d)));
        exchange(directory, "signed-double", -0.0d);
        exchange(directory, "dubbo-compact-double", 1.25d);
        assertValue("caucho-compact-float", 1_067_450.368d, read(directory, "caucho-compact-float"));
        exchange(directory, "dubbo-int32-long", 300_000L);
        // Hessian Lite treats 4c as a full long and uses -1 for missing bytes.
        assertValue("caucho-int32-long", 1_288_490_171_956_991L, read(directory, "caucho-int32-long"));

        exchange(directory, "unicode", "é汉😀\0");
        exchange(directory, "chunked-unicode", "a".repeat(32767) + "😀汉é");
        assertRejected(directory, "utf8-supplementary-codepoint");
        byte[] binary = new byte[8200];
        for (int i = 0; i < binary.length; i++) {
            binary[i] = (byte) (i % 251);
        }
        exchange(directory, "chunked-binary", binary);
        exchange(directory, "dubbo-binary-chunks", "abcd".getBytes(StandardCharsets.UTF_8));
        assertRejected(directory, "caucho-binary-chunks");

        List<Integer> fixed = List.of(1, 2, 3, 4, 5, 6, 7, 8);
        exchange(directory, "fixed-list", new ArrayList<>(fixed));
        exchange(directory, "fixed-typed-list", new LinkedHashSet<>(fixed));
        verifyVariableCollection(directory, "variable-list", null);
        verifyVariableCollection(directory, "variable-set", LinkedHashSet.class.getName());
        assertValue("variable-typed-list", new int[] {1, 2}, read(directory, "variable-typed-list"));
        writeVariableList(directory, "variable-typed-list", "[int");
        verifyVariableReferences(directory);

        verifyValueReference(directory);
        exchange(directory, "class-reference", new ArrayList<>(List.of(
                new BigDecimal("1.20"), new BigDecimal("2.30"))));
        exchange(directory, "type-reference", new ArrayList<>(List.of(
                new LinkedHashSet<>(List.of(1, 2)), new LinkedHashSet<>(List.of(3)))));
        System.out.println("JAVA_HESSIAN_WIRE_OK");
    }

    private static void exchange(Path directory, String name, Object expected) throws IOException {
        assertValue(name, expected, read(directory, name));
        write(directory, name, expected);
    }

    private static Object read(Path directory, String name) throws IOException {
        byte[] bytes = Files.readAllBytes(directory.resolve("js-" + name));
        return new Hessian2ObjectInput(new ByteArrayInputStream(bytes)).readObject();
    }

    private static void write(Path directory, String name, Object value) throws IOException {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        Hessian2ObjectOutput output = new Hessian2ObjectOutput(bytes);
        output.writeObject(value);
        output.flushBuffer();
        Files.write(directory.resolve("java-" + name), bytes.toByteArray());
    }

    private static void verifyVariableCollection(Path directory, String name, String type) throws IOException {
        // In Hessian Lite 4.0.5 it tries to decode each scalar as a collection.
        try {
            read(directory, name);
            throw new AssertionError(name + " unexpectedly decoded through ObjectInput");
        } catch (IOException expected) {
            if (!expected.getMessage().contains("expected list at java.lang.Integer")) {
                throw expected;
            }
        }

        byte[] bytes = Files.readAllBytes(directory.resolve("js-" + name));
        Hessian2Input input = new Hessian2Input(new ByteArrayInputStream(bytes));
        assertValue(name + " tag", type == null ? 0x57 : 0x55, input.readListStart());
        if (type != null) {
            assertValue(name + " type", type, input.readType());
        }
        List<Integer> values = new ArrayList<>();
        while (!input.isEnd()) {
            values.add(input.readInt());
        }
        input.readListEnd();
        assertValue(name + " elements", List.of(1, 2), values);
        writeVariableList(directory, name, type);
    }

    private static void writeVariableList(Path directory, String name, String type) throws IOException {
        // Dubbo's ObjectOutput writes known-length collections. Use its
        // Hessian Lite writer to produce the protocol's indefinite form.
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        Hessian2Output output = new Hessian2Output(bytes);
        output.writeListBegin(-1, type);
        output.writeInt(1);
        output.writeInt(2);
        output.writeListEnd();
        output.flush();
        Files.write(directory.resolve("java-" + name), bytes.toByteArray());
    }

    private static void verifyVariableReferences(Path directory) throws IOException {
        String name = "variable-list-references";
        List<?> decoded = (List<?>) read(directory, name);
        assertValue(name + " first array", new int[] {1, 2}, decoded.get(0));
        if (decoded.get(0) != decoded.get(1)) {
            throw new AssertionError(name + " lost a value reference");
        }
        assertValue(name + " last array", new int[] {3}, decoded.get(2));

        int[] first = {1, 2};
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        Hessian2Output output = new Hessian2Output(bytes);
        output.addRef(List.of(first));
        output.writeListBegin(3, null);
        output.addRef(first);
        output.writeListBegin(-1, "[int");
        output.writeInt(first[0]);
        output.writeInt(first[1]);
        output.writeListEnd();
        output.writeObject(first);
        output.writeObject(new int[] {3});
        output.flush();
        Files.write(directory.resolve("java-" + name), bytes.toByteArray());
    }

    private static void verifyValueReference(Path directory) throws IOException {
        List<?> decoded = (List<?>) read(directory, "value-reference");
        Map<?, ?> shared = (Map<?, ?>) decoded.get(0);
        if (decoded.size() != 2 || shared != decoded.get(1) || shared != shared.get("self")) {
            throw new AssertionError("value-reference lost an alias or cycle");
        }
        Map<String, Object> graph = new HashMap<>();
        graph.put("self", graph);
        write(directory, "value-reference", new ArrayList<>(List.of(graph, graph)));
    }

    private static void assertValue(String name, Object expected, Object actual) {
        if (!Objects.deepEquals(expected, actual)) {
            throw new AssertionError(name + " decoded to " + actual + ", expected " + expected);
        }
    }

    private static void assertRejected(Path directory, String name) throws IOException {
        byte[] bytes = Files.readAllBytes(directory.resolve("js-" + name));
        try {
            new Hessian2ObjectInput(new ByteArrayInputStream(bytes)).readObject();
        } catch (IOException | RuntimeException expected) {
            return;
        }
        throw new AssertionError(name + " was unexpectedly accepted");
    }
}
