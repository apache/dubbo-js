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

import type { HeadersInit } from "../call-options.js";
import { Code } from "../code.js";
import { DubboError } from "../dubbo-error.js";

// Keep capture groups stable for the protocol parsers and route matchers.
// Only JSON accepts a charset. Do not ignore duplicate or unknown parameters.
const charset = String.raw`(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-?8|"utf-?8"))?`;
const json = `(json)${charset}`;
function mediaType(subtype: string): RegExp {
  return new RegExp(`^[ \\t]*application/${subtype}[ \\t]*$`, "i");
}
export const grpc = mediaType(`grpc(?:\\+(?:${json}|proto))?`);
export const grpcWeb = mediaType(`grpc-web(-text)?(?:\\+(?:${json}|proto))?`);
export const connect = mediaType(`(connect\\+)?(?:${json}|(proto))`);
export const unary = mediaType(`(?:${json}|proto)`);
export const streaming = mediaType(`connect\\+(?:${json}|proto)`);

export type GrpcContentType =
  | "application/grpc"
  | "application/grpc+proto"
  | "application/grpc+json";
export type GrpcWebContentType =
  | "application/grpc-web"
  | "application/grpc-web+proto"
  | "application/grpc-web+json";
export type CustomContentType = `application/vnd.triple.${string}`;
export const customMedia = mediaType("vnd\\.triple\\.[a-z][a-z0-9-]{0,47}");
export function customType(value: string | null | undefined): CustomContentType | undefined {
  return typeof value === "string" && customMedia.test(value)
    ? value.trim().toLowerCase() as CustomContentType : undefined;
}
export function isCustomType(value: string | undefined): value is CustomContentType {
  return customType(value) !== undefined;
}
export type UnaryContentType = "application/json" | "application/proto" | CustomContentType;

export type WrapperContentType =
  | "application/triple+hessian2"
  | "application/triple+wrapper"
  | "application/triple+wrapper; serialization=hessian2"
  | "application/triple+wrapper; serialization=hessian4";

export const wrapperType = "application/triple+wrapper";
export const hessianType = "application/triple+hessian2";
export function wrapperMedia(value: string | null | undefined) {
  if (typeof value !== "string") return undefined;
  if (/^[ \t]*application\/triple\+hessian2[ \t]*$/i.test(value)) return hessianType;
  return isWrapperType(value) ? wrapperType : undefined;
}
export function wrapperHeader(type: typeof wrapperType | typeof hessianType) {
  return type === hessianType ? type : wrapperType + "; serialization=hessian2";
}
export function isWrapperType(value: string | null): value is WrapperContentType {
  return value !== null && /^[ \t]*application\/triple\+(?:hessian2|wrapper(?:[ \t]*;[ \t]*serialization[ \t]*=[ \t]*(?:hessian[24]|"hessian[24]"))?)[ \t]*$/i.test(value);
}

export type IdlContentType = GrpcContentType | UnaryContentType;
export type ProviderContentType =
  | IdlContentType
  | GrpcWebContentType
  | "application/connect+proto"
  | "application/connect+json";

export function normalizeContentType(value: string): ProviderContentType | undefined {
  const native = grpc.exec(value);
  if (native) return native[1] ? "application/grpc+json" : "application/grpc+proto";
  const web = grpcWeb.exec(value);
  if (web && !web[1]) return web[2] ? "application/grpc-web+json" : "application/grpc-web+proto";
  const http = connect.exec(value);
  if (!http) return customType(value);
  if (http[1]) return http[2] ? "application/connect+json" : "application/connect+proto";
  return http[2] ? "application/json" : "application/proto";
}

/** An inner scope can narrow, but never widen, an outer policy. */
export function intersectContentTypes(
  ...scopes: (readonly ProviderContentType[] | undefined)[]
): ProviderContentType[] | undefined {
  let result: ProviderContentType[] | undefined;
  for (const scope of scopes) {
    if (scope === undefined) continue;
    if (!Array.isArray(scope))
      throw new DubboError("expected an array of contentTypes", Code.InvalidArgument);
    const allowed = new Set(scope.map((value) => {
      const type = normalizeContentType(value);
      if (!type) throw new DubboError("unsupported provider contentType", Code.InvalidArgument);
      return type;
    }));
    result = result ? result.filter(t => allowed.has(t)) : Array.from(allowed);
    if (!result.length) throw new DubboError("empty contentTypes intersection", Code.InvalidArgument);
  }
  return result;
}

export function methodContentTypes(types: readonly ProviderContentType[] | undefined, isUnary: boolean) {
  const allowed = types?.filter(t => isUnary ? !streaming.test(t) : !unary.test(t) && !isCustomType(t));
  if (allowed?.length === 0)
    throw new DubboError("no contentTypes available for RPC method", Code.InvalidArgument);
  return allowed;
}

/** Honor the most specific media range, including an explicit q=0 exclusion. */
export function acceptsResponse(accept: string | null, type: string): boolean {
  if (!accept) return true;
  let weight = -1;
  let accepted = false;
  for (const range of accept.toLowerCase().split(",")) {
    const [media, ...params] = range.split(";").map(p => p.trim());
    const rank = media === type ? 2 : media === "application/*" ? 1 : media === "*/*" ? 0 : -1;
    if (rank < 0 || rank <= weight) continue;
    weight = rank;
    const q = Number(params.find(p => /^q\s*=/.test(p))?.split("=")[1] ?? "1");
    accepted = q > 0 && q <= 1;
  }
  return accepted;
}

type Protocol = "grpc" | "grpc-web" | "http";
function binary(protocol: Protocol, value: string | null): boolean | undefined {
  if (value === null) return undefined;
  if (protocol === "grpc-web") {
    const match = grpcWeb.exec(value);
    // The clients only support binary envelopes, without base64 encoding.
    return match && !match[1] ? !match[2] : undefined;
  }
  const match = (protocol === "grpc" ? grpc : unary).exec(value);
  return match ? !match[1] : undefined;
}

/** Resolve a transport option once. Legacy options keep their response policy. */
export function resolveTransportFormat(
  protocol: Protocol,
  options: { contentType?: string; useBinaryFormat?: boolean },
  defaultBinary: boolean
): { useBinaryFormat: boolean; explicitContentType: boolean; customContentType?: CustomContentType } {
  const { contentType, useBinaryFormat } = options;
  if (contentType === undefined) {
    return { useBinaryFormat: useBinaryFormat ?? defaultBinary, explicitContentType: false };
  }
  const custom = protocol === "http" ? customType(contentType) : undefined;
  if (custom) {
    if (useBinaryFormat !== undefined) throw new DubboError("custom contentType conflicts with useBinaryFormat", Code.InvalidArgument);
    return { useBinaryFormat: true, explicitContentType: true, customContentType: custom };
  }
  const selected = binary(protocol, contentType);
  if (selected === undefined) {
    throw new DubboError(`unsupported ${protocol} transport contentType`, Code.InvalidArgument);
  }
  if (useBinaryFormat !== undefined && selected !== useBinaryFormat) {
    throw new DubboError("transport contentType conflicts with useBinaryFormat", Code.InvalidArgument);
  }
  return { useBinaryFormat: selected, explicitContentType: true };
}

/** Validate user headers before the protocol writes its own Content-Type. */
export function checkUserContentType(
  protocol: Protocol,
  input: HeadersInit | undefined,
  binary: boolean,
  custom?: CustomContentType
) {
  if (input === undefined) return;
  const headers = new Headers(input);
  if (headers.has("content-type")) {
    checkContentType(protocol, headers, binary, "request", custom);
  }
}

/** Check the final request after interceptors, or a successful response before decoding. */
export function checkContentType(
  protocol: Protocol,
  headers: Headers,
  expectedBinary: boolean,
  direction: "request" | "response",
  custom?: CustomContentType
): void {
  if (protocol === "http" && direction === "request") {
    const media = custom ?? (expectedBinary ? "application/proto" : "application/json");
    if (!acceptsResponse(headers.get("accept"), media)) {
      throw new DubboError("Accept conflicts with HTTP contentType", Code.InvalidArgument);
    }
    headers.set("accept", media);
  }
  if (custom ? customType(headers.get("content-type")) !== custom :
      binary(protocol, headers.get("content-type")) !== expectedBinary) {
    throw new DubboError(
      `unexpected ${protocol} ${direction} Content-Type`,
      direction === "request" ? Code.InvalidArgument : Code.DataLoss,
      direction === "request" ? undefined : headers
    );
  }
}
