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

import type { HeadersInit } from "@apachedubbo/dubbo";
import { Code, DubboError } from '@apachedubbo/dubbo'
import { Headers as LocalHeaders } from 'headers-polyfill'
import type { ApplicationProperties } from './config-center.js'
import { intersectContentTypes } from '@apachedubbo/dubbo/protocol'
import { captureOrigins } from './call-policy.js'
import type { TracedKey } from './call-policy.js'
import type { RpcFilter } from './rpc-filters.js'
import type { RpcObserver } from './rpc-observer.js'
import type {
  DubboOptions, ReferenceConfig, ReferenceMethodConfig, ServiceConfig, ServiceMethodConfig
} from './runtime-options.js'

type Layer<T> = T | undefined

function template<T extends object>(
  kind: 'provider' | 'consumer', all: Readonly<Record<string, T>> | undefined, id: string | undefined
): T | undefined {
  if (id === undefined) return
  if (!id || !all || !Object.prototype.hasOwnProperty.call(all, id) || !all[id])
    throw new DubboError(`unknown ${kind} configuration ${id}`, Code.InvalidArgument)
  return all[id]
}

// Only defined options override an earlier layer. In particular zero and false
// are intentional. Use a null prototype for user-supplied parameter names.
function merge<T extends { parameters?: Readonly<Record<string, string>>; rpcObservers?: readonly RpcObserver[]; filters?: readonly RpcFilter[] }>(
  layers: readonly Layer<T>[]
): T {
  const result = Object.create(null)
  const parameters = Object.create(null)
  for (const layer of layers) {
    if (!layer) continue
    for (const [key, value] of Object.entries(layer))
      if (value !== undefined && key !== 'methods' && key !== 'rpcObservers' && key !== 'filters') result[key] = value
    if (layer.rpcObservers?.length)
      (result.rpcObservers ??= []).push(...layer.rpcObservers)
    if (layer.filters?.length) (result.filters ??= []).push(...layer.filters)
    Object.assign(parameters, layer.parameters)
  }
  result.parameters = parameters
  return result
}

function resolveMethods<T extends object>(
  layers: readonly Layer<{ methods?: Readonly<Record<string, T>> }>[],
  combine: (matches: T[], scopes: number[]) => T
) {
  const cache = new Map<string, Map<string, T>>()
  return (local: string, wire: string): T => {
    let byWire = cache.get(local)
    if (!byWire) cache.set(local, byWire = new Map())
    const existing = byWire.get(wire)
    if (existing) return existing
    const matches: T[] = []
    const scopes: number[] = []
    for (const [index, layer] of layers.entries()) {
      const methods = layer?.methods
      if (!methods) continue
      if (Object.prototype.hasOwnProperty.call(methods, local) && methods[local]) {
        matches.push(methods[local])
        scopes.push(index)
      }
    }
    const resolved = combine(matches, scopes)
    byWire.set(wire, resolved)
    return resolved
  }
}

// Listener parameters become public on every service. Identity, TLS and
// credentials have dedicated options and cannot be set by this extension map.
export function validateProtocolParameters(parameters?: Readonly<Record<string, string>>) {
  if (!parameters) return
  for (const [name, value] of Object.entries(parameters)) {
    if (!name || typeof value !== 'string' ||
        /^(?:side|application|interface|group|version|methods|path|protocol|register|ssl-enabled|token|username|password)$/i.test(name))
      throw new DubboError('invalid or reserved protocol metadata parameter', Code.InvalidArgument)
  }
}

export function resolveServiceConfig(options: DubboOptions, service?: ServiceConfig, defaultProtocol = 'tri') {
  const provider = service?.provider ?? options.service?.provider
  const named = template('provider', options.provider, provider)
  const layers = [options.service, named, service]
  const id = service?.protocol ?? named?.protocol ?? options.service?.protocol ?? defaultProtocol
  const protocol = options.protocol?.[id]
  validateProtocolParameters(protocol?.parameters)
  const config = merge<ServiceConfig>([
    { parameters: options.application.parameters, rpcObservers: options.rpcObservers, filters: options.filters }, options.service, named,
    { parameters: protocol?.parameters, register: protocol?.register, manual: protocol?.manual }, service
  ])
  const router = protocol?.router
  const types = intersectContentTypes(router?.contentTypes, protocol?.contentTypes, ...layers.map(layer => layer?.contentTypes))
  if (types) config.contentTypes = types.filter(type =>
    type.startsWith('application/grpc-web') ? router?.grpcWeb !== false :
      type.startsWith('application/grpc') ? router?.grpc !== false : router?.triple !== false)
  if (config.contentTypes?.length === 0)
    throw new DubboError('no contentTypes enabled on this listener', Code.InvalidArgument)
  return {
    config,
    method: resolveMethods<ServiceMethodConfig>(layers, matches => {
      const method = merge<ServiceMethodConfig>([{ rpcObservers: config.rpcObservers, filters: config.filters }, ...matches])
      const accepted = intersectContentTypes(config.contentTypes, ...matches.map(m => m.contentTypes))
      if (accepted) method.contentTypes = accepted
      return method
    })
  }
}

function mergeHeaders(...sources: Layer<HeadersInit>[]): Headers {
  const headers = new LocalHeaders()
  for (const source of sources)
    if (source !== undefined)
      new LocalHeaders(source).forEach((value, name) => headers.set(name, value))
  return headers
}

function mergeConsumer<T extends ReferenceMethodConfig>(layers: Layer<T>[]): T {
  const config = merge(layers)
  config.excludedEndpoints = layers.flatMap(layer => layer?.excludedEndpoints ?? [])
  if (config.headers !== undefined) config.headers = mergeHeaders(...layers.map(layer => layer?.headers))
  return config
}

export function resolveReferenceConfig(options: DubboOptions, reference?: ReferenceConfig) {
  const consumer = reference?.consumer ?? options.reference?.consumer
  const layers = [options.reference, template('consumer', options.consumer, consumer), reference]
  const config = mergeConsumer<ReferenceConfig>([
    { parameters: options.application.parameters, rpcObservers: options.rpcObservers, filters: options.filters }, ...layers
  ])
  const origins = captureOrigins(layers)
  const methodOrigins = new WeakMap<ReferenceMethodConfig, ReturnType<typeof captureOrigins>>()
  for (const layer of layers)
    config.providedBy = layer?.providedBy ?? layer?.application ?? config.providedBy
  return {
    config,
    origin: (method: ReferenceMethodConfig, key: TracedKey) => methodOrigins.get(method)?.[key] ?? origins[key],
    method: resolveMethods<ReferenceMethodConfig>(layers, (matches, scopes) => {
      const resolved = mergeConsumer([{ rpcObservers: config.rpcObservers, filters: config.filters }, ...matches])
      methodOrigins.set(resolved, captureOrigins(matches, scopes))
      return resolved
    }),
    headers: (method: ReferenceMethodConfig, call?: HeadersInit) =>
      mergeHeaders(config.headers, method.headers, call)
  }
}

export function interfacePropertyPrefixes(
  kind: 'service' | 'reference',
  name: string,
  templateId?: string,
  method?: string,
  wireMethod = method
): string[] {
  const prefix = `dubbo.${kind}.${name}`
  const legacy = `dubbo.${kind}s.${name}`
  const defaults = kind === 'service' ? 'dubbo.provider' : 'dubbo.consumer'
  const named = templateId === undefined ? undefined : `${defaults}s.${templateId}`
  if (method === undefined)
    return named ? [prefix, legacy, named, defaults] : [prefix, legacy, defaults]
  const names = wireMethod !== method ? [method, wireMethod] : [method]
  return [
    ...names.map(method => `${prefix}.${method}`),
    ...names.map(method => `${legacy}.methods.${method}`),
    ...(named ? names.map(method => `${named}.methods.${method}`) : [])
  ]
}

/** Startup settings are evaluated once after the initial property documents have loaded. */
export function referenceStartup(
  options: DubboOptions,
  config: ReferenceConfig,
  properties: ApplicationProperties,
  prefixes: readonly string[]
) {
  const java = javaReferenceStartup(options)
  const init = config.init ?? properties.boolean(prefixes, 'init')
  const lazy = config.lazy ?? properties.boolean(prefixes, 'lazy')
  const check = !(java && init === false) &&
    (config.check ?? properties.boolean(prefixes, 'check') ?? java)
  const subscribe = check || (init ?? (java || lazy === false))
  const timeout = check
    ? config.checkTimeoutMs ?? options.module?.checkReferenceTimeoutMs ??
      properties.integer(['dubbo.module'], 'check-reference-timeout') ??
      (java ? 30_000 : config.timeoutMs ?? 5000)
    : undefined
  return { subscribe, check, probe: subscribe && (check || lazy !== true), timeout }
}

export function javaReferenceStartup(options: DubboOptions) {
  return options.compatibility?.javaReferenceStartup ?? options.compatibility?.javaDefaults ?? false
}

export function callDefaults(options: DubboOptions, unary: boolean) {
  return {
    timeoutMs: unary && (options.compatibility?.javaUnaryTimeout ?? options.compatibility?.javaDefaults) ? 3000 : 5000,
    retries: unary && (options.compatibility?.javaFailoverRetries ?? options.compatibility?.javaDefaults) ? 2 : 0
  }
}
