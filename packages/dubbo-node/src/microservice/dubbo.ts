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

import type { ServiceType } from '@bufbuild/protobuf'
import type { ServiceImpl } from '@apachedubbo/dubbo'
import { ApplicationRuntime } from './application.js'
import type { DubboOptions as RuntimeOptions, JavaReferenceConfig } from './runtime-options.js'
import { resolveReferenceConfig } from './configuration.js'
import { applicationOptions, listener, names } from './options.js'
import {
  bindCallOptions,
  format,
  methodInfo,
  referenceOptions,
  serviceOptions,
  targetOptions
} from './policy-options.js'
import { checked, DubboStateError, invalid } from './validation.js'
import type {
  Contract,
  DubboOptions,
  ListenerOptions,
  ReferenceClient,
  ReferenceOptions,
  ReexportOptions,
  ServiceOptions,
  Target
} from './api-types.js'
import type { ServiceEndpoint, ServiceIdentity } from './metadata.js'
import type { ServiceSubscription as Directory } from './discovery.js'
import type { DubboServiceStatus } from './observability.js'
import { resolveAuth } from './rpc-filters.js'

type Bound<S> = [S][S extends unknown ? 0 : never]
type Wait = { timeoutMs?: number; signal?: AbortSignal }
type Drain = { timeoutMs?: number }
export interface ServiceHandle<S extends ServiceType = ServiceType> {
  status(): DubboServiceStatus | undefined
  register(): Promise<void>
  unregister(): Promise<void>
  drain(options?: Drain): Promise<void>
  unexport(options?: Drain): Promise<void>
  restore(): Promise<void>
  reexport(patch: ReexportOptions<S>, options?: Drain): Promise<void>
}
export interface ReferenceHandle<S extends Contract> {
  readonly client: ReferenceClient<S>
  ready(options?: Wait): Promise<void>
  endpoints(): readonly ServiceEndpoint[]
  watch: Directory['watch']
  close(): Promise<void>
}
export interface ServiceSubscription extends Pick<Directory, 'current' | 'watch'> {
  ready(options?: Wait): Promise<readonly ServiceEndpoint[]>
  close(): Promise<void>
}

class Application<R extends string = string> {
  private readonly runtime: ApplicationRuntime
  private readonly services = new Map<() => ServiceIdentity, { listener: string; handle: ServiceHandle }>()
  private listening = false

  constructor(private readonly options: RuntimeOptions, private readonly named: boolean) {
    this.runtime = new ApplicationRuntime(options)
  }

  private assertOpen(path: string) {
    const state = this.runtime.status().state
    if (state === 'closed' || state === 'closing') throw new DubboStateError(path, 'application closed')
    return state
  }

  publish<S extends ServiceType>(
    service: S,
    impl: ServiceImpl<Bound<S>>,
    options?: ServiceOptions<Bound<S>, R>
  ): ServiceHandle<S>
  publish<S extends ServiceType>(
    service: S,
    impl: Partial<ServiceImpl<Bound<S>>>,
    options: ServiceOptions<Bound<S>, R> & { partial: true }
  ): ServiceHandle<S>
  publish<S extends ServiceType>(
    service: S,
    impl: Partial<ServiceImpl<S>>,
    options: ServiceOptions<S, R> = {}
  ): ServiceHandle<S> {
    if (this.assertOpen('publish') !== 'new')
      throw new DubboStateError('publish', 'declare services before start')
    if (!('typeName' in service)) invalid('publish', 'only IDL services can be published')
    const config = serviceOptions(options, 'service', service)
    if (!impl || typeof impl !== 'object') invalid('implementation', 'expected a service implementation')
    if (options.partial !== undefined && typeof options.partial !== 'boolean')
      invalid('service.partial', 'expected a boolean')
    if (options.partial && !Object.keys(service.methods).some((key) => typeof impl[key] === 'function'))
      invalid('implementation', 'expected at least one method')
    for (const key of Object.keys(service.methods))
      if (!options.partial && typeof impl[key] !== 'function')
        invalid('implementation.' + key, 'missing implementation')
    if (config.provider !== undefined) names(this.options.provider, [config.provider], 'service.template')
    if (config.protocol !== undefined) names(this.options.protocol, [config.protocol], 'service.listener')
    names(this.options.registry, config.registryIds, 'service.registries')
    checked('service.auth', () => resolveAuth(config.auth, this.options.authenticators, 'authenticate'))
    const serviceRef = checked('service', () => this.runtime.publish(service, impl, config))
    const current = () => {
      const handle = serviceRef.current()
      if (!handle) throw new DubboStateError('service', 'service is not running')
      return handle
    }
    const handle: ServiceHandle<S> = {
      status: () =>
        this.runtime.status().services.find((status) => {
          const id = serviceRef.identity()
          return (
            status.service === id.name &&
            status.group === id.group &&
            status.version === id.version &&
            status.protocol === serviceRef.protocol
          )
        }),
      register: async () => current().register(),
      unregister: async () => current().unregister(),
      drain: async (options) => current().drain(options?.timeoutMs),
      unexport: async (options) => current().unexport(options?.timeoutMs),
      restore: async () => current().restore(),
      reexport: async (patch, options) =>
        current().reexport(serviceOptions(patch, 'reexport', service, true), options?.timeoutMs)
    }
    this.services.set(serviceRef.identity, { listener: serviceRef.protocol, handle })
    return handle
  }

  getService(identity: ServiceIdentity & { listener?: string }) {
    const matches = [...this.services].filter(([read, binding]) => {
      const entry = read()
      return (
        entry.name === identity.name &&
        entry.version === identity.version &&
        entry.group === identity.group &&
        (identity.listener === undefined || binding.listener === identity.listener)
      )
    })
    if (matches.length > 1) invalid('identity.listener', 'specify a listener')
    return matches[0]?.[1].handle
  }

  reference<S extends Contract>(service: S, options?: ReferenceOptions<Bound<S>, R>): ReferenceClient<S> {
    return this.createReference(service, options).client
  }

  createReference<S extends Contract>(
    service: S,
    options: ReferenceOptions<Bound<S>, R> = {}
  ): ReferenceHandle<S> {
    this.assertOpen('reference')
    const local = referenceOptions(options, 'reference', this.options.codecs, service)
    if (local.consumer !== undefined) names(this.options.consumer, [local.consumer], 'reference.template')
    names(this.options.registry, local.registryIds, 'reference.target.registries')
    const { config } = resolveReferenceConfig(this.options, local)
    checked('reference.auth', () => resolveAuth(config.auth, this.options.authenticators, 'sign'))
    const java = !('typeName' in service)
    const json = java && config.contentType === 'application/json'
    if (java && config.httpVersion && json !== (config.httpVersion === '1.1'))
      invalid('reference.transport.httpVersion', 'incompatible with Java media type')
    format(config.contentType, 'reference.contentType', this.options.codecs, { java, unary: true })
    for (const key of Object.keys(service.methods)) {
      const method = methodInfo(service, key, 'reference')
      const type = local.methods?.[key]?.contentType ?? config.contentType
      if (method.overload && type?.endsWith('json'))
        invalid('reference.methods.' + key + '.contentType', 'JSON cannot disambiguate overloads')
      if (java && type !== undefined && (type === 'application/json') !== json)
        invalid('reference.methods.' + key + '.contentType', 'cannot switch HTTP versions within a reference')
      if (
        !java &&
        config.httpVersion === '1.1' &&
        (!method.unary || !type || type.startsWith('application/grpc'))
      )
        invalid('reference.transport.httpVersion', 'HTTP/1.1 requires explicit unary HTTP media')
    }
    const adapt = bindCallOptions(service, this.options.codecs)
    const ref = checked('reference', () => {
      if ('typeName' in service) return this.runtime.bindIdl(service, local, adapt)
      const encoding = json
        ? 'http-json'
        : config.contentType === 'application/grpc+json'
        ? 'grpc-json'
        : 'wrapper'
      return this.runtime.bindJava(service, { ...local, encoding } as JavaReferenceConfig, adapt)
    })
    return {
      client: ref.client as ReferenceClient<S>,
      ready: ref.ready,
      endpoints: ref.endpoints,
      watch: ref.watch,
      close: async () => ref.release()
    }
  }

  subscribe(service: Contract | ServiceIdentity, target?: Target<R>): ServiceSubscription {
    if (this.assertOpen('subscribe') !== 'running')
      throw new DubboStateError('subscribe', 'start the application first')
    const config = targetOptions(target, 'target')
    names(this.options.registry, config.registryIds, 'target.registries')
    const subscription = this.runtime.subscribe(service, config)
    return {
      current: subscription.current,
      watch: subscription.watch,
      ready: (options) => subscription.ready(options?.timeoutMs, options?.signal),
      close: async () => subscription.close()
    }
  }

  async listen(options: ListenerOptions = {}) {
    if (this.named) invalid('listen', 'start the configured listeners with start()')
    if (this.listening || this.assertOpen('listen') !== 'new')
      throw new DubboStateError('listen', 'listener already configured')
    const settings = listener(options, 'listen')
    this.listening = true
    this.runtime.setListener(settings)
    return this.start()
  }

  start() {
    return this.runtime.start()
  }
  close() {
    return this.runtime.close()
  }
  register() {
    return this.runtime.register()
  }
  address(listener?: string) {
    return this.runtime.address(listener)
  }
  status() {
    return this.runtime.status()
  }
  connectionStatus() {
    return this.runtime.connectionStatus()
  }
  propertySource(...args: Parameters<ApplicationRuntime['propertySource']>) {
    return this.runtime.propertySource(...args)
  }
  rotateTlsIdentity(...args: Parameters<ApplicationRuntime['rotateTlsIdentity']>) {
    this.runtime.rotateTlsIdentity(...args)
  }
  rotateClientTls(...args: Parameters<ApplicationRuntime['rotateClientTls']>) {
    this.runtime.rotateClientTls(...args)
  }
}

export type DubboApplication<R extends string = string> = Application<R>
type RegistryMap = NonNullable<DubboOptions['registries']>
export function createDubbo<R extends RegistryMap = RegistryMap>(
  options: DubboOptions & { registries?: R }
): DubboApplication<keyof R & string> {
  return checked(
    'application',
    () => new Application<keyof R & string>(applicationOptions(options), options.listeners !== undefined)
  )
}
