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

import { acceptsResponse, isWrapperType, intersectContentTypes, methodContentTypes, checkContentType, resolveTransportFormat } from "./content-type.js";
import { parseContentType as grpc } from "../protocol-grpc/content-type.js";
import { parseContentType as web } from "../protocol-grpc-web/content-type.js";
import { parseContentType as http } from "../protocol-triple/content-type.js";

describe("Triple Content-Type", () => {
  it("intersects aliases, scopes and RPC kinds without enabling extra protocols", () => {
    const allowed = intersectContentTypes(
      ["application/grpc", "application/json", "application/grpc-web"],
      ["application/grpc+proto", "application/proto", "application/json"]
    );
    expect(allowed).toEqual(["application/grpc+proto", "application/json"]);
    expect(methodContentTypes(allowed, false)).toEqual(["application/grpc+proto"]);
    expect(() => methodContentTypes(["application/proto"], false)).toThrow();
    expect(() => intersectContentTypes(["application/json"], ["application/grpc+json"])).toThrow();
    expect(() => intersectContentTypes([])).toThrow();
  });

  it("reserves the Wrapper media type for Hessian Java interface calls", () => {
    const wrapper = "application/triple+wrapper";
    for (const suffix of ["", ";serialization=hessian2", '; Serialization = "HESSIAN4"']) {
      expect(isWrapperType(wrapper + suffix)).toBeTrue();
      expect(grpc(wrapper + suffix)).toBeUndefined();
    }
    for (const suffix of [";serialization=unknown", ";serialization=hessian2;serialization=hessian2", "; charset=utf8"])
      expect(isWrapperType(wrapper + suffix)).toBeFalse();
  });

  it("applies the most specific acceptable response media range", () => {
    expect(acceptsResponse("*/*, application/json; q=0", "application/json")).toBeFalse();
    expect(acceptsResponse("application/*; q=0, application/json; q=0.5", "application/json")).toBeTrue();
    expect(acceptsResponse("text/plain", "application/json")).toBeFalse();
  });

  it("recognizes UTF-8 without confusing framing protocols", () => {
    const charset = ' ; CHARSET = "UTF-8"';
    expect(grpc("Application/Grpc+Json" + charset)).toEqual({ binary: false });
    expect(web("application/grpc-web+json" + charset)).toEqual({ text: false, binary: false });
    expect(http("application/json" + charset)).toEqual({ stream: false, binary: false });
    expect(http("application/connect+json" + charset)).toEqual({ stream: true, binary: false });
    for (const type of [
      "application/grpc-web", "application/grpc+jsonx", "application/grpc+json;charset=GBK",
      "application/grpc+json;charset=utf8;charset=utf8", "application/grpc+proto;charset=utf8",
      "application/grpc+json,application/grpc+proto", "application/grpc+json;unknown=x",
    ]) expect(grpc(type)).toBeUndefined();
  });

  it("keeps legacy defaults and rejects conflicting options before dispatch", () => {
    expect(resolveTransportFormat("http", {}, false)).toEqual({
      useBinaryFormat: false, explicitContentType: false,
    });
    expect(resolveTransportFormat("grpc", { useBinaryFormat: false }, true).useBinaryFormat).toBeFalse();
    expect(resolveTransportFormat("grpc", {
      contentType: "application/grpc", useBinaryFormat: true,
    }, true).useBinaryFormat).toBeTrue();
    expect(() => resolveTransportFormat("grpc", {
      contentType: "application/grpc+json", useBinaryFormat: true,
    }, true)).toThrowError(/conflicts/);
    expect(() => resolveTransportFormat("grpc-web", {
      contentType: "application/grpc-web-text",
    }, true)).toThrowError(/unsupported/);
    expect(() => resolveTransportFormat("http", {
      contentType: "application/grpc+json",
    }, false)).toThrowError(/unsupported/);
  });

  it("accepts equivalent binary aliases and rejects missing or unframed responses", () => {
    checkContentType("grpc", new Headers({ "Content-Type": "application/grpc" }), true, "response");
    for (const headers of [new Headers(), new Headers({ "Content-Type": "application/json" })]) {
      expect(() => checkContentType("grpc", headers, false, "response")).toThrowError(/response/);
    }
  });
});
