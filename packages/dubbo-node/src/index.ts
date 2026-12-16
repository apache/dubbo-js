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

// Polyfill the Headers API for Node versions < 18
import "./node-headers-polyfill.js";

export { createGrpcWebTransport } from "./grpc-web-transport.js";
export { createGrpcTransport, createTripleTransport } from "./grpc-transport.js";
export type { NodeTransport } from "./node-transport-options.js";
export type { HttpTransportOptions } from "./dubbo-transport.js";
export type { GrpcWebTransportOptions } from "./grpc-web-transport.js";
export type { GrpcTransportOptions, TripleTransportOptions } from "./grpc-transport.js";
export { createHttpTransport } from "./dubbo-transport.js";
export { compressionBrotli, compressionGzip } from "./compression.js";
export { dubboNodeAdapter } from "./dubbo-node-adapter.js";

export {
  universalRequestFromNodeRequest,
  universalResponseToNodeResponse,
} from "./node-universal-handler.js";

export { createNodeHttpClient } from "./node-universal-client.js";
export { Http2SessionManager } from "./http2-session-manager.js";
export { createDubbo, type DubboApplication, type ServiceHandle, type ReferenceHandle, type ServiceSubscription } from './microservice/dubbo.js'
export { DubboConfigError, DubboStateError } from './microservice/validation.js'
export { defineMiddleware, type Middleware, type MiddlewareContext } from './microservice/middleware.js'
export type { DubboOptions, Cluster, LoadBalance, ReferenceOptions, ReferenceClient, RpcOptions, Target, ServiceOptions,
  ListenerOptions, ReexportOptions, Registration } from './microservice/api-types.js'
export type { DubboAddress } from './microservice/runtime-options.js'
export type { RegistryOptions } from './microservice/registry-options.js'
export { accessLog } from "./microservice/rpc-observer.js";
export type { CallPolicy, CallPolicyListener, SelectionListener, SelectionEvent, PolicyOrigin, PolicySource, PolicyValue } from "./microservice/call-policy.js";
export type { FailbackPhase } from "./microservice/failback.js";
export type { ClusterStrategy, ResultMerger, MergeErrors } from "./microservice/cluster.js";
export type { BasicAuth, RpcAuth, RpcAuthContext, RpcAuthHook, RpcAuthenticator } from "./microservice/rpc-filters.js";
export type { RpcObserver, RpcOperation, RpcOutcome, RpcSpan, TraceHeaders } from "./microservice/rpc-observer.js";
export type { TlsIdentity } from "./microservice/tls-server.js";
export type { PropertySource } from "./microservice/config-center.js";
export type { MetadataReportStatus } from "./microservice/metadata-report.js";
export type { TripleConfig } from "./microservice/protocol-limits.js";
export type { ServicePhase } from "./microservice/service-lifecycle.js";
export type {
  ClientTlsOptions,
  ConnectionStatus,
} from "./microservice/connections.js";
export type { LoadBalanceSelector } from "./microservice/load-balance.js";
export type {
  DubboApplicationState,
  DubboEvent,
  DubboReferenceStatus,
  DubboRegistryOperationStatus,
  DubboRegistryStatus,
  DubboServiceStatus,
  DubboSnapshotStatus,
  DubboStatus,
} from "./microservice/observability.js";
export type { DiscoveryCacheOptions } from "./microservice/discovery-cache.js";
export type { ServiceEndpoint, ServiceIdentity } from "./microservice/metadata.js";
export type {
  RegistryInstance,
  RegistryPollStatus,
} from "./microservice/registry.js";
