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

import { createHash, randomInt } from 'node:crypto'
import * as http from 'node:http'
import * as https from 'node:https'
import { setTimeout as delay } from 'node:timers/promises'
import { abortWithReason, getAbortSignalReason } from '@apachedubbo/dubbo/protocol'
import type {
  ObserveRegistryPoll,
  ObserveRegistryRequest,
  Registry,
  RegistryConfig,
  RegistryInstance,
  RegistryPublicationRevision,
  RegistryRegistration,
  RegistryPollStatus,
  RegistryRequestObservation,
  StopWatching,
  WatchError
} from './registry.js'
import {
  applications,
  isInstanceAddress,
  isInstanceMetadata
} from './registry.js'
import { metadataRevisionKey } from './metadata.js'
import { acquireNacosRegistration } from './nacos-registration.js'
import type { RegistrationClient } from './nacos-registration.js'
import { NacosPollScheduler, NacosWatches } from './nacos-watches.js'
import { compareJavaStrings, javaInteropDigest } from './java-interop.js'

interface NacosInstance {
  ip: string
  port: number
  enabled?: boolean
  healthy?: boolean
  weight?: number
  metadata?: Record<string, string>
}

interface NamingSnapshot {
  instances: RegistryInstance[]
  emptyProtectionMs?: number
}

interface NacosRequestOptions {
  missingCode?: number
  casMd5?: string
  session?: NacosSession
  signal?: AbortSignal
  operation?: RegistryRequestObservation['operation']
  onAmbiguousWrite?: () => void
}

interface NacosSession {
  username: string
  password: string
  auth?: NacosCredentials
  login?: NacosLogin
}

interface NacosCredentials {
  token: string
  expiresAt: number
}

type NacosLoginResult = { auth: NacosCredentials } | { error: unknown }

interface NacosLogin {
  controller: AbortController
  waiters: Set<(result: NacosLoginResult) => void>
}

interface NacosResult<T = unknown> {
  code: number
  data?: T
}

const configPaths = {
  v1: '/v1/cs/configs',
  v2: '/v2/cs/config',
  v3: '/v3/client/cs/config'
}

/** HTTP Naming and Config APIs share registry state with the Java SDK. */
export class NacosRegistry implements Registry {
  private readonly endpoints: URL[]
  private readonly namingGroup: string
  private readonly namespace: string
  private readonly cluster: string
  private readonly pollIntervalMs: number
  private readonly timeoutMs: number
  private readonly agent: http.Agent | https.Agent
  private readonly request: typeof http.request
  private readonly registrations = new Set<() => Promise<void>>()
  private readonly polls: NacosPollScheduler
  private readonly instanceWatches: NacosWatches<NamingSnapshot>
  private readonly configWatches: NacosWatches<string | undefined>
  private readonly runtimeSession?: NacosSession
  private readonly writerSession?: NacosSession
  private readonly namingPath: string
  private readonly configPath: string
  private preferredServer = 0
  private closing?: Promise<void>
  private closed = false

  constructor(
    address: URL,
    private readonly config: RegistryConfig,
    private readonly version: NonNullable<RegistryConfig['nacosApiVersion']>,
    private readonly observe?: ObserveRegistryRequest,
    observePoll?: ObserveRegistryPoll
  ) {
    const secured = address.searchParams.get('secure') === 'true'
    const protocol = secured ? 'https' : 'http'
    const contextPath =
      address.pathname === '/' || !address.pathname
        ? '/nacos'
        : address.pathname.replace(/\/$/, '')
    const authorities = [
      `${address.hostname}:${address.port || '8848'}`,
      ...address.searchParams
        .getAll('backup')
        .flatMap((value) => value.split(','))
    ]
    const endpoints = new Map<string, URL>()
    for (const authority of authorities) {
      const endpoint = new URL(`${protocol}://${authority.trim()}`)
      if (
        endpoint.pathname !== '/' ||
        endpoint.search ||
        endpoint.hash ||
        endpoint.username ||
        endpoint.password
      )
        throw new Error(
          'Nacos backup must contain a hostname and optional port'
        )
      endpoint.port ||= '8848'
      endpoint.pathname = contextPath
      endpoints.set(endpoint.origin, endpoint)
    }
    this.endpoints = [...endpoints.values()]
    this.namingGroup = config.group?.trim() ? config.group : 'DEFAULT_GROUP'
    this.namespace = config.namespace?.trim()
      ? config.namespace
      : version === 'v3'
      ? 'public'
      : ''
    this.cluster = config.cluster?.trim() ? config.cluster : 'DEFAULT'
    this.pollIntervalMs = config.pollIntervalMs ?? 1000
    const maxSockets = 32
    // Reserve HTTP capacity for authentication, metadata reads and instance lifecycle operations.
    this.polls = new NacosPollScheduler(maxSockets / 2, observePoll)
    this.instanceWatches = new NacosWatches(
      this.pollIntervalMs,
      this.polls,
      'list'
    )
    this.configWatches = new NacosWatches(
      this.pollIntervalMs,
      this.polls,
      'readConfig'
    )
    this.timeoutMs = config.timeoutMs ?? 4000
    const agentOptions = {
      keepAlive: true,
      maxSockets,
      maxTotalSockets: 64
    }
    this.agent = secured
      ? new https.Agent(agentOptions)
      : new http.Agent(agentOptions)
    this.request = secured ? https.request : http.request
    this.namingPath =
      version === 'v3' ? '/v3/client/ns/instance' : `/${version}/ns/instance`
    this.configPath = configPaths[version]
    if (config.username) {
      this.runtimeSession = {
        username: config.username,
        password: config.password ?? ''
      }
    }
    if (config.nacosConfigWriter) {
      this.writerSession = { ...config.nacosConfigWriter }
    }
  }

  async start(): Promise<void> {
    if (this.version === 'v3') {
      await this.readResult('GET', '/v3/admin/core/state/readiness', {})
    } else {
      await this.send('GET', '/v1/console/health/readiness')
    }
  }

  pollStatus(): RegistryPollStatus {
    return this.polls.status()
  }

  watchInstances(
    app: string,
    update: (instances: RegistryInstance[], emptyProtectionMs?: number) => void,
    error: WatchError,
    onChecked?: () => void
  ): StopWatching {
    // The shared poll owns the transition, including when its first listener leaves.
    let hadInstances = false
    return this.instanceWatches.subscribe(
      app,
      async (signal) => {
        const path = `${this.namingPath}/list`
        const params: Record<string, string> = {
          serviceName: app,
          groupName: this.namingGroup,
          namespaceId: this.namespace
        }
        if (this.version !== 'v3') params.healthyOnly = 'false'
        const clusters =
          this.config.clusters?.join(',') ??
          (this.config.cluster?.trim() ? this.cluster : undefined)
        if (clusters) {
          params[this.version === 'v1' ? 'clusters' : 'clusterName'] = clusters
        }
        let instances: NacosInstance[] | undefined
        let missing: boolean
        if (this.version === 'v1') {
          const body = await this.send('GET', path, params, {
            missingCode: 404,
            signal
          })
          missing = body === undefined
          instances =
            body === undefined
              ? []
              : (JSON.parse(body) as { hosts: NacosInstance[] }).hosts
        } else {
          const result = await this.readResult<
            { hosts: NacosInstance[] } | NacosInstance[]
          >('GET', path, params, { missingCode: 21002, signal })
          missing = !result
          const data = result ? result.data : []
          instances = Array.isArray(data) ? data : data?.hosts
        }
        if (!Array.isArray(instances))
          throw new Error('Nacos returned an invalid instance list')
        const rows = instances
          .flatMap((host) => {
            if (!host || !isInstanceAddress(host.ip, host.port)) return []
            const enabled = host.enabled ?? true
            const healthy = host.healthy ?? true
            const weight = host.weight ?? 1
            const metadata = host.metadata ?? {}
            if (
              typeof enabled !== 'boolean' ||
              typeof healthy !== 'boolean' ||
              !Number.isFinite(weight) ||
              !isInstanceMetadata(metadata)
            ) {
              return []
            }
            return [
              {
                application: app,
                host: host.ip,
                port: host.port,
                enabled,
                healthy,
                weight,
                metadata
              }
            ]
          })
          .sort((a, b) => a.host.localeCompare(b.host) || a.port - b.port)
        // Missing services, invalid rows and explicit health changes are authoritative.
        // The second empty list has a different fingerprint, confirming withdrawal.
        const grace = this.config.emptyProtectionMs
        const hold = grace && hadInstances && !missing && instances.length === 0
        hadInstances = rows.some(row => row.enabled && row.healthy)
        return { instances: rows, ...(hold && { emptyProtectionMs: grace }) }
      },
      {
        update: ({ instances, emptyProtectionMs }) =>
          update(
            instances.map((instance) => ({
              ...instance,
              metadata: { ...instance.metadata }
            })),
            emptyProtectionMs
          ),
        error,
        onChecked: snapshot => {
          if (!snapshot.emptyProtectionMs) onChecked?.()
        }
      }
    )
  }

  async register(
    instance: RegistryInstance,
    revision?: RegistryPublicationRevision
  ): Promise<RegistryRegistration> {
    if (this.closing) throw new Error('Nacos client is closed')
    const { identity, name, client } = this.registrationData(instance, revision)
    let lease = acquireNacosRegistration(identity, name, client)
    while ('drained' in lease) {
      await lease.drained.catch(() => undefined)
      if (this.closing) throw new Error('Nacos client is closed')
      lease = acquireNacosRegistration(identity, name, client)
    }
    const { release, update } = lease
    let stopping: Promise<void> | undefined
    const stop = () =>
      (stopping ??= release().finally(() => {
        this.registrations.delete(stop)
      }))
    this.registrations.add(stop)
    try {
      await lease.ready
    } catch (error) {
      this.registrations.delete(stop)
      throw error
    }
    if (stopping) {
      await stopping
      throw new Error('Nacos client is closed')
    }
    return Object.assign(stop, {
      update: async (instance: RegistryInstance, nextRevision?: RegistryPublicationRevision) => {
        if (stopping || this.closing) throw new Error('Nacos registration is closed')
        if (nextRevision?.publisher !== revision?.publisher)
          throw new Error('cannot change the publisher of a Nacos registration')
        const next = this.registrationData(instance, nextRevision)
        if (next.identity !== identity)
          throw new Error('cannot change the identity of a Nacos registration')
        await update(next.client)
      }
    })
  }

  private registrationData(instance: RegistryInstance, revision?: RegistryPublicationRevision) {
    const metadata = Object.fromEntries(
      Object.keys(instance.metadata)
        .sort(compareJavaStrings)
        .map((name) => [name, instance.metadata[name]])
    )
    const published = { ...instance, metadata }
    const key = {
      serviceName: published.application,
      groupName: this.namingGroup,
      namespaceId: this.namespace,
      clusterName: this.cluster,
      ip: published.host,
      port: String(published.port),
      ephemeral: 'true'
    }
    const params = (instance: RegistryInstance) => ({
      ...key,
      enabled: String(instance.enabled),
      healthy: String(instance.healthy),
      weight: String(instance.weight),
      metadata: JSON.stringify(instance.metadata)
    })
    // The HTTP server keys ephemeral registrations by IP/port and service.
    // The cluster is part of the published data and cannot create another owner.
    const namespace = this.namespace || 'public'
    const identity = JSON.stringify([
      namespace,
      key.groupName,
      key.serviceName,
      key.ip,
      key.port
    ])
    const name = `${namespace}/${key.groupName}/${key.serviceName} (${key.ip}:${key.port})`
    const initial = params(published)
    const client: RegistrationClient = {
      owner: this,
      endpoints: this.endpoints.map((endpoint) => endpoint.href),
      instance: published,
      revision,
      cluster: key.clusterName,
      data: JSON.stringify([
        key.clusterName,
        initial.enabled,
        initial.healthy,
        initial.weight,
        initial.metadata
      ]),
      credentials: createHash('sha256')
        .update(
          JSON.stringify([
            this.runtimeSession?.username,
            this.runtimeSession?.password
          ])
        )
        .digest('hex'),
      canCancelRenewal: this.version === 'v3',
      retryIntervalMs: Math.max(1000, Math.min(5000, this.pollIntervalMs)),
      publish: (
        operation: 'register' | 'reregister',
        onAmbiguousWrite: () => void,
        latest = published
      ) => this.changeInstance('POST', params(latest), { operation, onAmbiguousWrite }),
      renew: (signal, latest = published) => this.renew(key, latest, signal),
      stillPublished: this.version === 'v3' && published.metadata[metadataRevisionKey]
        ? (previous, signal) => this.stillPublished(previous, signal)
        : undefined,
      withdraw: () => this.changeInstance('DELETE', key)
    }
    return { identity, name, client }
  }

  private async stillPublished(previous: RegistryInstance, signal: AbortSignal): Promise<boolean> {
    const revision = previous.metadata[metadataRevisionKey]
    if (!revision) return false
    const result = await this.readResult<{ hosts: NacosInstance[] } | NacosInstance[]>(
      'GET', this.namingPath + '/list', {
        namespaceId: this.namespace, serviceName: previous.application,
        groupName: this.namingGroup, clusterName: this.cluster
      }, { missingCode: 21002, signal })
    const data = result?.data
    const rows = Array.isArray(data) ? data : data?.hosts
    if (!Array.isArray(rows)) return false
    const matches = rows.filter(row => row?.ip === previous.host && row.port === previous.port)
    if (matches.length !== 1) return false
    const [row] = matches
    return row.enabled !== false && row.healthy !== false && row.metadata?.[metadataRevisionKey] === revision &&
      (row.weight === undefined || row.weight === previous.weight) &&
      Object.entries(previous.metadata).every(([key, value]) => row.metadata?.[key] === value)
  }

  private async changeInstance(
    method: 'POST' | 'DELETE',
    params: Record<string, string>,
    options: NacosRequestOptions = {}
  ): Promise<void> {
    if (this.version === 'v1') {
      const response = await this.send(method, this.namingPath, params, {
        ...options,
        missingCode: method === 'DELETE' ? 404 : undefined
      })
      if (response !== undefined && response !== 'ok') {
        options.onAmbiguousWrite?.()
        throw new Error('Nacos returned an invalid instance operation result')
      }
      return
    }
    await this.readResult(method, this.namingPath, params, {
      ...options,
      missingCode: method === 'DELETE' ? 21003 : undefined
    })
  }

  private async renew(
    key: Record<string, string>,
    instance: RegistryInstance,
    signal?: AbortSignal
  ): Promise<number> {
    if (this.version === 'v3') {
      const result = await this.readResult(
        'POST',
        this.namingPath,
        {
          ...key,
          heartBeat: 'true'
        },
        { missingCode: 21003, signal }
      )
      return result ? 5000 : 0
    }
    const serviceName = `${this.namingGroup}@@${instance.application}`
    const path = `${this.namingPath}/beat`
    const content = await this.send(
      'PUT',
      path,
      {
        ...key,
        serviceName: this.version === 'v2' ? serviceName : instance.application,
        beat: JSON.stringify({
          ip: instance.host,
          port: instance.port,
          cluster: this.cluster,
          serviceName,
          weight: instance.weight,
          metadata: instance.metadata,
          scheduled: true
        })
      },
      { missingCode: this.version === 'v1' ? 404 : undefined }
    )
    if (!content) return 0
    const { code, clientBeatInterval } = JSON.parse(content) as {
      code: number
      clientBeatInterval?: number
    }
    if (code === 20404) return 0
    if (code !== 10200) throw new NacosHttpError(200, 'PUT', path, code)
    return clientBeatInterval && clientBeatInterval >= 1000
      ? clientBeatInterval
      : 5000
  }

  watchApplications(
    service: string,
    update: (apps: string[]) => void,
    error: WatchError,
    onChecked?: () => void
  ): StopWatching {
    let previous: string | undefined
    return this.watchConfigValue('mapping', service, {
      update(content) {
        const apps = applications(content)
        const fingerprint = JSON.stringify(apps)
        if (fingerprint === previous) return
        update(apps)
        previous = fingerprint
      },
      error(reason) {
        previous = undefined
        error(reason)
      },
      onChecked
    })
  }

  async addApplication(service: string, app: string): Promise<void> {
    await this.updateConfig('mapping', service, (content) => {
      const names = applications(content)
      return names.includes(app) ? undefined : [...names, app].sort(compareJavaStrings).join(',')
    })
  }

  private async updateConfig(
    group: string,
    key: string,
    update: (existing: string | undefined) => string | undefined
  ): Promise<void> {
    let createFailure: NacosHttpError | undefined
    for (let attempt = 0; attempt <= 12; attempt++) {
      if (attempt > 0) {
        // Nacos reads from a cache that may lag a successful concurrent write.
        await delay(Math.min(20 * 2 ** (attempt - 1), 200) + randomInt(20))
      }
      let existing: string | undefined
      try {
        existing = await this.getConfig(group, key)
      } catch (error) {
        // Config reads may return 409 while the local cache applies a revision.
        if (error instanceof NacosHttpError && error.status === 409) continue
        throw error
      }
      if (existing !== undefined) createFailure = undefined
      const next = update(existing)
      if (next === undefined) return
      if (attempt === 12) break
      if (createFailure) continue
      const version =
        existing === undefined
          ? '0'
          : javaInteropDigest(existing).toString('hex')
      try {
        await this.publishConfig(group, key, next, version)
        // Confirm the value in the next read before registering the instance.
      } catch (error) {
        if (
          this.version === 'v3' &&
          existing === undefined &&
          error instanceof NacosHttpError &&
          error.status === 500 &&
          error.code === 10002
        ) {
          // PostgreSQL can report a concurrent first insert as a data access error.
          // Retry the CAS only after a read confirms another writer created the key.
          createFailure = error
        } else {
          throw error
        }
      }
    }
    throw (
      createFailure ??
      new Error(`could not update Nacos config ${key} in group ${group}`)
    )
  }

  getMetadata(
    app: string,
    revision: string,
    signal?: AbortSignal
  ): Promise<string | undefined> {
    return this.getConfig(revision, app, signal)
  }

  async putMetadata(
    app: string,
    revision: string,
    data: string
  ): Promise<void> {
    await this.updateConfig(revision, app, (existing) => {
      if (existing === undefined) return data
      if (existing !== data)
        throw new Error(
          `metadata revision conflict for ${app} revision ${revision}`
        )
      return undefined
    })
  }

  async getConfig(
    group: string,
    key: string,
    signal?: AbortSignal
  ): Promise<string | undefined> {
    const params = this.configParams(group, key)
    if (this.version === 'v1')
      return this.send('GET', this.configPath, params, {
        missingCode: 404,
        signal
      })
    const result = await this.readResult<string | { content: string }>(
      'GET',
      this.configPath,
      params,
      { missingCode: 20004, signal }
    )
    if (!result) return
    const content =
      typeof result.data === 'string' ? result.data : result.data?.content
    if (typeof content !== 'string')
      throw new Error('Nacos returned an invalid config response')
    return content
  }

  watchConfig(
    group: string,
    key: string,
    update: (value: string | undefined) => void,
    error: WatchError
  ): StopWatching {
    return this.watchConfigValue(group, key, { update, error })
  }

  close(): Promise<void> {
    return (this.closing ??= this.closeRegistry())
  }

  private async closeRegistry(): Promise<void> {
    this.instanceWatches.close()
    this.configWatches.close()
    const failures = await Promise.allSettled(
      [...this.registrations].map((stop) => stop())
    )
    this.closed = true
    const error = new Error('Nacos client is closed')
    for (const session of [this.runtimeSession, this.writerSession]) {
      if (session?.login) abortWithReason(session.login.controller, error)
    }
    this.agent.destroy()
    const failure = failures.find((result) => result.status === 'rejected')
    if (failure?.status === 'rejected') throw failure.reason
  }

  private watchConfigValue(
    group: string,
    key: string,
    listener: {
      update(value?: string): void
      error: WatchError
      onChecked?: () => void
    }
  ): StopWatching {
    return this.configWatches.subscribe(
      JSON.stringify([group, key]),
      (signal) => this.getConfig(group, key, signal),
      listener
    )
  }

  private async publishConfig(
    group: string,
    key: string,
    content: string,
    casMd5?: string
  ): Promise<boolean> {
    const params = { ...this.configParams(group, key), content }
    if (this.version === 'v1')
      return (
        (await this.send('POST', this.configPath, params, { casMd5 })) ===
        'true'
      )
    if (this.version === 'v3' && !this.writerSession)
      throw new Error(
        'publishing Dubbo metadata to Nacos v3 requires nacosConfigWriter'
      )
    const path = this.version === 'v3' ? '/v3/admin/cs/config' : this.configPath
    const result = await this.readResult<boolean>('POST', path, params, {
      casMd5,
      session: this.writerSession
    })
    return result?.data === true
  }

  private configParams(group: string, dataId: string): Record<string, string> {
    if (this.version === 'v3')
      return { dataId, groupName: group, namespaceId: this.namespace }
    const namespace = this.namespace === 'public' ? '' : this.namespace
    if (this.version === 'v2') return { dataId, group, namespaceId: namespace }
    return { dataId, group, tenant: namespace }
  }

  private async readResult<T>(
    method: string,
    path: string,
    params: Record<string, string>,
    options: NacosRequestOptions = {}
  ): Promise<NacosResult<T> | undefined> {
    const content = await this.send(method, path, params, options)
    if (content === undefined) return
    const result = decodeResult<T>(content)
    if (!result) {
      options.onAmbiguousWrite?.()
      throw new Error(
        `Nacos ${method} ${path} returned an invalid JSON envelope`
      )
    }
    const { code } = result
    if (
      code === options.missingCode ||
      (code === 20005 && options.casMd5 !== undefined)
    )
      return
    if (code !== 0)
      throw new NacosHttpError(
        code === 403 || code === 20002 ? 403 : 200,
        method,
        path,
        code
      )
    return result
  }

  private async send(
    method: string,
    path: string,
    params: Record<string, string> = {},
    options: NacosRequestOptions = {}
  ): Promise<string | undefined> {
    if (this.closed) throw new Error('Nacos client is closed')
    const { signal } = options
    if (signal?.aborted) throw getAbortSignalReason(signal)
    const exchange = (token?: string) => {
      if (signal?.aborted) throw getAbortSignalReason(signal)
      if (this.closed) throw new Error('Nacos client is closed')
      return this.exchange(method, path, params, options, token)
    }
    const session = options.session ?? this.runtimeSession
    if (session) {
      const auth = await this.authenticate(session, signal)
      try {
        return await exchange(auth.token)
      } catch (error) {
        if (
          signal?.aborted ||
          this.closed ||
          !(error instanceof NacosHttpError) ||
          (error.status !== 401 && error.status !== 403)
        )
          throw error
        // A refresh can return the same token string. Only retire the login this request used.
        if (session.auth === auth) session.auth = undefined
      }
      return exchange((await this.authenticate(session, signal)).token)
    }
    return exchange()
  }

  private async authenticate(
    session: NacosSession,
    signal?: AbortSignal
  ): Promise<NacosCredentials> {
    if (signal?.aborted) throw getAbortSignalReason(signal)
    if (session.auth && session.auth.expiresAt > Date.now())
      return session.auth
    const login = (session.login ??= this.startLogin(session))
    return new Promise((resolve, reject) => {
      const complete = (result: NacosLoginResult) => {
        signal?.removeEventListener('abort', cancel)
        login.waiters.delete(complete)
        if ('auth' in result) resolve(result.auth)
        else reject(result.error)
      }
      const cancel = () => {
        complete({ error: signal && getAbortSignalReason(signal) })
        if (login.waiters.size === 0 && session.login === login) {
          session.login = undefined
          login.controller.abort()
        }
      }
      login.waiters.add(complete)
      signal?.addEventListener('abort', cancel, { once: true })
    })
  }

  private startLogin(session: NacosSession): NacosLogin {
    const login: NacosLogin = { controller: new AbortController(), waiters: new Set() }
    const path = this.version === 'v3' ? '/v3/auth/user/login' : '/v1/auth/users/login'
    const finish = (result: NacosLoginResult) => {
      if (session.login !== login) return
      session.login = undefined
      if (login.controller.signal.aborted)
        result = { error: getAbortSignalReason(login.controller.signal) }
      if ('auth' in result) session.auth = result.auth
      for (const complete of login.waiters) complete(result)
    }
    void this.exchange(
      'POST', path,
      { username: session.username, password: session.password },
      { signal: login.controller.signal }
    )
      .then((content): NacosCredentials => {
        const { accessToken, tokenTtl } = JSON.parse(content ?? '{}') as {
          accessToken?: string
          tokenTtl?: number
        }
        if (!accessToken)
          throw new Error('Nacos login returned no access token')
        return {
          token: accessToken,
          expiresAt: Date.now() + (tokenTtl ?? 60) * 800
        }
      })
      .then((auth) => finish({ auth }), (error: unknown) => finish({ error }))
    return login
  }

  private async exchange(
    method: string,
    path: string,
    params: Record<string, string>,
    options: NacosRequestOptions,
    token?: string
  ): Promise<string | undefined> {
    if (this.closed) throw new Error('Nacos client is closed')
    const deadline = Date.now() + this.timeoutMs
    const start = this.preferredServer
    let failure: unknown
    for (let offset = 0; offset < this.endpoints.length; offset++) {
      if (options.signal?.aborted) throw getAbortSignalReason(options.signal)
      const index = (start + offset) % this.endpoints.length
      const endpoint = this.endpoints[index]
      const remaining = deadline - Date.now()
      if (remaining <= 0 && offset > 0) break
      const budget = Math.max(
        1,
        Math.floor(remaining / (this.endpoints.length - offset))
      )
      const startedAt = this.observe ? Date.now() : 0
      try {
        const response = await this.exchangeWith(
          endpoint,
          method,
          path,
          params,
          options,
          budget,
          token
        )
        if (options.signal?.aborted) throw getAbortSignalReason(options.signal)
        if (this.observe)
          this.observe({
            operation:
              options.operation ?? requestOperation(method, path, params),
            outcome: requestOutcome(this.version, options, response),
            durationMs: Date.now() - startedAt,
            server: endpoint.origin
          })
        this.preferredServer = index
        return response
      } catch (error) {
        if (options.signal?.aborted) throw getAbortSignalReason(options.signal)
        if (this.closed) throw new Error('Nacos client is closed')
        if (this.observe)
          this.observe({
            operation:
              options.operation ?? requestOperation(method, path, params),
            outcome: requestFailure(error),
            durationMs: Date.now() - startedAt,
            server: endpoint.origin
          })
        const status = error instanceof NacosHttpError ? error.status : 0
        if (error instanceof NacosUnavailable || status >= 500)
          options.onAmbiguousWrite?.()
        if (
          !(error instanceof NacosUnavailable) &&
          ![502, 503, 504].includes(status)
        )
          throw error
        failure = error
      }
    }
    throw failure
  }

  private exchangeWith(
    endpoint: URL,
    method: string,
    path: string,
    params: Record<string, string>,
    options: NacosRequestOptions,
    timeoutMs: number,
    token?: string
  ): Promise<string | undefined> {
    const url = new URL(endpoint)
    url.pathname += path
    const form = new URLSearchParams(
      token && this.version !== 'v3'
        ? { ...params, accessToken: token }
        : params
    ).toString()
    const body = method === 'POST' || method === 'PUT' ? form : undefined
    const headers: http.OutgoingHttpHeaders = {}
    if (token && this.version === 'v3') headers.accessToken = token
    if (options.casMd5 !== undefined) headers.casMd5 = options.casMd5
    if (body === undefined) {
      url.search = form
    } else {
      headers['Content-Type'] = 'application/x-www-form-urlencoded'
      headers['Content-Length'] = Buffer.byteLength(body)
    }
    return new Promise((resolve, reject) => {
      const { signal } = options
      const request = this.request(
        url,
        {
          method,
          agent: this.agent,
          headers
        },
        (response) => {
          const status = response.statusCode ?? 500
          if (status === 404 && options.missingCode === 404) {
            response.resume()
            resolve(undefined)
            return
          }
          const chunks: Buffer[] = []
          let length = 0
          response.on('data', (chunk: Buffer) => {
            length += chunk.length
            if (length > 8 * 1024 * 1024) {
              reject(new Error('Nacos response exceeded the size limit'))
              request.destroy()
            } else chunks.push(chunk)
          })
          response.once('end', () => {
            const content = Buffer.concat(chunks).toString('utf8')
            if (status >= 200 && status < 300) {
              resolve(content)
              return
            }
            const code = decodeResult(content)?.code
            if (code !== undefined && code === options.missingCode) {
              resolve(undefined)
              return
            }
            if (
              options.casMd5 !== undefined &&
              (code === 20005 ||
                (this.version === 'v1' &&
                  (status === 409 ||
                    (status === 500 &&
                      content.includes(
                        'Cas publish fail, server md5 may have changed.'
                      )))))
            ) {
              resolve(undefined)
              return
            }
            reject(new NacosHttpError(status, method, path, code))
          })
          response.once('error', (error) =>
            reject(new NacosUnavailable(method, path, error))
          )
        }
      )
      const deadline = setTimeout(() => {
        const error = new NacosUnavailable(method, path)
        reject(error)
        request.destroy(error)
      }, timeoutMs).unref()
      const cleanup = () => {
        clearTimeout(deadline)
        signal?.removeEventListener('abort', abort)
      }
      const abort = () => {
        cleanup()
        reject(signal?.reason)
        request.destroy()
      }
      request.once('close', cleanup)
      request.once('error', (error) =>
        reject(
          error instanceof NacosUnavailable
            ? error
            : new NacosUnavailable(method, path, error)
        )
      )
      // Node 16 can drop http.request's signal listener when the request
      // finishes writing, while the response is still in flight.
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
      else request.end(body)
    })
  }
}

class NacosHttpError extends Error {
  constructor(
    readonly status: number,
    method: string,
    path: string,
    readonly code?: number
  ) {
    super(
      `Nacos ${method} ${path} returned HTTP ${status}${
        code === undefined ? '' : ` (code ${code})`
      }`
    )
  }
}

class NacosUnavailable extends Error {
  constructor(method: string, path: string, readonly cause?: unknown) {
    super(
      `Nacos ${method} ${path} ${cause ? 'connection failed' : 'timed out'}`
    )
  }
}

function requestOperation(
  method: string,
  path: string,
  params: Record<string, string>
): RegistryRequestObservation['operation'] {
  if (path.endsWith('/readiness')) return 'readiness'
  if (path.endsWith('/login')) return 'authenticate'
  if (path.endsWith('/list')) return 'list'
  if (/\/cs\/configs?$/.test(path))
    return method === 'GET' ? 'readConfig' : 'writeConfig'
  if (method === 'DELETE') return 'deregister'
  if (path.endsWith('/beat') || params.heartBeat === 'true') return 'renew'
  return 'register'
}

function requestOutcome(
  version: string,
  options: NacosRequestOptions,
  content?: string
): RegistryRequestObservation['outcome'] {
  if (content === undefined)
    return options.casMd5 === undefined ? 'missing' : 'conflict'
  if (version === 'v1' && !options.operation && !options.missingCode)
    return 'ok'
  const code = decodeResult(content)?.code
  if (code === undefined || code === 0 || code === 10200) return 'ok'
  if (code === 20005) return 'conflict'
  if ([20004, 20404, 21002, 21003].includes(code)) return 'missing'
  if ([401, 403, 20002].includes(code)) return 'permission'
  return 'error'
}

function requestFailure(error: unknown): RegistryRequestObservation['outcome'] {
  if (error instanceof NacosHttpError && [401, 403].includes(error.status))
    return 'permission'
  if (error instanceof NacosUnavailable && !error.cause) return 'timeout'
  return 'error'
}

function decodeResult<T>(content: string): NacosResult<T> | undefined {
  try {
    const result = JSON.parse(content) as NacosResult<T> | null
    return typeof result?.code === 'number' ? result : undefined
  } catch {
    return undefined
  }
}
