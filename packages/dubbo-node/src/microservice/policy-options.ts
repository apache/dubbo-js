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

import { MethodKind, type ServiceType } from '@bufbuild/protobuf'
import { isCustomType, isWrapperType, normalizeContentType } from '@apachedubbo/dubbo/protocol'
import type { TripleCodec } from '@apachedubbo/dubbo/protocol'
import type { Contract, LoadBalance, Cluster, Target, Registration } from './api-types.js'
import type { DubboCallOptions, ReferenceConfig, ServiceConfig } from './runtime-options.js'
import { callback, dictionary, fields, flag, integer, invalid, map, oneOf } from './validation.js'
import { toFilter, type Middleware } from './middleware.js'
import type { RpcObserver } from './rpc-observer.js'
import type { LoadBalance as Algorithm } from './load-balance.js'
import type { UnaryCacheOptions } from './unary-policy.js'

type Hooks = { middleware?: readonly Middleware[]; observers?: readonly RpcObserver[] }
export function hooks(value: Hooks, path: string) {
  for (const key of ['middleware', 'observers'] as const) {
    const list = value[key]
    if (list !== undefined && (!Array.isArray(list) || list.some((fn) => typeof fn !== 'function')))
      invalid(path + '.' + key, 'expected an array of functions')
  }
  return { filters: value.middleware?.map(toFilter), rpcObservers: value.observers }
}

export function registration(value: Registration | undefined, path: string) {
  oneOf(value, path + '.registration', 'auto private manual')
  return value === undefined ? {} : { register: value !== 'private', manual: value === 'manual' }
}

export function targetOptions(target: Target | undefined, path: string): ReferenceConfig {
  if (target === undefined) return {}
  if (!target) invalid(path, 'expected a target')
  if (target.url !== undefined) {
    fields(target, path, 'url')
    const list = typeof target.url === 'string' ? [target.url] : target.url
    if (
      !Array.isArray(list) ||
      !list.length ||
      list.some((x) => typeof x !== 'string' || x.includes(';') || !/^(tri|https?):\/\//.test(x))
    )
      invalid(path + '.url', 'expected one or more HTTP(S) or tri URLs')
    for (const item of list) {
      let url: URL
      try {
        url = new URL(item)
      } catch {
        invalid(path + '.url', 'invalid direct URL')
      }
      if (!url.hostname || url.username || url.password)
        invalid(path + '.url', 'expected a host without credentials')
    }
    return { url: list, subscribe: false }
  }
  fields(target, path, 'providedBy registries strategy refresh')
  flag(target.refresh, path + '.refresh')
  if (target.providedBy !== undefined) {
    const names = typeof target.providedBy === 'string' ? [target.providedBy] : target.providedBy
    if (
      !Array.isArray(names) ||
      !names.length ||
      names.some((name) => typeof name !== 'string' || !name.trim())
    )
      invalid(path + '.providedBy', 'expected application names')
  }
  oneOf(target.strategy, path + '.strategy', 'merge zoneAware')
  return {
    registryIds: target.registries,
    providedBy: target.providedBy,
    refreshSubscription: target.refresh,
    registryStrategy: target.strategy === 'zoneAware' ? 'zone-aware' : target.strategy
  }
}

function clusterOptions(
  cluster: Cluster<unknown> | undefined,
  path: string,
  java: boolean
): DubboCallOptions {
  if (cluster === undefined) return {}
  const strategy = cluster?.strategy
  const result: DubboCallOptions = { cluster: strategy }
  switch (strategy) {
    case 'available':
    case 'failfast':
      fields(cluster, path, 'strategy')
      break
    case 'failover':
      fields(cluster, path, 'strategy retries backoffMs')
      integer(cluster.backoffMs, path + '.backoffMs')
      integer(cluster.retries, path + '.retries')
      result.retries = cluster.retries
      result.retryBackoffMs = cluster.backoffMs
      break
    case 'forking':
      fields(cluster, path, 'strategy parallelism')
      if (cluster.parallelism !== 'all') integer(cluster.parallelism, path + '.parallelism', 1)
      result.forks = cluster.parallelism === 'all' ? 0 : cluster.parallelism
      break
    case 'broadcast':
      fields(cluster, path, 'strategy failPercent')
      integer(cluster.failPercent, path + '.failPercent', 0, 100)
      result.broadcastFailPercent = cluster.failPercent
      break
    case 'mergeable':
      fields(cluster, path, 'strategy merge onError')
      oneOf(cluster.onError, path + '.onError', 'fail skip')
      if (cluster.merge === undefined) invalid(path + '.merge', 'required for mergeable')
      if (typeof cluster.merge !== 'function' && typeof cluster.merge !== 'boolean')
        oneOf(cluster.merge, path + '.merge', 'default list set map')
      result.merger = cluster.merge
      result.mergeErrors = cluster.onError
      break
    case 'failback':
      fields(cluster, path, 'strategy retries delayMs acknowledge')
      integer(cluster.retries, path + '.retries')
      integer(cluster.delayMs, path + '.delayMs')
      if ((java || cluster.acknowledge !== undefined) && typeof cluster.acknowledge !== 'function')
        invalid(path + '.acknowledge', 'expected a synchronous acknowledgement')
      result.retries = cluster.retries
      result.failbackDelayMs = cluster.delayMs
      result.failbackResult = cluster.acknowledge
      break
    default:
      invalid(path + '.strategy', 'unknown cluster strategy')
  }
  return result
}

function algorithm(name: string | undefined, path: string) {
  oneOf(name, path, 'random roundRobin leastActive shortestResponse adaptive consistentHash')
  return name?.toLowerCase() as Algorithm | undefined
}

interface Method {
  java: boolean
  unary: boolean
  overload?: boolean
}
export function methodInfo(service: Contract, key: string, path: string): Method {
  if (!Object.prototype.hasOwnProperty.call(service.methods, key)) invalid(path, 'unknown local method')
  if ('typeName' in service) return { java: false, unary: service.methods[key].kind === MethodKind.Unary }
  const wire = service.methods[key].method
  return {
    java: true,
    unary: true,
    overload: Object.values(service.methods).some(
      (m) => m.method === wire && m.parameterTypes.join() !== service.methods[key].parameterTypes.join()
    )
  }
}

export function format(
  value: string | undefined,
  path: string,
  codecs: readonly TripleCodec[] | undefined,
  method?: Method
) {
  if (value === undefined) return
  if (typeof value !== 'string') invalid(path, 'expected a media type')
  if (isWrapperType(value)) {
    if (method && !method.java) invalid(path, 'Wrapper requires a Java interface')
    return
  }
  const type = normalizeContentType(value)
  if (!type || type.startsWith('application/grpc-web')) invalid(path, 'invalid reference media type')
  if (isCustomType(type) && !codecs?.some((codec) => codec.contentType === type))
    invalid(path, 'codec is not registered')
  if (!method) return
  if (!method.unary && !type.startsWith('application/grpc')) invalid(path, 'requires a unary RPC')
  if (method.java && (isCustomType(type) || type === 'application/proto'))
    invalid(path, 'unsupported Java media type')
  if (method.overload && type.endsWith('json')) invalid(path, 'JSON cannot disambiguate Java overloads')
}

interface Routing {
  tag?: string
  requireTag?: boolean
  zone?: string
  requireZone?: boolean
  sticky?: boolean
  preferReady?: boolean
  excludedEndpoints?: readonly string[]
  hashKey?: string
  endpoint?: string
}
interface Policy extends Hooks {
  diagnostics?: Pick<ReferenceConfig, 'onSelection' | 'onPolicy'>
  routing?: Routing
  loadBalance?: LoadBalance<unknown>
  cluster?: Cluster<unknown>
  validate?: (input: unknown) => void
  cache?:
    | false
    | (Omit<UnaryCacheOptions, 'partition'> & { partition: (input: unknown) => string | undefined })
  fallback?: false | ((error: Error, input: unknown) => unknown)
  concurrency?: { limit?: number; scope?: 'reference' | 'endpoint'; maxPending?: number }
  idempotent?: boolean
  contentType?: ReferenceConfig['contentType']
  timeoutMs?: number
}

const base = 'middleware observers timeoutMs headers contentType routing diagnostics'
const shared = ' waitForReady parameters loadBalance cluster idempotent'
const referenceKeys =
  base +
  shared +
  ' concurrency group version interfaceName path auth target connection startup failback transport'

function policy(value: Policy, path: string, method?: Method, call = false) {
  const { routing, diagnostics, loadBalance, cluster, ...rest } = value
  const policyPath = call ? path + '.policy' : path
  fields(
    routing,
    path + '.routing',
    'zone requireZone tag requireTag sticky preferReady excludedEndpoints' + (call ? ' endpoint hashKey' : '')
  )
  fields(diagnostics, path + '.diagnostics', 'onPolicy onSelection')
  flag(rest.idempotent, policyPath + '.idempotent')
  callback(diagnostics?.onPolicy, path + '.diagnostics.onPolicy')
  callback(diagnostics?.onSelection, path + '.diagnostics.onSelection')
  for (const key of ['requireZone', 'requireTag', 'preferReady', 'sticky'] as const)
    flag(routing?.[key], path + '.routing.' + key)
  integer(rest.timeoutMs, path + '.timeoutMs', 1)
  if (method && !method.unary) {
    if (cluster) oneOf(cluster.strategy, policyPath + '.cluster.strategy', 'available failfast')
    if (loadBalance === 'consistentHash' || typeof loadBalance === 'object')
      invalid(policyPath + '.loadBalance', 'hashing requires a unary RPC')
  }
  const request = (args: readonly unknown[]) => (method?.java ? args : args[0])
  const options: DubboCallOptions = {
    ...hooks(value, path),
    ...clusterOptions(cluster, policyPath + '.cluster', !!method?.java),
    ...diagnostics,
    registryZone: routing?.zone,
    registryZoneForce: routing?.requireZone,
    tag: routing?.tag,
    forceTag: routing?.requireTag,
    sticky: routing?.sticky,
    preferReady: routing?.preferReady,
    excludedEndpoints: routing?.excludedEndpoints
  }
  if (call) {
    if (value.idempotent !== undefined && value.idempotent !== false)
      invalid(path + '.policy.idempotent', 'cannot grant replay permission at call time')
    options.hashKey = routing?.hashKey
    options.endpoint = routing?.endpoint
  }
  if (typeof loadBalance === 'object') {
    fields(loadBalance, policyPath + '.loadBalance', 'strategy key missingKey')
    if (loadBalance.strategy !== 'consistentHash')
      invalid(policyPath + '.loadBalance.strategy', 'expected consistentHash')
    oneOf(loadBalance.missingKey, policyPath + '.loadBalance.missingKey', 'random reject')
    options.loadbalance = 'consistenthash'
    options.missingHashKey = loadBalance.missingKey
    callback(loadBalance.key, policyPath + '.loadBalance.key')
    const key = loadBalance.key
    if (key) options.hashKeySelector = (args) => key(request(args))
  } else
    options.loadbalance =
      typeof loadBalance === 'function' ? loadBalance : algorithm(loadBalance, policyPath + '.loadBalance')
  return options
}

export type CallAdapter = (key: string, input?: object) => DubboCallOptions | undefined
export function bindCallOptions(service: Contract, codecs?: readonly TripleCodec[]): CallAdapter {
  const methods = new Map(
    Object.keys(service.methods).map((key) => [key, methodInfo(service, key, 'methods.' + key)])
  )
  return (key, input) => callOptions(input, methods.get(key)!, codecs)
}

function callOptions(input: object | undefined, method: Method, codecs?: readonly TripleCodec[]) {
  if (input === undefined) return
  const value = input as Omit<DubboCallOptions, 'cluster'> & {
    policy?: Pick<Policy, 'cluster' | 'loadBalance' | 'idempotent'> &
      Pick<DubboCallOptions, 'waitForReady' | 'parameters'>
  }
  fields(value, 'call', base + ' policy signal onHeader onTrailer')
  fields(value.policy, 'call.policy', shared)
  format(value.contentType, 'call.contentType', codecs, method)
  const { policy: overrides, ...top } = value
  const { signal, headers, onHeader, onTrailer, timeoutMs, contentType } = top
  const { idempotent, waitForReady, parameters } = overrides ?? {}
  flag(waitForReady, 'call.policy.waitForReady')
  callback(onHeader, 'call.onHeader')
  callback(onTrailer, 'call.onTrailer')
  return {
    signal,
    headers,
    onHeader,
    onTrailer,
    timeoutMs,
    contentType,
    idempotent,
    waitForReady,
    parameters,
    ...policy({ ...top, ...overrides }, 'call', method, true)
  } as DubboCallOptions
}

type ClientInput = Policy &
  Pick<
    ReferenceConfig,
    'version' | 'interfaceName' | 'path' | 'auth' | 'headers' | 'waitForReady' | 'parameters'
  > & {
    group?: string | readonly string[]
    template?: string
    target?: Target
    startup?: { mode: string; timeoutMs?: number }
    connection?: { poolSize?: number; isolated?: boolean; tls?: ReferenceConfig['tls'] }
    transport?: {
      httpVersion?: '2' | '1.1'
      readMaxBytes?: number
      writeMaxBytes?: number
      hessian?: unknown
      nodeOptions?: unknown
    }
    failback?: { maxPending?: number }
    methods?: Record<string, ClientInput>
  }
function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T
}

export function referenceOptions(
  input: object,
  path: string,
  codecs?: readonly TripleCodec[],
  service?: Contract
): ReferenceConfig {
  fields(input, path, referenceKeys + (service ? ' template methods' : ''))
  const value = input as ClientInput
  const {
    template,
    concurrency,
    startup,
    connection,
    transport,
    target,
    failback,
    methods,
    interfaceName,
    group,
    version,
    auth,
    path: route
  } = value
  dictionary(methods, path + '.methods')
  if (
    group !== undefined &&
    typeof group !== 'string' &&
    (!Array.isArray(group) || !group.length || group.some((g) => typeof g !== 'string' || !g))
  )
    invalid(path + '.group', 'expected a group or group list')
  flag(connection?.isolated, path + '.connection.isolated')
  fields(startup, path + '.startup', 'mode timeoutMs')
  fields(connection, path + '.connection', 'poolSize isolated tls')
  fields(concurrency, path + '.concurrency', 'scope limit maxPending')
  fields(
    transport,
    path + '.transport',
    'httpVersion readMaxBytes writeMaxBytes' +
      (service && !('typeName' in service) ? ' hessian nodeOptions' : '')
  )
  fields(failback, path + '.failback', 'maxPending')
  oneOf(startup?.mode, path + '.startup.mode', 'lazy subscribe warm check')
  if (startup && !startup.mode) invalid(path + '.startup.mode', 'required')
  integer(startup?.timeoutMs, path + '.startup.timeoutMs', 1)
  integer(failback?.maxPending, path + '.failback.maxPending', 1)
  integer(connection?.poolSize, path + '.connection.poolSize')
  if (connection?.poolSize && connection.isolated === false)
    invalid(path + '.connection.isolated', 'poolSize creates a private pool')
  oneOf(concurrency?.scope, path + '.concurrency.scope', 'reference endpoint')
  integer(concurrency?.maxPending, path + '.concurrency.maxPending')
  oneOf(transport?.httpVersion, path + '.transport.httpVersion', '1.1 2')
  integer(transport?.readMaxBytes, path + '.transport.readMaxBytes', 1)
  integer(transport?.writeMaxBytes, path + '.transport.writeMaxBytes', 1)
  const mode = startup?.mode
  const normalize = (v: ClientInput, field: string, method?: Method) => {
    const {
      timeoutMs,
      contentType,
      parameters,
      idempotent,
      waitForReady,
      headers,
      validate,
      cache,
      fallback
    } = v
    if (method) {
      fields(
        v,
        field,
        base +
          shared +
          ' concurrency' +
          (method.unary ? ' validate fallback' + (method.java ? '' : ' cache') : '')
      )
      fields(v.concurrency, field + '.concurrency', 'limit')
      if (!method.unary && idempotent !== undefined) invalid(field + '.idempotent', 'requires a unary RPC')
    }
    format(contentType, field + '.contentType', codecs, method)
    integer(v.concurrency?.limit, field + '.concurrency.limit')
    callback(validate, field + '.validate')
    if (fallback !== false) callback(fallback, field + '.fallback')
    flag(waitForReady, field + '.waitForReady')
    if (cache !== undefined && cache !== false) {
      fields(cache, field + '.cache', 'ttlMs maxEntries maxBytes partition')
      if (typeof cache.partition !== 'function') invalid(field + '.cache.partition', 'expected a function')
      if (cache.ttlMs === undefined) invalid(field + '.cache.ttlMs', 'required')
      for (const key of ['ttlMs', 'maxEntries', 'maxBytes'] as const)
        integer(cache[key], field + '.cache.' + key, 1)
    }
    const request = (args: readonly unknown[]) => (method?.java ? args : args[0])
    return compact<ReferenceConfig>({
      ...policy(v, field, method),
      timeoutMs,
      contentType,
      headers,
      waitForReady,
      parameters,
      idempotent,
      actives: v.concurrency?.limit,
      validate: validate && ((args) => validate(request(args))),
      cache: cache && { ...cache, partition: (args) => cache.partition(request(args)) },
      fallback: fallback && ((error, args) => fallback(error, request(args)))
    })
  }
  return compact({
    ...normalize(value, path),
    interfaceName,
    group: typeof group === 'string' ? group : group?.join(','),
    version,
    auth,
    path: route,
    ...targetOptions(target, path + '.target'),
    consumer: template,
    ...(mode && {
      check: mode === 'check',
      init: mode !== 'lazy',
      lazy: mode === 'lazy' || mode === 'subscribe'
    }),
    checkTimeoutMs: startup?.timeoutMs,
    activesScope: concurrency?.scope,
    maxPendingCalls: concurrency?.maxPending,
    connections: connection?.poolSize,
    isolateConnections: connection?.isolated,
    tls: connection?.tls,
    failbackTasks: failback?.maxPending,
    httpVersion: transport?.httpVersion,
    httpOptions: transport?.nodeOptions,
    readMaxBytes: transport?.readMaxBytes,
    writeMaxBytes: transport?.writeMaxBytes,
    hessian: transport?.hessian,
    methods: map(methods, (entry, key) => {
      const field = path + '.methods.' + key
      return normalize(entry, field, methodInfo(service!, key, field))
    })
  })
}

type ServerInput = Hooks &
  Pick<
    ServiceConfig,
    | 'timeoutMs'
    | 'maxTimeoutMs'
    | 'parameters'
    | 'weight'
    | 'version'
    | 'deprecated'
    | 'interfaceName'
    | 'path'
    | 'auth'
    | 'token'
    | 'tag'
    | 'delayMs'
    | 'warmupMs'
    | 'refreshExport'
    | 'group'
  > & {
    template?: string
    listener?: string
    java?: { usePackageAsPath?: boolean; discoveryAlias?: boolean }
    registries?: readonly string[]
    enabled?: boolean
    registration?: Registration
    accept?: ServiceConfig['contentTypes']
    advertise?: { retries?: number; loadBalance?: string }
    concurrency?: { limit?: number; scope?: 'service' | 'method' }
    methods?: Record<string, ServerInput>
    validate?: (request: unknown) => void
  }
const provider =
  'middleware observers accept timeoutMs maxTimeoutMs deprecated weight parameters advertise concurrency'
const patchKeys = provider + ' group version java path auth tag warmupMs token'

export function serviceOptions(
  input: object,
  path: string,
  service?: ServiceType,
  patch = false
): ServiceConfig {
  const value = input as ServerInput
  fields(
    value,
    path,
    patchKeys +
      (service ? ' methods' : '') +
      (patch
        ? ''
        : ' listener registries enabled registration delayMs refreshExport interfaceName' +
          (service ? ' template partial' : ''))
  )
  const {
    template,
    listener,
    java,
    registries,
    enabled,
    methods,
    group,
    version,
    interfaceName,
    path: route,
    auth,
    tag,
    delayMs,
    warmupMs,
    token,
    refreshExport
  } = value
  dictionary(methods, path + '.methods')
  flag(enabled, path + '.enabled')
  flag(refreshExport, path + '.refreshExport')
  integer(warmupMs, path + '.warmupMs')
  fields(java, path + '.java', 'usePackageAsPath discoveryAlias')
  oneOf(value.concurrency?.scope, path + '.concurrency.scope', 'method service')
  integer(delayMs, path + '.delayMs')
  const normalize = (v: ServerInput, field: string, method?: Method) => {
    if (method) fields(v, field, provider + (method.unary ? ' validate' : ''))
    const {
      accept,
      timeoutMs,
      maxTimeoutMs,
      parameters,
      weight,
      deprecated,
      advertise,
      concurrency,
      validate
    } = v
    fields(advertise, field + '.advertise', 'retries loadBalance')
    fields(concurrency, field + '.concurrency', method ? 'limit' : 'scope limit')
    callback(validate, field + '.validate')
    integer(weight, field + '.weight')
    integer(timeoutMs, field + '.timeoutMs', 1)
    integer(maxTimeoutMs, field + '.maxTimeoutMs', 1)
    integer(concurrency?.limit, field + '.concurrency.limit')
    integer(advertise?.retries, field + '.advertise.retries')
    return compact<ServiceConfig>({
      ...hooks(v, field),
      contentTypes: accept,
      timeoutMs,
      maxTimeoutMs,
      parameters,
      weight,
      deprecated,
      executes: concurrency?.limit,
      executesScope: concurrency?.scope,
      retries: advertise?.retries,
      loadbalance: algorithm(advertise?.loadBalance, field + '.advertise.loadBalance'),
      validate: validate && ((args) => validate(args[0]))
    })
  }
  return compact({
    ...normalize(value, path),
    group,
    version,
    interfaceName,
    path: route,
    auth,
    tag,
    delayMs,
    warmupMs,
    token,
    refreshExport,
    ...registration(value.registration, path),
    provider: template,
    protocol: listener,
    registryIds: registries,
    export: enabled,
    useJavaPackageAsPath: java?.usePackageAsPath,
    javaDiscoveryAlias: java?.discoveryAlias,
    methods: map(methods, (entry, key) => {
      const field = path + '.methods.' + key
      return normalize(entry, field, methodInfo(service!, key, field))
    })
  })
}
