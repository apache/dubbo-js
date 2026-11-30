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

import { AsyncLocalStorage } from 'node:async_hooks'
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
  checkCallSignal,
  createConsumerCallMetrics,
  createDeadlineSignalAt,
  createLinkedAbortController,
  getAbortSignalReason,
  getSignalDeadline
} from '@apachedubbo/dubbo/protocol'
import type {
  CallCompletion,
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
import { createJavaInterfaceClient } from '../java-interface-client.js'
import type {
  JavaInterface,
  JavaInterfaceClient,
  JavaInterfaceClientOptions,
  JavaUnaryMethod
} from '../java-interface-client.js'
import { adaptiveLoadHeader, adaptiveLoadRequest, reportAdaptiveFeedback } from './adaptive-load.js'
import { ApplicationProperties } from './config-center.js'
import { CallAdmission } from './call-admission.js'
import type { ConfigCenterOptions } from './config-center.js'
import {
  Connections,
  assertPositive,
  isConnectionSetupFailure,
  usesHttp1
} from './connections.js'
import type {
  ClientTlsOptions,
  Connection,
  ConnectionMode,
  ConnectionOptions
} from './connections.js'
import { Discovery } from './discovery.js'
import type {
  DiscoveryOptions,
  DiscoverySource,
  ServiceSubscription
} from './discovery.js'
import { CallStatistics, isLoadBalance, LoadBalancer } from './load-balance.js'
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
import { RouteRules } from './route-rules.js'
import type { PendingRouteSelection, RoutingContext } from './route-rules.js'
import { createTripleSecureServer } from './tls-server.js'
import type { TlsIdentity } from './tls-server.js'
import { compareJavaStrings } from './java-interop.js'

export interface ProtocolConfig {
  name?: 'tri'
  host?: string
  port?: number
  advertisedHost?: string
  advertisedPort?: number
  advertisedTls?: boolean
  httpJson?: { port?: number } | false
  tls?: SecureServerOptions
  router?: DubboRouterOptions
}

export interface ServiceMethodConfig {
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
  deprecated?: boolean
  warmupMs?: number
  tag?: string
  methods?: Readonly<Record<string, ServiceMethodConfig>>
}

export interface ReferenceMethodConfig {
  timeoutMs?: number
  retries?: number
  /** Delay before configured retries of dispatched calls, with up to 20% jitter. */
  retryBackoffMs?: number
  idempotent?: boolean
  loadbalance?: LoadBalance | LoadBalanceSelector
  cluster?: 'failfast' | 'failover' | 'available'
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

export interface DubboCallOptions extends CallOptions, Omit<ReferenceMethodConfig, 'actives'> {
  /** Pin the call to an origin within the current eligible service directory. */
  endpoint?: string
  /** Routing key for consistent hashing. */
  hashKey?: string
}

export interface ReferenceConfig extends ReferenceMethodConfig {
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
    | { encoding: 'wrapper'; serialization?: 'hessian2' }
    | {
        encoding: 'http-json'
        httpOptions?: Extract<
          JavaInterfaceClientOptions,
          { encoding: 'http-json' }
        >['nodeOptions']
      }
  )

export interface DubboOptions {
  application: { name: string; metadataType?: 'local' | 'remote' }
  registry?: Readonly<Record<string, RegistryConfig>>
  metadataReport?: { registry: string }
  configCenter?: ConfigCenterOptions
  protocol?: Readonly<Record<string, ProtocolConfig>>
  service?: ServiceConfig
  reference?: ReferenceConfig
  discovery?: Partial<Omit<DiscoveryOptions, 'onError'>>
  connection?: ConnectionOptions
  shutdownTimeoutMs?: number
  /** Opt in to OpenTelemetry metrics for complete consumer calls. */
  observableOptions?: CommonTransportOptions['observableOptions']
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
  identity: ServiceIdentity
  config: ServiceConfig & { protocol: string }
  methods: string
  methodConfigs: ReadonlyMap<string, ServiceMethodConfig>
  route: (router: DubboRouter) => void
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
    names: string[]
    revision: RegistryPublicationRevision
  }
  registeredRevision?: string
  registration?: RegistryRegistration
  syncing?: boolean
}
interface Listener {
  server: Server
  sessions: Set<ServerHttp2Session>
  sockets: Set<Socket>
  closePending?: () => void
}

interface Invocation {
  method: string
  wireMethod?: string
  timeoutMs?: number
  signal?: AbortSignal
  options?: DubboCallOptions
  arguments?: readonly unknown[]
  unary: boolean
  hold?: boolean
  declaredIdempotent?: boolean
}

interface CallAttempt {
  endpoint: ServiceEndpoint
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
  private readonly protocols: Readonly<Record<string, ProtocolConfig>>
  private readonly registries = new Map<string, Registry>()
  private readonly registryOperations = new Map<
    string,
    {
      connect: DubboRegistryOperationStatus
      publish: DubboRegistryOperationStatus
    }
  >()
  private readonly registryStarts = new Map<Registry, Promise<void>>()
  private readonly registryTasks = new Set<Promise<void>>()
  private readonly sources = new Map<string, DiscoverySource>()
  private readonly properties = new ApplicationProperties()
  private routeRules?: RouteRules
  private readonly addresses = new Map<string, DubboAddress>()
  private readonly tlsRotations = new Map<string, (identity: TlsIdentity) => void>()
  private readonly listeners: Listener[] = []
  private readonly inbound = new AsyncLocalStorage<{ active: boolean }>()
  private readonly published: PendingPublication[] = []
  private readonly exported = new Map<Published, ExportedService>()
  private readonly refreshRoutes = new Map<string, () => void>()
  private readonly registrations: Array<() => Promise<void>> = []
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
    for (const id of Object.keys(options.registry ?? {})) {
      this.registryOperations.set(id, {
        connect: { state: 'idle' },
        publish: { state: 'idle' }
      })
    }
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
    const resolved = {
      ...this.options.service,
      ...config,
      parameters: { ...this.options.service?.parameters, ...config?.parameters }
    }
    const protocol = resolved.protocol ?? this.defaultProtocol()
    if (!Object.prototype.hasOwnProperty.call(this.protocols, protocol))
      throw new Error(`unknown Triple protocol configuration ${protocol}`)
    const identity = {
      name: service.typeName,
      group: resolved.group,
      version: resolved.version
    }
    if (
      this.published.some(
        (entry) => serviceKey(entry.identity) === serviceKey(identity)
      )
    ) {
      throw new Error(`duplicate Triple service ${serviceKey(identity)}`)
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
      const defaults = this.options.service?.methods
      const overrides = config?.methods
      const wire = method.method.name
      const configured = [
        defaults?.[wire],
        defaults?.[key],
        overrides?.[wire],
        overrides?.[key]
      ]
      const options = Object.assign({}, ...configured, {
        parameters: Object.assign(
          Object.create(null),
          ...configured.map((item) => item?.parameters)
        )
      }) as ServiceMethodConfig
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
    this.published.push({
      identity,
      config: { ...resolved, protocol },
      prepare: () => {
        const prefixes = interfacePropertyPrefixes('service', identity.name)
        const publishedIdentity = {
          name: identity.name,
          group: identity.group ?? this.properties.get(prefixes, 'group'),
          version: identity.version ?? this.properties.get(prefixes, 'version')
        }
        const config = {
          ...resolved,
          protocol,
          registryIds:
            resolved.registryIds ??
            this.properties.list(prefixes, 'registry-ids'),
          parameters: {
            ...this.properties.parameters([...prefixes, 'dubbo.application']),
            ...resolved.parameters
          },
          register:
            resolved.register ?? this.properties.boolean(prefixes, 'register'),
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
        const serviceLimit =
          explicitServiceLimit ?? executionLimit(config.executes)
        const methodConfigs = new Map<string, ServiceMethodConfig>()
        const routes = configuredMethods.map(
          ({ key, method, options, explicitLimit }) => {
            const wire = method.method.name
            const prefixes = interfacePropertyPrefixes(
              'service',
              identity.name,
              key,
              wire
            )
            const policy = {
              ...options,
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
            const methodLimit = explicitLimit ?? executionLimit(policy.executes)
            return {
              method: method.method,
              impl: guardExecution(method, serviceLimit, methodLimit),
              maxTimeoutMs: policy.maxTimeoutMs ?? config.maxTimeoutMs,
              defaultTimeoutMs: policy.timeoutMs ?? config.timeoutMs
            }
          }
        )
        return {
          identity: publishedIdentity,
          config,
          methods: Object.keys(service.methods).sort(compareJavaStrings).join(','),
          methodConfigs,
          route: (router) => {
            for (const {
              method,
              impl,
              maxTimeoutMs,
              defaultTimeoutMs
            } of routes) {
              router.rpc(service, method, impl, {
                serviceGroup: publishedIdentity.group,
                serviceVersion: publishedIdentity.version,
                ...(maxTimeoutMs === undefined ? {} : { maxTimeoutMs }),
                ...(defaultTimeoutMs === undefined ? {} : { defaultTimeoutMs })
              })
            }
          }
        }
      }
    })
    return this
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
            options: call,
            arguments: [input],
            unary: true,
            declaredIdempotent:
              method.idempotency === MethodIdempotency.NoSideEffects ||
              method.idempotency === MethodIdempotency.Idempotent
          },
          ({ endpoint, connection, signal, timeoutMs, headers, dispatch, feedback }) => {
            const routed = {
              ...descriptor,
              typeName: endpoint.service.path || descriptor.typeName
            }
            return captureAdaptiveFeedback(connection.transport.unary(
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
            options: call,
            unary: false,
            hold: true
          },
          ({ endpoint, connection, signal, timeoutMs, headers, dispatch, onStreamComplete, feedback }) => {
            const routed = {
              ...descriptor,
              typeName: endpoint.service.path || descriptor.typeName
            }
            return captureAdaptiveFeedback(connection.transport.stream(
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
    const reference = this.routing(
      service.name,
      options,
      options.encoding === 'http-json' ? options : undefined
    )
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
            unary: true
          },
          ({ endpoint, connection, signal, timeoutMs, headers, dispatch, feedback }) => {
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
              name: endpoint.service.path || service.name
            }
            let clientOptions: JavaInterfaceClientOptions
            if (options.encoding === 'http-json') {
              clientOptions = {
                ...common,
                encoding: 'http-json',
                nodeOptions: connection.httpOptions
              }
            } else {
              clientOptions = {
                ...common,
                encoding: 'wrapper',
                serialization: options.serialization,
                sessionManager: connection.manager
              }
            }
            const remote = createJavaInterfaceClient(route, clientOptions)
            const rpc = remote[name] as (
              ...values: unknown[]
            ) => Promise<unknown>
            return rpc(...values, {
              ...call, signal, headers, timeoutMs,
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
    const config = this.referenceConfig(options)
    const identity = 'typeName' in service ? { name: service.typeName } : service
    return this.createSubscription(
      this.referenceIdentity(identity, config),
      config
    ).subscription
  }

  private referenceConfig(options?: ReferenceConfig): ReferenceConfig {
    const defaults = this.options.reference
    return {
      ...defaults,
      ...options,
      providedBy:
        options?.providedBy ?? options?.application ??
        defaults?.providedBy ?? defaults?.application,
      excludedEndpoints: [
        ...(defaults?.excludedEndpoints ?? []),
        ...(options?.excludedEndpoints ?? [])
      ],
      parameters: { ...defaults?.parameters, ...options?.parameters }
    }
  }

  private referenceIdentity(
    identity: ServiceIdentity,
    config: ReferenceConfig
  ): ServiceIdentity {
    const prefixes = interfacePropertyPrefixes('reference', identity.name)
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
    identity: ServiceIdentity,
    config: ReferenceConfig,
    routingContext?: RoutingContext,
    mode?: ConnectionMode,
    onEndpoints?: (endpoints: readonly ServiceEndpoint[]) => void,
    onRulesChanged?: () => void
  ): { subscription: ServiceSubscription; direct: boolean } {
    const { name } = identity
    const prefixes = interfacePropertyPrefixes('reference', name)
    const [prefix, legacyPrefix] = prefixes
    const target =
      config.url ??
      (this.properties.get([prefix, legacyPrefix], 'url')?.trim() || undefined)
    const direct = target !== undefined
    if (!direct && (config.subscribe ?? this.properties.boolean(prefixes, 'subscribe')) === false)
      throw new DubboError('subscribe: false requires a direct reference URL', Code.InvalidArgument)
    const excluded = endpointOrigins(identity, config.excludedEndpoints)
    let reference: ServiceSubscription
    if (direct) {
      const addresses = typeof target === 'string' ? splitDirectUrls(target) : target
      if (!addresses.length)
        throw new DubboError('reference URLs are empty', Code.InvalidArgument)
      const endpoints = new Map<string, ServiceEndpoint>()
      for (const address of addresses) {
        const endpoint = directEndpoint(address, identity)
        const previous = endpoints.get(endpoint.url)
        if (!previous) {
          endpoints.set(endpoint.url, endpoint)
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
      const providedBy = config.providedBy ?? this.properties.get(prefixes, 'provided-by')
      const selectedApplications = typeof providedBy === 'string'
        ? applications(providedBy)
        : providedBy
      const registryIds =
        config.registryIds ?? this.properties.list(prefixes, 'registry-ids')
      reference = this.discovery.subscribe(
        this.select(this.sources, registryIds),
        identity,
        config.providedBy === undefined && !selectedApplications?.length
          ? undefined
          : selectedApplications,
        excluded
      )
    }
    const observe = this.connections.observe(mode)
    const observeRules =
      !direct && routingContext
        ? this.routeRules?.observe(routingContext, onRulesChanged)
        : undefined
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
      ready: (timeout) => reference.ready(timeout),
      watch: (listener) => reference.watch(listener),
      close: () => {
        this.subscriptions.delete(result)
        stopObserving()
        observe([])
        observeRules?.([])
        onEndpoints?.([])
        reference.close()
      }
    }
    this.subscriptions.add(result)
    return { subscription: result, direct }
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
    return {
      state: this.state,
      ready:
        this.state === 'running' &&
        references.every((reference) => reference.state === 'available'),
      addresses: Object.fromEntries(this.addresses),
      connections: this.connectionStatus(),
      registries: Object.fromEntries(
        [...this.registryOperations].map(([id, operations]) => {
          const registry = this.registries.get(id)
          const polls = registry?.pollStatus?.()
          return [
            id,
            {
              required: this.options.registry?.[id].check !== false,
              connect: { ...operations.connect },
              publish: { ...operations.publish },
              ...this.discovery.status(registry),
              ...(polls && { polls })
            }
          ]
        })
      ),
      references,
      subscriptions: this.subscriptions.size,
      routingRules: this.routeRules?.watchedRules ?? 0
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
    name: string,
    options?: ReferenceConfig,
    json?: Extract<JavaReferenceConfig, { encoding: 'http-json' }>
  ) {
    const config = this.referenceConfig(options)
    const mode = json
      ? this.connections.httpJson(json.httpOptions, config.tls)
      : this.connections.triple(config.tls)
    const http1 = usesHttp1(mode)
    const referencePrefixes = interfacePropertyPrefixes('reference', name)
    const referenceParameterPrefixes = [...referencePrefixes, 'dubbo.application']
    const metrics = createConsumerCallMetrics(
      this.options.observableOptions,
      http1 ? 'connect' : 'grpc'
    )
    let subscription: ServiceSubscription | undefined
    let direct = false
    let identity: ServiceIdentity | undefined
    let releaseError: DubboError | undefined
    const pending = new Set<(error: unknown) => void>()
    const selectionListeners = new Set<() => void>()
    let selectionRevision = 0
    const updateSelection = () => {
      selectionRevision++
      for (const listener of selectionListeners) listener()
    }
    let stopProbing: (() => void) | undefined
    const statistics = this.statisticsFor(mode)
    const balance = new LoadBalancer(statistics)
    const activeLimit = config.actives ?? 0
    const pendingLimit = config.maxPendingCalls ?? 64
    if (activeLimit !== 0) assertPositive(activeLimit, 'actives')
    if (pendingLimit !== 0) assertPositive(pendingLimit, 'maxPendingCalls')
    const admission = new CallAdmission(activeLimit, pendingLimit, (listener) =>
      this.properties.watch(listener)
    )
    const stickyEndpoints = new Map<string, string>()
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
    const getSubscription = (
      selection = identity ?? this.referenceIdentity({ name }, config)
    ) => {
      if (!subscription) {
        const created = this.createSubscription(
          selection,
          config,
          { ...context, ...selection },
          mode,
          (endpoints) => {
            balance.update(endpoints)
            updateSelection()
          },
          updateSelection
        )
        subscription = created.subscription
        direct = created.direct
        identity = selection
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
    const eligibleEndpoints = (endpoints: readonly ServiceEndpoint[]) =>
      direct
        ? endpoints
        : this.routeRules
        ? this.routeRules.current(
            routingContext(),
            endpoints,
            config.tag,
            config.forceTag
          )
        : filterTags(endpoints, config.tag, config.forceTag)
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
    const checkReference = async () => {
      if (releaseError) return
      const timeout =
        config.checkTimeoutMs ??
        this.properties.integer(['dubbo.module'], 'check-reference-timeout') ??
        config.timeoutMs ??
        5000
      assertPositive(timeout, 'checkTimeoutMs')
      const deadline = performance.now() + timeout
      const { signal } = this.startupSignal
      const active = getSubscription()
      await wait(active.ready(timeout), signal, timeout)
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
        const selection = select(endpoints, config.tag, config.forceTag)
        const eligible =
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
        if (!eligible || selectionRevision !== revision) continue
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
      const check =
        config.check ?? this.properties.boolean(referencePrefixes, 'check')
      const lazy =
        config.lazy ?? this.properties.boolean(referencePrefixes, 'lazy')
      const init =
        config.init ?? this.properties.boolean(referencePrefixes, 'init')
      const eager = init ?? lazy === false
      if (!check && !eager) return
      if (!check) getSubscription()
      if ((check && trackReadiness) || (!check && lazy !== true)) {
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
        await checkReference().catch((error: unknown) => {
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
        for (const cancel of pending) cancel(releaseError)
        this.checks.delete(startupCheck)
        this.readinessChecks.delete(readiness)
        stopProbing?.()
        subscription?.close()
        subscription = undefined
        stickyEndpoints.clear()
      },
      invoke: async <T>(
        invocation: Invocation,
        call: (attempt: CallAttempt) => Promise<T>
      ): Promise<T> => {
        const { method, options: callOptions, signal } = invocation
        const inbound = this.inbound.getStore()
        const startedAt = performance.now()
        const selection = identity ?? this.referenceIdentity({ name }, config)
        const record = metrics?.(name, invocation.wireMethod ?? method, {
          serviceGroup: selection.group,
          serviceVersion: selection.version
        })
        let attempts = 0
        let code: 0 | Code = 0
        let deadlineSignal: ReturnType<typeof createDeadlineSignalAt> | undefined
        let releaseAdmission: (() => void) | undefined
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
          deadlineSignal?.cleanup()
          releaseAdmission?.()
          record?.(code)
          notify('complete', code)
        }
        try {
          assertReference()
          this.assertRunning()
          const active = getSubscription(selection)
          const wireMethod = invocation.wireMethod ?? method
          const methodPolicies = [
            this.options.reference?.methods?.[wireMethod],
            this.options.reference?.methods?.[method],
            options?.methods?.[wireMethod],
            options?.methods?.[method]
          ]
          const methodConfig: ReferenceMethodConfig = Object.assign({}, ...methodPolicies)
          const headers = mergeHeaders(
            this.options.reference?.headers,
            options?.headers,
            ...methodPolicies.map((policy) => policy?.headers),
            callOptions?.headers
          )
          const methodPrefixes = interfacePropertyPrefixes('reference', name, method, wireMethod)
          const policyPrefixes = [...methodPrefixes, ...referencePrefixes]
          const parameters: ReferenceConfig['parameters'] = Object.assign(
            Object.create(null),
            this.properties.parameters([...policyPrefixes, 'dubbo.application']),
            config.parameters,
            ...methodPolicies.map((policy) => policy?.parameters),
            callOptions?.parameters
          )
          const configuredTimeout =
            invocation.timeoutMs ??
            methodConfig.timeoutMs ??
            config.timeoutMs ??
            this.properties.integer(policyPrefixes, 'timeout')
          const timeout = configuredTimeout ?? 5000
          assertPositive(timeout, 'timeoutMs')
          const configuredRetries =
            callOptions?.retries ??
            methodConfig.retries ??
            config.retries ??
            this.properties.retryCount(methodPrefixes, referencePrefixes)
          let retries = configuredRetries ?? 0
          assertRetries(retries)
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
          const cluster =
            callOptions?.cluster ?? methodConfig.cluster ?? config.cluster ??
            this.properties.get(policyPrefixes, 'cluster') ??
            'failover'
          if (cluster !== 'failfast' && cluster !== 'failover' && cluster !== 'available')
            throw new DubboError(`unsupported cluster strategy ${cluster}`, Code.InvalidArgument)
          const preferReady = cluster === 'available' || (callOptions?.preferReady ??
            methodConfig.preferReady ?? config.preferReady ??
            this.properties.boolean(policyPrefixes, 'prefer-ready'))
          const pinned = callOptions?.endpoint === undefined
            ? undefined
            : directEndpoint(callOptions.endpoint, { name }).url
          const excluded = endpointOrigins(
            { name },
            ...methodPolicies.map((policy) => policy?.excludedEndpoints),
            callOptions?.excludedEndpoints
          )
          if (pinned !== undefined && excluded?.has(pinned))
            throw new DubboError(`no ready endpoint for ${name}`, Code.Unavailable)
          const stickyConfigured = callOptions?.sticky ?? methodConfig.sticky ?? config.sticky ??
            this.properties.boolean(policyPrefixes, 'sticky')
          const configuredHash = cluster !== 'available' && configuredLoadbalance === 'consistenthash'
            ? consistentHashOptions(parameters, invocation)
            : undefined
          const inheritedDeadline = getSignalDeadline(signal) ?? Infinity
          let deadline = Math.min(startedAt + timeout, inheritedDeadline)
          let providerPolicyResolved = false
          const idempotent =
            callOptions?.idempotent ??
            methodConfig.idempotent ??
            config.idempotent ??
            invocation.declaredIdempotent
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
          const reservation = admission.reserve(method, () => {
            const limit =
              methodConfig.actives ??
              this.properties.integer(policyPrefixes, 'actives') ??
              0
            if (limit !== 0) assertPositive(limit, 'method actives')
            return limit
          })
          if (typeof reservation === 'function') releaseAdmission = reservation
          else {
            try {
              releaseAdmission = await wait(
                reservation.ready, signal, deadline - performance.now()
              )
            } catch (error) {
              reservation.cancel()
              throw error
            }
          }
          if (!active.current().length && waitForReady === undefined)
            await wait(active.ready(timeout), signal, deadline - performance.now())
          while (performance.now() < deadline) {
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
                  deadline - performance.now()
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
            const result = current.length
              ? select(current, tag, forceTag, invocation, headers, parameters)
              : current
            const selected =
              'pending' in result
                ? await waitForSelection(
                    active,
                    current,
                    result,
                    signal,
                    deadline,
                    mayWait
                  )
                : result
            if (!selected || selectionRevision !== revision) continue
            assertReference()
            const candidates = pinned !== undefined || excluded
              ? selected.filter(({ url }) => !excluded?.has(url) && (pinned === undefined || url === pinned))
              : selected
            const advertised = candidates[0]?.service.params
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
            const hash = loadbalance === 'consistenthash'
              ? configuredHash ?? consistentHashOptions(parameters, invocation)
              : undefined
            const sticky = cluster !== 'available' && loadbalance !== 'consistenthash' && stickyConfigured
            const available = candidates.filter(
              (endpoint) =>
                !tried.has(endpoint.url) &&
                this.connections.canAttempt(endpoint, mode)
            )
            const untried = failedAttempts.size
              ? available.filter(({ url }) => !failedAttempts.has(url))
              : available
            const eligible = untried.length ? untried : available
            const ready = preferReady
              ? eligible.filter((endpoint) => this.connections.hasReadyConnection(endpoint, mode))
              : undefined
            const choices = ready?.length ? ready : eligible
            const preferred = sticky ? stickyEndpoints.get(method) : undefined
            let candidate: ServiceEndpoint | undefined
            if (cluster === 'available') candidate = choices[0]
            else if (choices.length) {
              candidate = choices.find(({ url }) => url === preferred)
              if (!candidate) {
                if (typeof loadbalance === 'function') {
                  const origin = loadbalance({
                    service: name,
                    method: wireMethod,
                    attempt: attempts + 1,
                    candidates: choices.map((endpoint) => ({
                      url: endpoint.url,
                      application: endpoint.instance.application,
                      parameters: { ...endpoint.service.params },
                      activeCalls: statistics.get(endpoint, wireMethod)?.active ?? 0,
                      ready: this.connections.hasReadyConnection(endpoint, mode)
                    }))
                  })
                  candidate = choices.find(({ url }) => url === origin)
                  if (!candidate)
                    throw new DubboError('custom loadbalance must select an eligible origin', Code.InvalidArgument)
                } else {
                  candidate = balance.select(
                    method,
                    choices,
                    loadbalance,
                    invocation.wireMethod,
                    hash?.key,
                    hash?.nodes,
                    deadline - startedAt
                  )
                }
              }
            } else candidate = candidates.find(({ url }) => url === unprocessedEndpoint)
            const endpoint = candidate
            if (!endpoint) {
              if (!mayWait || (direct && !candidates.length)) break
              await waitForEndpoint(
                candidates, waitingForPoolSlot, signal, deadline
              )
              waitingForPoolSlot = false
              tried.clear()
              continue
            }
            if (endpoint.url === unprocessedEndpoint)
              unprocessedEndpoint = undefined
            tried.add(endpoint.url)
            const connection = this.connections.prepare(endpoint, mode)
            if (!connection) {
              waitingForPoolSlot = true
              continue
            }
            if (!providerPolicyResolved) {
              providerPolicyResolved = true
              const parameters = endpoint.service.params
              if (configuredTimeout === undefined) {
                const advertisedTimeout = Number(
                  parameters[`${wireMethod}.timeout`] ?? parameters[`${method}.timeout`] ?? parameters.timeout
                )
                if (Number.isSafeInteger(advertisedTimeout) && advertisedTimeout > 0 &&
                    advertisedTimeout <= 2_147_483_647)
                  deadline = Math.min(startedAt + advertisedTimeout, inheritedDeadline)
              }
              if (configuredRetries === undefined) {
                const advertisedRetries = parameters[`${wireMethod}.retries`] ??
                  parameters[`${method}.retries`] ?? parameters.retries
                if (advertisedRetries !== undefined && /^\d+$/.test(advertisedRetries) &&
                    Number(advertisedRetries) <= 10)
                  retries = Number(advertisedRetries)
              }
            }
            connection.active++
            const finishReservation = statistics.begin(endpoint, wireMethod)
            const previousAttempts = attempts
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
                      deadline - performance.now(),
                      !direct
                    )
                  )
                } catch (error) {
                  if (error === selectionChanged) {
                    tried.delete(endpoint.url)
                    continue
                  }
                  const converted = DubboError.from(error)
                  if (!this.connections.isCurrent(connection) && !signal?.aborted &&
                      converted.code !== Code.DeadlineExceeded) {
                    tried.delete(endpoint.url)
                    continue
                  }
                  if (
                    (cluster === 'failfast' && !mayWait) ||
                    signal?.aborted ||
                    converted.code === Code.DeadlineExceeded
                  )
                    throw error
                  lastFailure = error
                  continue
                } finally {
                  handshake.abort()
                }
              }
              if (selectionRevision !== revision || !this.connections.isCurrent(connection)) {
                tried.delete(endpoint.url)
                continue
              }
              const remaining = Math.ceil(deadline - performance.now())
              assertReference()
              this.assertRunning()
              if (remaining <= 0)
                throw new DubboError('deadline exceeded', Code.DeadlineExceeded)
              if (signal?.aborted)
                throw DubboError.from(getAbortSignalReason(signal), Code.Canceled)
              // Keep one timer across the transport attempts once the provider timeout is known.
              if (deadline < inheritedDeadline)
                deadlineSignal ??= createDeadlineSignalAt(deadline)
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
                  attempts++
                  dispatchedAt = performance.now()
                  if (feedback) finishAdaptive = balance.beginAdaptive(endpoint.url, deadline - startedAt)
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
                const requestHeaders = feedback ? new Headers(headers) : headers
                if (feedback) requestHeaders.set(adaptiveLoadHeader, adaptiveLoadRequest)
                checkCallSignal(controller.signal)
                const response = await call({
                  endpoint,
                  connection,
                  signal: controller.signal,
                  timeoutMs: remaining,
                  headers: requestHeaders,
                  dispatch,
                  onStreamComplete,
                  feedback
                })
                checkCallSignal(controller.signal)
                this.connections.succeeded(connection)
                if (sticky) stickyEndpoints.set(method, endpoint.url)
                if (onStreamComplete) {
                  // Use time to headers for adaptive scoring, but keep the stream in flight until EOF.
                  const headersAt = finishAdaptive ? performance.now() : undefined
                  transferred = true
                  finishPending = false
                  // A failed attempt stays owned by the loop. Hand off only
                  // the accepted response, after publishing its headers event.
                  activateStreamCompletion = () => {
                    finishStream = (status, error) => {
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
                  finishAttempt(true)
                  finishAdaptive?.(true, true, feedback?.read?.())
                }
                return response
              } catch (error) {
                if (error instanceof SelectedEndpointChangedError) {
                  tried.delete(endpoint.url)
                  continue
                }
                if (error instanceof Http2StreamLimitError) {
                  // No stream was created, so even a non-idempotent call can try another endpoint.
                  lastFailure = error
                  continue
                }
                const transportFailure = this.connections.failed(
                  connection,
                  error
                )
                const unprocessed = error instanceof Http2RequestUnprocessedError
                if (
                  cluster === 'failover' && unprocessed && invocation.unary && !transparentRetry &&
                  !signal?.aborted
                ) {
                  transparentRetry = true
                  unprocessedEndpoint = endpoint.url
                  failedAttempts.add(endpoint.url)
                  lastFailure = error
                  continue
                }
                if (
                  attempts === previousAttempts &&
                  (cluster !== 'failfast' || mayWait) &&
                  !signal?.aborted &&
                  (http1 ? isConnectionSetupFailure(error) : transportFailure)
                ) {
                  lastFailure = error
                  continue
                }
                if (
                  cluster !== 'failover' ||
                  error instanceof Http2ResponseStartedError ||
                  (!transportFailure && !unprocessed) ||
                  !invocation.unary ||
                  !idempotent ||
                  attempts - Number(transparentRetry) > retries ||
                  signal?.aborted
                )
                  throw error
                failedAttempts.add(endpoint.url)
                tried.clear()
                lastFailure = error
                if (attempts > previousAttempts && !unprocessed && retryBackoff > 0)
                  retryDelay = Math.min(Math.round(retryBackoff * (0.8 + Math.random() * 0.4)), 2_147_483_647)
              } finally {
                if (finishPending) {
                  finishAttempt(false)
                  finishAdaptive?.(false, attempts > previousAttempts && !signal?.aborted)
                }
              }
            } finally {
              if (!transferred) {
                cleanAttempt?.()
                finishReservation()
                this.connections.release(connection, attempts > previousAttempts)
              }
            }
          }
          if (signal?.aborted)
            throw DubboError.from(getAbortSignalReason(signal), Code.Canceled)
          if (performance.now() >= deadline)
            throw new DubboError('deadline exceeded', Code.DeadlineExceeded)
          throw (
            lastFailure ??
            new DubboError(`no ready endpoint for ${name}`, Code.Unavailable)
          )
        } catch (error) {
          code = DubboError.from(error).code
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
        this.sources.set(id, { registry, metadata: center ?? registry })
    }
    const configId = registryConfigs.find(
      ([, config]) => config.useAsConfigCenter
    )?.[0]
    const config: ConfigCenterOptions | undefined =
      this.options.configCenter ??
      (configId ? { registry: configId } : undefined)
    if (config) {
      const registry = this.select(this.registries, [config.registry])[0]
      if (config.check !== false) await this.startRegistry(registry)
      await this.properties.start(registry, config, this.app, this.report)
      if (config.routes)
        this.routeRules = new RouteRules(
          registry,
          config.group ?? 'dubbo',
          this.report
        )
    }
    if (this.closing) return
    const checks = [...this.checks]
    this.checks.clear()
    await Promise.all(checks.map((check) => check()))
    const enabled = this.published
      .filter(
        (entry) =>
          entry.config.export ??
          this.properties.boolean(
            interfacePropertyPrefixes('service', entry.identity.name),
            'export'
          ) ??
          true
      )
      .map((entry) => entry.prepare())
    if (this.closing || !enabled.length) return
    const waves = new Map<number, Published[]>()
    const serviceKeys = new Set<string>()
    for (const entry of enabled) {
      const key = serviceKey(entry.identity)
      if (serviceKeys.has(key))
        throw new Error(`duplicate Triple service ${key}`)
      serviceKeys.add(key)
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
        registration.services.add(entry)
      }
    }
    const publishers = new Map<string, object>()
    for (const publication of publications.values()) {
      // Aliases can share changes only if their complete export plans match.
      const key = JSON.stringify(
        [...publication.services].map(({ identity }) => serviceKey(identity)).sort(compareJavaStrings)
      )
      const publisher = publishers.get(key) ?? publication.publisher
      publishers.set(key, publisher)
      publication.publisher = publisher
    }
    const primary =
      this.addresses.get(this.defaultProtocol()) ??
      Object.keys(this.protocols)
        .map((id) => this.addresses.get(id))
        .find((address) => address)
    if (!primary) throw new Error('failed to start a Triple listener')
    if (
      [...this.addresses.values()].some(
        (address) => address.advertisedHost !== primary.advertisedHost
      )
    ) {
      throw new Error(
        'Triple listeners in one application instance must share an advertised host'
      )
    }
    const mode = this.options.application.metadataType ?? 'local'
    const endpoints = [...this.addresses.values()].map((address) => ({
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
    const { signal } = this.startupSignal
    let generation = 0
    const exportWave = async (entries: readonly Published[], background: boolean) => {
      if (signal.aborted || !entries.length) return
      generation++
      for (const entry of entries) this.exported.set(entry, descriptors.get(entry)!)
      for (const protocol of new Set(entries.map((entry) => entry.config.protocol)))
        this.refreshRoutes.get(protocol)?.()
      this.metadata = this.cacheMetadata([...this.exported.values()])
      await all([...publications.values()].map((publication) => {
        const services = [...this.exported].filter(([entry]) => publication.services.has(entry))
        if (!services.length) return Promise.resolve()
        const metadata = this.cacheMetadata(services.map(([, service]) => service))
        publication.desired = {
          metadata,
          names: [...new Set(services.map(([, service]) => service.name))],
          revision: { publisher: publication.publisher, generation }
        }
        if (publication.syncing || metadata.revision === publication.registeredRevision)
          return Promise.resolve()
        publication.syncing = true
        return this.runRegistry(publication.id, 'publish', async () => {
          const { registry } = publication
          await this.startRegistry(registry)
          if (center) await this.startRegistry(center)
          const metadataCenter = center ?? registry
          while (!signal.aborted) {
            const target = publication.desired
            if (!target || target.metadata.revision === publication.registeredRevision) break
            const { metadata, names, revision } = target
            if (mode === 'remote')
              await metadataCenter.putMetadata(this.app, metadata.revision, JSON.stringify(metadata))
            await all(names.map((name) => metadataCenter.addApplication(name, this.app)))
            if (signal.aborted) break
            const updated = {
              ...instance,
              metadata: { ...registryMetadata, [metadataRevisionKey]: metadata.revision }
            }
            if (publication.registration) {
              await publication.registration.update(updated, revision)
            } else {
              const registration = await registry.register(updated, revision)
              if (signal.aborted) await registration()
              else {
                publication.registration = registration
                this.registrations.push(registration)
              }
            }
            publication.registeredRevision = metadata.revision
          }
          publication.syncing = false
        }, background)
      }))
    }
    const exportStarted = performance.now()
    await exportWave(waves.get(0) ?? [], false)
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
    background = false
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
    if (!background && this.options.registry?.[id].check !== false) return attempt()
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
        }
        await delay(retryMs + Math.random() * 0.2 * retryMs, undefined, {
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
    const methodParameters: Record<string, string> = Object.create(null)
    for (const [method, config] of entry.methodConfigs) {
      for (const [key, value] of Object.entries(config.parameters ?? {}))
        methodParameters[`${method}.${key}`] = value
      if (config.loadbalance !== undefined)
        methodParameters[`${method}.loadbalance`] = config.loadbalance
      if (config.retries !== undefined)
        methodParameters[`${method}.retries`] = String(config.retries)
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
    return {
      ...entry.identity,
      protocol: 'tri',
      path: name,
      port: address.advertisedPort,
      params: {
        ...entry.config.parameters,
        ...methodParameters,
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
    const host = config.host ?? '0.0.0.0'
    const port =
      config.port ??
      this.properties.integer(
        [`dubbo.protocols.${protocol}`, 'dubbo.protocol'],
        'port'
      ) ??
      50051
    const makeAdapter = () => dubboNodeAdapter({
      readMaxBytes: 4 * 1024 * 1024,
      writeMaxBytes: 4 * 1024 * 1024,
      ...config.router,
      triple: true,
      routes: (router) => {
        for (const service of this.exported.keys())
          if (service.config.protocol === protocol) service.route(router)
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
      const admission = { active: true }
      const finished = () => {
        admission.active = false
      }
      response.once('finish', finished)
      response.once('close', finished)
      this.inbound.run(admission, () => adapter(request, response))
    }
    const tls = config.tls && createTripleSecureServer(
      { ...config.tls, allowHTTP1: config.httpJson !== false }, handler
    )
    const server = tls?.server ?? createHttp2Server({}, handler)
    const actualPort = await this.bind(server, host, port, tls?.closePending)
    if (tls) this.tlsRotations.set(protocol, tls.rotateIdentity)
    let httpJsonPort: number | undefined
    if (config.httpJson !== false) {
      httpJsonPort = actualPort
      if (!config.tls) {
        httpJsonPort = await this.bind(
          createHttpServer(handler),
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
      this.registrations.splice(0).map((unregister) => unregister())
    )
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
    this.routeRules?.close()
    this.discovery.close()
    this.connections.close()
    this.addresses.clear()
    this.tlsRotations.clear()
    this.refreshRoutes.clear()
    this.exported.clear()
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

function interfacePropertyPrefixes(
  kind: 'service' | 'reference',
  name: string,
  method?: string,
  wireMethod = method
): string[] {
  const prefix = `dubbo.${kind}.${name}`
  const legacy = `dubbo.${kind}s.${name}`
  if (method === undefined)
    return [
      prefix,
      legacy,
      kind === 'service' ? 'dubbo.provider' : 'dubbo.consumer'
    ]
  const names = wireMethod !== method ? [method, wireMethod] : [method]
  return [
    ...names.map((method) => `${prefix}.${method}`),
    ...names.map((method) => `${legacy}.methods.${method}`)
  ]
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

function guardExecution(
  spec: MethodImplSpec,
  service: ReturnType<typeof executionLimit>,
  method: ReturnType<typeof executionLimit>
): MethodImpl<typeof spec.method> {
  const limits = [service, method].filter((limit): limit is NonNullable<typeof limit> => limit !== undefined)
  function acquire() {
    if (!limits.length) return
    for (const limit of limits)
      if (limit.active >= limit.max)
        throw new DubboError('provider execution limit exhausted', Code.ResourceExhausted)
    for (const limit of limits) limit.active++
    return () => { for (const limit of limits) limit.active-- }
  }
  function unary<I, O>(impl: (input: I, ctx: HandlerContext) => O) {
    const managed = async (input: I, ctx: HandlerContext, feedback: boolean, release?: () => void) => {
      try {
        const result = await impl(input, ctx)
        if (feedback) reportAdaptiveFeedback(ctx)
        return result
      } finally {
        release?.()
      }
    }
    return (input: I, ctx: HandlerContext) => {
      const feedback = !!ctx.requestHeader.get(adaptiveLoadHeader)
      const release = acquire()
      return release || feedback ? managed(input, ctx, feedback, release) : impl(input, ctx)
    }
  }
  function stream<I, O>(impl: (input: I, ctx: HandlerContext) => AsyncIterable<O>) {
    const managed = async function* (input: I, ctx: HandlerContext, feedback: boolean) {
      const release = acquire()
      try {
        yield* impl(input, ctx)
        if (feedback) reportAdaptiveFeedback(ctx)
      } finally {
        release?.()
      }
    }
    return (input: I, ctx: HandlerContext) => {
      const feedback = !!ctx.requestHeader.get(adaptiveLoadHeader)
      return limits.length || feedback ? managed(input, ctx, feedback) : impl(input, ctx)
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
  const validTarget = triple
    ? path !== '.' && path !== '..' && /^[\w.$-]*$/.test(path)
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

function mergeHeaders(...sources: Array<HeadersInit | undefined>): Headers {
  const headers = new Headers()
  for (const source of sources)
    if (source !== undefined)
      new Headers(source).forEach((value, name) => headers.set(name, value))
  return headers
}

function consistentHashOptions(
  parameters: ReferenceConfig['parameters'],
  invocation: Invocation
): { key?: string; nodes: number } {
  const nodes = Number(parameters?.['hash.nodes'] ?? 160)
  if (!Number.isInteger(nodes) || nodes < 4 || nodes > 1024)
    throw new DubboError('hash.nodes must be an integer from 4 to 1024', Code.InvalidArgument)
  if (invocation.options?.hashKey !== undefined)
    return { key: invocation.options.hashKey, nodes }
  const indices = (parameters?.['hash.arguments'] ?? '0').split(',')
  if (indices.some((index) => !/^\d+$/.test(index.trim())))
    throw new DubboError('hash.arguments must contain argument indices', Code.InvalidArgument)
  const args = invocation.arguments
  if (!args) return { nodes }
  const values = indices.map((index) => args[Number(index)])
  if (values.some((value) => typeof value === 'object' && value !== null))
    return { nodes }
  return { key: values.map(String).join(''), nodes }
}

function fixedSubscription(initial: readonly ServiceEndpoint[]): ServiceSubscription {
  let endpoints = initial
  let closed = false
  return {
    current: () => endpoints,
    ready: async () => {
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
