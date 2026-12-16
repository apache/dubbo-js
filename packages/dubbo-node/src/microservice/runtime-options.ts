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

import type { HeadersInit } from '@apachedubbo/dubbo'
import type { SecureServerOptions } from 'node:http2'
import type { TripleCodec } from '@apachedubbo/dubbo/protocol'
import type { IdlContentType, ProviderContentType, WrapperContentType } from '@apachedubbo/dubbo/protocol'
import type { CallOptions, DubboRouterOptions } from '@apachedubbo/dubbo'
import type { HessianDecodeLimits } from '../hessian-options.js'
import type { JavaInterfaceClientOptions } from '../java-interface-client.js'
import type { CallPolicyListener, SelectionListener } from './call-policy.js'
import type { ClusterStrategy, MergeErrors, ResultMerger } from './cluster.js'
import type { RpcAuth, RpcAuthenticator, RpcFilter } from './rpc-filters.js'
import type { RpcObserver } from './rpc-observer.js'
import type { UnaryCacheOptions, UnaryFallback, UnaryValidator } from './unary-policy.js'
import type { ConfigCenterOptions } from './config-center.js'
import type { ClientTlsOptions, ConnectionOptions } from './connections.js'
import type { DiscoveryCacheOptions } from './discovery-cache.js'
import type { MetadataReportConfig } from './metadata-report.js'
import type { DiscoveryOptions } from './discovery.js'
import type { LoadBalance, LoadBalanceSelector } from './load-balance.js'
import type { DubboEvent } from './observability.js'
import type { RegistryConfig, WatchError } from './registry.js'
import type { TripleConfig } from './protocol-limits.js'

// Internal policy model shared by local configuration and Java property adapters.
export interface ProtocolConfig {
  manual?: boolean
  contentType?: IdlContentType
  contentTypes?: readonly ProviderContentType[]
  name?: 'tri'
  /** Registration default for this listener. An explicit publish option wins. */
  register?: boolean
  /** Public service metadata shared by this listener's exports. */
  parameters?: Readonly<Record<string, string>>
  /** Maximum accepted TCP connections per listener. Zero leaves the Node default. */
  accepts?: number
  triple?: TripleConfig
  /** Prefix for exported business services. Metadata keeps its standard path. */
  contextPath?: string
  host?: string
  port?: number
  advertisedHost?: string
  advertisedPort?: number
  advertisedTls?: boolean
  httpJson?: { port?: number; advertisedPort?: number } | false
  tls?: SecureServerOptions
  router?: DubboRouterOptions
}

export interface ServiceMethodConfig {
  /** Each service and method can narrow the protocol's set of accepted wire formats. */
  contentTypes?: readonly ProviderContentType[]
  /** Ordered request filters, with optional reverse-order completion callbacks. */
  filters?: readonly RpcFilter[]
  /** Append handler observers after the application and broader provider scopes. */
  rpcObservers?: readonly RpcObserver[]
  /** Synchronous validation for unary inputs, after authorization. */
  validate?: UnaryValidator
  deprecated?: boolean
  timeoutMs?: number
  maxTimeoutMs?: number
  /** Default retry count advertised to consumers. */
  retries?: number
  /** Maximum concurrent executions. Zero leaves execution unlimited. */
  executes?: number
  weight?: number
  /** Default load balancer advertised to consumers for this service or method. */
  loadbalance?: string
  parameters?: Readonly<Record<string, string>>
}

export interface ServiceConfig extends ServiceMethodConfig {
  manual?: boolean
  /** Follow group, version and route changes from Dubbo properties after startup. */
  refreshExport?: boolean
  /** Basic credentials or a named local authenticator. Use a protected transport. */
  auth?: RpcAuth
  /** By default executes caps the entire service. In method mode it supplies each method's default. */
  executesScope?: 'service' | 'method'
  /** Select a named provider template from DubboOptions.provider. */
  provider?: string
  /** Require a service token, published in Dubbo metadata. True generates a UUID per export. */
  token?: string | boolean
  /** Discovery interface, for example the Java name when java_package differs. */
  interfaceName?: string
  /** Wire service path, relative to the protocol context. Defaults to the IDL name. */
  path?: string
  /** Use interfaceName instead of the IDL name as the default wire path. */
  useJavaPackageAsPath?: boolean
  /** Also serve and advertise the unprefixed interface route for Java 3.3 discovery. */
  javaDiscoveryAlias?: boolean
  group?: string
  version?: string
  registryIds?: readonly string[]
  protocol?: string
  /** Set false to omit both the RPC route and its registry metadata. */
  export?: boolean
  /** Set false to keep the RPC route private to direct callers. */
  register?: boolean
  /** A positive delay in milliseconds. Zero and -1 export during startup after binding. */
  delayMs?: number
  warmupMs?: number
  tag?: string
  methods?: Readonly<Record<string, ServiceMethodConfig>>
}

export interface ReferenceMethodConfig {
  /** Non-default IDL formats require a direct URL with a compatible provider. */
  contentType?: IdlContentType | WrapperContentType
  /** Report the resolved, redacted policy once per logical call, before dispatch. */
  onSelection?: SelectionListener
  onPolicy?: CallPolicyListener
  /** Ordered request filters, with optional reverse-order completion callbacks. */
  filters?: readonly RpcFilter[]
  /** Append call and attempt observers after the application and broader consumer scopes. */
  rpcObservers?: readonly RpcObserver[]
  /** Validate a unary invocation once, before admission and dispatch. */
  validate?: UnaryValidator
  /** Cache successful, idempotent Protobuf unary responses within this reference. */
  cache?: UnaryCacheOptions | false
  /** Synchronous fallback for idempotent unary calls ending in Unavailable. */
  fallback?: UnaryFallback | false
  /** Target registry zone and optional strict matching for zone-aware references. */
  registryZone?: string
  registryZoneForce?: boolean
  timeoutMs?: number
  retries?: number
  /** Delay before configured retries of dispatched calls, with up to 20% jitter. */
  retryBackoffMs?: number
  idempotent?: boolean
  loadbalance?: LoadBalance | LoadBalanceSelector
  /** Extract a stable key from unary arguments once per logical RPC. */
  hashKeySelector?: (args: readonly unknown[]) => string | undefined
  /** Without a usable key, emit hashFallback and use weighted random, or reject before dispatch. */
  missingHashKey?: 'random' | 'reject'
  /** Result returned when a failback invocation has been queued. */
  failbackResult?: () => unknown
  failbackDelayMs?: number
  merger?: ResultMerger
  mergeErrors?: MergeErrors
  cluster?: ClusterStrategy
  /** Parallel origins for idempotent unary forking. Defaults to two, zero selects all. */
  forks?: number
  /** Stop a sequential broadcast after this percentage of failures (0–100). */
  broadcastFailPercent?: number
  sticky?: boolean
  /** Prefer endpoints that have an open connection with available capacity. */
  preferReady?: boolean
  /** Origins to exclude from selection, in addition to exclusions from broader scopes. */
  excludedEndpoints?: readonly string[]
  tag?: string
  forceTag?: boolean
  /** Wait within the call deadline for an eligible address and dispatch capacity. */
  waitForReady?: boolean
  headers?: HeadersInit
  /** Additional consumer parameters for routing rules and load balancing. */
  parameters?: Readonly<Record<string, string>>
  /** Concurrent logical calls. Zero leaves the limit disabled. */
  actives?: number
}

export interface DubboCallOptions
  extends Omit<CallOptions, 'contentType'>,
    Omit<ReferenceMethodConfig, 'actives' | 'validate' | 'cache' | 'fallback'> {
  /** Pin the call to an origin within the current eligible service directory. */
  endpoint?: string
  /** Routing key for consistent hashing. */
  hashKey?: string
}

export interface ReferenceConfig extends ReferenceMethodConfig {
  readMaxBytes?: number
  writeMaxBytes?: number
  protocol?: string
  /** HTTP/1.1 is limited to explicit unary application/json or application/proto. */
  httpVersion?: '1.1' | '2'
  failbackTasks?: number
  /** Basic credentials or a named local authenticator. Use a protected transport. */
  auth?: RpcAuth
  /** Positive values give this reference a private Triple pool per address. Zero shares by default. */
  connections?: number
  /** Use a private Triple pool or HTTP JSON agent, even with application defaults. */
  isolateConnections?: boolean
  /** Rebind discovered references when configuration center identity or registry settings change. */
  refreshSubscription?: boolean
  /** Merge addresses by default, or select a registry before selecting an address. */
  registryStrategy?: 'merge' | 'zone-aware'
  /** Override the interface used for discovery without changing the IDL descriptor. */
  interfaceName?: string
  /** Explicit wire path without the method. Overrides metadata and direct URL paths. */
  path?: string
  /** In endpoint mode actives applies per provider address and method across references in this app. */
  activesScope?: 'reference' | 'endpoint'
  /** Select a named consumer template from DubboOptions.consumer. */
  consumer?: string
  group?: string
  version?: string
  registryIds?: readonly string[]
  application?: string | readonly string[]
  /** Dubbo's provided-by option for selecting provider applications directly. */
  providedBy?: string | readonly string[]
  /** TLS overrides for this reference, applied over the application's connection TLS settings. */
  tls?: ClientTlsOptions
  /** Direct HTTP(S) origins or tri:// service URLs, as a list or a semicolon-delimited string. */
  url?: string | readonly string[]
  /** Require direct URLs and bypass service registry subscriptions. */
  subscribe?: boolean
  check?: boolean
  /** Startup reachability budget in milliseconds, independent of the RPC timeout. */
  checkTimeoutMs?: number
  /** Initialize the subscription during startup. */
  init?: boolean
  /** Defer dialing until the first call. Without init, false also subscribes at startup. */
  lazy?: boolean
  /** Maximum calls waiting for consumer admission or endpoint readiness. Defaults to 64. */
  maxPendingCalls?: number
  methods?: Readonly<Record<string, ReferenceMethodConfig>>
}

export type JavaReferenceConfig = ReferenceConfig & {
  readMaxBytes?: number
  writeMaxBytes?: number
} & (
    | ((
        | { encoding: 'wrapper' }
        | {
            encoding?: 'wrapper'
            contentType: WrapperContentType | 'application/grpc' | 'application/grpc+proto'
          }
        | { encoding?: 'grpc-json'; contentType: 'application/grpc+json' }
      ) & { serialization?: 'hessian2'; hessian?: HessianDecodeLimits })
    | (({ encoding: 'http-json' } | { encoding?: never; contentType: 'application/json' }) & {
        httpOptions?: Extract<JavaInterfaceClientOptions, { encoding: 'http-json' }>['nodeOptions']
      })
  )

export type ProviderConfig = Omit<ServiceConfig, 'provider'>
export type ConsumerConfig = Omit<ReferenceConfig, 'consumer'>

export interface DubboOptions {
  filters?: readonly RpcFilter[]
  application: {
    name: string
    metadataType?: 'local' | 'remote'
    parameters?: Readonly<Record<string, string>>
    /** Delay registry publication of delayMs=-1 services until register(). */
    manualRegister?: boolean
  }
  module?: {
    checkReferenceTimeoutMs?: number
    /** Bind and publish providers before checking references. Defaults to javaReferenceStartup. */
    exportBeforeCheck?: boolean
  }
  compatibility?: {
    /** Opt into Java startup, unary defaults and method/endpoint limits. Explicit options still win. */
    javaDefaults?: boolean
    /** Default to eager checked references with a separate 30 s check budget. */
    javaReferenceStartup?: boolean
    /** Use 3000 ms as the fallback unary RPC timeout. */
    javaUnaryTimeout?: boolean
    /** Default to two failover retries for eligible idempotent unary calls. */
    javaFailoverRetries?: boolean
  }
  codecs?: readonly TripleCodec[]
  authenticators?: Readonly<Record<string, RpcAuthenticator>>
  provider?: Readonly<Record<string, ProviderConfig>>
  consumer?: Readonly<Record<string, ConsumerConfig>>
  registry?: Readonly<Record<string, RegistryConfig>>
  metadataReport?: MetadataReportConfig
  configCenter?: ConfigCenterOptions
  protocol?: Readonly<Record<string, ProtocolConfig>>
  service?: ServiceConfig
  reference?: ReferenceConfig
  discovery?: Partial<Omit<DiscoveryOptions, 'onError'>> & { cache?: DiscoveryCacheOptions }
  connection?: ConnectionOptions
  shutdownTimeoutMs?: number
  /** Completion-aware instrumentation for logical calls, wire attempts and handler execution. */
  rpcObservers?: readonly RpcObserver[]
  onSelection?: SelectionListener
  onPolicy?: CallPolicyListener
  onError?: WatchError
  onEvent?: (event: DubboEvent) => void
}

export interface DubboAddress {
  host: string
  port: number
  advertisedHost: string
  advertisedPort: number
  httpJsonPort?: number
  secure: boolean
  advertisedSecure: boolean
}
