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

import type { MethodInfoUnary, PartialMessage, ServiceType } from '@bufbuild/protobuf'
import type { CallOptions, ClientMethod, HeadersInit } from '@apachedubbo/dubbo'
import type {
  GrpcContentType,
  IdlContentType,
  ProviderContentType,
  WrapperContentType
} from '@apachedubbo/dubbo/protocol'
import type { DubboError } from '@apachedubbo/dubbo'
import type { JavaInterface, JavaUnaryMethod, JavaInterfaceClientOptions } from '../java-interface-client.js'
import type { HessianDecodeLimits } from '../hessian-options.js'
import type { DubboOptions as RuntimeOptions, ProtocolConfig } from './runtime-options.js'
import type { RpcAuth } from './rpc-filters.js'
import type { Middleware } from './middleware.js'
import type { RpcObserver } from './rpc-observer.js'
import type { RegistryOptions } from './registry-options.js'
import type { LoadBalanceSelector } from './load-balance.js'
import type { ConnectionOptions, ClientTlsOptions } from './connections.js'
import type { ConfigCenterOptions } from './config-center.js'

export type JavaContract = JavaInterface<Record<string, JavaUnaryMethod<readonly unknown[], unknown>>>
export type Contract = ServiceType | JavaContract
export type JavaContentType = WrapperContentType | GrpcContentType | 'application/json'
type ParametersMap = Readonly<Record<string, string>>
type Diagnostics = Pick<RuntimeOptions, 'onPolicy' | 'onSelection'>
type Hooks = { middleware?: readonly Middleware[]; observers?: readonly RpcObserver[] }
type Routing = {
  zone?: string
  requireZone?: boolean
  tag?: string
  requireTag?: boolean
  sticky?: boolean
  preferReady?: boolean
  excludedEndpoints?: readonly string[]
}
export type Target<R extends string = string> =
  | {
      url: string | readonly string[]
      registries?: never
      strategy?: never
      refresh?: never
      providedBy?: never
    }
  | {
      url?: never
      registries?: readonly R[]
      strategy?: 'merge' | 'zoneAware'
      refresh?: boolean
      providedBy?: string | readonly string[]
    }

type Singleton = { strategy: 'available' | 'failfast' }
type MultiTarget =
  | { strategy: 'failover'; retries?: number; backoffMs?: number }
  | { strategy: 'forking'; parallelism?: number | 'all' }
  | { strategy: 'broadcast'; failPercent?: number }
type Merge<O> = {
  strategy: 'mergeable'
  merge: boolean | 'default' | 'list' | 'set' | 'map' | ((values: readonly O[]) => O)
  onError?: 'fail' | 'skip'
}
type Failback<O, Java extends boolean> = {
  strategy: 'failback'
  retries?: number
  delayMs?: number
} & (Java extends true ? { acknowledge: () => O } : { acknowledge?: () => O })
export type Cluster<O, Java extends boolean = false> = Singleton | MultiTarget | Merge<O> | Failback<O, Java>

type Algorithm = 'random' | 'roundRobin' | 'leastActive' | 'shortestResponse' | 'adaptive' | 'consistentHash'
export type LoadBalance<I> =
  | Algorithm
  | LoadBalanceSelector
  | {
      strategy: 'consistentHash'
      key?: (request: I) => string | undefined
      missingKey?: 'random' | 'reject'
    }
type Validate<I> = (request: I) => void | true
type HeaderPolicy = Hooks & {
  timeoutMs?: number
  headers?: HeadersInit
  waitForReady?: boolean
  parameters?: ParametersMap
  routing?: Routing
  diagnostics?: Diagnostics
}
type UnaryPolicy<I, O, Java extends boolean> = {
  idempotent?: boolean
  validate?: Validate<I>
  loadBalance?: LoadBalance<I>
  cluster?: Cluster<O, Java>
  fallback?: false | ((error: DubboError, request: I) => O)
  cache?: Java extends true
    ? never
    :
        | false
        | {
            ttlMs: number
            maxEntries?: number
            maxBytes?: number
            partition: (request: I) => string | undefined
          }
}
type StreamPolicy = {
  cluster?: Singleton
  loadBalance?: Exclude<Algorithm, 'consistentHash'> | LoadBalanceSelector
}
type MethodPolicy<M> = M extends MethodInfoUnary<infer I, infer O>
  ? UnaryPolicy<I, PartialMessage<O>, false> & { contentType?: IdlContentType }
  : M extends JavaUnaryMethod<infer I, infer O>
  ? UnaryPolicy<I, O, true> & { contentType?: JavaContentType }
  : StreamPolicy & { contentType?: GrpcContentType }

export type RpcOptions<M> = Omit<CallOptions, 'contentType'> &
  Hooks &
  Pick<HeaderPolicy, 'diagnostics'> & {
    contentType?: MethodPolicy<M>['contentType']
    routing?: Routing & { endpoint?: string; hashKey?: string }
    policy?: Pick<MethodPolicy<M>, 'cluster' | 'loadBalance'> & {
      waitForReady?: boolean
      parameters?: ParametersMap
      idempotent?: false
    }
  }

export type ReferenceClient<S extends Contract> = {
  [K in keyof S['methods']]: S['methods'][K] extends JavaUnaryMethod<infer Args, infer O>
    ? (...args: [...Args, RpcOptions<S['methods'][K]>?]) => Promise<O>
    : ClientMethod<S['methods'][K], RpcOptions<S['methods'][K]>>
}

type Identity = { interfaceName?: string; path?: string; version?: string; auth?: RpcAuth }
type SharedClient<R extends string = string> = HeaderPolicy &
  Identity & {
    group?: string | readonly string[]
    target?: Target<R>
    startup?: { mode: 'lazy' | 'subscribe' | 'warm' | 'check'; timeoutMs?: number }
    connection?: { tls?: ClientTlsOptions; poolSize?: number; isolated?: boolean }
    failback?: { maxPending?: number }
    concurrency?: { limit?: number; maxPending?: number; scope?: 'reference' | 'endpoint' }
    idempotent?: boolean
    loadBalance?: Algorithm | LoadBalanceSelector
    cluster?: Singleton | MultiTarget
  }
type ClientTransport = { httpVersion?: '1.1' | '2'; readMaxBytes?: number; writeMaxBytes?: number }
type JavaTransport = ClientTransport & {
  hessian?: HessianDecodeLimits
  nodeOptions?: Extract<JavaInterfaceClientOptions, { encoding: 'http-json' }>['nodeOptions']
}
export type ReferenceOptions<S extends Contract, R extends string = string> = SharedClient<R> & {
  template?: string
  contentType?: S extends ServiceType ? IdlContentType : JavaContentType
  transport?: S extends ServiceType ? ClientTransport : JavaTransport
  methods?: {
    [K in keyof S['methods']]?: HeaderPolicy &
      MethodPolicy<S['methods'][K]> & {
        concurrency?: { limit?: number }
      }
  }
}

export type Registration = 'auto' | 'manual' | 'private'
type ServerPolicy = Hooks & {
  accept?: readonly ProviderContentType[]
  timeoutMs?: number
  maxTimeoutMs?: number
  deprecated?: boolean
  weight?: number
  parameters?: ParametersMap
  advertise?: { retries?: number; loadBalance?: Algorithm }
  concurrency?: { limit?: number }
}
type SharedServer<R extends string = string> = ServerPolicy &
  Identity & {
    group?: string
    java?: { usePackageAsPath?: boolean; discoveryAlias?: boolean }
    listener?: string
    registries?: readonly R[]
    enabled?: boolean
    registration?: Registration
    delayMs?: number
    warmupMs?: number
    tag?: string
    token?: string | boolean
    refreshExport?: boolean
    concurrency?: { scope?: 'service' | 'method' }
  }
export type ServiceOptions<S extends ServiceType, R extends string = string> = SharedServer<R> & {
  template?: string
  partial?: boolean
  methods?: {
    [K in keyof S['methods']]?: ServerPolicy & {
      validate?: S['methods'][K] extends MethodInfoUnary<infer I, infer _O> ? Validate<I> : never
    }
  }
}
export type ReexportOptions<S extends ServiceType> = Omit<
  ServiceOptions<S>,
  | 'partial'
  | 'template'
  | 'enabled'
  | 'listener'
  | 'registration'
  | 'registries'
  | 'interfaceName'
  | 'delayMs'
  | 'refreshExport'
>

export type ListenerOptions = Pick<
  ProtocolConfig,
  'host' | 'port' | 'parameters' | 'contextPath' | 'tls' | 'router'
> & {
  accept?: readonly ProviderContentType[]
  registration?: Registration
  advertise?: { host?: string; port?: number; tls?: boolean }
  maxConnections?: number
  limits?: ProtocolConfig['triple']
  http1?: ProtocolConfig['httpJson']
}
type Health = Pick<ConnectionOptions, 'failureThreshold' | 'recoveryInitialDelayMs' | 'recoveryMaxDelayMs'>
type RuleKeys = 'routes' | 'affinity' | 'configurators' | 'providerConfigurators'
type ClientDefaults = SharedClient & {
  contentType?: IdlContentType | JavaContentType
  transport?: ClientTransport
}
type Registries =
  | { registry?: RegistryOptions; registries?: never }
  | { registry?: never; registries: Readonly<Record<string, RegistryOptions>> }
export type DubboOptions = Registries &
  Hooks &
  Pick<RuntimeOptions, 'codecs' | 'authenticators' | 'discovery'> & {
    name: string
    metadata?: { type?: 'local' | 'remote' }
    parameters?: ParametersMap
    startup?: { checkTimeoutMs?: number; exportBeforeCheck?: boolean }
    shutdown?: { timeoutMs?: number }
    javaDefaults?:
      | boolean
      | {
          referenceStartup?: boolean
          unaryTimeout?: boolean
          failoverRetries?: boolean
          concurrencyScopes?: boolean
        }
    listeners?: Readonly<Record<string, ListenerOptions>>
    defaults?: { client?: ClientDefaults; server?: SharedServer }
    templates?: {
      client?: Readonly<Record<string, ClientDefaults>>
      server?: Readonly<Record<string, SharedServer>>
    }
    connection?: Omit<ConnectionOptions, keyof Health> & { health?: Health }
    configCenter?: Omit<ConfigCenterOptions, RuleKeys> & { rules?: Pick<ConfigCenterOptions, RuleKeys> }
    metadataReport?: {
      registry?: string
      check?: boolean
      retries?: number
      backoffMs?: number
      intervalMs?: number
    }
    diagnostics?: Diagnostics & Pick<RuntimeOptions, 'onEvent' | 'onError'>
  }
