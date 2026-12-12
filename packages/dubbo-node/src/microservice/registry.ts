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

import { abortWithReason } from '@apachedubbo/dubbo/protocol'
import { compareJavaStrings } from './java-interop.js'

export interface RegistryConfig {
  /** Registry selection controls. Independent of the Nacos naming cluster. */
  preferred?: boolean
  zone?: string
  weight?: number
  address: string
  group?: string
  namespace?: string
  username?: string
  password?: string
  nacosApiVersion?: 'v1' | 'v2' | 'v3'
  nacosConfigWriter?: { username: string; password: string }
  cluster?: string
  clusters?: readonly string[]
  rootPath?: string
  timeoutMs?: number
  sessionTimeoutMs?: number
  pollIntervalMs?: number
  /** Nacos only. Hold a single unconfirmed empty list for at most this long. */
  emptyProtectionMs?: number
  check?: boolean
  register?: boolean
  subscribe?: boolean
  useAsMetadataCenter?: boolean
  useAsConfigCenter?: boolean
}

export interface RegistryInstance {
  application: string
  host: string
  port: number
  enabled: boolean
  healthy: boolean
  weight: number
  metadata: Record<string, string>
}

export function isInstanceAddress(host: unknown, port: unknown): boolean {
  return (
    typeof host === 'string' &&
    host.length > 0 &&
    !/[\\/?#@\s]/.test(host) &&
    typeof port === 'number' &&
    Number.isInteger(port) &&
    port > 0 &&
    port <= 65535
  )
}

export function isInstanceMetadata(
  metadata: unknown
): metadata is RegistryInstance['metadata'] {
  return (
    !!metadata &&
    typeof metadata === 'object' &&
    !Array.isArray(metadata) &&
    Object.values(metadata).every((value) => typeof value === 'string')
  )
}

export type StopWatching = () => void
export type WatchError = (error: unknown) => void

export interface RegistryRequestObservation {
  operation:
    | 'readiness'
    | 'authenticate'
    | 'list'
    | 'register'
    | 'renew'
    | 'reregister'
    | 'deregister'
    | 'readConfig'
    | 'writeConfig'
    | 'read'
    | 'write'
  outcome: 'ok' | 'missing' | 'conflict' | 'permission' | 'timeout' | 'error'
  durationMs: number
  server?: string
}

export type ObserveRegistryRequest = (
  observation: RegistryRequestObservation
) => void

export interface RegistryPollStatus {
  limit: number
  active: number
  queued: number
  oldestQueuedMs?: number
}

export interface RegistryPollObservation {
  operation: 'list' | 'readConfig'
  queueWaitMs: number
}

export type ObserveRegistryPoll = (observation: RegistryPollObservation) => void

/** Application-local ordering for aliases that publish the same services. */
export interface RegistryPublicationRevision {
  publisher: object
  generation: number
}

export interface RegistryRegistration {
  (): Promise<void>
  /** Replace the payload of the same instance without withdrawing it. */
  update(instance: RegistryInstance, revision?: RegistryPublicationRevision): Promise<void>
}

export interface InstanceRegistry {
  start(): Promise<void>
  close(): Promise<void>
  register(instance: RegistryInstance, revision?: RegistryPublicationRevision): Promise<RegistryRegistration>
  watchInstances(
    app: string,
    update: (instances: RegistryInstance[], emptyProtectionMs?: number) => void,
    onError: WatchError,
    onChecked?: () => void
  ): StopWatching
}

export interface MetadataCenter {
  addApplication(service: string, app: string): Promise<void>
  watchApplications(
    service: string,
    update: (apps: string[]) => void,
    onError: WatchError,
    onChecked?: () => void
  ): StopWatching
  getMetadata(
    app: string,
    revision: string,
    signal?: AbortSignal
  ): Promise<string | undefined>
  putMetadata(app: string, revision: string, data: string): Promise<void>
}

export interface ConfigCenter {
  getConfig(group: string, key: string): Promise<string | undefined>
  watchConfig(
    group: string,
    key: string,
    update: (value: string | undefined) => void,
    onError: WatchError
  ): StopWatching
}

export type Registry = InstanceRegistry &
  MetadataCenter &
  ConfigCenter & { pollStatus?(): RegistryPollStatus }

export async function createRegistry(
  config: RegistryConfig,
  observe?: ObserveRegistryRequest,
  observePoll?: ObserveRegistryPoll
): Promise<Registry> {
  for (const key of [
    'timeoutMs',
    'sessionTimeoutMs',
    'pollIntervalMs'
  ] as const) {
    const value = config[key]
    if (
      value !== undefined &&
      (!Number.isSafeInteger(value) || value < 1 || value > 2147483647)
    ) {
      throw new Error(`${key} must be an integer between 1 and 2147483647`)
    }
  }
  const url = new URL(config.address)
  const grace = config.emptyProtectionMs ?? 0
  if (!Number.isSafeInteger(grace) || grace < 0 || grace > 2_147_483_647)
    throw new Error('emptyProtectionMs must be an integer between 0 and 2147483647')
  if (grace && url.protocol !== 'nacos:')
    throw new Error('emptyProtectionMs applies only to Nacos instance lists')
  const options = {
    ...config,
    group: config.group ?? url.searchParams.get('group') ?? undefined,
    namespace:
      config.namespace ?? url.searchParams.get('namespace') ?? undefined,
    cluster: config.cluster ?? url.searchParams.get('cluster') ?? undefined,
    rootPath: config.rootPath ?? url.searchParams.get('rootPath') ?? undefined,
    username:
      config.username ??
      (url.username ? decodeURIComponent(url.username) : undefined),
    password:
      config.password ??
      (url.password ? decodeURIComponent(url.password) : undefined)
  }
  if (url.protocol === 'zookeeper:') {
    const { ZookeeperRegistry } = await import('./zookeeper.js')
    return new ZookeeperRegistry(url, options, observe)
  }
  if (url.protocol === 'nacos:') {
    const version =
      config.nacosApiVersion ?? url.searchParams.get('nacosApiVersion') ?? 'v1'
    if (version !== 'v1' && version !== 'v2' && version !== 'v3')
      throw new Error('nacosApiVersion must be v1, v2 or v3')
    if (
      config.nacosConfigWriter &&
      (version !== 'v3' || !config.nacosConfigWriter.username)
    )
      throw new Error('nacosConfigWriter requires Nacos v3 and a username')
    const { NacosRegistry } = await import('./nacos.js')
    const clusters = (
      config.clusters ?? url.searchParams.get('clusters')?.split(',')
    )?.map((cluster) => cluster.trim())
    if (
      clusters &&
      (!clusters.length ||
        clusters.some((cluster) => !cluster || cluster.includes(',')))
    ) {
      throw new Error('Nacos clusters must contain one or more cluster names')
    }
    return new NacosRegistry(
      url,
      { ...options, clusters },
      version,
      observe,
      observePoll
    )
  }
  throw new Error(`unsupported Dubbo registry protocol: ${url.protocol}`)
}

export function applications(content?: string): string[] {
  return [
    ...new Set(
      content
        ?.split(',')
        .map((name) => name.trim())
        .filter(Boolean) ?? []
    )
  ].sort(compareJavaStrings)
}

export function assertPathSegment(segment: string): string {
  if (
    !segment ||
    segment.includes('/') ||
    segment.includes('\0') ||
    segment === '.' ||
    segment === '..'
  ) {
    throw new Error(`invalid registry path segment: ${segment}`)
  }
  return segment
}

/** A single query at a time, with a native invalidation hook and periodic reconciliation. */
export function watchSnapshot<T>(
  intervalMs: number,
  read: (
    invalidate: (reason?: Error) => void,
    signal: AbortSignal
  ) => Promise<T>,
  update: (value: T) => void,
  onError: WatchError,
  onChecked?: (value: T) => void
): StopWatching {
  let closed = false
  let reading: AbortController | undefined
  let failed = false
  let failures = 0
  let previous: string | undefined
  let delivered = false
  let timer: NodeJS.Timeout | undefined

  function invalidate(reason?: Error) {
    if (closed) return
    clearTimeout(timer)
    if (reading) abortWithReason(reading, reason)
    if (reason) {
      // A disconnected native watch must report loss even with a read in flight.
      failed = true
      report(reason)
    } else if (!reading) {
      void refresh()
    }
  }

  function report(error: unknown) {
    try {
      onError(error)
    } catch {
      // Observers must not interrupt notifications or reconciliation.
    }
  }

  async function refresh() {
    const attempt = new AbortController()
    reading = attempt
    try {
      const value = await read(invalidate, attempt.signal)
      if (closed || attempt.signal.aborted) return
      onChecked?.(value)
      const fingerprint = JSON.stringify(value)
      if (!delivered || failed || fingerprint !== previous) {
        previous = fingerprint
        delivered = true
        update(value)
      }
      failed = false
      failures = 0
    } catch (error) {
      if (!closed && !attempt.signal.aborted) {
        failed = true
        failures++
        report(error)
      }
    } finally {
      reading = undefined
      const invalidated = attempt.signal.aborted
      attempt.abort()
      if (!closed) {
        const backoff = Math.min(
          Math.max(intervalMs, 30_000),
          intervalMs * 2 ** Math.min(failures, 10)
        )
        const next = Math.min(
          2_147_483_647,
          backoff * (1 + Math.random() * 0.1)
        )
        timer = setTimeout(invalidate, invalidated ? 0 : next).unref()
      }
    }
  }

  invalidate()
  return () => {
    closed = true
    clearTimeout(timer)
    reading?.abort()
  }
}
