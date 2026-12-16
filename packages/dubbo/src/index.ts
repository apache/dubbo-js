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

export {
  DubboError,
  dubboErrorDetails,
  dubboErrorFromReason,
} from "./dubbo-error.js";
export type { TripleCodec } from "./protocol/triple-codec.js";
export type { CustomContentType, IdlContentType, GrpcContentType, GrpcWebContentType, UnaryContentType, WrapperContentType } from "./protocol/content-type.js";
export { Code } from "./code.js";
export {
  encodeBinaryHeader,
  decodeBinaryHeader,
  appendHeaders,
} from "./http-headers.js";
export { createClient } from "./promise-client.js";
export type { Client, ClientMethod } from "./promise-client.js";
export type { CallOptions, HeadersInit } from "./call-options.js";
export type { RpcMetrics } from "./protocol/rpc-metrics.js";
export type { Transport } from "./transport.js";
export type {
  Interceptor,
  UnaryRequest,
  UnaryResponse,
  StreamRequest,
  StreamResponse,
} from "./interceptor.js";

export type {
  ServiceImpl,
  MethodImpl,
  HandlerContext,
} from "./implementation.js";
export { createDubboRouter } from "./router.js";
export type { DubboRouter, DubboRouterOptions } from "./router.js";
export { createHandlerContext } from "./implementation.js";
export { cors } from "./cors.js";

export { createRouterTransport } from "./router-transport.js";
