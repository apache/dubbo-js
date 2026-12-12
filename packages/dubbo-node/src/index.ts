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
export type { TripleTransportOptions } from "./grpc-transport.js";
export {
  createJavaInterfaceClient,
  defineJavaInterface,
  javaUnary,
} from "./java-interface-client.js";
export type {
  JavaInterface,
  JavaInterfaceClient,
  JavaInterfaceClientOptions,
  JavaUnaryMethod,
} from "./java-interface-client.js";
export type { JavaTypeSchema } from "./java-hessian.js";
export type { HessianDecodeLimits } from "./hessian-options.js";
export type { JavaInstant } from "./java-hessian-values.js";
export { createDubboTransport } from "./dubbo-transport.js";
export { compressionBrotli, compressionGzip } from "./compression.js";
export { dubboNodeAdapter } from "./dubbo-node-adapter.js";

export {
  universalRequestFromNodeRequest,
  universalResponseToNodeResponse,
} from "./node-universal-handler.js";

export { createNodeHttpClient } from "./node-universal-client.js";
export { Http2SessionManager } from "./http2-session-manager.js";
export { createDubbo, DubboApplication } from "./microservice/application.js";
export { accessLog } from "./microservice/rpc-observer.js";
export type { UnaryCacheOptions, UnaryValidator, UnaryFallback } from "./microservice/unary-policy.js";
export type { CallPolicy, CallPolicyListener, SelectionListener, SelectionEvent, PolicyOrigin, PolicySource, PolicyValue } from "./microservice/call-policy.js";
export type { FailbackPhase } from "./microservice/failback.js";
export type { ClusterStrategy, ResultMerger, MergeErrors } from "./microservice/cluster.js";
export type { BasicAuth, RpcAuth, RpcAuthContext, RpcAuthHook, RpcAuthenticator, RpcFilter, RpcFilterContext } from "./microservice/rpc-filters.js";
export type { RpcObserver, RpcOperation, RpcOutcome, RpcSpan, TraceHeaders } from "./microservice/rpc-observer.js";
export type {
  ConsumerConfig,
  DubboOptions,
  DubboAddress,
  DubboCallOptions,
  JavaReferenceConfig,
  ProtocolConfig,
  ProviderConfig,
  ReferenceConfig,
  ReferenceMethodConfig,
  ServiceConfig,
  ServiceMethodConfig,
} from "./microservice/application.js";
export type { TlsIdentity } from "./microservice/tls-server.js";
export type { ConfigCenterOptions, PropertySource } from "./microservice/config-center.js";
export type { MetadataReportConfig, MetadataReportStatus } from "./microservice/metadata-report.js";
export type { TripleConfig } from "./microservice/protocol-limits.js";
export type { ReexportConfig, ServiceHandle, ServicePhase } from "./microservice/service-lifecycle.js";
export type {
  ClientTlsOptions,
  ConnectionOptions,
  ConnectionStatus,
} from "./microservice/connections.js";
export type { LoadBalance, LoadBalanceSelector } from "./microservice/load-balance.js";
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
export type { ServiceSubscription } from "./microservice/discovery.js";
export type { DiscoveryCacheOptions } from "./microservice/discovery-cache.js";
export type { ServiceEndpoint, ServiceIdentity } from "./microservice/metadata.js";
export type {
  RegistryConfig,
  RegistryInstance,
  RegistryPollStatus,
} from "./microservice/registry.js";
