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

import { Code, DubboError } from '@apachedubbo/dubbo'
import { abortWithReason, getAbortSignalReason } from '@apachedubbo/dubbo/protocol'
import type {
  InstanceRegistry,
  MetadataCenter,
  RegistryInstance,
  StopWatching,
  WatchError
} from './registry.js'
import {
  fetchLocalMetadata,
  getLocalMetadataEndpoint,
  metadataRevisionKey,
  metadataStorageKey,
  parseMetadata,
  resolveEndpoints
} from './metadata.js'
import type {
  ApplicationMetadata,
  ServiceEndpoint,
  ServiceIdentity
} from './metadata.js'
import type { ConfiguratorBinding } from './configurators.js'
import type { DiscoveryCache } from './discovery-cache.js'
import type { ConnectionOptions } from './connections.js'
import type { DubboSnapshotStatus } from './observability.js'

export interface DiscoverySource {
  id?: string
  cache?: DiscoveryCache
  registry: InstanceRegistry
  metadata: MetadataCenter
}

export interface DiscoveryOptions {
  metadataTimeoutMs: number
  maxConcurrentMetadataRequests?: number
  requireTls?: boolean
  maxStaleMs: number
  retryDelayMs: number
  onError: WatchError
}

export interface ServiceSubscription {
  current(): readonly ServiceEndpoint[]
  ready(timeoutMs?: number, signal?: AbortSignal): Promise<readonly ServiceEndpoint[]>
  watch(listener: (endpoints: readonly ServiceEndpoint[]) => void): StopWatching
  close(): void
}

interface SnapshotWatch<T> {
  value?: T[]
  subscribers: Set<SnapshotListener<T>>
  stop: StopWatching
  staleTimer?: NodeJS.Timeout
  expiresAt?: number
  state: 'current' | 'pending' | 'unavailable' | 'stale' | 'expired'
  checkedAt?: number
}

type SnapshotListener<T> = (value: T[], stale: boolean) => void

type SnapshotReader<T> = (
  key: string,
  update: (value: T[], emptyProtectionMs?: number) => void,
  error: WatchError,
  onChecked: () => void
) => StopWatching

interface MetadataListener {
  resolve(metadata: ApplicationMetadata): void
  reject(error: unknown): void
}

type MetadataTargets = ReadonlyMap<string, RegistryInstance>
const invalidMetadataTarget = 'invalid-local'

interface MetadataWatch {
  update(targets: MetadataTargets): void
  stop(): void
}

interface MetadataAttempt {
  key: string
  controller: AbortController
  updateBudget(): void
}

interface MetadataLoad {
  controller: AbortController
  listeners: Set<MetadataListener>
  pending: Map<string, RegistryInstance>
  attempted: Set<string>
  running?: MetadataAttempt
}

function metadataTargets(
  instances: RegistryInstance[],
  requireTls?: boolean
): MetadataTargets {
  const targets = new Map<string, RegistryInstance>()
  for (const instance of instances) {
    let key = 'remote'
    if (instance.metadata[metadataStorageKey] !== 'remote') {
      try {
        const { baseUrl, version } = getLocalMetadataEndpoint(
          instance,
          requireTls
        )
        key = JSON.stringify([baseUrl, version])
      } catch {
        // Preserve the read error without treating each invalid advertisement as a target.
        key = invalidMetadataTarget
      }
    }
    if (!targets.has(key)) targets.set(key, instance)
  }
  return targets
}

export class Discovery {
  private readonly instances = new Map<
    InstanceRegistry,
    Map<string, SnapshotWatch<RegistryInstance>>
  >()
  private readonly mappings = new Map<
    MetadataCenter,
    Map<string, SnapshotWatch<string>>
  >()
  private readonly metadata = new WeakMap<
    DiscoverySource,
    Map<string, ApplicationMetadata>
  >()
  private readonly loading = new WeakMap<
    DiscoverySource,
    Map<string, MetadataLoad>
  >()
  private readonly activeLoads = new Set<AbortController>()
  private readonly queuedLoads = new Map<AbortController, () => void>()
  private closed = false

  constructor(
    private readonly options: DiscoveryOptions,
    private readonly connection?: ConnectionOptions
  ) {}

  status(registry?: InstanceRegistry & MetadataCenter): {
    instances: DubboSnapshotStatus
    mappings: DubboSnapshotStatus
  } {
    return {
      instances: snapshotStatus(registry && this.instances.get(registry)),
      mappings: snapshotStatus(registry && this.mappings.get(registry))
    }
  }

  close(): void {
    this.closed = true
    const error = new DubboError('service discovery is closed', Code.Canceled)
    for (const load of this.queuedLoads.keys()) load.abort(error)
    for (const load of this.activeLoads) load.abort(error)
  }

  subscribe(
    sources: DiscoverySource[],
    service: ServiceIdentity,
    applications?: readonly string[],
    excludedEndpoints?: ReadonlySet<string>,
    overrides?: ConfiguratorBinding,
    preserveSources = false
  ): ServiceSubscription {
    return new Subscription(
      sources.map(
        (source) =>
          new SourceSubscription(
            service,
            applications,
            this.options,
            (update) =>
              this.watchSharedSnapshot(
                this.mappings,
                source.metadata,
                source.metadata.watchApplications.bind(source.metadata),
                service.name,
                update
              ),
            (app, update) =>
              this.watchSharedSnapshot(
                this.instances,
                source.registry,
                source.registry.watchInstances.bind(source.registry),
                app,
                update
              ),
            (targets, app, revision, listener) =>
              this.loadMetadata(source, targets, app, revision, listener),
            preserveSources ? source.id : undefined,
            source.cache
          )
      ),
      service.name,
      this.options.onError,
      excludedEndpoints,
      overrides
    )
  }

  private watchSharedSnapshot<S, T>(
    sources: Map<S, Map<string, SnapshotWatch<T>>>,
    source: S,
    read: SnapshotReader<T>,
    key: string,
    update: SnapshotListener<T>
  ): StopWatching {
    const watches = sources.get(source) ?? new Map<string, SnapshotWatch<T>>()
    sources.set(source, watches)
    let existing = watches.get(key)
    if (!existing) {
      const watch: SnapshotWatch<T> = {
        subscribers: new Set(),
        stop: () => undefined,
        state: 'pending'
      }
      watches.set(key, watch)
      const deliver = (value: T[], stale = false) => {
        if (watches.get(key) !== watch) return
        watch.value = value
        for (const listener of watch.subscribers) {
          try {
            listener(value, stale)
          } catch (error) {
            this.options.onError(error)
          }
        }
      }
      const checked = () => {
        if (watches.get(key) !== watch) return
        clearTimeout(watch.staleTimer)
        watch.staleTimer = undefined
        watch.expiresAt = undefined
        watch.checkedAt = Date.now()
        watch.state = 'current'
      }
      const retain = (limitMs: number) => {
        if (watch.checkedAt === undefined) {
          watch.state = 'unavailable'
          return
        }
        if (watch.state !== 'current' && watch.state !== 'stale') return
        const wasCurrent = watch.state === 'current'
        watch.state = 'stale'
        const expire = () => {
          watch.staleTimer = undefined
          watch.state = 'expired'
          if (watch.value?.length) deliver([])
        }
        const now = Date.now()
        const expiresAt = Math.min(now + limitMs, watch.checkedAt + this.options.maxStaleMs)
        // Neither a failed confirmation nor another error may extend the hold.
        if (watch.expiresAt !== undefined && watch.expiresAt <= expiresAt) return
        watch.expiresAt = expiresAt
        clearTimeout(watch.staleTimer)
        if (expiresAt <= now) expire()
        else {
          watch.staleTimer = setTimeout(expire, expiresAt - now).unref()
          if (wasCurrent && watch.value?.length) deliver(watch.value, true)
        }
      }
      try {
        watch.stop = read(
          key,
          (value, emptyProtectionMs) => {
            if (watches.get(key) !== watch) return
            if (emptyProtectionMs && !value.length && watch.value?.length) {
              retain(emptyProtectionMs)
              return
            }
            checked()
            deliver(value)
          },
          (error) => {
            if (watches.get(key) !== watch) return
            retain(this.options.maxStaleMs)
            this.options.onError(error)
          },
          checked
        )
      } catch (error) {
        clearTimeout(watch.staleTimer)
        watches.delete(key)
        if (!watches.size) sources.delete(source)
        throw error
      }
      existing = watch
    }
    const watch = existing
    watch.subscribers.add(update)
    if (watch.value) update(watch.value, watch.state === 'stale')
    return () => {
      if (!watch.subscribers.delete(update)) return
      if (watch.subscribers.size) return
      clearTimeout(watch.staleTimer)
      watches.delete(key)
      if (!watches.size) sources.delete(source)
      watch.stop()
    }
  }

  private loadMetadata(
    source: DiscoverySource,
    targets: MetadataTargets,
    app: string,
    revision: string,
    listener: MetadataListener
  ): MetadataWatch {
    const cache =
      this.metadata.get(source) ?? new Map<string, ApplicationMetadata>()
    this.metadata.set(source, cache)
    const key = JSON.stringify([app, revision])
    // Only reuse an immutable remote revision advertised by live discovery.
    // Local metadata still requires a direct read against the current provider.
    const hit = cache.get(key) ?? (targets.size === 1 && targets.has('remote')
      ? source.cache?.metadata(app, revision) : undefined)
    if (hit) {
      cache.delete(key)
      cache.set(key, hit)
      let active = true
      queueMicrotask(() => {
        if (active) listener.resolve(hit)
      })
      return {
        update: () => undefined,
        stop: () => {
          active = false
        }
      }
    }
    const loading = this.loading.get(source) ?? new Map<string, MetadataLoad>()
    this.loading.set(source, loading)
    let shared = loading.get(key)
    if (!shared) {
      const load: MetadataLoad = {
        controller: new AbortController(),
        listeners: new Set(),
        pending: new Map(targets),
        attempted: new Set()
      }
      loading.set(key, load)
      shared = load
      const finish = (notify: (subscriber: MetadataListener) => void) => {
        if (loading.get(key) !== load) return
        loading.delete(key)
        for (const subscriber of load.listeners) {
          try {
            notify(subscriber)
          } catch (error) {
            this.options.onError(error)
          }
        }
        load.listeners.clear()
      }
      void this.scheduleMetadataLoad(
        app,
        revision,
        load.controller,
        (signal, deadline) =>
          this.readMetadata(source, load, app, revision, signal, deadline)
      ).then(
        (metadata) => {
          if (loading.get(key) !== load) return
          cache.set(key, metadata)
          if (cache.size > 256) {
            const oldest = cache.keys().next().value
            if (oldest !== undefined) cache.delete(oldest)
          }
          finish((subscriber) => subscriber.resolve(metadata))
        },
        (error) => finish((subscriber) => subscriber.reject(error))
      )
    }
    const load = shared
    load.listeners.add(listener)
    return {
      update: (current) => {
        if (!load.listeners.has(listener)) return
        const pending = new Map(current)
        for (const attempted of load.attempted) {
          if (current.has(attempted)) pending.delete(attempted)
          else load.attempted.delete(attempted)
        }
        load.pending = pending
        const running = load.running
        if (!running) return
        if (!current.has(running.key)) {
          abortWithReason(
            running.controller,
            new DubboError(
              `metadata target removed for ${app} revision ${revision}`,
              Code.Canceled
            )
          )
        } else {
          running.updateBudget()
        }
      },
      stop: () => {
        if (!load.listeners.delete(listener) || load.listeners.size) return
        if (loading.get(key) !== load) return
        loading.delete(key)
        abortWithReason(
          load.controller,
          new DubboError(
            `metadata no longer needed for ${app} revision ${revision}`,
            Code.Canceled
          )
        )
      }
    }
  }

  private async readMetadata(
    source: DiscoverySource,
    load: MetadataLoad,
    app: string,
    revision: string,
    signal: AbortSignal,
    deadline: number
  ): Promise<ApplicationMetadata> {
    let failure: unknown
    for (;;) {
      if (signal.aborted) throw getAbortSignalReason(signal)
      const next = load.pending.entries().next()
      if (next.done) break
      const [key, instance] = next.value
      load.pending.delete(key)
      load.attempted.add(key)
      const controller = new AbortController()
      const attempt = controller.signal
      const abort = () => abortWithReason(controller, getAbortSignalReason(signal))
      signal.addEventListener('abort', abort, { once: true })
      let cancel!: () => void
      const interrupted = new Promise<never>((_, reject) => {
        cancel = () => reject(getAbortSignalReason(attempt))
        attempt.addEventListener('abort', cancel, { once: true })
      })
      const startedAt = Date.now()
      const remainingMs = Math.max(1, deadline - startedAt)
      let cutoff: number | undefined
      let timer: NodeJS.Timeout | undefined
      const expire = () => {
        const error = new DubboError(
          `metadata target timed out for ${app} revision ${revision}`,
          Code.DeadlineExceeded
        )
        failure = error
        abortWithReason(controller, error)
      }
      const updateBudget = () => {
        if (attempt.aborted) return
        const alternatives =
          load.pending.size - Number(load.pending.has(invalidMetadataTarget))
        // Keep time for other targets, including ones discovered during the read.
        const nextCutoff = alternatives
          ? startedAt +
            Math.max(1, Math.floor(remainingMs / (alternatives + 1)))
          : undefined
        if (nextCutoff === cutoff) return
        cutoff = nextCutoff
        clearTimeout(timer)
        if (cutoff === undefined) return
        const wait = cutoff - Date.now()
        if (wait > 0) timer = setTimeout(expire, wait).unref()
        else expire()
      }
      load.running = { key, controller, updateBudget }
      updateBudget()
      try {
        const request =
          key === 'remote'
            ? source.metadata
                .getMetadata(app, revision, attempt)
                .then((text) =>
                  parseMetadata(
                    text ? JSON.parse(text) : undefined,
                    app,
                    revision
                  )
                )
            : fetchLocalMetadata(
                instance,
                revision,
                remainingMs,
                this.connection,
                attempt,
                this.options.requireTls
              )
        const metadata = await Promise.race([interrupted, request])
        if (!attempt.aborted) {
          if (key === 'remote') source.cache?.saveMetadata(metadata)
          return metadata
        }
      } catch (error) {
        if (!attempt.aborted) failure = error
      } finally {
        clearTimeout(timer)
        attempt.removeEventListener('abort', cancel)
        signal.removeEventListener('abort', abort)
        load.running = undefined
      }
    }
    throw (
      failure ??
      new Error(`metadata unavailable for ${app} revision ${revision}`)
    )
  }

  private scheduleMetadataLoad(
    app: string,
    revision: string,
    controller: AbortController,
    load: (
      signal: AbortSignal,
      deadline: number
    ) => Promise<ApplicationMetadata>
  ): Promise<ApplicationMetadata> {
    if (this.closed) {
      return Promise.reject(
        new DubboError('service discovery is closed', Code.Canceled)
      )
    }
    const available =
      this.activeLoads.size < (this.options.maxConcurrentMetadataRequests ?? 8)
    if (!available && this.queuedLoads.size >= 256) {
      return Promise.reject(
        new DubboError('metadata request queue is full', Code.ResourceExhausted)
      )
    }
    const { signal } = controller
    let timer: NodeJS.Timeout | undefined
    let cancel: () => void
    return new Promise<ApplicationMetadata>((resolve, reject) => {
      cancel = () => {
        this.queuedLoads.delete(controller)
        reject(getAbortSignalReason(signal))
      }
      signal.addEventListener('abort', cancel, { once: true })
      const run = () => {
        this.activeLoads.add(controller)
        const timeout = this.options.metadataTimeoutMs
        const deadline = Date.now() + timeout
        timer = setTimeout(
          () =>
            abortWithReason(
              controller,
              new DubboError(
                `metadata request timed out for ${app} revision ${revision}`,
                Code.DeadlineExceeded
              )
            ),
          timeout
        ).unref()
        void load(signal, deadline).then(resolve, reject)
      }
      if (available) run()
      else this.queuedLoads.set(controller, run)
    }).finally(() => {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      if (!this.activeLoads.delete(controller) || this.closed) return
      const next = this.queuedLoads.entries().next()
      if (!next.done) {
        const [waiting, run] = next.value
        this.queuedLoads.delete(waiting)
        run()
      }
    })
  }
}

function snapshotStatus<T>(
  watches?: Map<string, SnapshotWatch<T>>
): DubboSnapshotStatus {
  const status: DubboSnapshotStatus = {
    current: 0,
    pending: 0,
    unavailable: 0,
    stale: 0,
    expired: 0
  }
  const now = Date.now()
  for (const watch of watches?.values() ?? []) {
    status[watch.state]++
    if (watch.checkedAt !== undefined)
      status.oldestSnapshotAgeMs = Math.max(
        status.oldestSnapshotAgeMs ?? 0,
        now - watch.checkedAt
      )
  }
  return status
}

export class EndpointDirectory implements ServiceSubscription {
  private readonly listeners = new Set<
    (endpoints: readonly ServiceEndpoint[]) => void
  >()
  private readonly waiting = new Set<() => void>()
  private endpoints: readonly ServiceEndpoint[] = []
  private closed = false

  constructor(private readonly service: string, private readonly onError: WatchError) {}

  current(): readonly ServiceEndpoint[] {
    return this.endpoints
  }

  ready(timeoutMs = 5000, signal?: AbortSignal): Promise<readonly ServiceEndpoint[]> {
    if (this.closed)
      return Promise.reject(
        new DubboError('subscription is closed', Code.Canceled)
      )
    if (signal?.aborted)
      return Promise.reject(DubboError.from(getAbortSignalReason(signal), Code.Canceled))
    if (this.endpoints.length) return Promise.resolve(this.endpoints)
    return new Promise((resolve, reject) => {
      const finish = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        this.waiting.delete(cancel)
        this.listeners.delete(listener)
      }
      const cancel = () => {
        finish()
        reject(new DubboError('subscription is closed', Code.Canceled))
      }
      const abort = () => {
        finish()
        reject(DubboError.from(signal && getAbortSignalReason(signal), Code.Canceled))
      }
      const listener = (endpoints: readonly ServiceEndpoint[]) => {
        if (endpoints.length) {
          finish()
          resolve(endpoints)
        }
      }
      const timer = setTimeout(() => {
        finish()
        reject(
          new DubboError(
            `no address available for ${this.service}`,
            Code.Unavailable
          )
        )
      }, timeoutMs)
      this.waiting.add(cancel)
      this.listeners.add(listener)
      signal?.addEventListener('abort', abort, { once: true })
    })
  }

  watch(
    listener: (endpoints: readonly ServiceEndpoint[]) => void
  ): StopWatching {
    if (this.closed) return () => undefined
    this.listeners.add(listener)
    listener(this.endpoints)
    return () => {
      this.listeners.delete(listener)
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const cancel of this.waiting) cancel()
    this.endpoints = []
    this.listeners.clear()
  }

  replace(endpoints: readonly ServiceEndpoint[]): void {
    if (this.closed) return
    this.endpoints = endpoints
    for (const listener of this.listeners) {
      try {
        listener(this.endpoints)
      } catch (error) {
        this.onError(error)
      }
    }
  }
}

class Subscription extends EndpointDirectory {
  constructor(
    private readonly sources: SourceSubscription[],
    service: string,
    onError: WatchError,
    private readonly excludedEndpoints?: ReadonlySet<string>,
    private readonly overrides?: ConfiguratorBinding
  ) {
    super(service, onError)
    try {
      overrides?.watch(() => this.update())
      for (const source of sources) source.start(() => this.update())
    } catch (error) {
      this.close()
      throw error
    }
  }

  override close(): void {
    super.close()
    this.overrides?.close()
    for (const source of this.sources) source.close()
  }

  private update(): void {
    const endpoints = new Map<
      string,
      { endpoint: ServiceEndpoint; stale: boolean }
    >()
    for (const source of this.sources) {
      for (const endpoint of source.current) {
        const { service, url } = endpoint
        if (this.excludedEndpoints?.has(url)) continue
        const key = JSON.stringify([
          source.registryId, url,
          service.name,
          service.group,
          service.version,
          service.path
        ])
        const stale = source.isStale(endpoint)
        if (stale && endpoints.get(key)?.stale === false) continue
        endpoints.set(key, {
          endpoint: source.registryId === undefined
            ? endpoint
            : { ...endpoint, registryId: source.registryId, registryStale: stale },
          stale
        })
      }
    }
    const candidates = Array.from(endpoints.values(), ({ endpoint }) => endpoint)
    // Apply governance after deduplication, before connections, routing and pinning.
    this.replace(this.overrides ? this.overrides.project(candidates) : candidates)
  }
}

interface Revision {
  app: string
  revision: string
  instances: RegistryInstance[]
  endpoints: ServiceEndpoint[]
  metadata?: ApplicationMetadata
  targets?: MetadataTargets
  load?: MetadataWatch
  failures?: number
  retry?: NodeJS.Timeout
}

function stopMetadata(revision: Revision): void {
  clearTimeout(revision.retry)
  revision.load?.stop()
}

class SourceSubscription {
  current: ServiceEndpoint[] = []
  private readonly watches = new Map<string, StopWatching>()
  private readonly revisions = new Map<string, Map<string, Revision>>()
  private readonly staleApps = new Set<string>()
  private mappingStale = false
  private stopMapping?: StopWatching
  private stopPrefetch?: StopWatching
  private update?: () => void
  private closed = false

  constructor(
    private readonly service: ServiceIdentity,
    private readonly apps: readonly string[] | undefined,
    private readonly options: DiscoveryOptions,
    private readonly watchMapping: (
      update: SnapshotListener<string>
    ) => StopWatching,
    private readonly watchInstances: (
      app: string,
      update: SnapshotListener<RegistryInstance>
    ) => StopWatching,
    private readonly loadMetadata: (
      targets: MetadataTargets,
      app: string,
      revision: string,
      listener: MetadataListener
    ) => MetadataWatch,
    readonly registryId?: string,
    private readonly cache?: DiscoveryCache
  ) {}

  start(update: () => void): void {
    this.update = update
    if (this.apps) {
      this.setApps(this.apps)
    } else {
      // A cached mapping may warm a shared watch, never authorize a provider.
      const apps = this.cache?.mapping(this.service.name)
      if (apps?.length) {
        const stops: StopWatching[] = []
        const timer = setTimeout(() => this.stopPrefetch?.(), this.options.metadataTimeoutMs).unref()
        this.stopPrefetch = () => {
          clearTimeout(timer)
          for (const stop of stops) stop()
          this.stopPrefetch = undefined
        }
        for (const app of apps) {
          try {
            stops.push(this.watchInstances(app, () => undefined))
          } catch (error) {
            this.options.onError(error)
          }
        }
      }
      this.stopMapping = this.watchMapping((value, stale) => {
        if (this.closed) return
        if (!stale) this.cache?.saveMapping(this.service.name, value)
        this.setApps(value, stale)
        this.stopPrefetch?.()
      })
    }
  }

  isStale(endpoint: ServiceEndpoint): boolean {
    return (
      this.mappingStale || this.staleApps.has(endpoint.instance.application)
    )
  }

  close(): void {
    this.closed = true
    this.stopMapping?.()
    this.stopPrefetch?.()
    for (const stop of this.watches.values()) stop()
    this.watches.clear()
    this.staleApps.clear()
    for (const revisions of this.revisions.values()) {
      for (const revision of revisions.values()) stopMetadata(revision)
    }
    this.revisions.clear()
    this.current = []
    this.update = undefined
  }

  private setApps(apps: readonly string[], stale = false): void {
    if (this.closed) return
    const freshnessChanged = stale !== this.mappingStale
    this.mappingStale = stale
    const next = new Set(apps)
    let removed = false
    for (const [app, stop] of this.watches) {
      if (next.has(app)) continue
      stop()
      this.watches.delete(app)
      this.staleApps.delete(app)
      const revisions = this.revisions.get(app)
      if (!revisions) continue
      for (const revision of revisions.values()) stopMetadata(revision)
      this.revisions.delete(app)
      removed = true
    }
    if (removed) this.publish()
    else if (freshnessChanged) this.update?.()
    for (const app of next) {
      if (this.closed) return
      if (!this.watches.has(app)) {
        const stop = this.watchInstances(app, (instances, stale) =>
          this.updateInstances(app, instances, stale)
        )
        if (this.closed) stop()
        else this.watches.set(app, stop)
      }
    }
  }

  private updateInstances(
    app: string,
    instances: RegistryInstance[],
    stale: boolean
  ): void {
    if (this.closed) return
    if (stale) this.staleApps.add(app)
    else this.staleApps.delete(app)
    const previous = this.revisions.get(app)
    const next = new Map<string, Revision>()
    for (const instance of instances) {
      const revision = instance.metadata[metadataRevisionKey]
      if (
        !instance.enabled ||
        !instance.healthy ||
        !revision ||
        revision === '0'
      )
        continue
      let group = next.get(revision)
      if (!group) {
        group = previous?.get(revision) ?? {
          app,
          revision,
          instances: [],
          endpoints: []
        }
        group.instances = []
        next.set(revision, group)
      }
      group.instances.push(instance)
    }
    for (const [revision, group] of previous ?? []) {
      if (!next.has(revision)) stopMetadata(group)
    }
    if (next.size) this.revisions.set(app, next)
    else this.revisions.delete(app)
    for (const group of next.values()) {
      if (group.metadata) {
        this.resolve(group, group.metadata)
        continue
      }
      const targets = metadataTargets(group.instances, this.options.requireTls)
      if (
        group.retry &&
        [...targets.keys()].some((key) => !group.targets?.has(key))
      ) {
        clearTimeout(group.retry)
        group.retry = undefined
      }
      group.targets = targets
      if (group.load) group.load.update(targets)
      else this.fetch(group)
    }
    this.publish()
  }

  private fetch(group: Revision): void {
    if (!group.targets || group.load || group.retry) return
    const current = () =>
      !this.closed &&
      this.revisions.get(group.app)?.get(group.revision) === group
    group.load = this.loadMetadata(group.targets, group.app, group.revision, {
      resolve: (metadata) => {
        if (!current()) return
        group.load = undefined
        group.targets = undefined
        group.failures = 0
        group.metadata = metadata
        this.resolve(group, metadata)
        this.publish()
      },
      reject: (error) => {
        if (!current()) return
        group.load = undefined
        group.failures = (group.failures ?? 0) + 1
        this.options.onError(error)
        if (!current() || group.load) return
        const interval = this.options.retryDelayMs
        const backoff = Math.min(
          Math.max(interval, 30_000),
          interval * 2 ** Math.min(group.failures - 1, 10)
        )
        group.retry = setTimeout(() => {
          group.retry = undefined
          if (current()) this.fetch(group)
        }, Math.min(2_147_483_647, backoff * (1 + Math.random() * 0.1))).unref()
      }
    })
  }

  private resolve(group: Revision, metadata: ApplicationMetadata): void {
    group.endpoints = group.instances.flatMap((instance) => {
      try {
        return resolveEndpoints(
          instance,
          metadata,
          this.service,
          this.options.requireTls
        )
      } catch (error) {
        this.options.onError(error)
        return []
      }
    })
  }

  private publish(): void {
    this.current = [...this.revisions.values()].flatMap((revisions) =>
      [...revisions.values()].flatMap((group) => group.endpoints)
    )
    this.update?.()
  }
}
