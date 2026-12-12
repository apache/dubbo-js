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

import { serialize, deserialize } from 'node:v8'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer as createHttpServer } from 'node:http'
import type { Server as HttpServer } from 'node:http'
import { createServer as createHttp2Server } from 'node:http2'
import type {
  Http2SecureServer,
  Http2Server,
  SecureServerOptions,
  ServerHttp2Session
} from 'node:http2'
import type { AddressInfo, Socket } from 'node:net'
import { networkInterfaces } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { Code, DubboError, createPromiseClient, createServiceImplSpec } from '@apachedubbo/dubbo'
import {
  abortWithReason,
  checkContentType,
  methodContentTypes,
  normalizeContentType,
  wrapperMedia,
  wrapperHeader,
  isCustomType,
  registerTripleCodecs,
  requireTripleCodec,
  type TripleCodec,
  checkCallSignal,
  createConsumerCallMetrics,
  createDeadlineSignalAt,
  createLinkedAbortController,
  getAbortSignalReason,
  getSignalDeadline
} from '@apachedubbo/dubbo/protocol'
import type {
  CallCompletion,
  IdlContentType,
  ProviderContentType,
  WrapperContentType,
  ClientRequestDispatch,
  CommonTransportOptions
} from '@apachedubbo/dubbo/protocol'
import type {
  CallOptions,
  DubboRouter,
  DubboRouterOptions,
  HandlerContext,
  MethodImpl,
  MethodImplSpec,
  PromiseClient,
  ServiceImpl,
  Transport
} from '@apachedubbo/dubbo'
import { MethodIdempotency, MethodKind } from '@bufbuild/protobuf'
import type { ServiceType } from '@bufbuild/protobuf'
import { Headers } from 'headers-polyfill'
import { dubboNodeAdapter } from '../dubbo-node-adapter.js'
import type { NodeHandlerFn } from '../node-universal-handler.js'
import { waitForConnection } from '../wait-for-connection.js'
import {
  Http2RequestUnprocessedError,
  Http2ResponseStartedError,
  Http2StreamLimitError,
  getNodeErrorProps,
  unwrapNodeErrorChain
} from '../node-error.js'
import { createJavaInterfaceClient, javaEncoding } from '../java-interface-client.js'
import { hessianLimits } from '../hessian-limits.js'
import type { HessianDecodeLimits } from '../hessian-options.js'
import type {
  JavaInterface,
  JavaInterfaceClient,
  JavaInterfaceClientOptions,
  JavaUnaryMethod
} from '../java-interface-client.js'
import { adaptiveLoadHeader, adaptiveLoadRequest, reportAdaptiveFeedback } from './adaptive-load.js'
import { ApplicationProperties } from './config-center.js'
import {
  callDefaults, interfacePropertyPrefixes, javaReferenceStartup, referenceStartup,
  resolveReferenceConfig, resolveServiceConfig, validateProtocolParameters
} from './configuration.js'
import { ConfiguratorRules } from './configurators.js'
import type { ConfiguratorBinding } from './configurators.js'
import { reportPolicy, reportSelection } from './call-policy.js'
import type { CallPolicyListener, PolicyOrigin, SelectionEvent, SelectionListener, TracedKey } from './call-policy.js'
import { FailbackQueue } from './failback.js'
import { CallBudget } from './call-budget.js'
import { CallAdmission } from './call-admission.js'
import { ServiceActivity } from './service-lifecycle.js'
import { broadcast, distinctTargets, forking, groupTargets, missingMediaGroup, mergeGroups, mergeValues, normalizeMerger } from './cluster.js'
import type { ClusterStrategy, MergeErrors, ResultMerger } from './cluster.js'
import { resolveAuth, runAuth, RpcFilterChain, verifyBasic } from './rpc-filters.js'
import type { RpcAuth, RpcAuthenticator, RpcAuthHook, RpcFilter } from './rpc-filters.js'
import { observeRpc } from './rpc-observer.js'
import type { RpcObserver } from './rpc-observer.js'
import { UnaryCache, validateUnary } from './unary-policy.js'
import type { UnaryCacheOptions, UnaryFallback, UnaryValidator } from './unary-policy.js'
import { validateReexport } from './service-lifecycle.js'
import type { ReexportConfig, ServiceHandle } from './service-lifecycle.js'
import type { ConfigCenterOptions } from './config-center.js'
import {
  Connections,
  assertPositive,
  isConnectionSetupFailure
} from './connections.js'
import type {
  ClientTlsOptions,
  Connection,
  ConnectionMode,
  ConnectionOptions
} from './connections.js'
import { Discovery, EndpointDirectory } from './discovery.js'
import { DiscoveryCache, validateDiscoveryCache } from './discovery-cache.js'
import type { DiscoveryCacheOptions } from './discovery-cache.js'
import { reportMetadata, ReportRetriesExhausted, validateMetadataReport } from './metadata-report.js'
import type { MetadataReportConfig, MetadataReportStatus } from './metadata-report.js'
import type {
  DiscoveryOptions,
  DiscoverySource,
  ServiceSubscription
} from './discovery.js'
import { CallStatistics, consistentHashOptions, isLoadBalance, LoadBalancer } from './load-balance.js'
import type { LoadBalance, LoadBalanceSelector } from './load-balance.js'
import {
  createMetadata,
  endpointUrl,
  endpointsKey,
  metadataResponse,
  metadataRevisionKey,
  metadataService,
  metadataStorageKey,
  metadataUrlKey,
  metadataVersion,
  serviceKey
} from './metadata.js'
import type {
  ApplicationMetadata,
  ExportedService,
  ServiceEndpoint,
  ServiceIdentity
} from './metadata.js'
import type {
  DubboApplicationState,
  DubboEvent,
  DubboEventDetails,
  DubboReferenceStatus,
  DubboRegistryOperationStatus,
  DubboServiceStatus,
  DubboStatus
} from './observability.js'
import { applications, assertPathSegment, createRegistry } from './registry.js'
import type {
  Registry,
  RegistryConfig,
  RegistryInstance,
  RegistryPublicationRevision,
  RegistryRegistration,
  WatchError
} from './registry.js'
import { filterTags, forceTagKey, tagKey } from './routing.js'
import { RegistrySelector } from './registry-selector.js'
import type { RegistryZone } from './registry-selector.js'
import { RouteRules } from './route-rules.js'
import type { PendingRouteSelection, RoutingContext } from './route-rules.js'
import { createTripleSecureServer } from './tls-server.js'
import type { TlsIdentity } from './tls-server.js'
import { protocolLimits } from './protocol-limits.js'
import type { TripleConfig } from './protocol-limits.js'
import { compareJavaStrings } from './java-interop.js'
import { mediaParameters, createMediaMatcher, http1Directory, advertisedHttp1Port } from './media-capabilities.js'
import { isServicePath, javaServicePath, serviceInterface, servicePath } from './service-path.js'

export interface ProtocolConfig {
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

export interface DubboCallOptions extends Omit<CallOptions, 'contentType'>, Omit<ReferenceMethodConfig, 'actives' | 'validate' | 'cache' | 'fallback'> {
  /** Pin the call to an origin within the current eligible service directory. */
  endpoint?: string
  /** Routing key for consistent hashing. */
  hashKey?: string
}

interface DirectoryPolicy {
  identity: ServiceIdentity
  selector?: RegistrySelector
  overrides?: ConfiguratorBinding
}

export interface ReferenceConfig extends ReferenceMethodConfig {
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
    | ({ encoding: 'wrapper' } | { encoding?: 'wrapper'; contentType: WrapperContentType | 'application/grpc' | 'application/grpc+proto' }
      | { encoding?: 'grpc-json'; contentType: 'application/grpc+json' }) &
      { serialization?: 'hessian2'; hessian?: HessianDecodeLimits }
    | ({ encoding: 'http-json' } | { encoding?: never; contentType: 'application/json' }) & {
        httpOptions?: Extract<
          JavaInterfaceClientOptions,
          { encoding: 'http-json' }
        >['nodeOptions']
      }
  )

export type ProviderConfig = Omit<ServiceConfig, 'provider'>
export type ConsumerConfig = Omit<ReferenceConfig, 'consumer'>

export interface DubboOptions {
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
  /** Opt in to OpenTelemetry metrics for complete consumer calls. */
  observableOptions?: CommonTransportOptions['observableOptions']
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

type Server = HttpServer | Http2Server | Http2SecureServer
interface Published {
  readRoute(): Pick<Published, 'identity' | 'paths'>
  replacement(patch: ReexportConfig): Published
  activity: ServiceActivity
  identity: ServiceIdentity
  /** The first route is advertised. All routes share the same guards and limits. */
  paths: readonly string[]
  config: ServiceConfig & { protocol: string }
  methods: string
  media: ReadonlyMap<string, readonly ProviderContentType[] | undefined>
  methodConfigs: ReadonlyMap<string, ServiceMethodConfig>
  methodNames: ReadonlyMap<string, string>
  overrides?: Readonly<Record<string, string>>
  route: (router: DubboRouter, overrides?: Readonly<Record<string, string>>) => void
}
type PendingPublication = Pick<Published, 'identity' | 'config'> & {
  prepare(): Published
}
interface Publication {
  id: string
  registry: Registry
  services: Set<Published>
  publisher: object
  desired?: {
    metadata: ApplicationMetadata
    services: Set<Published>
    names: string[]
    revision: RegistryPublicationRevision
  }
  registeredRevision?: string
  updatingRevision?: string
  registeredServices?: Set<Published>
  registration?: RegistryRegistration
  scheduled?: boolean
  publishing?: Promise<void>
}
interface Listener {
  server: Server
  sessions: Set<ServerHttp2Session>
  sockets: Set<Socket>
  closePending?: () => void
}

const backgroundRetry = Symbol('failback retry')
type RetryOptions = DubboCallOptions & { [backgroundRetry]?: { lastOrigin?: string; job?: string } }

interface Invocation {
  method: string
  wireMethod?: string
  timeoutMs?: number
  signal?: AbortSignal
  options?: DubboCallOptions
  arguments?: readonly unknown[]
  unary: boolean
  snapshotReplay?: () => (options: RetryOptions) => Promise<unknown>
  protobuf?: {
    request(): Uint8Array
    reply(value: unknown, binary: boolean): unknown
    encode(response: unknown): Uint8Array
  }
  hold?: boolean
  declaredIdempotent?: boolean
}

interface CallAttempt {
  contentType?: IdlContentType
  javaWrapper?: ReturnType<typeof wrapperMedia>
  endpoint: ServiceEndpoint
  path: string
  connection: Connection
  signal: AbortSignal
  timeoutMs: number
  headers: Headers
  dispatch: ClientRequestDispatch
  onStreamComplete?: CallCompletion
  feedback?: AdaptiveResponse
}

export function createDubbo(options: DubboOptions): DubboApplication {
  return new DubboApplication(options)
}

export class DubboApplication {
  private state: DubboApplicationState = 'new'
  private readonly app: string
  private readonly codecs: ReturnType<typeof registerTripleCodecs>
  private readonly protocols: Readonly<Record<string, ProtocolConfig>>
  private readonly registries = new Map<string, Registry>()
  private readonly registryOperations = new Map<
    string,
    {
      connect: DubboRegistryOperationStatus
      publish: DubboRegistryOperationStatus
      report?: MetadataReportStatus
    }
  >()
  private readonly registryStarts = new Map<Registry, Promise<void>>()
  private readonly registryTasks = new Set<Promise<void>>()
  private readonly sources = new Map<string, DiscoverySource>()
  private readonly properties = new ApplicationProperties()
  private readonly endpointAdmission = new CallAdmission(0, 0, listener => this.properties.watch(listener))
  private routeRules?: RouteRules
  private configurators?: ConfiguratorRules
  private providerRules?: ConfiguratorRules
  private readonly providerBindings = new Set<ConfiguratorBinding>()
  private readonly addresses = new Map<string, DubboAddress>()
  private readonly tlsRotations = new Map<string, (identity: TlsIdentity) => void>()
  private readonly listeners: Listener[] = []
  private readonly inbound = new AsyncLocalStorage<{ active: boolean }>()
  private readonly published: PendingPublication[] = []
  private readonly exported = new Map<Published, ExportedService>()
  private serviceStatus?: () => DubboServiceStatus[]
  private readonly serviceHandles = new Map<Published, ServiceHandle>()
  private registerPending?: () => Promise<void>
  private registering?: Promise<void>
  private readonly refreshRoutes = new Map<string, () => void>()
  private readonly registrations = new Set<RegistryRegistration>()
  private readonly subscriptions = new Set<ServiceSubscription>()
  private readonly referenceReleases = new WeakMap<object, () => void>()
  private readonly retryPauses = new Set<AbortController>()
  private readonly checks = new Set<() => Promise<unknown>>()
  private readonly readinessChecks = new Set<() => DubboReferenceStatus>()
  private readonly startupSignal = new AbortController()
  private readonly discovery: Discovery
  private readonly connections: Connections
  private readonly callStatistics = {
    http1: new CallStatistics(),
    http2: new CallStatistics()
  }
  private readonly profileStatistics = new WeakMap<object, CallStatistics>()
  private readonly report: WatchError
  private readonly shutdownTimeoutMs: number
  private starting?: Promise<void>
  private closing?: Promise<void>
  private metadata?: ApplicationMetadata
  private readonly metadataRevisions = new Map<string, ApplicationMetadata>()

  constructor(private readonly options: DubboOptions) {
    this.app = assertPathSegment(options.application.name)
    validateMetadataReport(options.metadataReport)
    validateDiscoveryCache(options.discovery?.cache)
    for (const id of Object.keys(options.registry ?? {})) {
      this.registryOperations.set(id, {
        connect: { state: 'idle' },
        publish: { state: 'idle' }
      })
    }
    this.codecs = registerTripleCodecs(options.codecs)
    this.protocols = options.protocol ?? { tri: {} }
    if (!Object.keys(this.protocols).length)
      throw new Error('a Triple protocol configuration is required')
    for (const protocol of Object.values(this.protocols)) {
      if (protocol.name !== undefined && protocol.name !== 'tri') {
        throw new Error(`unsupported Dubbo protocol: ${protocol.name}`)
      }
    }
    if (
      options.application.metadataType !== undefined &&
      !['local', 'remote'].includes(options.application.metadataType)
    ) {
      throw new Error('metadataType must be local or remote')
    }
    this.report = (error) => {
      try {
        options.onError?.(error)
      } catch {
        // Error reporting cannot change application behavior.
      }
    }
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? 5000
    assertPositive(this.shutdownTimeoutMs, 'shutdownTimeoutMs')
    const discovery = {
      metadataTimeoutMs: options.discovery?.metadataTimeoutMs ?? 3000,
      maxConcurrentMetadataRequests:
        options.discovery?.maxConcurrentMetadataRequests ?? 8,
      maxStaleMs: options.discovery?.maxStaleMs ?? 30_000,
      retryDelayMs: options.discovery?.retryDelayMs ?? 1000
    }
    for (const [key, value] of Object.entries(discovery))
      assertPositive(value, key)
    const connection = { ...options.connection }
    this.discovery = new Discovery(
      {
        ...discovery,
        requireTls: options.discovery?.requireTls,
        onError: this.report
      },
      connection
    )
    this.connections = new Connections(
      connection,
      options.onEvent
        ? (action, connection) =>
            this.emit({ type: 'connection', action, connection })
        : undefined,
      options.onEvent
        ? (url, errorCode, lastStreamId) =>
            this.emit({ type: 'goaway', url, errorCode, lastStreamId })
        : undefined
    )
  }

  publish<T extends ServiceType>(
    service: T,
    implementation: Partial<ServiceImpl<T>>,
    config?: ServiceConfig
  ): this {
    if (this.state !== 'new')
      throw new Error('publish services before starting the Dubbo application')
    const publication = this.publication(service, implementation, config)
    if (
      this.published.some(
        (entry) => entry.config.protocol === publication.config.protocol && serviceKey(entry.identity) === serviceKey(publication.identity)
      )
    ) {
      throw new Error(`duplicate Triple service ${serviceKey(publication.identity)}`)
    }
    this.published.push(publication)
    return this
  }

  private publication<T extends ServiceType>(
    service: T, implementation: Partial<ServiceImpl<T>>, config?: ServiceConfig
  ): PendingPublication {
    const local = config && { ...config }
    const definition = resolveServiceConfig(this.options, config, this.defaultProtocol())
    const resolved = definition.config
    const protocol = resolved.protocol ?? this.defaultProtocol()
    if (!Object.prototype.hasOwnProperty.call(this.protocols, protocol))
      throw new Error(`unknown Triple protocol configuration ${protocol}`)
    const identity = {
      name: serviceInterface(resolved.interfaceName ?? service.typeName),
      group: resolved.group,
      version: resolved.version
    }
    const spec = createServiceImplSpec(service, implementation)
    const entries = Object.entries(spec.methods)
    const names = new Set(
      entries.flatMap(([key, entry]) => [key, entry.method.name])
    )
    for (const key of Object.keys(config?.methods ?? {}))
      if (!names.has(key))
        throw new DubboError(
          `unknown provider method ${key}`,
          Code.InvalidArgument
        )
    const explicitServiceLimit = executionLimit(resolved.executes)
    const configuredMethods = entries.map(([key, method]) => {
      const options = definition.method(key, method.method.name)
      methodContentTypes(options.contentTypes, method.kind === MethodKind.Unary)
      for (const [name, value] of [
        ['timeoutMs', options.timeoutMs ?? resolved.timeoutMs],
        ['maxTimeoutMs', options.maxTimeoutMs ?? resolved.maxTimeoutMs]
      ] as const)
        if (value !== undefined) assertPositive(value, name)
      return {
        key,
        method,
        options,
        explicitLimit: executionLimit(options.executes)
      }
    })
    const prefixes = interfacePropertyPrefixes('service', identity.name, resolved.provider)
    const protocolPrefixes = [`dubbo.protocols.${protocol}`, 'dubbo.protocol']
    const readRoute = () => {
      const javaPath = resolved.useJavaPackageAsPath ??
        this.properties.boolean(prefixes, 'use-java-package-as-path')
      const path = servicePath(
        resolved.path ?? this.properties.get(prefixes, 'path') ??
          (javaPath ? identity.name : service.typeName),
        this.protocols[protocol].contextPath ?? this.properties.get([...protocolPrefixes, 'dubbo.provider'], 'contextpath')
      )
      // Java 3.3 indexes instances by advertised path but looks them up by interface.
      // An extra unprefixed route must be explicitly enabled by the publisher.
      const paths = resolved.javaDiscoveryAlias && path !== identity.name
        ? [identity.name, path] : [path]
      return { paths, identity: {
        name: identity.name,
        group: identity.group ?? this.properties.get(prefixes, 'group'),
        version: identity.version ?? this.properties.get(prefixes, 'version')
      } }
    }
    return {
      identity,
      config: { ...resolved, protocol },
      prepare: () => {
        const activity = new ServiceActivity()
        const { identity: publishedIdentity, paths } = readRoute()
        const descriptors = paths.map(typeName =>
          typeName === service.typeName ? service : { ...service, typeName })
        // Service aliases precede the listener, followed by named and global provider defaults.
        const publicationPrefixes = [...prefixes.slice(0, 2), ...protocolPrefixes, ...prefixes.slice(2)]
        validateProtocolParameters(this.properties.parameters(protocolPrefixes))
        const parameters = {
          ...this.properties.parameters([...publicationPrefixes, 'dubbo.application']),
          ...resolved.parameters
        }
        const token = serviceToken(resolved.token ?? this.properties.get(prefixes, 'token') ?? parameters.token)
        if (token) parameters.token = token
        else delete parameters.token
        const config = {
          ...resolved,
          protocol,
          registryIds:
            resolved.registryIds ??
            this.properties.list(prefixes, 'registry-ids'),
          parameters,
          register:
            resolved.register ?? this.properties.boolean(publicationPrefixes, 'register'),
          deprecated:
            resolved.deprecated ?? this.properties.boolean(prefixes, 'deprecated'),
          delayMs:
            resolved.delayMs ?? (this.properties.get(prefixes, 'delay') === '-1'
              ? -1
              : this.properties.integer(prefixes, 'delay')),
          timeoutMs:
            resolved.timeoutMs ?? this.properties.integer(prefixes, 'timeout'),
          retries:
            resolved.retries ?? this.properties.integer(prefixes, 'retries'),
          executes:
            resolved.executes ?? this.properties.integer(prefixes, 'executes'),
          weight:
            resolved.weight ?? this.properties.integer(prefixes, 'weight'),
          warmupMs:
            resolved.warmupMs ?? this.properties.integer(prefixes, 'warmup'),
          loadbalance:
            resolved.loadbalance ??
            this.properties.get(prefixes, 'loadbalance'),
          tag: resolved.tag ?? this.properties.get(prefixes, 'tag')
        }
        if (config.timeoutMs !== undefined)
          assertPositive(config.timeoutMs, 'timeoutMs')
        const { basic, hook } = resolveAuth(config.auth, this.options.authenticators, 'authenticate')
        const expectedBasic = basic ? Buffer.from(basic) : undefined
        const scope = config.executesScope ?? this.properties.get(prefixes, 'executes-scope') ??
          (this.options.compatibility?.javaDefaults ? 'method' : 'service')
        if (scope !== 'service' && scope !== 'method')
          throw new DubboError('executesScope must be service or method', Code.InvalidArgument)
        const serviceLimit = scope === 'service'
          ? explicitServiceLimit ?? executionLimit(config.executes)
          : undefined
        const methodConfigs = new Map<string, ServiceMethodConfig>()
        const routes = configuredMethods.map(
          ({ key, method, options, explicitLimit }) => {
            const wire = method.method.name
            const prefixes = interfacePropertyPrefixes(
              'service',
              identity.name,
              resolved.provider,
              key,
              wire
            )
            const policy = {
              ...options,
              deprecated: options.deprecated ?? this.properties.boolean(prefixes, 'deprecated'),
              parameters: {
                ...this.properties.parameters(prefixes),
                ...options.parameters
              },
              timeoutMs:
                options.timeoutMs ??
                this.properties.integer(prefixes, 'timeout'),
              retries:
                options.retries ?? this.properties.retryCount(prefixes, []),
              executes:
                options.executes ??
                this.properties.integer(prefixes, 'executes'),
              weight:
                options.weight ?? this.properties.integer(prefixes, 'weight'),
              loadbalance:
                options.loadbalance ??
                this.properties.get(prefixes, 'loadbalance')
            }
            if (policy.timeoutMs !== undefined)
              assertPositive(policy.timeoutMs, 'timeoutMs')
            if (policy.retries !== undefined) assertRetries(policy.retries)
            methodConfigs.set(wire, policy)
            const methodLimit = explicitLimit ?? executionLimit(
              policy.executes ?? (scope === 'method' ? config.executes : undefined)
            )
            return {
              method: method.method,
              contentTypes: policy.contentTypes,
              impl: guardExecution(method, serviceLimit, methodLimit, activity, token,
                policy.rpcObservers, publishedIdentity, policy.validate ?? config.validate, expectedBasic, policy.filters, hook),
              maxTimeoutMs: policy.maxTimeoutMs ?? config.maxTimeoutMs,
              methodTimeoutMs: policy.timeoutMs
            }
          }
        )
        return {
          activity,
          identity: publishedIdentity,
          readRoute,
          replacement: patch => this.publication(service, implementation, {
            ...local, ...patch,
            // Keep generated tokens stable on unrelated changes. An explicit true rotates.
            token: patch.token ?? (token || resolved.token)
          }).prepare(),
          paths,
          config,
          methods: Object.keys(service.methods).sort(compareJavaStrings).join(','),
          media: new Map(configuredMethods.map(({ method, options }) =>
            [method.method.name, methodContentTypes(options.contentTypes, method.kind === MethodKind.Unary)])),
          methodConfigs,
          methodNames: new Map(entries.flatMap(([local, { method }]) =>
            [[local, method.name], [method.name, method.name]] as const)),
          route: (router, overrides) => {
            for (const {
              method,
              impl,
              contentTypes,
              maxTimeoutMs,
              methodTimeoutMs
            } of routes) {
              const methodTimeout = overrides?.[method.name + '.timeout']
              const defaultTimeoutMs = methodTimeout !== undefined ? Number(methodTimeout) :
                methodTimeoutMs ?? (overrides?.timeout !== undefined ? Number(overrides.timeout) : config.timeoutMs)
              for (const descriptor of descriptors) {
                router.rpc(descriptor, method, impl, {
                  contentTypes,
                  codecs: [...this.codecs.values()],
                  serviceGroup: publishedIdentity.group,
                  serviceVersion: publishedIdentity.version,
                  ...(maxTimeoutMs === undefined ? {} : { maxTimeoutMs }),
                  ...(defaultTimeoutMs === undefined ? {} : { defaultTimeoutMs })
                })
              }
            }
          }
        }
      }
    }
  }

  reference<T extends ServiceType>(
    service: T,
    options?: ReferenceConfig
  ): PromiseClient<T, DubboCallOptions> {
    const reference = this.routing(service.typeName, options)
    const methodNames = new Map(
      Object.entries(service.methods).map(([name, method]) => [
        method.name,
        name
      ])
    )
    const transport: Transport = {
      unary: (descriptor, method, signal, timeout, _header, input, _service, call) =>
        reference.invoke(
          {
            method: methodNames.get(method.name) ?? method.name,
            wireMethod: method.name,
            timeoutMs: timeout,
            signal,
            options: call as DubboCallOptions | undefined,
            arguments: [input],
            snapshotReplay: () => {
              const bytes = (input instanceof method.I ? input : new method.I(input)).toBinary()
              return next => transport.unary(descriptor, method, next.signal, next.timeoutMs, next.headers,
                method.I.fromBinary(bytes) as typeof input, _service, next)
            },
            unary: true,
            protobuf: {
              request: () => (input instanceof method.I ? input : new method.I(input)).toBinary(),
              reply: (value, binary) => ({
                service: descriptor, method, stream: false, header: new Headers(), trailer: new Headers(),
                message: binary ? method.O.fromBinary(value as Uint8Array) : new method.O(value as ConstructorParameters<typeof method.O>[0])
              }),
              encode: response => (response as { message: { toBinary(): Uint8Array } }).message.toBinary()
            },
            declaredIdempotent:
              method.idempotency === MethodIdempotency.NoSideEffects ||
              method.idempotency === MethodIdempotency.Idempotent
          },
          ({ endpoint, path, connection, signal, timeoutMs, headers, dispatch, feedback, contentType }) => {
            const routed = {
              ...descriptor,
              typeName: path
            }
            return captureAdaptiveFeedback(connection.transportFor(contentType, this.codecs).unary(
              routed,
              method,
              signal,
              timeoutMs,
              headers,
              input,
              {
                serviceGroup: endpoint.service.group,
                serviceVersion: endpoint.service.version,
                dispatch
              }
            ), feedback)
          }
        ),
      stream: (descriptor, method, signal, timeout, _header, input, _service, call) =>
        reference.invoke(
          {
            method: methodNames.get(method.name) ?? method.name,
            wireMethod: method.name,
            timeoutMs: timeout,
            signal,
            options: call as DubboCallOptions | undefined,
            unary: false,
            hold: true
          },
          ({ endpoint, path, connection, signal, timeoutMs, headers, dispatch, onStreamComplete, feedback, contentType }) => {
            const routed = {
              ...descriptor,
              typeName: path
            }
            return captureAdaptiveFeedback(connection.transportFor(contentType).stream(
              routed,
              method,
              signal,
              timeoutMs,
              headers,
              input,
              {
                serviceGroup: endpoint.service.group,
                serviceVersion: endpoint.service.version,
                dispatch,
                onStreamComplete
              }
            ), feedback)
          }
        )
    }
    const client = createPromiseClient<T, DubboCallOptions>(service, transport)
    this.referenceReleases.set(client, reference.release)
    return client
  }

  referenceJava<
    M extends Record<string, JavaUnaryMethod<readonly unknown[], unknown>>
  >(
    service: JavaInterface<M>,
    options: JavaReferenceConfig
  ): JavaInterfaceClient<M, DubboCallOptions> {
    const encoding = javaEncoding(options)
    if (options.httpVersion && (options.httpVersion === '1.1') !== (encoding === 'http-json'))
      throw new DubboError('Java encoding conflicts with httpVersion', Code.InvalidArgument)
    if ('hessian' in options && options.hessian) hessianLimits(options.hessian)
    const reference = this.routing(service.name, { ...options, encoding } as JavaReferenceConfig)
    const client: Record<string, (...args: unknown[]) => Promise<unknown>> =
      Object.create(null)
    for (const [name, method] of Object.entries(service.methods)) {
      client[name] = (...args) => {
        const count = method.parameterTypes.length
        if (args.length < count || args.length > count + 1) {
          throw new DubboError(
            `expected ${count} Java arguments`,
            Code.InvalidArgument
          )
        }
        const call = args[count] as DubboCallOptions | undefined
        const values = args.slice(0, count)
        return reference.invoke(
          {
            method: method.method,
            timeoutMs: call?.timeoutMs,
            signal: call?.signal,
            options: call,
            arguments: values,
            snapshotReplay: () => {
              const bytes = serialize(values)
              return next => client[name](...deserialize(bytes), next)
            },
            unary: true
          },
          ({ endpoint, path, connection, signal, timeoutMs, headers, dispatch, feedback, javaWrapper, contentType }) => {
            const common = {
              baseUrl: endpoint.url,
              group: endpoint.service.group,
              version: endpoint.service.version,
              dispatch,
              readMaxBytes:
                options.readMaxBytes ?? this.options.connection?.readMaxBytes,
              writeMaxBytes:
                options.writeMaxBytes ?? this.options.connection?.writeMaxBytes
            }
            const route = {
              ...service,
              name: path
            }
            let clientOptions: JavaInterfaceClientOptions
            if (encoding === 'http-json') {
              clientOptions = {
                ...common,
                encoding: 'http-json',
                nodeOptions: connection.httpOptions
              }
            } else {
              clientOptions = {
                ...common,
                encoding: 'wrapper',
                contentType: javaWrapper,
                serialization: 'serialization' in options ? options.serialization : undefined,
                hessian: 'hessian' in options ? options.hessian : undefined,
                sessionManager: connection.manager
              }
            }
            const remote = createJavaInterfaceClient(route, clientOptions)
            const rpc = remote[name] as (
              ...values: unknown[]
            ) => Promise<unknown>
            return rpc(...values, {
              ...call, signal, headers, timeoutMs, contentType: javaWrapper ?? contentType,
              ...(feedback && {
                onHeader: (header: Headers) => {
                  const received = adaptiveHeaderFeedback(header)
                  feedback.read = () => received
                  call?.onHeader?.(header)
                },
                onTrailer: (trailer: Headers) => {
                  const received = trailer.get(adaptiveLoadHeader)
                  if (received !== null) feedback.read = () => received
                  call?.onTrailer?.(trailer)
                }
              })
            })
          }
        )
      }
    }
    this.referenceReleases.set(client, reference.release)
    return client as JavaInterfaceClient<M, DubboCallOptions>
  }

  /** Release the discovery and rule listeners held by a client created by this application. */
  releaseReference(client: object): boolean {
    const release = this.referenceReleases.get(client)
    if (!release) return false
    this.referenceReleases.delete(client)
    release()
    return true
  }

  subscribe(
    service: ServiceType | ServiceIdentity,
    options?: ReferenceConfig
  ): ServiceSubscription {
    this.assertRunning()
    const { config } = resolveReferenceConfig(this.options, options)
    const base = 'typeName' in service ? { name: service.typeName } : service
    const identity = { ...base, name: serviceInterface(config.interfaceName ?? base.name) }
    return this.createSubscription(identity, config).subscription
  }

  private referenceIdentity(
    identity: ServiceIdentity,
    config: ReferenceConfig
  ): ServiceIdentity {
    const prefixes = interfacePropertyPrefixes('reference', identity.name, config.consumer)
    return {
      name: identity.name,
      group:
        config.group ?? identity.group ?? this.properties.get(prefixes, 'group'),
      version:
        config.version ??
        identity.version ??
        this.properties.get(prefixes, 'version')
    }
  }

  private createSubscription(
    base: ServiceIdentity,
    config: ReferenceConfig,
    routingContext?: RoutingContext,
    mode?: ConnectionMode,
    onEndpoints?: (endpoints: readonly ServiceEndpoint[]) => void,
    onRulesChanged?: () => void,
    onRebind?: (policy: DirectoryPolicy) => void
  ): DirectoryPolicy & { subscription: ServiceSubscription; direct: boolean } {
    const identity = this.referenceIdentity(base, config)
    const { name } = identity
    const prefixes = interfacePropertyPrefixes('reference', name, config.consumer)
    const [prefix, legacyPrefix] = prefixes
    const target =
      config.url ??
      (this.properties.get([prefix, legacyPrefix], 'url')?.trim() || undefined)
    const direct = target !== undefined
    if (!direct && (config.subscribe ?? this.properties.boolean(prefixes, 'subscribe')) === false)
      throw new DubboError('subscribe: false requires a direct reference URL', Code.InvalidArgument)
    const excluded = endpointOrigins(identity, config.excludedEndpoints)
    let reference: ServiceSubscription
    let policy: DirectoryPolicy = { identity }
    let stopRefreshing: (() => void) | undefined
    let observeRules: ((endpoints: readonly ServiceEndpoint[]) => void) | undefined
    const setPolicy = (next: DirectoryPolicy) => {
      observeRules?.([])
      policy = next
      if (routingContext) observeRules = this.routeRules?.observe(
        { ...routingContext, ...next.identity }, onRulesChanged
      )
    }
    if (direct) {
      const addresses = typeof target === 'string' ? splitDirectUrls(target) : target
      if (!addresses.length)
        throw new DubboError('reference URLs are empty', Code.InvalidArgument)
      const endpoints = new Map<string, ServiceEndpoint>()
      for (const address of addresses) {
        const endpoint = directEndpoint(address, identity)
        const key = identity.group === '*' || identity.group?.includes(',') || identity.version === '*' ?
          JSON.stringify([endpoint.url, serviceKey(endpoint.service)]) : endpoint.url
        const previous = endpoints.get(key)
        if (!previous) {
          endpoints.set(key, endpoint)
          continue
        }
        const selected = previous.service
        const service = endpoint.service
        if (
          selected.path !== service.path ||
          (selected.group ?? '') !== (service.group ?? '') ||
          (selected.version ?? '') !== (service.version ?? '')
        ) {
          throw new DubboError(
            `conflicting Triple service URLs for ${endpoint.url}`,
            Code.InvalidArgument
          )
        }
      }
      reference = fixedSubscription(
        [...endpoints.values()].filter(({ url }) => !excluded?.has(url))
      )
    } else {
      const read = () => {
        const providedBy = config.providedBy ?? this.properties.get(prefixes, 'provided-by')
        const apps = typeof providedBy === 'string' ? applications(providedBy) : providedBy
        return {
          identity: this.referenceIdentity(base, config),
          apps: config.providedBy === undefined && !apps?.length ? undefined : apps,
          registryIds: config.registryIds ?? this.properties.list(prefixes, 'registry-ids'),
          strategy: config.registryStrategy ?? this.properties.get(prefixes, 'registry-strategy') ?? 'merge',
          parameters: this.configurators
            ? { ...this.properties.parameters([...prefixes, 'dubbo.application']), ...config.parameters }
            : undefined
        }
      }
      const open = (plan: ReturnType<typeof read>) => {
        const { identity, strategy, parameters } = plan
        const sources = this.select(this.sources, plan.registryIds)
        if (strategy !== 'merge' && strategy !== 'zone-aware')
          throw new DubboError('registryStrategy must be merge or zone-aware', Code.InvalidArgument)
        const selector = strategy === 'zone-aware'
          ? new RegistrySelector(sources.map(source => source.id!), this.options.registry ?? {})
          : undefined
        const overrides = parameters && this.configurators?.bind({
          ...identity, application: this.app, parameters,
          host: parameters.host ?? routingContext?.host ?? advertise('0.0.0.0')
        })
        const subscription = this.discovery.subscribe(
          sources, identity, plan.apps, excluded, overrides, !!selector
        )
        return { subscription, policy: { identity, overrides, selector } }
      }
      let plan = read()
      let binding = open(plan)
      setPolicy(binding.policy)
      reference = binding.subscription
      if (config.refreshSubscription) {
        // Keep the caller's watch and ready handles stable across directory replacements.
        const view = new EndpointDirectory(name, this.report)
        reference = view
        const follow = (current: typeof binding) =>
          current.subscription.watch(endpoints => {
            if (binding === current) view.replace(endpoints)
          })
        let stop = follow(binding)
        const unwatch = this.properties.watch(() => {
          const next = read()
          if (JSON.stringify(next) === JSON.stringify(plan)) return
          let replacement: typeof binding
          let outcome: 'replaced' | 'blocked' | 'retained' = 'replaced'
          try {
            replacement = open(next)
          } catch (error) {
            this.report(error)
            if (JSON.stringify([plan.identity, plan.apps]) === JSON.stringify([next.identity, next.apps])) {
              this.emit({ type: 'subscription', service: name, outcome: 'retained' })
              return
            }
            // Never route a new identity through the old directory on a configuration error.
            outcome = 'blocked'
            replacement = {
              subscription: new EndpointDirectory(name, this.report),
              policy: { identity: next.identity, overrides: undefined, selector: undefined }
            }
          }
          const previous = binding
          stop()
          plan = next
          binding = replacement
          setPolicy(binding.policy)
          onRebind?.(binding.policy)
          stop = follow(binding)
          previous.subscription.close()
          this.emit({ type: 'subscription', service: name, outcome })
        })
        stopRefreshing = () => {
          unwatch()
          stop()
          binding.subscription.close()
        }
      }
    }
    if (!direct && (config.httpVersion === '1.1' || ('encoding' in config && config.encoding === 'http-json')))
      reference = http1Directory(reference)
    const observe = this.connections.observe(mode)
    const stopObserving = reference.watch((endpoints) => {
      observe(endpoints)
      observeRules?.(endpoints)
      onEndpoints?.(endpoints)
      this.emit({
        type: 'discovery',
        service: name,
        endpoints: endpoints.length
      })
    })
    const result: ServiceSubscription = {
      current: () => reference.current(),
      ready: (timeout, signal) => reference.ready(timeout, signal),
      watch: (listener) => reference.watch(listener),
      close: () => {
        if (!this.subscriptions.delete(result)) return
        stopRefreshing?.()
        stopObserving()
        observe([])
        observeRules?.([])
        onEndpoints?.([])
        reference.close()
      }
    }
    this.subscriptions.add(result)
    return { subscription: result, direct, ...policy }
  }

  start(): Promise<void> {
    if (
      this.starting &&
      (this.state === 'starting' || this.state === 'running')
    )
      return this.starting
    if (this.state !== 'new')
      return Promise.reject(new Error('Dubbo application is closed'))
    this.setState('starting')
    this.starting = this.initialize()
      .then(() => {
        if (this.state === 'starting') this.setState('running')
      })
      .catch(async (error) => {
        this.startupSignal.abort()
        if (this.state !== 'closing') {
          this.setState('closing')
          await this.dispose()
          this.setState('closed')
        }
        throw error
      })
    return this.starting
  }

  close(): Promise<void> {
    if (this.closing) return this.closing
    if (this.state === 'closed') return Promise.resolve()
    this.setState('closing')
    this.startupSignal.abort()
    this.closing = (async () => {
      await this.starting?.catch(() => undefined)
      await this.dispose()
      this.setState('closed')
    })()
    return this.closing
  }

  address(protocol = this.defaultProtocol()): DubboAddress | undefined {
    return this.addresses.get(protocol)
  }

  /** Show the winning scalar properties key and layer. No values or per-call settings are returned. */
  propertySource(prefixes: readonly string[], property: string) {
    return this.properties.source(prefixes, property)
  }

  /** Select an enabled service by its resolved identity after start(). */
  service(
    service: ServiceType | ServiceIdentity,
    options: Pick<ServiceConfig, 'group' | 'version' | 'protocol' | 'interfaceName'> = {}
  ): ServiceHandle {
    this.assertRunning()
    const identity = 'typeName' in service ? { name: service.typeName } : service
    const key = serviceKey({
      ...identity, name: options.interfaceName ?? identity.name,
      group: options.group ?? identity.group, version: options.version ?? identity.version
    })
    const matches = [...this.serviceHandles].filter(([entry]) =>
      serviceKey(entry.identity) === key &&
      (options.protocol === undefined || entry.config.protocol === options.protocol))
    if (!matches.length) throw new DubboError(`unknown service ${key}`, Code.NotFound)
    if (matches.length !== 1)
      throw new DubboError(`specify the protocol for service ${key}`, Code.InvalidArgument)
    return matches[0][1]
  }

  /** Publish manually held services. Repeated calls share any registration in progress. */
  async register(): Promise<void> {
    this.assertRunning()
    if (this.registering) return this.registering
    if (!this.registerPending) return
    // Joiners must observe the same cancellation check as the first caller.
    const registering = this.registerPending().then(() => {
      if (this.startupSignal.signal.aborted)
        throw new DubboError('application closed during registration', Code.Canceled)
      this.registerPending = undefined
    })
    this.registering = registering
    this.trackRegistryTask(registering)
    try {
      await registering
    } finally {
      this.registering = undefined
    }
  }

  /** Replace the default TLS credentials for new connections on a running protocol. */
  rotateTlsIdentity(identity: TlsIdentity, protocol = this.defaultProtocol()): void {
    const rotate = this.state === 'running' ? this.tlsRotations.get(protocol) : undefined
    if (!rotate)
      throw new DubboError(`protocol ${protocol} has no running TLS listener`, Code.FailedPrecondition)
    rotate(identity)
  }

  /** Update TLS options for application-managed outbound connections. */
  rotateClientTls(
    tls: ClientTlsOptions,
    { drainTimeoutMs = this.shutdownTimeoutMs }: { drainTimeoutMs?: number } = {}
  ): void {
    if (this.state !== 'running')
      throw new DubboError('Dubbo application is not running', Code.FailedPrecondition)
    this.connections.rotateTls(tls, drainTimeoutMs)
  }

  connectionStatus() {
    return this.connections.status()
  }

  status(): DubboStatus {
    const references = [...this.readinessChecks].map((check) => check())
    const services = this.serviceStatus?.() ?? []
    const referencesReady = references.every((reference) => reference.state === 'available')
    return {
      state: this.state,
      ready: this.state === 'running' && referencesReady,
      referencesReady,
      exportsReady: this.state === 'running' && services.every(service =>
        service.phase === 'serving' && !service.pendingRegistryIds.length &&
        (service.registration === 'registered' || service.registration === 'private')),
      services,
      addresses: Object.fromEntries(this.addresses),
      connections: this.connectionStatus(),
      registries: Object.fromEntries(
        [...this.registryOperations].map(([id, operations]) => {
          const registry = this.registries.get(id)
          const polls = registry?.pollStatus?.()
          return [
            id,
            {
              required: this.registryRequired(id),
              connect: { ...operations.connect },
              publish: { ...operations.publish },
              ...(operations.report && { report: { ...operations.report } }),
              ...this.discovery.status(registry),
              ...(polls && { polls })
            }
          ]
        })
      ),
      references,
      subscriptions: this.subscriptions.size,
      routingRules: this.routeRules?.watchedRules ?? 0,
      configuratorRules: (this.configurators?.size ?? 0) + (this.providerRules?.size ?? 0)
    }
  }

  private setState(state: DubboApplicationState): void {
    this.state = state
    this.emit({ type: 'application', state })
  }

  private emit(event: DubboEventDetails): void {
    const onEvent = this.options.onEvent
    if (!onEvent) return
    const published = { ...event, timestamp: Date.now() }
    queueMicrotask(() => {
      try {
        onEvent(published)
      } catch {
        // Observers do not participate in the RPC or application lifecycle.
      }
    })
  }

  private statisticsFor(mode: ConnectionMode): CallStatistics {
    if (typeof mode !== 'object') return this.callStatistics[mode ? 'http1' : 'http2']
    let statistics = this.profileStatistics.get(mode)
    if (!statistics) {
      statistics = new CallStatistics()
      this.profileStatistics.set(mode, statistics)
    }
    return statistics
  }

  private routing(
    descriptorName: string,
    options?: ReferenceConfig | JavaReferenceConfig
  ) {
    const java = options && 'encoding' in options ? options : undefined
    const definition = resolveReferenceConfig(this.options, options)
    const { config } = definition
    const { basic: authorization, hook: sign } = resolveAuth(config.auth, this.options.authenticators, 'sign')
    const name = serviceInterface(config.interfaceName ?? descriptorName)
    const overridePath = config.path === undefined ? undefined : servicePath(config.path)
    const json = java?.encoding === 'http-json' ? java : undefined
    const http1 = !!json || (!java && config.httpVersion === '1.1')
    const protocolId = config.protocol ?? this.defaultProtocol()
    if (config.protocol && !Object.prototype.hasOwnProperty.call(this.protocols, protocolId))
      throw new DubboError('unknown reference protocol', Code.InvalidArgument)
    const protocolFormat = java ? undefined : this.protocols[protocolId]?.contentType
    if (config.connections !== undefined && config.connections !== 0)
      assertPositive(config.connections, 'connections')
    const referencePrefixes = interfacePropertyPrefixes('reference', name, config.consumer)
    const referenceParameterPrefixes = [...referencePrefixes, 'dubbo.application']
    const metrics = createConsumerCallMetrics(
      this.options.observableOptions,
      http1 ? 'connect' : 'grpc'
    )
    let subscription: ServiceSubscription | undefined
    let overrides: ConfiguratorBinding | undefined
    let selector: RegistrySelector | undefined
    let direct = false
    let identity: ServiceIdentity | undefined
    let releaseError: DubboError | undefined
    const pending = new Set<(error: unknown) => void>()
    const selectionListeners = new Set<() => void>()
    let directoryGeneration = 0
    let selectionRevision = 0
    const updateSelection = () => {
      selectionRevision++
      for (const listener of selectionListeners) listener()
    }
    let stopProbing: (() => void) | undefined
    let mode: ConnectionMode
    let statistics: CallStatistics
    let balance: LoadBalancer
    const setupPool = () => {
      if (mode !== undefined) return
      const count = config.connections ?? this.properties.integer(referencePrefixes, 'connections') ?? 0
      const isolated = config.isolateConnections ??
        this.properties.boolean(referencePrefixes, 'isolate-connections') ?? false
      if (http1 && count)
        throw new DubboError('connections requires Triple, use isolateConnections with HTTP JSON', Code.InvalidArgument)
      mode = http1
        ? this.connections.httpJson(json?.httpOptions, config.tls, isolated)
        : this.connections.triple(config.tls, count, isolated)
      statistics = this.statisticsFor(mode)
      balance = new LoadBalancer(statistics)
    }
    const activeLimit = config.actives ?? 0
    const pendingLimit = config.maxPendingCalls ?? 64
    if (activeLimit !== 0) assertPositive(activeLimit, 'actives')
    if (pendingLimit !== 0) assertPositive(pendingLimit, 'maxPendingCalls')
    const admission = new CallAdmission(activeLimit, pendingLimit, (listener) =>
      this.properties.watch(listener)
    )
    const stickyEndpoints = new Map<string, string>()
    const caches = new Map<string, UnaryCache>()
    const failbacks = new FailbackQueue()
    const warned = new Set<string>()
    const context: RoutingContext = {
      application: this.app,
      host: config.parameters?.host ?? advertise('0.0.0.0'),
      name,
      group: config.group,
      version: config.version
    }
    const routingContext = (
      parameters?: RoutingContext['parameters']
    ): RoutingContext => {
      const configured = this.properties.parameters(referenceParameterPrefixes)
      return {
        ...context,
        ...identity,
        host: config.parameters?.host ?? configured?.host ?? context.host,
        parameters: parameters ?? { ...configured, ...config.parameters }
      }
    }
    const registryZone = (
      method?: ReferenceMethodConfig, call?: DubboCallOptions,
      prefixes = referencePrefixes,
      params = { ...this.properties.parameters(referenceParameterPrefixes), ...config.parameters }
    ): RegistryZone => {
      if (!selector) return {}
      const zone = call?.registryZone ?? method?.registryZone ?? config.registryZone ??
        params?.registry_zone ?? this.properties.get(prefixes, 'registry-zone')
      const force = call?.registryZoneForce ?? method?.registryZoneForce ?? config.registryZoneForce ??
        (params?.registry_zone_force === undefined
          ? this.properties.boolean(prefixes, 'registry-zone-force')
          : params.registry_zone_force.toLowerCase() === 'true')
      return { zone, force }
    }
    const select = (
      endpoints: readonly ServiceEndpoint[],
      tag?: string,
      forceTag?: boolean,
      invocation?: Invocation,
      headers?: Headers,
      parameters?: RoutingContext['parameters']
    ) => {
      if (direct) return endpoints
      if (!this.routeRules) return filterTags(endpoints, tag, forceTag)
      const selection = {
        ...routingContext(parameters),
        method: invocation?.wireMethod ?? invocation?.method,
        headers,
        arguments: invocation?.arguments
      }
      return (
        this.routeRules.current(selection, endpoints, tag, forceTag) ??
        this.routeRules.apply(selection, endpoints, tag, forceTag)
      )
    }
    const assertReference = () => {
      if (releaseError) throw releaseError
    }
    const wait = <T>(
      promise: Promise<T>,
      signal: AbortSignal | undefined,
      timeout: number,
      interruptOnSelectionChange = false
    ) => cancellable(
      promise, signal, timeout, pending, releaseError,
      interruptOnSelectionChange ? selectionListeners : undefined
    )
    const waitForAddresses = async (
      active: ServiceSubscription, signal: AbortSignal | undefined, timeout: number, remaining = timeout
    ) => {
      const waiting = new AbortController()
      try {
        await wait(active.ready(timeout, waiting.signal), signal, remaining)
      } finally {
        waiting.abort()
      }
    }
    const getSubscription = () => {
      if (!subscription) {
        setupPool()
        const created = this.createSubscription(
          { name },
          config,
          context,
          mode,
          (endpoints) => {
            balance.update(endpoints)
            updateSelection()
          },
          updateSelection,
          next => {
            directoryGeneration++
            failbacks.cancel()
            identity = next.identity
            selector = next.selector
            overrides = next.overrides
            stickyEndpoints.clear()
            caches.clear()
            warned.clear()
            if (this.state === 'running') {
              const error = new DubboError('reference directory changed before dispatch', Code.Aborted)
              for (const cancel of [...pending]) cancel(error)
            }
          }
        )
        subscription = created.subscription
        overrides = created.overrides
        selector = created.selector
        direct = created.direct
        identity = created.identity
      }
      return subscription
    }
    const waitForSelection = async (
      active: ServiceSubscription,
      current: readonly ServiceEndpoint[],
      result: PendingRouteSelection,
      signal: AbortSignal | undefined,
      deadline: number,
      bounded = false
    ) => {
      let stop: (() => void) | undefined
      let releaseSlot: (() => void) | undefined
      try {
        if (bounded) releaseSlot = admission.waitForEndpoint()
        const changed = new Promise<undefined>((resolve) => {
          stop = active.watch((endpoints) => {
            if (endpoints !== current) resolve(undefined)
          })
        })
        return await wait(
          Promise.race([result.pending, changed]), signal, deadline - performance.now()
        )
      } finally {
        stop?.()
        result.stop()
        releaseSlot?.()
      }
    }
    const waitForEndpoint = async (
      candidates: readonly ServiceEndpoint[],
      waitingForPoolSlot: boolean,
      signal: AbortSignal | undefined,
      deadline: number
    ) => {
      const releaseSlot = admission.waitForEndpoint()
      let selectionListener: (() => void) | undefined
      let stopWatchingConnections: (() => void) | undefined
      try {
        const changed = new Promise<void>((resolve) => {
          stopWatchingConnections = this.connections.watchAvailability(
            candidates, mode, waitingForPoolSlot, resolve
          )
          selectionListeners.add(selectionListener = resolve)
        })
        await wait(changed, signal, deadline - performance.now())
      } finally {
        if (selectionListener) selectionListeners.delete(selectionListener)
        stopWatchingConnections?.()
        releaseSlot()
      }
    }
    // Readiness has no invocation yet. Check the reference default against the service union.
    // Method and per-call overrides are matched separately at dispatch.
    const referenceFormat = config.contentType ?? protocolFormat
    const readyForFormat = (endpoints: readonly ServiceEndpoint[]) => {
      if (direct || referenceFormat === undefined) return endpoints
      const media = wrapperMedia(referenceFormat) ?? normalizeContentType(referenceFormat)
      return endpoints.filter(createMediaMatcher('', '', media, http1, false))
    }
    const eligibleEndpoints = (endpoints: readonly ServiceEndpoint[]) => {
      if (direct) return endpoints
      const scoped = selector ? selector.scope(endpoints, registryZone()) : endpoints
      const routed = this.routeRules
        ? this.routeRules.current(routingContext(), scoped, config.tag, config.forceTag)
        : filterTags(scoped, config.tag, config.forceTag)
      return routed && readyForFormat(routed)
    }
    const readiness = (): DubboReferenceStatus => {
      const endpoints = subscription?.current() ?? []
      const candidates = eligibleEndpoints(endpoints)
      let state: DubboReferenceStatus['state']
      if (!subscription || candidates === undefined) state = 'checking'
      else if (!endpoints.length) state = 'no-address'
      else if (!candidates.length) state = 'routing'
      else if (
        candidates.some((endpoint) => this.connections.available(endpoint, mode))
      )
        state = 'available'
      else state = 'unreachable'
      return {
        service: name,
        group: identity?.group ?? config.group,
        version: identity?.version ?? config.version,
        endpoints: endpoints.length,
        eligible: candidates?.length ?? 0,
        state
      }
    }
    const checkReference = async (timeout: number) => {
      if (releaseError) return
      assertPositive(timeout, 'checkTimeoutMs')
      const deadline = performance.now() + timeout
      const { signal } = this.startupSignal
      const active = getSubscription()
      await waitForAddresses(active, signal, timeout)
      const unavailable = (cause?: unknown) =>
        new DubboError(
          `no reachable endpoint for ${name}`,
          Code.Unavailable,
          undefined,
          undefined,
          cause
        )
      let lastFailure: unknown
      while (performance.now() < deadline) {
        if (releaseError) return
        const revision = selectionRevision
        const endpoints = active.current()
        const scoped = selector ? selector.scope(endpoints, registryZone()) : endpoints
        const selection = select(scoped, config.tag, config.forceTag)
        const routed =
          'pending' in selection
            ? await waitForSelection(
                active,
                endpoints,
                selection,
                signal,
                deadline
              )
            : selection
        if (releaseError) return
        if (!routed || selectionRevision !== revision) continue
        const eligible = readyForFormat(routed)
        if (routed.length && !eligible.length)
          throw new DubboError('no compatible Triple provider for the requested Content-Type', Code.FailedPrecondition)
        if (
          direct && lastFailure &&
          eligible.some((endpoint) => this.connections.available(endpoint, mode))
        )
          return
        const openingWaiters: AbortController[] = []
        const attempts = eligible.flatMap((endpoint) => {
          const connection = this.connections.prepare(endpoint, mode)
          if (!connection) return []
          const waiter = new AbortController()
          openingWaiters.push(waiter)
          return [this.connections.open(connection, (opening) =>
            waitForConnection(opening, waiter.signal)
          ).then(() => endpoint)]
        })
        if (attempts.length) {
          const firstReachable = new Promise<ServiceEndpoint>(
            (resolve, reject) => {
              let pending = attempts.length
              for (const attempt of attempts) {
                void attempt.then(resolve, (error: unknown) => {
                  if (--pending === 0) reject(unavailable(error))
                })
              }
            }
          )
          try {
            const endpoint = await wait(
              firstReachable,
              signal,
              deadline - performance.now(),
              !direct
            )
            if (
              eligibleEndpoints(active.current())?.some(
                (current) => current.url === endpoint.url
              )
            )
              return
          } catch (error) {
            if (error === selectionChanged) continue
            if (signal.aborted) throw error
            if (DubboError.from(error).code === Code.DeadlineExceeded)
              throw direct ? lastFailure ?? error : error
            // A fixed address can recover from a handshake timeout during startup.
            // Other direct connection errors, including TLS verification failures, are terminal.
            if (
              direct && !unwrapNodeErrorChain(error).some(
                (cause) => getNodeErrorProps(cause).code === 'ETIMEDOUT'
              )
            )
              throw error
            lastFailure = error
          } finally {
            for (const waiter of openingWaiters)
              abortWithReason(waiter, selectionChanged)
            await Promise.allSettled(attempts)
          }
        }
        const remaining = deadline - performance.now()
        if (remaining > 0)
          await delay(Math.min(100, remaining), undefined, { signal }).catch(
            (error: unknown) => {
              throw DubboError.from(error, Code.Canceled)
            }
          )
      }
      throw lastFailure ?? unavailable()
    }
    const initializeReference = async (trackReadiness: boolean) => {
      if (releaseError) return
      setupPool()
      const { subscribe, check, probe, timeout } = referenceStartup(
        this.options, config, this.properties, referencePrefixes
      )
      if (!subscribe) {
        this.readinessChecks.delete(readiness)
        return
      }
      if (!check) getSubscription()
      if (probe && (!check || trackReadiness)) {
        stopProbing = this.connections.monitor(
          () =>
            this.state === 'running' && subscription
              ? eligibleEndpoints(subscription.current())
              : undefined,
          mode
        )
      }
      if (check) {
        if (trackReadiness) this.readinessChecks.add(readiness)
        await checkReference(timeout!).catch((error: unknown) => {
          if (!releaseError) throw error
        })
      }
    }
    const startupCheck = () => initializeReference(true)
    if (this.state === 'new') {
      this.checks.add(startupCheck)
      if (config.check) this.readinessChecks.add(readiness)
    } else if (this.state === 'running')
      void initializeReference(false).catch(this.report)
    return {
      release: () => {
        releaseError = new DubboError(
          `reference for ${name} was released`,
          Code.FailedPrecondition
        )
        failbacks.cancel()
        for (const cancel of pending) cancel(releaseError)
        this.checks.delete(startupCheck)
        this.readinessChecks.delete(readiness)
        stopProbing?.()
        subscription?.close()
        subscription = undefined
        stickyEndpoints.clear()
        caches.clear()
        warned.clear()
      },
      invoke: async <T>(
        invocation: Invocation,
        call: (attempt: CallAttempt) => Promise<T>
      ): Promise<T> => {
        const { method, options: callOptions, signal } = invocation
        const inbound = this.inbound.getStore()
        const startedAt = performance.now()
        const selection = identity ?? this.referenceIdentity({ name }, config)
        const wireMethod = invocation.wireMethod ?? method
        const methodConfig = definition.method(method, wireMethod)
        const observers = callOptions?.rpcObservers?.length
          ? [...methodConfig.rpcObservers ?? [], ...callOptions.rpcObservers] : methodConfig.rpcObservers
        const listener = callOptions?.onPolicy ?? methodConfig.onPolicy ?? config.onPolicy ?? this.options.onPolicy
        let diagnose: ((endpoint?: ServiceEndpoint, advertised?: Readonly<Record<string, string>>) => void) | undefined
        let filterChain: RpcFilterChain | undefined
        let filterSignal: AbortController | undefined
        const logical = observers?.length ? observeRpc(observers, {
          scope: 'call', service: name, method: invocation.wireMethod ?? method
        }) : undefined
        const record = metrics?.(name, invocation.wireMethod ?? method, {
          serviceGroup: selection.group,
          serviceVersion: selection.version
        })
        const selections = callOptions?.onSelection ?? methodConfig.onSelection ?? config.onSelection ?? this.options.onSelection
        const callId = selections ? randomUUID() : undefined
        let selectionCount = 0
        let attempts = 0
        const background = (callOptions as RetryOptions | undefined)?.[backgroundRetry]
        let defer: ((cause: DubboError) => T) | undefined
        let lastOrigin: string | undefined
        let fallback: UnaryFallback | false | undefined
        let code: 0 | Code = 0
        let deadlineSignal: ReturnType<typeof createDeadlineSignalAt> | undefined
        let releaseAdmission: (() => void) | undefined
        let releaseEndpoint: (() => void) | undefined
        let activateStreamCompletion: (() => void) | undefined
        const notify = (phase: 'headers' | 'complete', code: 0 | Code) =>
          this.emit({
            type: 'rpc',
            service: name,
            method,
            httpVersion: http1 ? '1.1' : '2',
            phase,
            durationMs: performance.now() - startedAt,
            attempts,
            code
          })
        const complete = (code: 0 | Code) => {
          diagnose?.()
          deadlineSignal?.cleanup()
          releaseEndpoint?.()
          releaseAdmission?.()
          record?.(code)
          filterChain?.end(code)
          filterSignal?.abort()
          logical?.end(code)
          notify('complete', code)
        }
        try {
          assertReference()
          this.assertRunning()
          const active = getSubscription()
          const generation = directoryGeneration
          const requested = callOptions?.contentType ?? methodConfig.contentType ?? config.contentType ?? protocolFormat
          const headers = definition.headers(methodConfig, callOptions?.headers)
          let contentType: IdlContentType | undefined
          const javaWrapper = java && !json ? wrapperMedia(requested) : undefined
          let bare = false
          if (javaWrapper) {
            if (headers.has('content-type') && wrapperMedia(headers.get('content-type')) !== javaWrapper)
              throw new DubboError('Java Wrapper Content-Type conflict', Code.InvalidArgument)
            headers.set('content-type', wrapperHeader(javaWrapper))
          } else if (requested !== undefined) {
            const format = normalizeContentType(requested)
            if (isCustomType(format)) requireTripleCodec(this.codecs, format)
            else if (format !== 'application/json' && format !== 'application/proto' &&
                format !== 'application/grpc+json' && format !== 'application/grpc+proto')
              throw new DubboError('unsupported IDL contentType', Code.InvalidArgument)
            if (java && (json ? format !== 'application/json' : format !== 'application/grpc+proto' && format !== 'application/grpc+json'))
              throw new DubboError('Java encoding conflicts with contentType', Code.InvalidArgument)
            bare = format === 'application/json' || format === 'application/proto' || isCustomType(format)
            if (bare && !invocation.unary)
              throw new DubboError('HTTP contentType requires unary RPC', Code.InvalidArgument)
            contentType = format
            if (headers.has('content-type')) checkContentType(bare ? 'http' : 'grpc', headers, format.endsWith('proto'), 'request', isCustomType(format) ? format : undefined)
            headers.set('content-type', contentType)
          }
          const media = javaWrapper ?? contentType
          const matchesMedia = direct ? undefined :
            createMediaMatcher(wireMethod, method, media, http1, !!json && media === undefined)
          if (!java && http1 && !bare)
            throw new DubboError('HTTP/1.1 requires a unary HTTP contentType', Code.InvalidArgument)
          if (authorization && !headers.has('authorization')) headers.set('authorization', authorization)
          const methodPrefixes = interfacePropertyPrefixes(
            'reference', name, config.consumer, method, wireMethod
          )
          const policyPrefixes = [...methodPrefixes, ...referencePrefixes]
          const parameters: ReferenceConfig['parameters'] = Object.assign(
            Object.create(null),
            this.properties.parameters([...policyPrefixes, 'dubbo.application']),
            config.parameters,
            methodConfig.parameters,
            callOptions?.parameters
          )
          const zone = registryZone(methodConfig, callOptions, policyPrefixes, parameters)
          const cluster =
            callOptions?.cluster ?? methodConfig.cluster ?? config.cluster ??
            this.properties.get(policyPrefixes, 'cluster') ??
            'failover'
          const defaults = callDefaults(this.options, invocation.unary)
          if (cluster === 'failback') defaults.retries = 3
          const inheritedDeadline = getSignalDeadline(signal) ?? Infinity
          const localTimeout =
            invocation.timeoutMs ??
            methodConfig.timeoutMs ??
            config.timeoutMs ??
            this.properties.integer(policyPrefixes, 'timeout')
          const typedSource = (key: TracedKey): PolicyOrigin | undefined =>
            (key === 'timeoutMs' ? invocation.timeoutMs : key === 'failbackTasks' ? undefined : callOptions?.[key]) !== undefined
              ? { source: 'call', key } : definition.origin(methodConfig, key)
          const timeoutSource = listener && (typedSource('timeoutMs') ?? this.properties.source(policyPrefixes, 'timeout'))
          // Load the initial documents within the caller's budget, then pin
          // timeouts and retry policy while the directory remains live.
          if (overrides && !overrides.current()) {
            const binding = overrides
            const initial = localTimeout ?? defaults.timeoutMs
            assertPositive(initial, 'timeoutMs')
            let stop: (() => void) | undefined
            try {
              const ready = new Promise<void>(resolve => { stop = binding.watch(resolve) })
              await wait(ready, signal, Math.min(startedAt + initial, inheritedDeadline) - performance.now())
            } finally {
              stop?.()
            }
          }
          const snapshot = overrides?.current()
          const policy = snapshot?.policy(method, wireMethod)
          const configuredTimeout = invocation.timeoutMs ?? policy?.timeoutMs ?? localTimeout
          const timeout = configuredTimeout ?? defaults.timeoutMs
          assertPositive(timeout, 'timeoutMs')
          let retriesSource: PolicyOrigin | undefined
          const configuredRetries =
            callOptions?.retries ?? policy?.retries ??
            methodConfig.retries ??
            config.retries ??
            this.properties.retryCount(methodPrefixes, referencePrefixes,
              listener ? source => { retriesSource = source } : undefined)
          const budget = new CallBudget(
            startedAt, inheritedDeadline,
            { timeoutMs: configuredTimeout, retries: configuredRetries }, defaults
          )
          assertRetries(budget.retries)
          const filters = callOptions?.filters?.length
            ? [...methodConfig.filters ?? [], ...callOptions.filters] : methodConfig.filters
          if (filters?.length) {
            filterChain = new RpcFilterChain()
            filterSignal = createLinkedAbortController(signal)
            await wait(filterChain.enter(filters, {
              side: 'consumer', service: name, method: wireMethod, group: selection.group, version: selection.version,
              headers, signal: filterSignal.signal
            }), signal, budget.remaining())
            assertReference()
            this.assertRunning()
          }
          if (invocation.unary)
            validateUnary(methodConfig.validate ?? config.validate, invocation.arguments ?? [])
          const retryBackoff = callOptions?.retryBackoffMs ?? methodConfig.retryBackoffMs ??
            config.retryBackoffMs ?? this.properties.integer(policyPrefixes, 'retry-backoff') ?? 0
          if (retryBackoff !== 0) assertPositive(retryBackoff, 'retryBackoffMs')
          const configuredLoadbalance =
            callOptions?.loadbalance ??
            methodConfig.loadbalance ??
            config.loadbalance ??
            this.properties.get(policyPrefixes, 'loadbalance')
          if (configuredLoadbalance !== undefined && typeof configuredLoadbalance !== 'function' &&
              !isLoadBalance(configuredLoadbalance)) {
            throw new DubboError(
              `unsupported load balance ${configuredLoadbalance}`,
              Code.InvalidArgument
            )
          }
          const multi = cluster === 'forking' || cluster === 'broadcast' || cluster === 'mergeable'
          const merger = cluster === 'mergeable' ? normalizeMerger(callOptions?.merger ?? methodConfig.merger ??
            config.merger ?? this.properties.get(policyPrefixes, 'merger')) : undefined
          const mergeErrors = callOptions?.mergeErrors ?? methodConfig.mergeErrors ?? config.mergeErrors ?? 'fail'
          if (cluster === 'mergeable' && mergeErrors !== 'fail' && mergeErrors !== 'skip')
            throw new DubboError('invalid mergeErrors', Code.InvalidArgument)
          if (!multi && cluster !== 'failfast' && cluster !== 'failover' && cluster !== 'available' && cluster !== 'failback')
            throw new DubboError(`unsupported cluster strategy ${cluster}`, Code.InvalidArgument)
          const preferReady = cluster === 'available' || (callOptions?.preferReady ??
            methodConfig.preferReady ?? config.preferReady ??
            this.properties.boolean(policyPrefixes, 'prefer-ready'))
          const pinned = callOptions?.endpoint === undefined
            ? undefined
            : directEndpoint(callOptions.endpoint, { name }).url
          const excluded = endpointOrigins(
            { name },
            methodConfig.excludedEndpoints,
            callOptions?.excludedEndpoints
          )
          if (pinned !== undefined && excluded?.has(pinned)) {
            if (selections) reportSelection(selections, {
              callId: callId!, job: background?.job, service: name, method: wireMethod, selection: ++selectionCount,
              phase: 'empty', strategy: cluster, reason: 'pinned-excluded', directorySize: active.current().length,
              routed: 0, eligible: 0, background: !!background, code: Code.Unavailable
            })
            throw new DubboError(`no ready endpoint for ${name}`, Code.Unavailable)
          }
          const stickyConfigured = callOptions?.sticky ?? methodConfig.sticky ?? config.sticky ??
            this.properties.boolean(policyPrefixes, 'sticky')
          // Keep affinity stable through re-selection and retries, even if the directory changes.
          let hash: ReturnType<typeof consistentHashOptions> | undefined
          const idempotent =
            callOptions?.idempotent ??
            methodConfig.idempotent ??
            config.idempotent ??
            invocation.declaredIdempotent
          if ((multi || cluster === 'failback') && (!invocation.unary || !idempotent))
            throw new DubboError('this cluster strategy requires an idempotent unary RPC', Code.InvalidArgument)
          const forks = cluster === 'forking' ? callOptions?.forks ?? methodConfig.forks ?? config.forks ??
            this.properties.integer(policyPrefixes, 'forks') ?? 2 : 0
          const failPercent = cluster === 'broadcast' ? callOptions?.broadcastFailPercent ??
            methodConfig.broadcastFailPercent ?? config.broadcastFailPercent ??
            this.properties.integer(policyPrefixes, 'broadcast.fail.percent') ?? 100 : 100
          if (!Number.isSafeInteger(forks) || forks < 0 || !Number.isInteger(failPercent) ||
              failPercent < 0 || failPercent > 100)
            throw new DubboError('invalid forks or broadcast failure percentage', Code.InvalidArgument)
          const failbackTasks = cluster === 'failback'
            ? config.failbackTasks ?? this.properties.integer(referencePrefixes, 'failbacktasks') ?? 100 : 0
          const failbackDelay = callOptions?.failbackDelayMs ?? methodConfig.failbackDelayMs ?? config.failbackDelayMs ?? 5000
          if (listener) {
            const source = (key: TracedKey, property: string = key) =>
              typedSource(key) ?? this.properties.source(policyPrefixes, property)
            const clusterOrigin = source('cluster')
            const balanceOrigin = source('loadbalance')
            const backoffOrigin = source('retryBackoffMs', 'retry-backoff')
            const forksOrigin = cluster === 'forking' ? source('forks') : undefined
            const percentOrigin = cluster === 'broadcast' ? source('broadcastFailPercent', 'broadcast.fail.percent') : undefined
            const idempotentOrigin = typedSource('idempotent')
            retriesSource ??= typedSource('retries')
            const sdk = { source: 'sdkDefault' as const }
            const metadata = (key: string): PolicyOrigin => ({ source: direct ? 'direct' : 'provider', key })
            diagnose = (endpoint, advertised) => {
              diagnose = undefined
              const rule = (key: string) => snapshot?.origin(method, wireMethod, key, endpoint)
              const timeoutOrigin: PolicyOrigin = budget.deadline === inheritedDeadline ? { source: 'deadline' } :
                invocation.timeoutMs !== undefined ? { source: 'call', key: 'timeoutMs' } :
                rule('timeout') ?? timeoutSource ?? (budget.providerTimeoutKey ? metadata(budget.providerTimeoutKey) :
                  defaults.timeoutMs === 3000 ? { source: 'javaDefault' } : sdk)
              const retryOrigin: PolicyOrigin = callOptions?.retries !== undefined ? { source: 'call', key: 'retries' } :
                rule('retries') ?? retriesSource ?? (budget.providerRetriesKey ? metadata(budget.providerRetriesKey) :
                  defaults.retries > 0 ? { source: 'javaDefault' } : sdk)
              const balanceKey = [wireMethod + '.loadbalance', method + '.loadbalance', 'loadbalance']
                .find(key => advertised?.[key] != null)
              const advertisedBalance = balanceKey && advertised?.[balanceKey]
              const fromMetadata = !!advertisedBalance && isLoadBalance(advertisedBalance)
              const balance = configuredLoadbalance ?? (fromMetadata ? advertisedBalance : 'random')
              const ordered = cluster === 'available' || cluster === 'broadcast'
              reportPolicy(listener, {
                service: name, method: wireMethod, selected: !!endpoint,
                ...(media && { contentType: { ...typedSource('contentType') ?? { source: 'protocol' as const }, value: media } }),
                timeoutMs: { ...timeoutOrigin, value: Math.max(0, Math.round(budget.deadline - startedAt)) },
                retries: { ...retryOrigin, value: budget.retries },
                ordinaryRetriesEnabled: !!idempotent && invocation.unary && cluster === 'failover' && budget.retries > 0,
                retryBackoffMs: { ...backoffOrigin ?? sdk, value: retryBackoff },
                idempotent: { ...idempotentOrigin ?? (invocation.declaredIdempotent ? { source: 'idl' } : sdk), value: !!idempotent },
                cluster: { ...clusterOrigin ?? sdk, value: cluster },
                loadbalance: ordered ? { source: 'cluster', value: 'directoryOrder' } :
                  { ...balanceOrigin ?? (balanceKey && fromMetadata ? metadata(balanceKey) : sdk),
                    value: typeof balance === 'function' ? 'custom' : balance },
                ...(cluster === 'mergeable' && {
                  merger: { ...source('merger') ?? sdk, value: typeof merger === 'function' ? 'custom' :
                    merger === true ? 'auto' : merger ?? 'none' },
                  mergeErrors: { ...typedSource('mergeErrors') ?? sdk, value: mergeErrors }
                }),
                ...(cluster === 'failback' && {
                  failbackTasks: { ...typedSource('failbackTasks') ?? this.properties.source(referencePrefixes, 'failbacktasks') ?? sdk,
                    value: failbackTasks },
                  failbackDelayMs: { ...typedSource('failbackDelayMs') ?? sdk, value: failbackDelay }
                }),
                ...(cluster === 'forking' && { forks: { ...forksOrigin ?? sdk, value: forks } }),
                ...(cluster === 'broadcast' && { broadcastFailPercent: { ...percentOrigin ?? sdk, value: failPercent } })
              })
            }
          }
          if (!background && cluster !== 'failback' && !multi && idempotent && invocation.unary) fallback = methodConfig.fallback ?? config.fallback
          const cacheConfig = methodConfig.cache ?? config.cache
          let cache: UnaryCache | undefined
          if (!background && cluster !== 'failback' && !sign && !multi && idempotent && invocation.protobuf && cacheConfig) {
            // All content types share the configured per-method LRU budget.
            cache = caches.get(wireMethod)
            if (!cache) {
              cache = new UnaryCache(cacheConfig)
              caches.set(wireMethod, cache)
            }
          }
          if (cluster === 'failback') {
            assertPositive(failbackTasks, 'failbackTasks')
            assertPositive(failbackDelay, 'failbackDelayMs')
            const result = callOptions?.failbackResult ?? methodConfig.failbackResult ?? config.failbackResult
            if (result !== undefined && typeof result !== 'function')
              throw new DubboError('failbackResult must be a synchronous function', Code.InvalidArgument)
            if (!invocation.protobuf && !result)
              throw new DubboError('Java failback needs a typed failbackResult', Code.InvalidArgument)
            let replay: ReturnType<NonNullable<Invocation['snapshotReplay']>>
            try { replay = invocation.snapshotReplay!() }
            catch { throw new DubboError('failback cannot snapshot these RPC arguments', Code.InvalidArgument) }
            const cursor: NonNullable<RetryOptions[typeof backgroundRetry]> = {}
            const next: RetryOptions = { ...callOptions, contentType: media, headers: new Headers(callOptions?.headers),
              parameters: { ...callOptions?.parameters }, excludedEndpoints: [...callOptions?.excludedEndpoints ?? []],
              filters: [...callOptions?.filters ?? []], rpcObservers: [...callOptions?.rpcObservers ?? []],
              onHeader: undefined, onTrailer: undefined, cluster: 'failfast', retries: 0, waitForReady: false,
              [backgroundRetry]: cursor }
            defer = cause => {
              if (!budget.retries || releaseError || generation !== directoryGeneration || budget.remaining() <= 0)
                throw cause
              failbacks.assertCapacity(failbackTasks)
              const ack = result?.()
              if (ack instanceof Promise) {
                void ack.catch(() => undefined)
                throw new DubboError('failbackResult must be synchronous', Code.InvalidArgument)
              }
              const reply = invocation.protobuf ? invocation.protobuf.reply(ack ?? {}, false) : ack
              assertReference()
              this.assertRunning()
              cursor.lastOrigin = lastOrigin
              const job = cursor.job = randomUUID()
              failbacks.enqueue({ retries: budget.retries, delayMs: failbackDelay, limit: failbackTasks, caller: signal, shutdown: this.startupSignal.signal,
                run: jobSignal => this.inbound.exit(() => replay({ ...next, signal: jobSignal })),
                notify: (phase, attempt) => this.emit({ type: 'failback', job, callId, phase, attempt, service: name, method: wireMethod }) })
              return reply as T
            }
          }
          const tag = headers.get(tagKey) ||
            (callOptions?.tag ?? methodConfig.tag ?? config.tag)
          const forceHeader = headers.get(forceTagKey)
          const forceTag =
            forceHeader === null
              ? callOptions?.forceTag ?? methodConfig.forceTag ?? config.forceTag
              : forceHeader.toLowerCase() === 'true'
          const waitForReady =
            callOptions?.waitForReady ?? methodConfig.waitForReady ?? config.waitForReady
          const tried = new Set<string>()
          const failedAttempts = new Set<string>()
          let waitingForPoolSlot = false
          let unprocessedEndpoint: string | undefined
          let transparentRetry = false
          let lastFailure: unknown
          let retryDelay = 0
          if (signal?.aborted)
            throw DubboError.from(getAbortSignalReason(signal), Code.Canceled)
          const scope = config.activesScope ?? this.properties.get(referencePrefixes, 'actives-scope') ??
            (this.options.compatibility?.javaDefaults ? 'endpoint' : 'reference')
          if (scope !== 'reference' && scope !== 'endpoint')
            throw new DubboError('activesScope must be reference or endpoint', Code.InvalidArgument)
          const readLimit = () => {
            const limit = methodConfig.actives ??
              (scope === 'endpoint' ? config.actives : undefined) ??
              this.properties.integer(policyPrefixes, 'actives') ?? 0
            if (limit !== 0) assertPositive(limit, 'method actives')
            return limit
          }
          if (scope === 'reference') {
            const reservation = admission.reserve(method, readLimit)
            if (typeof reservation === 'function') releaseAdmission = reservation
            else {
              try {
                releaseAdmission = await wait(
                  reservation.ready, signal, budget.remaining()
                )
              } catch (error) {
                reservation.cancel()
                throw error
              }
            }
          }
          if (!active.current().length && waitForReady === undefined && cluster !== 'failback') {
            if (selections) reportSelection(selections, {
              service: name, method: wireMethod, callId: callId!, job: background?.job, selection: ++selectionCount, phase: 'empty', strategy: cluster,
              reason: 'no-address', directorySize: 0, routed: 0, eligible: 0, background: !!background
            })
            await waitForAddresses(active, signal, timeout, budget.remaining())
          }
          while (budget.remaining() > 0) {
            if (directoryGeneration !== generation)
              throw new DubboError('reference directory changed before dispatch', Code.Aborted)
            assertReference()
            this.assertRunning()
            if (signal?.aborted)
              throw DubboError.from(getAbortSignalReason(signal), Code.Canceled)
            if (retryDelay > 0) {
              const pause = createLinkedAbortController(signal)
              this.retryPauses.add(pause)
              try {
                await wait(
                  delay(retryDelay, undefined, { signal: pause.signal, ref: false }),
                  pause.signal,
                  budget.remaining()
                )
              } finally {
                this.retryPauses.delete(pause)
                pause.abort()
              }
              retryDelay = 0
              continue
            }
            // Readiness can restart selection before dispatch. Later attempts use the retry policy.
            const mayWait = waitForReady === true && attempts === 0
            const revision = selectionRevision
            const current = active.current()
            const scoped = selector ? selector.scope(current, zone) : current
            const result = scoped.length
              ? select(scoped, tag, forceTag, invocation, headers, parameters)
              : scoped
            const selected =
              'pending' in result
                ? await waitForSelection(
                    active,
                    current,
                    result,
                    signal,
                    budget.deadline,
                    mayWait
                  )
                : result
            if (!selected || selectionRevision !== revision) continue
            assertReference()
            const constrained = pinned !== undefined || excluded
              ? selected.filter(({ url }) => !excluded?.has(url) && (pinned === undefined || url === pinned))
              : selected
            const candidates = matchesMedia ? constrained.filter(matchesMedia) : constrained
            const available = candidates.filter(
              (endpoint) =>
                !tried.has(endpoint.url) &&
                this.connections.canAttempt(endpoint, mode)
            )
            const untried = failedAttempts.size
              ? available.filter(({ url }) => !failedAttempts.has(url))
              : available
            const pool = untried.length ? untried : available
            const center = selector?.choose(pool, zone)
            const eligible = selector ? center?.endpoints ?? [] : pool
            // A merger promises one result per routed group. A format mismatch is a
            // precondition failure even with mergeErrors=skip. With zone-aware routing
            // only the selected registry participates in the merge.
            if (constrained.length && (!candidates.length ||
              (merger && candidates.length < constrained.length &&
                missingMediaGroup(constrained, candidates, center?.id)))) {
              if (selections) reportSelection(selections, {
                callId: callId!, job: background?.job, service: name, method: wireMethod, selection: ++selectionCount,
                phase: 'empty', strategy: cluster, reason: 'incompatible-content-type', directorySize: current.length,
                routed: selected.length, eligible: 0, background: !!background, code: Code.FailedPrecondition
              })
              throw new DubboError('no compatible Triple provider for the requested Content-Type', Code.FailedPrecondition)
            }
            if (center)
              this.emit({
                type: 'registrySelection', id: center.id, reason: center.reason,
                service: name, method: wireMethod, candidates: eligible.length
              })
            const advertised = (selector ? eligible : candidates)[0]?.service.params
            const advertisedLoadbalance =
              advertised?.[`${wireMethod}.loadbalance`] ??
              advertised?.[`${method}.loadbalance`] ??
              advertised?.loadbalance
            const loadbalance = cluster === 'available' ? 'random' : configuredLoadbalance ??
              (advertisedLoadbalance && isLoadBalance(advertisedLoadbalance) ? advertisedLoadbalance : 'random')
            if (loadbalance === 'shortestresponse') {
              const period = this.properties.integer([''], 'shortestResponseSlidePeriod')
              if (period !== undefined) assertPositive(period, 'shortestResponseSlidePeriod')
              statistics.setWindowSize(period)
            }
            if (cluster !== 'broadcast' && loadbalance === 'consistenthash' && (selector ? eligible : candidates).length && !hash) {
              hash = consistentHashOptions({
                parameters, advertised, method, wireMethod,
                args: invocation.arguments,
                key: callOptions?.hashKey,
                selector: callOptions?.hashKeySelector ?? methodConfig.hashKeySelector ?? config.hashKeySelector,
                missing: callOptions?.missingHashKey ?? methodConfig.missingHashKey ?? config.missingHashKey
              })
              if (hash.key === undefined)
                this.emit({ type: 'hashFallback', service: name, method: wireMethod })
            }
            const sticky = !multi && cluster !== 'available' && loadbalance !== 'consistenthash' && stickyConfigured
            const ready = preferReady
              ? eligible.filter((endpoint) => this.connections.hasReadyConnection(endpoint, mode))
              : undefined
            const preferredPool = ready?.length ? ready : eligible
            const alternatives = background?.lastOrigin && preferredPool.filter(e => e.url !== background.lastOrigin)
            const choices = alternatives && alternatives.length ? alternatives : preferredPool
            const preferred = sticky ? stickyEndpoints.get(method) : undefined
            const pick = (options: readonly ServiceEndpoint[], attempt: number) => {
              if (typeof loadbalance !== 'function')
                return balance.select(method, options, loadbalance, invocation.wireMethod,
                  hash?.key, hash?.nodes, budget.deadline - startedAt)
              const origin = loadbalance({
                service: name,
                method: wireMethod,
                attempt,
                candidates: options.map((endpoint) => ({
                  url: endpoint.url,
                  application: endpoint.instance.application,
                  parameters: { ...endpoint.service.params },
                  activeCalls: statistics.get(endpoint, wireMethod)?.active ?? 0,
                  ready: this.connections.hasReadyConnection(endpoint, mode)
                }))
              })
              const target = options.find(({ url }) => url === origin)
              if (!target)
                throw new DubboError('custom loadbalance must select an eligible origin', Code.InvalidArgument)
              return target
            }
            const mergedTargets = cluster === 'mergeable' ? groupTargets(eligible, (group, attempt) => {
              const ready = preferReady && group.filter(t => this.connections.hasReadyConnection(t, mode))
              return pick(ready && ready.length ? ready : group, attempt)
            }, !!merger) : undefined
            let endpoint: ServiceEndpoint | undefined
            if (mergedTargets) endpoint = mergedTargets[0]
            else if (cluster === 'broadcast') endpoint = eligible[0]
            else if (cluster === 'available') endpoint = choices[0]
            else if (choices.length)
              endpoint = choices.find(({ url }) => url === preferred) ?? pick(choices, attempts + 1)
            else endpoint = candidates.find(({ url }) => url === unprocessedEndpoint)
            const observe = selections && ((phase: SelectionEvent['phase'], target: ServiceEndpoint | undefined,
              selection: number, reason: string, code?: number) => reportSelection(selections, {
                service: name, method: wireMethod, callId: callId!, job: background?.job, selection, phase, strategy: cluster,
                origin: target?.url, group: target?.service.group, version: target?.service.version,
                registryId: target?.registryId ?? center?.id, reason, directorySize: current.length,
                routed: selected.length, eligible: eligible.length, code, background: !!background
              }))
            if (!endpoint) {
              observe?.('empty', undefined, ++selectionCount, !current.length ? 'no-address' : !scoped.length ? 'zone' :
                !selected.length ? 'routing' : !candidates.length ? 'endpoint-constraint' : 'unavailable')
              if (!mayWait || (direct && !candidates.length)) break
              await waitForEndpoint(
                candidates, waitingForPoolSlot, signal, budget.deadline
              )
              waitingForPoolSlot = false
              tried.clear()
              continue
            }
            const targetPolicy = snapshot?.policy(method, wireMethod, endpoint)
            budget.select(endpoint.service.params, method, wireMethod, targetPolicy && {
              timeoutMs: invocation.timeoutMs ?? targetPolicy.timeoutMs,
              retries: callOptions?.retries ?? targetPolicy.retries
            })
            diagnose?.(endpoint, advertised)
            if (budget.remaining() <= 0) break
            const retrySelection = Symbol('restart selection')
            const send = async (endpoint: ServiceEndpoint, signal?: AbortSignal): Promise<T | typeof retrySelection> => {
              lastOrigin = endpoint.url
              if (background) background.lastOrigin = lastOrigin
              const choice = ++selectionCount
              const reason = pinned ? 'pinned' : cluster === 'broadcast' ? 'directory-order' :
                cluster === 'mergeable' ? 'group' : preferred === endpoint.url ? 'sticky' :
                ready?.some(e => e.url === endpoint.url) ? 'ready' : cluster === 'available' ? 'directory-order' :
                typeof loadbalance === 'function' ? 'custom' : loadbalance
              observe?.('selected', endpoint, choice, reason)
              const reselect = (why: string, error?: unknown): typeof retrySelection => {
                observe?.('reselect', endpoint, choice, why, error === undefined ? undefined : DubboError.from(error, Code.Unavailable).code)
                return retrySelection
              }
              let releaseSlot: (() => void) | undefined
              try {
                const advertisedPath = endpoint.service.path || name
                const path = overridePath ?? (java && !direct
                  ? javaServicePath(name, advertisedPath, java.encoding ?? 'wrapper')
                  : advertisedPath)
                if (scope === 'endpoint') {
                  const key = JSON.stringify([endpoint.url, serviceKey(endpoint.service), path, wireMethod])
                  const slot = this.endpointAdmission.reserve(key, readLimit, admission)
                  if (typeof slot === 'function') releaseSlot = slot
                  else {
                    try {
                      releaseSlot = await wait(slot.ready, signal, budget.remaining(), !direct)
                    } catch (error) {
                      slot.cancel()
                      if (error === selectionChanged) return reselect('directory-changed')
                      throw error
                    }
                    if (revision !== selectionRevision) return reselect('directory-changed')
                    assertReference()
                    this.assertRunning()
                  }
                }
                if (endpoint.url === unprocessedEndpoint)
                  unprocessedEndpoint = undefined
                const cacheKey = cache?.key(invocation.arguments ?? [], invocation.protobuf!.request(), headers, endpoint, media)
                const cached = cacheKey && cache?.read(cacheKey)
                if (cached) {
                  if (signal) checkCallSignal(signal)
                  if (budget.remaining() <= 0) throw new DubboError('deadline exceeded', Code.DeadlineExceeded)
                  observe?.('cached', endpoint, choice, 'cache')
                  this.emit({ type: 'cacheHit', service: name, method: wireMethod })
                  return invocation.protobuf!.reply(cached, true) as T
                }
                tried.add(endpoint.url)
                const connection = this.connections.prepare(endpoint, mode)
                if (!connection) {
                  waitingForPoolSlot = true
                  return reselect('connection-capacity')
                }
                connection.active++
                const finishReservation = statistics.begin(endpoint, wireMethod)
                let dispatched = false
                let transferred = false
                let cleanAttempt: (() => void) | undefined
                try {
                  if (!http1) {
                    const handshake = new AbortController()
                    try {
                      await this.connections.open(connection, (opening) =>
                        wait(
                          waitForConnection(opening, handshake.signal),
                          signal,
                          budget.remaining(),
                          !direct
                        )
                      )
                    } catch (error) {
                      if (error === selectionChanged) {
                        tried.delete(endpoint.url)
                        return reselect('directory-changed')
                      }
                      if (multi) throw error
                      const converted = DubboError.from(error)
                      if (!this.connections.isCurrent(connection) && !signal?.aborted &&
                          converted.code !== Code.DeadlineExceeded) {
                        tried.delete(endpoint.url)
                        return reselect('connection-replaced')
                      }
                      if (
                        ((cluster === 'failfast' || cluster === 'failback') && !mayWait) ||
                        signal?.aborted ||
                        converted.code === Code.DeadlineExceeded
                      )
                        throw error
                      lastFailure = error
                      return reselect('connection-failed', error)
                    } finally {
                      handshake.abort()
                    }
                  }
                  if (selectionRevision !== revision || !this.connections.isCurrent(connection)) {
                    tried.delete(endpoint.url)
                    return reselect('selection-stale')
                  }
                  const remaining = Math.ceil(budget.remaining())
                  assertReference()
                  this.assertRunning()
                  if (remaining <= 0)
                    throw new DubboError('deadline exceeded', Code.DeadlineExceeded)
                  if (signal?.aborted)
                    throw DubboError.from(getAbortSignalReason(signal), Code.Canceled)
                  // Keep one timer across the transport attempts once the provider timeout is known.
                  if (budget.deadline < inheritedDeadline)
                    deadlineSignal ??= createDeadlineSignalAt(budget.deadline)
                  const controller = createLinkedAbortController(signal, deadlineSignal?.signal)
                  const cancelAttempt = (error: unknown) => abortWithReason(controller, error)
                  const onSelectionChange = () => cancelAttempt(new SelectedEndpointChangedError())
                  const stopWatchingConnection = connection.watchRetirement(onSelectionChange)
                  const stopWatchingAttempt = () => {
                    pending.delete(cancelAttempt)
                    selectionListeners.delete(onSelectionChange)
                    stopWatchingConnection()
                  }
                  pending.add(cancelAttempt)
                  if (!direct) selectionListeners.add(onSelectionChange)
                  cleanAttempt = () => {
                    stopWatchingAttempt()
                    controller.abort()
                  }

                  let dispatchedAt: number | undefined
                  let attempt: ReturnType<typeof observeRpc>
                  const finishAttempt = (success: boolean) =>
                    finishReservation(success && dispatchedAt !== undefined
                      ? performance.now() - dispatchedAt
                      : undefined)
                  const feedback: AdaptiveResponse | undefined = loadbalance === 'adaptive' ? {} : undefined
                  let finishAdaptive: ReturnType<LoadBalancer['beginAdaptive']> | undefined
                  const dispatch: ClientRequestDispatch = {
                    beforeDispatch: () => {
                      assertReference()
                      this.assertRunning(inbound?.active === true)
                      checkCallSignal(controller.signal)
                      if (selectionRevision !== revision || !this.connections.isCurrent(connection))
                        throw new SelectedEndpointChangedError()
                    },
                    onDispatch: () => {
                      stopWatchingAttempt()
                      observe?.('dispatch', endpoint, choice, reason)
                      dispatched = true
                      attempts++
                      dispatchedAt = performance.now()
                      if (!warned.has(wireMethod) &&
                          (endpoint.service.params[wireMethod + '.deprecated'] ?? endpoint.service.params.deprecated) === 'true') {
                        warned.add(wireMethod)
                        this.emit({ type: 'deprecated', service: name, method: wireMethod })
                      }
                      attempt = logical?.run(() => observeRpc(observers, {
                        scope: 'attempt', service: name, method: wireMethod, attempt: attempts
                      }))
                      if (feedback) finishAdaptive = balance.beginAdaptive(endpoint.url, budget.deadline - startedAt)
                    }
                  }
                  let finishPending = true
                  try {
                    let finishStream: CallCompletion | undefined
                    let ended: Parameters<CallCompletion> | undefined
                    const onStreamComplete: CallCompletion | undefined =
                      invocation.hold
                        ? (...outcome) => {
                            if (finishStream) finishStream(...outcome)
                            else ended = outcome
                          }
                        : undefined
                    // Never mutate logical-call headers. A retry can target a different provider.
                    const token = endpoint.service.params?.token
                    const requestHeaders = sign || feedback || token || logical ? new Headers(headers) : headers
                    logical?.inject(requestHeaders)
                    if (token && !requestHeaders.has('token')) {
                      validateToken(token)
                      requestHeaders.set('token', token)
                    }
                    if (feedback) requestHeaders.set(adaptiveLoadHeader, adaptiveLoadRequest)
                    if (sign) await runAuth(sign, {
                      side: 'consumer', service: name, method: wireMethod, group: endpoint.service.group,
                      version: endpoint.service.version, origin: endpoint.url, headers: requestHeaders, signal: controller.signal
                    })
                    checkCallSignal(controller.signal)
                    if (contentType) checkContentType(bare ? 'http' : 'grpc', requestHeaders, contentType.endsWith('proto'),
                      'request', isCustomType(contentType) ? contentType : undefined)
                    const response = await call({
                      contentType, javaWrapper,
                      endpoint,
                      path,
                      connection,
                      signal: controller.signal,
                      timeoutMs: sign ? Math.max(1, Math.ceil(budget.remaining())) : remaining,
                      headers: requestHeaders,
                      dispatch,
                      onStreamComplete,
                      feedback
                    })
                    checkCallSignal(controller.signal)
                    this.connections.succeeded(connection)
                    if (sticky && generation === directoryGeneration) stickyEndpoints.set(method, endpoint.url)
                    if (onStreamComplete) {
                      // Use time to headers for adaptive scoring, but keep the stream in flight until EOF.
                      const headersAt = finishAdaptive ? performance.now() : undefined
                      transferred = true
                      releaseEndpoint = releaseSlot
                      releaseSlot = undefined
                      finishPending = false
                      // A failed attempt stays owned by the loop. Hand off only
                      // the accepted response, after publishing its headers event.
                      activateStreamCompletion = () => {
                        finishStream = (status, error) => {
                          attempt?.end(status)
                          finishAttempt(status === 0)
                          finishAdaptive?.(status === 0, !signal?.aborted, feedback?.read?.(), headersAt)
                          if (error) this.connections.failed(connection, error)
                          cleanAttempt?.()
                          this.connections.release(connection)
                          complete(status)
                        }
                        if (ended) finishStream(...ended)
                      }
                    } else {
                      finishPending = false
                      attempt?.end(0)
                      finishAttempt(true)
                      finishAdaptive?.(true, true, feedback?.read?.())
                      if (cache && cacheKey && !releaseError && generation === directoryGeneration) {
                        try {
                          cache.write(cacheKey, invocation.protobuf!.encode(response))
                        } catch (error) {
                          this.report(error)
                        }
                      }
                    }
                    observe?.('response', endpoint, choice, reason)
                    return response
                  } catch (error) {
                    attempt?.end(DubboError.from(error, Code.Unavailable).code)
                    if (error instanceof SelectedEndpointChangedError) {
                      tried.delete(endpoint.url)
                      return reselect('selection-stale')
                    }
                    if (error instanceof Http2StreamLimitError) {
                      // No stream was created, so even a non-idempotent call can try another endpoint.
                      lastFailure = error
                      return reselect('stream-capacity', error)
                    }
                    if (multi && signal?.aborted) throw error
                    const transportFailure = this.connections.failed(
                      connection,
                      error
                    )
                    if (multi) throw error
                    const unprocessed = error instanceof Http2RequestUnprocessedError
                    if (
                      cluster === 'failover' && unprocessed && invocation.unary && !transparentRetry &&
                      !signal?.aborted
                    ) {
                      transparentRetry = true
                      unprocessedEndpoint = endpoint.url
                      failedAttempts.add(endpoint.url)
                      lastFailure = error
                      return reselect('request-unprocessed', error)
                    }
                    if (
                      !dispatched &&
                      ((cluster !== 'failfast' && cluster !== 'failback') || mayWait) &&
                      !signal?.aborted &&
                      (http1 ? isConnectionSetupFailure(error) : transportFailure)
                    ) {
                      lastFailure = error
                      return reselect('connection-failed', error)
                    }
                    if (
                      cluster !== 'failover' ||
                      error instanceof Http2ResponseStartedError ||
                      (!transportFailure && !unprocessed) ||
                      !invocation.unary ||
                      !idempotent ||
                      attempts - Number(transparentRetry) > budget.retries ||
                      signal?.aborted
                    )
                      throw error
                    failedAttempts.add(endpoint.url)
                    tried.clear()
                    lastFailure = error
                    if (dispatched && !unprocessed && retryBackoff > 0)
                      retryDelay = Math.min(Math.round(retryBackoff * (1 + randomInt(-2000, 2001) / 10000)), 2_147_483_647)
                    return reselect('transport-retry', error)
                  } finally {
                    if (finishPending) {
                      finishAttempt(false)
                      finishAdaptive?.(false, dispatched && !signal?.aborted)
                    }
                  }
                } finally {
                  if (!transferred) {
                    cleanAttempt?.()
                    finishReservation()
                    this.connections.release(connection, dispatched)
                  }
                }
              } catch (error) {
                observe?.('failed', endpoint, choice, reason, DubboError.from(error).code)
                throw error
              } finally {
                releaseSlot?.()
              }
            }
            if (multi) {
              const targets = mergedTargets ?? distinctTargets(endpoint, eligible, forks, (remaining, attempt) => {
                const warm = preferReady && remaining.filter(t => this.connections.hasReadyConnection(t, mode))
                return pick(warm && warm.length ? warm : remaining, attempt)
              })
              const checkActive = () => {
                assertReference()
                this.assertRunning()
                if (signal) checkCallSignal(signal)
                if (budget.remaining() <= 0) throw new DubboError('deadline exceeded', Code.DeadlineExceeded)
                if (revision !== selectionRevision || generation !== directoryGeneration)
                  throw new DubboError('directory changed during cluster call', Code.Aborted)
              }
              const sendOnce = async (target: ServiceEndpoint, legSignal?: AbortSignal) => {
                if (legSignal) checkCallSignal(legSignal)
                const result = await send(target, legSignal)
                if (result === retrySelection)
                  throw new DubboError('selected endpoint is no longer available', Code.Unavailable)
                return result
              }
              if (cluster === 'broadcast')
                return await broadcast(targets, failPercent, signal, sendOnce, checkActive)
              checkActive()
              if (cluster === 'mergeable') {
                const replies = await mergeGroups(targets, signal, sendOnce, mergeErrors)
                if (!merger || replies.length === 1) return replies[0]
                const values = invocation.protobuf ? replies.map(r => (r as { message: unknown }).message) : replies
                const value = mergeValues(merger, values)
                return (invocation.protobuf ? invocation.protobuf.reply(value, false) : value) as T
              }
              return await forking(targets, signal, sendOnce)
            }
            const resultFromTarget = await send(endpoint, signal)
            if (resultFromTarget !== retrySelection) return resultFromTarget
          }
          if (signal?.aborted)
            throw DubboError.from(getAbortSignalReason(signal), Code.Canceled)
          if (budget.remaining() <= 0)
            throw new DubboError('deadline exceeded', Code.DeadlineExceeded)
          throw (
            lastFailure ??
            new DubboError(`no ready endpoint for ${name}`, Code.Unavailable)
          )
        } catch (error) {
          const cause = DubboError.from(error)
          code = cause.code
          if (defer && code === Code.Unavailable && !signal?.aborted && !releaseError && this.state === 'running') {
            try { const accepted = defer(cause); code = 0; return accepted }
            catch (failure) { code = DubboError.from(failure).code; throw failure }
          }
          if (fallback && code === Code.Unavailable && !signal?.aborted && !releaseError && this.state === 'running') {
            try {
              const value = fallback(cause, invocation.arguments ?? [])
              if (value instanceof Promise) {
                void value.catch(() => undefined)
                throw new DubboError('fallback must be synchronous', Code.InvalidArgument)
              }
              const response = invocation.protobuf ? invocation.protobuf.reply(value, false) : value
              this.emit({ type: 'fallback', service: name, method: invocation.wireMethod ?? method, code })
              code = 0
              return response as T
            } catch (failure) {
              code = DubboError.from(failure).code
              throw failure
            }
          }
          throw error
        } finally {
          if (activateStreamCompletion) {
            notify('headers', 0)
            activateStreamCompletion()
          } else {
            complete(code)
          }
        }
      }
    }
  }

  private assertRunning(allowDrain = this.inbound.getStore()?.active === true): void {
    if (
      this.state !== 'running' &&
      !(this.state === 'closing' && allowDrain)
    )
      throw new DubboError(
        'Dubbo application is not running',
        Code.FailedPrecondition
      )
  }

  private defaultProtocol(): string {
    return Object.prototype.hasOwnProperty.call(this.protocols, 'tri')
      ? 'tri'
      : Object.keys(this.protocols)[0]
  }

  private select<T>(values: Map<string, T>, ids?: readonly string[]): T[] {
    if (!ids) return [...values.values()]
    return [...new Set(ids)].map((id) => {
      const value = values.get(id)
      if (!value) throw new Error(`unknown Dubbo registry ${id}`)
      return value
    })
  }

  private registryRequired(id: string): boolean {
    const config = this.options.registry?.[id]
    const report = this.options.metadataReport
    if (report?.check !== undefined && config?.register === false && config.subscribe === false &&
        (report.registry === id || (!report.registry && config.useAsMetadataCenter)))
      return report.check
    return config?.check !== false
  }

  private async initialize(): Promise<void> {
    const registryConfigs = Object.entries(this.options.registry ?? {})
    await all(
      registryConfigs.map(async ([id, config]) => {
        let registry: Registry
        try {
          registry = await createRegistry(
            config,
            this.options.onEvent
              ? (observation) =>
                  this.emit({ type: 'registryRequest', id, ...observation })
              : undefined,
            this.options.onEvent
              ? (observation) =>
                  this.emit({ type: 'registryPoll', id, ...observation })
              : undefined
          )
        } catch (error) {
          const status = this.registryOperations.get(id)
          if (status)
            status.connect = { state: 'failed', updatedAt: Date.now() }
          throw error
        }
        this.registries.set(id, registry)
        await this.runRegistry(id, 'connect', () =>
          this.startRegistry(registry)
        )
      })
    )
    const metadataId =
      this.options.metadataReport?.registry ??
      registryConfigs.find(
        ([, config]) => config.useAsMetadataCenter === true
      )?.[0]
    const center =
      metadataId === undefined
        ? undefined
        : this.select(this.registries, [metadataId])[0]
    // Adapter construction and connection run concurrently. Source precedence
    // follows the declared registry order regardless of when each one is ready.
    for (const [id, registryConfig] of registryConfigs) {
      const registry = this.registries.get(id)!
      if (
        !center &&
        registryConfig.useAsMetadataCenter === false &&
        (registryConfig.register !== false ||
          registryConfig.subscribe !== false)
      ) {
        throw new Error(`registry ${id} requires a metadata report registry`)
      }
      if (registryConfig.subscribe !== false)
        this.sources.set(id, { id, registry, metadata: center ?? registry })
    }
    const cache = this.options.discovery?.cache
    if (cache) {
      await Promise.all([...this.sources].map(async ([id, source]) => {
        source.cache = new DiscoveryCache(cache, [
          this.app, id, this.options.registry?.[id], metadataId,
          metadataId && this.options.registry?.[metadataId], this.options.discovery?.requireTls
        ], this.report)
        await source.cache.restore()
      }))
    }
    const configId = registryConfigs.find(
      ([, config]) => config.useAsConfigCenter
    )?.[0]
    const config: ConfigCenterOptions | undefined =
      this.options.configCenter ??
      (configId ? { registry: configId } : undefined)
    if (config) {
      const registry = config.registry === undefined ? undefined : this.select(this.registries, [config.registry])[0]
      if (registry && config.check !== false) await this.startRegistry(registry)
      await this.properties.start(registry, config, this.app, this.report)
      if (registry && config.providerConfigurators)
        this.providerRules = new ConfiguratorRules(
          registry, config.group ?? 'dubbo', this.report, undefined, 'provider'
        )
      if (registry && config.configurators)
        this.configurators = new ConfiguratorRules(
          registry, config.group ?? 'dubbo', this.report,
          (service, sources, disabled, eligible) =>
            this.emit({ type: 'configurator', service, sources, disabled, eligible })
        )
      if (registry && (config.routes || config.affinity))
        this.routeRules = new RouteRules(
          registry, config.group ?? 'dubbo', this.report, {
            routes: config.routes === true,
            affinity: config.affinity,
            onAffinity: (service, method, key, ratio, candidates, matched, fallback) =>
              this.emit({ type: 'affinity', service, method, key, ratio, candidates, matched, fallback })
          }
        )
    }
    if (this.closing) return
    const checks = [...this.checks]
    this.checks.clear()
    const exportFirst = this.options.module?.exportBeforeCheck ?? javaReferenceStartup(this.options)
    const checkReferences = () => Promise.all(checks.map(check => check()))
    if (!exportFirst) await checkReferences()
    if (this.closing) return
    await this.exportServices(registryConfigs, center)
    if (exportFirst && !this.closing) await checkReferences()
  }

  private async exportServices(
    registryConfigs: [string, RegistryConfig][],
    center?: Registry
  ): Promise<void> {
    const enabled = this.published
      .filter(
        (entry) =>
          entry.config.export ??
          this.properties.boolean(
            interfacePropertyPrefixes('service', entry.identity.name, entry.config.provider),
            'export'
          ) ??
          true
      )
      .map((entry) => entry.prepare())
    if (this.closing || !enabled.length) return
    const waves = new Map<number, Published[]>()
    const serviceKeys = new Set<string>()
    const routeKeys = new Set<string>()
    for (const entry of enabled) {
      const key = JSON.stringify([serviceKey(entry.identity), entry.config.protocol])
      if (serviceKeys.has(key))
        throw new Error(`duplicate Triple service ${key}`)
      serviceKeys.add(key)
      for (const path of entry.paths) {
        const routeKey = JSON.stringify([
          entry.config.protocol, path, entry.identity.group ?? '', entry.identity.version ?? ''
        ])
        if (path === metadataService.typeName || entry.identity.name === metadataService.typeName)
          throw new DubboError('reserved Triple metadata service', Code.InvalidArgument)
        if (routeKeys.has(routeKey))
          throw new DubboError(`duplicate Triple path ${path}`, Code.InvalidArgument)
        routeKeys.add(routeKey)
      }
      const waitMs = entry.config.delayMs === -1 ? 0 : entry.config.delayMs ?? 0
      if (waitMs !== 0) assertPositive(waitMs, 'delayMs')
      const list = waves.get(waitMs) ?? []
      list.push(entry)
      waves.set(waitMs, list)
    }
    await all(
      [
        ...new Set(enabled.map((service) => service.config.protocol))
      ].map((protocol) => this.listen(protocol))
    )
    if (this.closing) return
    const publications = new Map<string, Publication>(
      registryConfigs
        .filter(([, config]) => config.register !== false)
        .map(([id]) => [
          id,
          {
            id,
            registry: this.registries.get(id)!,
            services: new Set<Published>(),
            publisher: {}
          }
        ])
    )
    for (const entry of enabled) {
      if (entry.config.register === false) continue
      for (const registration of this.select(
        publications,
        entry.config.registryIds
      )) {
        if ([...registration.services].some(other => serviceKey(other.identity) === serviceKey(entry.identity)))
          throw new DubboError(
            `duplicate Triple service ${serviceKey(entry.identity)} in registry ${registration.id}`,
            Code.InvalidArgument
          )
        registration.services.add(entry)
      }
    }
    const publishers = new Map<string, object>()
    for (const publication of publications.values()) {
      // Aliases can share changes only if their complete export plans match.
      const key = JSON.stringify(
        [...publication.services].map(({ identity, config }) =>
          JSON.stringify([serviceKey(identity), config.protocol])).sort(compareJavaStrings)
      )
      const publisher = publishers.get(key) ?? publication.publisher
      publishers.set(key, publisher)
      publication.publisher = publisher
    }
    // A listener with only direct routes must not become the published metadata endpoint.
    const registeredProtocols = new Set([...publications.values()].flatMap(publication =>
      [...publication.services].map(entry => entry.config.protocol)))
    const advertised = [...this.addresses].filter(([id]) => registeredProtocols.has(id))
    const primary =
      (registeredProtocols.has(this.defaultProtocol()) ? this.addresses.get(this.defaultProtocol()) : undefined) ??
      advertised[0]?.[1] ?? this.addresses.values().next().value
    if (!primary) throw new Error('failed to start a Triple listener')
    if (
      advertised.some(
        ([, address]) => address.advertisedHost !== primary.advertisedHost
      )
    ) {
      throw new Error(
        'Triple listeners in one application instance must share an advertised host'
      )
    }
    const mode = this.options.application.metadataType ?? 'local'
    const endpoints = advertised.map(([, address]) => ({
      protocol: 'tri',
      port: address.advertisedPort
    }))
    const instance: Omit<RegistryInstance, 'metadata'> = {
      application: this.app,
      host: primary.advertisedHost,
      port: primary.advertisedPort,
      enabled: true,
      healthy: true,
      weight: 1
    }
    const registryMetadata: Record<string, string> = {
      [metadataStorageKey]: mode,
      [endpointsKey]: JSON.stringify(endpoints),
      'meta-v': metadataVersion,
      timestamp: String(Date.now())
    }
    if (mode === 'local') {
      registryMetadata[metadataUrlKey] = JSON.stringify({
        protocol: 'tri',
        port: String(primary.advertisedPort),
        ...(primary.advertisedSecure ? { 'ssl-enabled': 'true' } : {})
      })
    }
    // Validate and snapshot every service before making the first revision visible.
    const descriptors = new Map(enabled.map((entry) => [entry, this.exportedService(entry)]))
    const manual = this.options.application.manualRegister ??
      this.properties.boolean(['dubbo.application'], 'manual-register') ?? false
    const held = new Set(enabled.filter(entry =>
      manual && entry.config.delayMs === -1 && entry.config.register !== false))
    const withdrawn = new Set<Published>()
    this.serviceStatus = () => enabled.map(entry => {
      const targets = [...publications.values()].filter(p => p.services.has(entry))
      const registered = targets.filter(p => p.registeredServices?.has(entry))
      return {
        service: entry.identity.name,
        group: entry.identity.group,
        version: entry.identity.version,
        protocol: entry.config.protocol,
        path: entry.paths[0],
        listening: this.addresses.has(entry.config.protocol),
        exported: this.exported.has(entry),
        phase: entry.activity.phase,
        activeCalls: entry.activity.active,
        registration: !targets.length ? 'private' : withdrawn.has(entry) ? 'withdrawn' : held.has(entry) ? 'manual' :
          registered.length === targets.length ? 'registered' :
          registered.length ? 'partial' : 'pending',
        registeredRegistryIds: registered.map(p => p.id),
        pendingRegistryIds: targets.filter(p => p.desired?.services.has(entry) &&
          p.desired.metadata.revision !== p.registeredRevision).map(p => p.id),
        providerOverrides: { ...entry.overrides }
      }
    })
    const { signal } = this.startupSignal
    let generation = 0
    const report = this.options.metadataReport
    const syncRegistries = async (
      background: boolean, requested?: ReadonlySet<Published>, reconcile = false, explicit = false
    ) => {
      if (signal.aborted) return
      generation++
      await all([...publications.values()].map((publication) => {
        if (reconcile && (publication.publishing || publication.scheduled)) return Promise.resolve()
        if (requested && ![...requested].some(entry => publication.services.has(entry)))
          return Promise.resolve()
        const services = [...this.exported].filter(([entry]) =>
          publication.services.has(entry) && !held.has(entry) && !withdrawn.has(entry))
        if (!services.length && !publication.registration && !publication.publishing && !publication.scheduled) {
          publication.desired = undefined
          return Promise.resolve()
        }
        const metadata = this.cacheMetadata(services.map(([, service]) => service))
        publication.desired = {
          metadata,
          services: new Set(services.map(([entry]) => entry)),
          names: [...new Set(services.map(([, service]) => service.name))],
          revision: { publisher: publication.publisher, generation }
        }
        if (!reconcile && !publication.publishing && metadata.revision === publication.registeredRevision)
          return Promise.resolve()
        const deferred = !explicit && (background || report?.check === false || !this.registryRequired(publication.id))
        // A delayed export schedules recovery without blocking later waves. A
        // manual registration on a required center must join the actual write.
        if (deferred && publication.scheduled) return Promise.resolve()
        if (deferred) publication.scheduled = true
        const publish = async () => {
          try {
            const { registry } = publication
            await this.startRegistry(registry)
            const metadataCenter = center ?? registry
            let refresh = reconcile
            while (!signal.aborted) {
              const target = publication.desired
              if (!target || (!refresh && target.metadata.revision === publication.registeredRevision)) break
              if (!target.services.size) {
                const previous = publication.registration
                if (!previous) break
                this.registrations.delete(previous)
                publication.registration = undefined
                publication.registeredRevision = undefined
                publication.registeredServices = undefined
                await previous()
                continue
              }
              const { metadata, names, revision } = target
              await reportMetadata(
                metadataCenter, () => this.startRegistry(metadataCenter),
                metadata, names, mode === 'remote', report, signal,
                () => target === publication.desired,
                status => { this.registryOperations.get(publication.id)!.report = status }
              )
              refresh = false
              if (signal.aborted) break
              if (target !== publication.desired) continue
              if (metadata.revision === publication.registeredRevision) break
              const updated = {
                ...instance,
                metadata: { ...registryMetadata, [metadataRevisionKey]: metadata.revision }
              }
              publication.updatingRevision = metadata.revision
              if (publication.registration) {
                try {
                  await publication.registration.update(updated, revision)
                } catch (error) {
                  // A failed acknowledgement does not establish what the registry retained.
                  publication.registeredRevision = undefined
                  throw error
                }
              } else {
                const registration = await registry.register(updated, revision)
                if (signal.aborted) await registration()
                else {
                  publication.registration = registration
                  this.registrations.add(registration)
                }
              }
              publication.registeredRevision = metadata.revision
              publication.updatingRevision = undefined
              publication.registeredServices = target.services
            }
            publication.scheduled = false
          } catch (error) {
            if (error instanceof ReportRetriesExhausted) publication.scheduled = false
            throw error
          } finally {
            publication.publishing = undefined
            if (this.providerRules) pruneRevisions()
          }
        }
        return this.runRegistry(publication.id, 'publish', () =>
          publication.publishing ??= publish(), deferred, explicit)
      }))
    }
    const refreshMetadata = () => {
      // The revision-less request cannot select a registry. Omit ambiguous ports.
      const defaults = new Map<string, ExportedService | undefined>()
      for (const [entry, descriptor] of this.exported) {
        if (withdrawn.has(entry) || held.has(entry) || entry.config.register === false) continue
        const key = serviceKey(entry.identity)
        defaults.set(key, defaults.has(key) ? undefined : descriptor)
      }
      this.metadata = this.cacheMetadata([...defaults.values()].filter(
        (value): value is ExportedService => !!value
      ))
    }
    const pruneRevisions = () => {
      const keep = new Set([this.metadata?.revision])
      for (const publication of publications.values()) {
        keep.add(publication.registeredRevision)
        keep.add(publication.updatingRevision)
        keep.add(publication.desired?.metadata.revision)
      }
      for (const key of this.metadataRevisions.keys())
        if (!keep.has(key)) this.metadataRevisions.delete(key)
    }
    const changed = new Set<Published>()
    const flush = () => {
      if (signal.aborted) return
      const requested = new Set(changed)
      changed.clear()
      for (const protocol of new Set([...requested].map(entry => entry.config.protocol)))
        this.refreshRoutes.get(protocol)?.()
      refreshMetadata()
      this.trackRegistryTask(syncRegistries(true, requested).then(pruneRevisions).catch(this.report))
    }
    const ruleContext = (entry: Published, base: ExportedService) => ({
      ...entry.identity, application: this.app, host: this.addresses.get(entry.config.protocol)!.advertisedHost,
      parameters: base.params
    })
    const bind = (entry: Published, base: ExportedService) => entry.config.register !== false ?
      this.providerRules?.bind(ruleContext(entry, base)) : undefined
    const policies = new Map<Published, { base: ExportedService; binding?: ConfiguratorBinding; stop?: () => void }>()
    const install = (entry: Published, base: ExportedService, binding?: ConfiguratorBinding) => {
      policies.get(entry)?.stop?.()
      const apply = (notify: boolean) => {
        const url = endpointUrl(this.addresses.get(entry.config.protocol)!.advertisedHost, base.port,
          this.addresses.get(entry.config.protocol)!.advertisedSecure)
        const next = binding?.current()?.providerParameters(url, entry.methodNames) ?? {}
        const keys = Object.keys(next)
        if (notify && keys.length === Object.keys(entry.overrides ?? {}).length &&
          keys.every(k => entry.overrides?.[k] === next[k])) return
        entry.overrides = next
        const descriptor = keys.length ? { ...base, params: { ...base.params, ...next } } : base
        descriptors.set(entry, descriptor)
        if (!this.exported.has(entry)) return
        this.exported.set(entry, descriptor)
        if (notify) {
          if (!changed.size) queueMicrotask(flush)
          changed.add(entry)
        }
      }
      apply(false)
      policies.set(entry, { base, binding, stop: binding?.watch(() => apply(true)) })
      if (binding) this.providerBindings.add(binding)
    }
    const retire = (binding?: ConfiguratorBinding) => {
      if (binding) { binding.close(); this.providerBindings.delete(binding) }
    }
    if (this.providerRules) {
      await this.providerRules.preload(enabled.filter(e => e.config.register !== false)
        .map(e => ruleContext(e, descriptors.get(e)!)), this.options.configCenter?.check !== false)
      if (signal.aborted) return
    }
    for (const entry of enabled) {
      const base = descriptors.get(entry)!
      install(entry, base, bind(entry, base))
    }
    if (held.size) {
      const requested = new Set(held)
      this.registerPending = () => {
        held.clear()
        refreshMetadata()
        return syncRegistries(false, requested)
      }
    }
    // Serialize identity and path reservations across services on a shared listener.
    const replacements = new ServiceActivity()
    const refreshers = new Map<Published, () => void>()
    const sameRoute = (entry: Published) => {
      const { identity, paths } = entry.readRoute()
      return serviceKey(identity) === serviceKey(entry.identity) && paths.length === entry.paths.length &&
        paths.every((path, index) => path === entry.paths[index])
    }
    for (const entry of enabled) {
      const lifecycle = entry.activity
      const requested = new Set([entry])
      const route = (enabled: boolean) => {
        if (enabled === this.exported.has(entry)) return
        if (enabled) this.exported.set(entry, descriptors.get(entry)!)
        else this.exported.delete(entry)
        this.refreshRoutes.get(entry.config.protocol)?.()
      }
      const sync = async () => {
        refreshMetadata()
        await syncRegistries(false, requested, false, true)
        if (signal.aborted) throw new DubboError('application closed during service change', Code.Canceled)
        pruneRevisions()
      }
      const change = (action: keyof ServiceHandle, timeoutMs = this.shutdownTimeoutMs) => {
        const task = lifecycle.serialize(async () => {
          const activity = entry.activity
          this.assertRunning(false)
          assertPositive(timeoutMs, 'drain timeout')
          const previous = activity.phase
          const wasHeld = held.has(entry)
          const wasWithdrawn = withdrawn.has(entry)
          const wasExported = this.exported.has(entry)
          const stopping = action === 'drain' || action === 'unexport'
          if (stopping && previous === 'unexported') return
          if (action === 'register' && (previous !== 'serving' || entry.config.register === false))
            throw new DubboError('service cannot be registered in its current state', Code.FailedPrecondition)
          try {
            held.delete(entry)
            if (stopping || action === 'unregister') withdrawn.add(entry)
            else withdrawn.delete(entry)
            if (stopping) activity.phase = 'draining'
            if (action === 'restore') {
              route(true)
              activity.phase = 'serving'
            }
            await sync()
            if (stopping) {
              await activity.wait(timeoutMs, signal)
              if (action === 'unexport' || !wasExported) {
                route(false)
                activity.phase = 'unexported'
              } else activity.phase = 'drained'
            }
          } catch (error) {
            if (!signal.aborted) {
              if (wasHeld) held.add(entry)
              if (wasWithdrawn) withdrawn.add(entry)
              else withdrawn.delete(entry)
              activity.phase = previous
              route(wasExported)
              // Restore any centers that already acknowledged the failed transition.
              await sync().catch(this.report)
            }
            throw error
          }
        })
        this.trackRegistryTask(task)
        return task
      }
      const reexport = (patch: ReexportConfig, timeoutMs = this.shutdownTimeoutMs, fromProperties = false) => {
        const task = lifecycle.serialize(() => replacements.serialize(async () => {
          this.assertRunning(false)
          if (fromProperties && sameRoute(entry)) return
          validateReexport(patch)
          assertPositive(timeoutMs, 'drain timeout')
          const previous = { ...entry }
          const phase = previous.activity.phase
          if (phase === 'pending') throw new DubboError('service export is pending', Code.FailedPrecondition)
          const next = entry.replacement(patch)
          // Membership belongs to the original registration and cannot move in a route update.
          next.config.registryIds = entry.config.registryIds
          next.config.register = entry.config.register
          const base = this.exportedService(next)
          for (const peer of enabled) {
            if (peer === entry) continue
            const same = serviceKey(peer.identity) === serviceKey(next.identity)
            const sameListener = peer.config.protocol === next.config.protocol
            const collision = sameListener && (same || (peer.identity.group ?? '') === (next.identity.group ?? '') &&
              (peer.identity.version ?? '') === (next.identity.version ?? '') && peer.paths.some(p => next.paths.includes(p)))
            if (collision || same && [...publications.values()].some(p => p.services.has(entry) && p.services.has(peer)))
              throw new DubboError('re-export conflicts with an existing service', Code.AlreadyExists)
          }
          if (next.paths.includes(metadataService.typeName))
            throw new DubboError('reserved Triple metadata route', Code.InvalidArgument)
          if (this.providerRules && next.config.register !== false)
            await this.providerRules.preload([ruleContext(next, base)], this.options.configCenter?.check !== false)
          this.assertRunning(false)
          const binding = bind(next, base)
          const old = policies.get(entry)!
          const wasWithdrawn = withdrawn.has(entry)
          const wasExported = this.exported.has(entry)
          const restoreVisibility = () => { if (wasWithdrawn) withdrawn.add(entry); else withdrawn.delete(entry) }
          try {
            previous.activity.phase = 'draining'
            withdrawn.add(entry)
            await sync()
            await previous.activity.wait(timeoutMs, signal)
            this.assertRunning(false)
            route(false)
            Object.assign(entry, next)
            entry.activity.phase = 'draining'
            install(entry, base, binding)
            route(wasExported)
            restoreVisibility()
            await sync()
            entry.activity.phase = phase
            retire(old.binding)
          } catch (error) {
            if (!signal.aborted) {
              route(false)
              Object.assign(entry, previous)
              restoreVisibility()
              install(entry, old.base, old.binding)
              route(wasExported)
              previous.activity.phase = phase
              await sync().catch(this.report)
            }
            retire(binding)
            throw error
          }
        }))
        this.trackRegistryTask(task)
        return task
      }
      if (entry.config.refreshExport) {
        let busy = false, dirty = false
        const refresh = () => {
          if (signal.aborted || this.state !== 'running' || entry.activity.phase === 'pending') return
          if (busy) { dirty = true; return }
          try { if (sameRoute(entry)) return }
          catch (error) { this.report(error); return }
          busy = true
          void reexport({}, this.shutdownTimeoutMs, true).catch(error => {
            if (!signal.aborted) this.report(error)
          }).finally(() => {
            busy = false
            if (dirty) { dirty = false; refresh() }
          })
        }
        refreshers.set(entry, refresh)
        this.properties.watch(refresh)
        // Properties may change after prepare() while initial registration is still running.
        void this.starting?.then(refresh, () => undefined)
      }
      this.serviceHandles.set(entry, {
        reexport,
        register: () => change('register'),
        unregister: () => change('unregister'),
        drain: timeout => change('drain', timeout),
        unexport: timeout => change('unexport', timeout),
        restore: () => change('restore')
      })
    }
    const exportWave = async (entries: readonly Published[], background: boolean) => {
      if (signal.aborted || !entries.length) return
      for (const entry of entries) {
        if (entry.activity.phase !== 'pending') continue
        this.exported.set(entry, descriptors.get(entry)!)
        entry.activity.phase = 'serving'
      }
      for (const protocol of new Set(entries.map((entry) => entry.config.protocol)))
        this.refreshRoutes.get(protocol)?.()
      refreshMetadata()
      await syncRegistries(background)
      for (const entry of entries) refreshers.get(entry)?.()
    }
    const exportStarted = performance.now()
    await exportWave(waves.get(0) ?? [], false)
    const interval = report?.cycleReportMs
    if (interval && publications.size) {
      this.trackRegistryTask((async () => {
        while (!signal.aborted) {
          await delay(interval, undefined, { signal, ref: false })
          await syncRegistries(true, undefined, true)
        }
      })().catch((error: unknown) => { if (!signal.aborted) this.report(error) }))
    }
    const delayed = [...waves].filter(([ms]) => ms > 0).sort(([a], [b]) => a - b)
    if (!delayed.length) return
    this.trackRegistryTask((async () => {
      for (const [ms, entries] of delayed) {
        try {
          await delay(Math.max(0, ms - (performance.now() - exportStarted)), undefined, {
            signal,
            ref: false
          })
        } catch (error) {
          if (signal.aborted) return
          throw error
        }
        await exportWave(entries, true)
      }
    })().catch((error: unknown) => { if (!signal.aborted) this.report(error) }))
  }

  private cacheMetadata(services: readonly ExportedService[]): ApplicationMetadata {
    const metadata = createMetadata(this.app, services)
    this.metadataRevisions.set(metadata.revision, metadata)
    return metadata
  }

  private startRegistry(registry: Registry): Promise<void> {
    let started = this.registryStarts.get(registry)
    if (!started) {
      started = registry.start().catch((error: unknown) => {
        this.registryStarts.delete(registry)
        throw error
      })
      this.registryStarts.set(registry, started)
    }
    return started
  }

  private runRegistry(
    id: string,
    operation: 'connect' | 'publish',
    run: () => Promise<void>,
    background = false,
    explicit = false
  ): Promise<void> {
    const { signal } = this.startupSignal
    const registryStatus = this.registryOperations.get(id)
    if (!registryStatus) throw new Error(`unknown Dubbo registry ${id}`)
    const attempt = async () => {
      registryStatus[operation] = { state: 'pending', updatedAt: Date.now() }
      let success = false
      try {
        await run()
        success = true
      } finally {
        registryStatus[operation] = {
          state: success ? 'succeeded' : 'failed',
          updatedAt: Date.now()
        }
        if (!signal.aborted)
          this.emit({ type: 'registry', id, operation, success })
      }
    }
    if (explicit || (!background && this.registryRequired(id))) return attempt()
    const task = (async () => {
      let retryMs = 250
      while (!signal.aborted) {
        try {
          await attempt()
          return
        } catch (error) {
          if (signal.aborted) return
          this.report(
            Object.assign(new Error(`Dubbo registry ${id} operation failed`), {
              cause: error
            })
          )
          if (error instanceof ReportRetriesExhausted) return
        }
        await delay(retryMs + randomInt(1 + Math.floor(retryMs / 5)), undefined, {
          signal,
          ref: false
        }).catch(() => undefined)
        retryMs = Math.min(10_000, retryMs * 2)
      }
    })()
    this.trackRegistryTask(task)
    return Promise.resolve()
  }

  private trackRegistryTask(task: Promise<void>): void {
    this.registryTasks.add(task)
    void task.then(
      () => this.registryTasks.delete(task),
      () => this.registryTasks.delete(task)
    )
  }

  private exportedService(entry: Published): ExportedService {
    const address = this.addresses.get(entry.config.protocol)
    if (!address)
      throw new Error(`Triple protocol ${entry.config.protocol} did not start`)
    const name = entry.identity.name
    const weight = entry.config.weight ?? 100
    if (weight !== 0) assertPositive(weight, 'weight')
    if (entry.config.retries !== undefined) assertRetries(entry.config.retries)
    const warmup = entry.config.warmupMs
    if (warmup !== undefined && warmup !== 0) assertPositive(warmup, 'warmupMs')
    const http = this.protocols[entry.config.protocol].httpJson
    const httpPort = advertisedHttp1Port(http === false ? undefined : http?.advertisedPort, address.httpJsonPort, address.port, address.advertisedPort)
    const methodParameters: Record<string, string> = Object.create(null)
    for (const [method, config] of entry.methodConfigs) {
      for (const [key, value] of Object.entries(config.parameters ?? {}))
        methodParameters[`${method}.${key}`] = value
      if (config.loadbalance !== undefined)
        methodParameters[`${method}.loadbalance`] = config.loadbalance
      if (config.retries !== undefined)
        methodParameters[`${method}.retries`] = String(config.retries)
      if (config.deprecated !== undefined)
        methodParameters[`${method}.deprecated`] = String(config.deprecated)
      for (const [key, value] of [
        ['timeout', config.timeoutMs],
        ['executes', config.executes],
        ['weight', config.weight]
      ] as const) {
        if (value === undefined) continue
        if (value !== 0 || key === 'timeout') assertPositive(value, key)
        methodParameters[`${method}.${key}`] = String(value)
      }
    }
    const parameters = { ...entry.config.parameters, ...methodParameters }
    // Generic parameters cannot advertise disabled codecs or redirect a discovered listener.
    for (const key of Object.keys(parameters))
      if (/(?:^|\.)tri\.(?:content-types(?:\.h[12])?|serializations|http1\.port)$/.test(key))
        delete parameters[key]
    return {
      ...entry.identity,
      protocol: 'tri',
      path: entry.paths[0],
      port: address.advertisedPort,
      params: {
        ...parameters,
        ...mediaParameters(entry.media, httpPort),
        side: 'provider',
        application: this.app,
        interface: name,
        methods: entry.methods,
        weight: String(weight),
        ...(entry.config.timeoutMs === undefined
          ? {}
          : { timeout: String(entry.config.timeoutMs) }),
        ...(entry.config.retries === undefined ? {} : { retries: String(entry.config.retries) }),
        ...(entry.config.deprecated === undefined ? {} : { deprecated: String(entry.config.deprecated) }),
        ...(entry.config.executes === undefined
          ? {}
          : { executes: String(entry.config.executes) }),
        ...(entry.config.loadbalance === undefined
          ? {}
          : { loadbalance: entry.config.loadbalance }),
        ...(warmup === undefined ? {} : { warmup: String(warmup) }),
        ...(entry.config.tag === undefined
          ? {}
          : { [tagKey]: entry.config.tag }),
        ...(entry.identity.group ? { group: entry.identity.group } : {}),
        ...(entry.identity.version ? { version: entry.identity.version } : {}),
        ...(address.advertisedSecure ? { 'ssl-enabled': 'true' } : {})
      }
    }
  }

  private async listen(protocol: string): Promise<void> {
    const config = this.protocols[protocol]
    const limits = protocolLimits(protocol, config, this.properties)
    const host = config.host ?? '0.0.0.0'
    const port =
      config.port ??
      this.properties.integer(
        [`dubbo.protocols.${protocol}`, 'dubbo.protocol'],
        'port'
      ) ??
      50051
    const makeAdapter = () => dubboNodeAdapter({
      ...limits.router,
      triple: true,
      routes: (router) => {
        for (const service of this.exported.keys())
          if (service.config.protocol === protocol) service.route(router, service.overrides)
        router.service(
          metadataService,
          {
            getMetadataInfo: (request) => {
              const metadata = request.revision
                ? this.metadataRevisions.get(request.revision)
                : this.metadata
              if (!metadata) {
                throw new DubboError(
                  'metadata revision unavailable',
                  Code.NotFound
                )
              }
              return metadataResponse(metadata)
            }
          },
          { serviceGroup: this.app, serviceVersion: metadataVersion }
        )
      }
    })
    let adapter = makeAdapter()
    this.refreshRoutes.set(protocol, () => { adapter = makeAdapter() })
    const handler: NodeHandlerFn = (request, response) => {
      if (this.state === 'closing' || this.state === 'closed') {
        if (request.httpVersionMajor === 1)
          response.setHeader('Connection', 'close')
        response.writeHead(503)
        response.end()
        return
      }
      const maxList = limits.settings.maxHeaderListSize
      if (request.httpVersionMajor === 2 && maxList !== undefined) {
        // RFC 9113 counts uncompressed names and values plus 32 bytes per field.
        let bytes = 0
        for (let i = 0; i < request.rawHeaders.length; i += 2) {
          bytes += 32 + Buffer.byteLength(request.rawHeaders[i]) + Buffer.byteLength(request.rawHeaders[i + 1])
          if (bytes > maxList) {
            response.writeHead(431)
            response.end()
            return
          }
        }
      }
      const admission = { active: true }
      const finished = () => {
        admission.active = false
      }
      response.once('finish', finished)
      response.once('close', finished)
      this.inbound.run(admission, () => adapter(request, response))
    }
    const headerOptions = limits.maxHeaderSize === undefined ? {} : { maxHeaderSize: limits.maxHeaderSize }
    const tls = config.tls && createTripleSecureServer(
      { ...config.tls, settings: limits.settings, allowHTTP1: config.httpJson !== false }, handler
    )
    // Node's HTTP/2 constructor omits HTTP/1 parser options. Its negotiated
    // HTTP/1 connection listener reads maxHeaderSize from the server itself.
    if (tls) Object.assign(tls.server, headerOptions)
    const server = tls?.server ?? createHttp2Server({ settings: limits.settings }, handler)
    if (limits.accepts) server.maxConnections = limits.accepts
    const window = limits.connectionWindow
    if (window !== undefined) server.on('session', (session: ServerHttp2Session) => {
      session.setLocalWindowSize(window)
    })
    const actualPort = await this.bind(server, host, port, tls?.closePending)
    if (tls) this.tlsRotations.set(protocol, tls.rotateIdentity)
    let httpJsonPort: number | undefined
    if (config.httpJson !== false) {
      httpJsonPort = actualPort
      if (!config.tls) {
        const http = createHttpServer(headerOptions, handler)
        if (limits.accepts) http.maxConnections = limits.accepts
        httpJsonPort = await this.bind(
          http,
          host,
          config.httpJson?.port ?? 0
        )
      }
    }
    this.addresses.set(protocol, {
      host,
      port: actualPort,
      advertisedHost: config.advertisedHost ?? advertise(host),
      advertisedPort: config.advertisedPort ?? actualPort,
      httpJsonPort,
      secure: !!config.tls,
      advertisedSecure: config.advertisedTls ?? !!config.tls
    })
  }

  private async bind(
    server: Server,
    host: string,
    port: number,
    closePending?: () => void
  ): Promise<number> {
    const sockets = new Set<Socket>()
    const sessions = new Set<ServerHttp2Session>()
    this.listeners.push({ server, sockets, sessions, closePending })
    server.on('connection', (socket: Socket) => {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
    })
    server.on('session', (session: ServerHttp2Session) => {
      sessions.add(session)
      session.on('error', this.report)
      session.once('close', () => sessions.delete(session))
    })
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off('listening', onListen)
        reject(error)
      }
      const onListen = () => {
        server.off('error', onError)
        server.on('error', this.report)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListen)
      server.listen(port, host)
    })
    return (server.address() as AddressInfo).port
  }

  private async dispose(): Promise<void> {
    const unregistered = this.cleanup(
      [...this.registrations].map((unregister) => unregister())
    )
    this.registrations.clear()
    await this.cleanup(
      this.listeners.splice(0).map(
        ({ server, sockets, sessions, closePending }) =>
          new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              this.emit({
                type: 'shutdown',
                reason: 'deadline',
                sessions: sessions.size,
                sockets: sockets.size
              })
              for (const session of sessions) session.destroy()
              for (const socket of sockets) socket.destroy()
            }, this.shutdownTimeoutMs).unref()
            server.close(() => {
              clearTimeout(timer)
              resolve()
            })
            closePending?.()
            for (const session of sessions) session.close()
            if ('closeIdleConnections' in server) server.closeIdleConnections()
          })
      )
    )
    for (const pause of this.retryPauses)
      abortWithReason(pause, new DubboError('Dubbo application is closed', Code.FailedPrecondition))
    for (const subscription of this.subscriptions) subscription.close()
    this.checks.clear()
    this.readinessChecks.clear()
    this.properties.close()
    for (const binding of this.providerBindings) binding.close()
    this.providerBindings.clear()
    this.routeRules?.close()
    this.discovery.close()
    await Promise.all([...this.sources.values()].map(source => source.cache?.close()))
    this.connections.close()
    this.addresses.clear()
    this.tlsRotations.clear()
    this.refreshRoutes.clear()
    this.exported.clear()
    this.serviceHandles.clear()
    this.metadataRevisions.clear()
    this.metadata = undefined
    this.registerPending = undefined
    this.serviceStatus = undefined
    await unregistered
    await this.cleanup([...this.registryTasks])
    await this.cleanup(
      [...this.registries.values()].map((registry) => registry.close())
    )
    this.registries.clear()
    this.registryStarts.clear()
    this.sources.clear()
  }

  private async cleanup(actions: Promise<unknown>[]): Promise<void> {
    for (const result of await Promise.allSettled(actions)) {
      if (result.status === 'rejected') this.report(result.reason)
    }
  }
}

async function all(actions: Promise<unknown>[]): Promise<void> {
  const result = (await Promise.allSettled(actions)).find(
    (item) => item.status === 'rejected'
  )
  if (result?.status === 'rejected') throw result.reason
}

function advertise(host: string): string {
  if (host !== '0.0.0.0' && host !== '::') return host
  return (
    Object.values(networkInterfaces())
      .flat()
      .find(
        (address) =>
          address &&
          !address.internal &&
          address.family === (host === '::' ? 'IPv6' : 'IPv4')
      )?.address ?? (host === '::' ? '::1' : '127.0.0.1')
  )
}

function executionLimit(max: number | undefined) {
  if (max === undefined || max === 0) return undefined
  assertPositive(max, 'executes')
  return { max, active: 0 }
}

interface AdaptiveResponse {
  read?: () => string | null
}

function adaptiveHeaderFeedback(header: Pick<Headers, 'get'>): string | null {
  return header.get(`trailer-${adaptiveLoadHeader}`) ?? header.get(adaptiveLoadHeader)
}

function captureAdaptiveFeedback<T extends { header: Pick<Headers, 'get'>; trailer: Pick<Headers, 'get'> }>(
  pending: Promise<T>, feedback: AdaptiveResponse | undefined
): Promise<T> {
  if (!feedback) return pending
  return pending.then((response) => {
    feedback.read = () => response.trailer.get(adaptiveLoadHeader) ?? adaptiveHeaderFeedback(response.header)
    return response
  })
}

function validateToken(token: string): void {
  if (!/^[!-~]+$/.test(token) || token.includes(','))
    throw new DubboError('invalid service token format', Code.InvalidArgument)
}

function serviceToken(value: string | boolean | undefined): string | undefined {
  if (value === undefined || value === false || value === 'false') return
  if (value === true || /^(true|default)$/i.test(value)) return randomUUID()
  if (typeof value !== 'string' || /^(false|0|null|N\/A)$/i.test(value))
    throw new DubboError('invalid service token setting', Code.InvalidArgument)
  validateToken(value)
  return value
}

function guardExecution(
  spec: MethodImplSpec,
  service: ReturnType<typeof executionLimit>,
  method: ReturnType<typeof executionLimit>,
  activity: ServiceActivity,
  token: string | undefined,
  observers: readonly RpcObserver[] | undefined,
  identity: ServiceIdentity,
  validate?: UnaryValidator,
  basic?: Buffer,
  filters?: readonly RpcFilter[],
  authenticate?: RpcAuthHook
): MethodImpl<typeof spec.method> {
  const name = identity.name
  const enterFilters = (chain: RpcFilterChain, ctx: HandlerContext) => chain.enter(filters!, {
    side: 'provider', service: name, method: spec.method.name, group: identity.group, version: identity.version,
    headers: ctx.requestHeader, signal: ctx.signal
  })
  const begin = (ctx: HandlerContext) => observers?.length ? observeRpc(observers, {
    scope: 'execution', service: name, method: spec.method.name
  }, ctx.requestHeader) : undefined
  const expected = token && Buffer.from(token)
  function authorize(ctx: HandlerContext) {
    if (basic) verifyBasic(basic, ctx.requestHeader)
    if (!expected) return
    const actual = Buffer.from(ctx.requestHeader.get('token') ?? '')
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
      throw new DubboError('invalid service token', Code.PermissionDenied)
  }
  const limits = [service, method].filter((limit): limit is NonNullable<typeof limit> => limit !== undefined)
  function acquire() {
    for (const limit of limits)
      if (limit.active >= limit.max)
        throw new DubboError('provider execution limit exhausted', Code.ResourceExhausted)
    activity.enter()
    for (const limit of limits) limit.active++
    return () => {
      for (const limit of limits) limit.active--
      activity.leave()
    }
  }
  function unary<I, O>(impl: (input: I, ctx: HandlerContext) => O) {
    const managed = async (input: I, ctx: HandlerContext, feedback: boolean, release: () => void) => {
      const operation = begin(ctx)
      const chain = filters?.length ? new RpcFilterChain() : undefined
      let code: 0 | Code = 0
      try {
        if (authenticate) await runAuth(authenticate, {
          side: 'provider', service: name, method: spec.method.name, group: identity.group, version: identity.version,
          headers: ctx.requestHeader, signal: ctx.signal
        })
        if (chain) await enterFilters(chain, ctx)
        if (spec.kind === MethodKind.Unary) validateUnary(validate, [input])
        const result = await (operation ? operation.run(() => impl(input, ctx)) : impl(input, ctx))
        if (feedback) reportAdaptiveFeedback(ctx)
        return result
      } catch (error) {
        code = DubboError.from(error).code
        throw error
      } finally {
        release()
        const result = code || (ctx.signal.aborted ? Code.Canceled : 0)
        chain?.end(result)
        operation?.end(result)
      }
    }
    return (input: I, ctx: HandlerContext) => {
      authorize(ctx)
      const feedback = !!ctx.requestHeader.get(adaptiveLoadHeader)
      const release = acquire()
      return managed(input, ctx, feedback, release)
    }
  }
  function stream<I, O>(impl: (input: I, ctx: HandlerContext) => AsyncIterable<O>) {
    const managed = async function* (input: I, ctx: HandlerContext, feedback: boolean) {
      const release = acquire()
      const operation = begin(ctx)
      const chain = filters?.length ? new RpcFilterChain() : undefined
      let code: 0 | Code = Code.Canceled
      try {
        if (authenticate) await runAuth(authenticate, {
          side: 'provider', service: name, method: spec.method.name, group: identity.group, version: identity.version,
          headers: ctx.requestHeader, signal: ctx.signal
        })
        if (chain) await enterFilters(chain, ctx)
        if (operation) {
          const iterator = operation.run(() => impl(input, ctx)[Symbol.asyncIterator]())
          try {
            for (;;) {
              const item = await operation.run(() => iterator.next())
              if (item.done) { code = 0; break }
              yield item.value
            }
          } finally {
            if (code && iterator.return) await operation.run(() => iterator.return!())
          }
        } else yield* impl(input, ctx)
        code = 0
        if (feedback) reportAdaptiveFeedback(ctx)
      } catch (error) {
        code = DubboError.from(error).code
        throw error
      } finally {
        release()
        const result = code || (ctx.signal.aborted ? Code.Canceled : 0)
        chain?.end(result)
        operation?.end(result)
      }
    }
    return (input: I, ctx: HandlerContext) => {
      authorize(ctx)
      const feedback = !!ctx.requestHeader.get(adaptiveLoadHeader)
      return managed(input, ctx, feedback)
    }
  }
  switch (spec.kind) {
    case MethodKind.Unary: return unary(spec.impl)
    case MethodKind.ClientStreaming: return unary(spec.impl)
    case MethodKind.ServerStreaming: return stream(spec.impl)
    case MethodKind.BiDiStreaming: return stream(spec.impl)
  }
}

function splitDirectUrls(addresses: string): string[] {
  const urls = addresses.split(';').map((url) => url.trim())
  while (urls.length > 1 && urls[urls.length - 1] === '') urls.pop()
  return urls
}

function assertRetries(retries: number): void {
  if (!Number.isSafeInteger(retries) || retries < 0 || retries > 10)
    throw new DubboError('retries must be an integer between zero and ten', Code.InvalidArgument)
}

function endpointOrigins(
  identity: ServiceIdentity,
  ...lists: Array<readonly string[] | undefined>
): Set<string> | undefined {
  if (!lists.some((urls) => urls?.length)) return
  return new Set(lists.flatMap((urls) => urls?.map((url) => directEndpoint(url, identity).url) ?? []))
}

function directEndpoint(
  address: string,
  identity: ServiceIdentity
): ServiceEndpoint {
  const message =
    'reference URL must be an HTTP or HTTPS origin or a tri:// service URL'
  let url: URL
  try {
    url = new URL(address)
  } catch (cause) {
    throw new DubboError(message, Code.InvalidArgument, undefined, undefined, cause)
  }
  const triple = url.protocol === 'tri:'
  const path = triple ? url.pathname.slice(1) : ''
  // Check the original path too. URL normalizes dot segments before validation.
  const raw = address.split(/[?#]/, 1)[0]
  const rawTarget = triple ? /^tri:\/\/[^/\\\s]+(\/.*)?$/i.exec(raw) : undefined
  const validTarget = triple
    ? rawTarget && (rawTarget[1] ?? '') === url.pathname && (!path || isServicePath(path))
    : ['http:', 'https:'].includes(url.protocol) &&
      !url.search &&
      url.pathname === '/'
  if (
    !validTarget ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw new DubboError(message, Code.InvalidArgument)
  }
  const params = Object.fromEntries(url.searchParams)
  const tls =
    url.protocol === 'https:' || params['ssl-enabled']?.toLowerCase() === 'true'
  const port = triple
    ? Number(url.port) || 50051
    : Number(url.port || (tls ? 443 : 80))
  let origin: string
  try {
    origin = triple ? endpointUrl(url.hostname, port, tls) : url.origin
  } catch (cause) {
    throw new DubboError(message, Code.InvalidArgument, undefined, undefined, cause)
  }
  return {
    url: origin,
    instance: {
      application: params.application ?? '',
      host: url.hostname,
      port,
      enabled: true,
      healthy: true,
      weight: 1,
      metadata: {}
    },
    service: {
      ...identity,
      group: params.group ?? identity.group,
      version: params.version ?? identity.version,
      port,
      path: path || identity.name,
      protocol: 'tri',
      params
    }
  }
}

function fixedSubscription(initial: readonly ServiceEndpoint[]): ServiceSubscription {
  let endpoints = initial
  let closed = false
  return {
    current: () => endpoints,
    ready: async (_timeout, signal) => {
      if (signal?.aborted) throw DubboError.from(getAbortSignalReason(signal), Code.Canceled)
      if (closed)
        throw new DubboError('service subscription closed', Code.Canceled)
      if (!endpoints.length)
        throw new DubboError('no eligible direct endpoints', Code.Unavailable)
      return endpoints
    },
    watch: (listener) => {
      listener(endpoints)
      return () => undefined
    },
    close: () => {
      closed = true
      endpoints = []
    }
  }
}

const selectionChanged = Symbol('endpoint selection changed')

class SelectedEndpointChangedError extends DubboError {
  constructor() {
    super('selected endpoint changed before dispatch', Code.Unavailable)
  }
}

function cancellable<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  pending: Set<(error: unknown) => void>,
  releaseError: DubboError | undefined,
  selectionListeners?: Set<() => void>
): Promise<T> {
  return new Promise((resolve, reject) => {
    const fail = (error: unknown) => {
      cleanup()
      reject(error)
    }
    const abort = () =>
      fail(DubboError.from(signal && getAbortSignalReason(signal), Code.Canceled))
    const onSelectionChange = () => fail(selectionChanged)
    const timer = setTimeout(
      () => fail(new DubboError('deadline exceeded', Code.DeadlineExceeded)),
      Math.max(0, Math.ceil(timeoutMs))
    )
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      pending.delete(fail)
      selectionListeners?.delete(onSelectionChange)
    }
    signal?.addEventListener('abort', abort, { once: true })
    pending.add(fail)
    selectionListeners?.add(onSelectionChange)
    if (releaseError) fail(releaseError)
    else if (signal?.aborted) abort()
    void promise.then((value) => {
      cleanup()
      resolve(value)
    }, fail)
  })
}
