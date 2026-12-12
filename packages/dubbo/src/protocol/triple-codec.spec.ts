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

import { MethodKind, StringValue } from "@bufbuild/protobuf";
import { Code } from "../code.js";
import {
  checkContentType,
  customType,
  methodContentTypes,
  resolveTransportFormat,
  wrapperMedia,
} from "./content-type.js";
import {
  codecSerializers,
  registerTripleCodecs,
  requireTripleCodec,
  type TripleCodec,
} from "./triple-codec.js";

describe("Triple HTTP codec extensions", () => {
  const type = "application/vnd.triple.sample";
  const codec: TripleCodec = {
    contentType: type,
    serialize: (message) => message.toBinary(),
    parse: (target, bytes) => target.fromBinary(bytes),
  };
  const method = {
    name: "Say",
    kind: MethodKind.Unary,
    I: StringValue,
    O: StringValue,
  } as const;
  const limits = { readMaxBytes: 5, writeMaxBytes: 5 };

  it("resolves only exact, bounded HTTP names", () => {
    expect(customType(" Application/VND.Triple.Sample ")).toBe(type);
    for (const name of [
      "",
      "1x",
      "x.y",
      "x/y",
      "x; charset=utf8",
      "a,b",
      "x".repeat(49),
    ]) {
      expect(customType("application/vnd.triple." + name)).toBeUndefined();
    }
    expect(
      resolveTransportFormat("http", { contentType: type }, false)
        .customContentType
    ).toBe(type);
    for (const protocol of ["grpc", "grpc-web"] as const) {
      expect(() =>
        resolveTransportFormat(protocol, { contentType: type }, true)
      ).toThrow();
    }
    expect(() =>
      resolveTransportFormat(
        "http",
        { contentType: type, useBinaryFormat: true },
        false
      )
    ).toThrow();
    expect(methodContentTypes([type, "application/grpc+proto"], false)).toEqual(
      ["application/grpc+proto"]
    );
    expect(() => methodContentTypes([type], false)).toThrow();
    expect(wrapperMedia("application/triple+hessian2")).toBe(
      "application/triple+hessian2"
    );
    expect(
      wrapperMedia("application/triple+hessian2;serialization=hessian2")
    ).toBeUndefined();
    expect(wrapperMedia("application/hessian2")).toBeUndefined();
  });

  it("rejects aliases, built-in replacement and duplicate or missing registrations", () => {
    const registry = registerTripleCodecs([codec]);
    expect(() => registerTripleCodecs([codec, codec])).toThrow();
    expect(() =>
      registerTripleCodecs([
        { ...codec, contentType: "application/json" } as unknown as TripleCodec,
      ])
    ).toThrow();
    expect(() => requireTripleCodec(registerTripleCodecs(), type)).toThrow();
    expect(requireTripleCodec(registry, type).contentType).toBe(type);
    const headers = new Headers({
      "content-type": type,
      accept: "*/*, " + type + ";q=0",
    });
    expect(() =>
      checkContentType("http", headers, true, "request", type)
    ).toThrow();
    expect(() =>
      checkContentType(
        "http",
        headers,
        true,
        "response",
        "application/vnd.triple.other"
      )
    ).toThrowMatching((e) => e.code === Code.DataLoss);
  });

  it("enforces byte limits and message identity on both sides", () => {
    const ser = codecSerializers(method, codec, limits);
    const value = new StringValue({ value: "abc" });
    const data = ser.getI(true).serialize(value);
    expect(ser.getO(true).parse(data)).toEqual(value);
    expect(() =>
      ser.getI(true).serialize(new StringValue({ value: "long" }))
    ).toThrowMatching((e) => e.code === Code.ResourceExhausted);
    expect(() => ser.getO(true).parse(new Uint8Array(6))).toThrowMatching(
      (e) => e.code === Code.ResourceExhausted
    );
    const invalid = codecSerializers(
      method,
      { ...codec, parse: () => ({} as never) },
      limits
    );
    expect(() => invalid.getI(true).parse(data)).toThrowMatching(
      (e) => e.code === Code.InvalidArgument
    );
    expect(() => invalid.getO(true).parse(data)).toThrowMatching(
      (e) => e.code === Code.DataLoss
    );
  });
});
