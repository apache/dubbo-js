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

import { createPrivateKey, randomInt, X509Certificate } from 'node:crypto'
import { Socket, createConnection, isIP } from 'node:net'
import { TLSSocket, connect as connectTls, createSecureContext } from 'node:tls'
import type { ConnectionOptions as TlsConnectionOptions } from 'node:tls'
import {
  Agent as HttpAgent,
  ClientRequest,
  globalAgent as httpAgent,
  request as requestHttp
} from 'node:http'
import {
  Agent as HttpsAgent,
  globalAgent as httpsAgent,
  request as requestHttps
} from 'node:https'
import type { RequestOptions } from 'node:https'
import { urlToHttpOptions } from 'node:url'
import { Code, DubboError } from '@apachedubbo/dubbo'
import type { Transport } from '@apachedubbo/dubbo'
import { createHttpTransport } from '../dubbo-transport.js'
import { isCustomType, type TripleCodec, type CustomContentType, type IdlContentType, type UnaryContentType } from '@apachedubbo/dubbo/protocol'
import { createTripleTransport } from '../grpc-transport.js'
import type { TripleTransportOptions } from '../grpc-transport.js'
import { connectionSetupErrorCodes, Http2ResponseStartedError, Http2SessionClosedError } from '../node-error.js'
import { Http2SessionManager } from '../http2-session-manager.js'
import type { Http2SessionOptions } from '../http2-session-manager.js'
import type { ServiceEndpoint } from './metadata.js'

const clientTlsKeys = [
  'ca', 'cert', 'key', 'pfx', 'passphrase', 'servername', 'checkServerIdentity',
  'minVersion', 'maxVersion', 'rejectUnauthorized'
] as const
export type ClientTlsOptions = Pick<TlsConnectionOptions, typeof clientTlsKeys[number]>

export interface ConnectionOptions extends Http2SessionOptions {
  tcpKeepAliveMs?: number
  tcpNoDelay?: boolean
  maxConnections?: number
  /** Maximum shared Triple sessions per origin and TLS profile. Opened on demand. */
  maxConnectionsPerAddress?: number
  maxConcurrentCallsPerConnection?: number
  failureThreshold?: number
  recoveryInitialDelayMs?: number
  recoveryMaxDelayMs?: number
  nodeOptions?: TripleTransportOptions['nodeOptions']
  tls?: ClientTlsOptions
  readMaxBytes?: number
  writeMaxBytes?: number
}

export interface ConnectionStatus {
  url: string
  httpVersion: '1.1' | '2'
  state: ReturnType<Http2SessionManager['state']>
  pooled: boolean
  activeCalls: number
  /** Zero-based index within a managed Triple pool. */
  sessionIndex?: number
  isolated?: boolean
  consecutiveFailures: number
  retryAt?: number
}

type HttpJsonOptions = Omit<RequestOptions, 'signal'>

interface HttpJsonProfile {
  id: number
  httpVersion: '1.1'
  options: HttpJsonOptions
  isolated?: boolean
}

interface SessionGroup {
  limit: number
  slots: TripleProfile[]
}

interface TripleProfile {
  id: number
  httpVersion: '2'
  tls: ClientTlsOptions
  group?: SessionGroup
  sessionIndex?: number
  isolated?: boolean
}

export type ConnectionMode = boolean | HttpJsonProfile | TripleProfile

export function usesHttp1(mode: ConnectionMode): mode is true | HttpJsonProfile {
  return mode === true || (typeof mode === 'object' && mode.httpVersion === '1.1')
}

function groupOf(mode: ConnectionMode): SessionGroup | undefined {
  return typeof mode === 'object' && mode.httpVersion === '2' ? mode.group : undefined
}

function slots(mode: ConnectionMode): readonly ConnectionMode[] {
  return groupOf(mode)?.slots ?? [mode]
}

interface ConnectionTarget {
  url: string
  mode: ConnectionMode
}

interface ConnectionFailure extends ConnectionTarget {
  count: number
  retryAt: number
}

function status(
  target: ConnectionTarget,
  entry: Connection | undefined,
  failure: ConnectionFailure | undefined
): ConnectionStatus {
  const http1 = usesHttp1(target.mode)
  const state = entry?.state() ?? 'error'
  return {
    url: target.url,
    httpVersion: http1 ? '1.1' : '2',
    state:
      http1 && failure?.retryAt && state !== 'connecting'
        ? 'error'
        : state,
    pooled: entry !== undefined,
    activeCalls: entry?.active ?? 0,
    ...(typeof target.mode === 'object' && target.mode.isolated ? { isolated: true } : {}),
    ...(typeof target.mode === 'object' && target.mode.httpVersion === '2' &&
      target.mode.sessionIndex !== undefined ? { sessionIndex: target.mode.sessionIndex } : {}),
    consecutiveFailures: failure?.count ?? 0,
    retryAt: failure?.retryAt || undefined
  }
}

const networkCodes = new Set([
  ...connectionSetupErrorCodes,
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED',
  'ERR_SSL_TLSV1_ALERT_UNKNOWN_CA',
  'ERR_SSL_SSLV3_ALERT_BAD_CERTIFICATE',
  'ERR_HTTP2_STREAM_CANCEL',
  'ERR_HTTP2_INVALID_SESSION',
  'ERR_HTTP2_GOAWAY_SESSION',
  'ERR_HTTP2_SESSION_ERROR',
  'ERR_HTTP2_ERROR'
])

export function isConnectionFailure(reason: unknown): boolean {
  if (reason instanceof Http2ResponseStartedError) reason = reason.cause
  return (
    reason instanceof Http2SessionClosedError ||
    hasErrorCode(reason, networkCodes)
  )
}

export function isConnectionSetupFailure(reason: unknown): boolean {
  return hasErrorCode(reason, connectionSetupErrorCodes)
}

function hasErrorCode(reason: unknown, codes: ReadonlySet<string>): boolean {
  for (
    let error = reason, depth = 0;
    error instanceof Error && depth < 5;
    depth++
  ) {
    if (codes.has(String((error as NodeJS.ErrnoException).code))) return true
    error = (error as Error & { cause?: unknown }).cause
  }
  return false
}

export function assertPositive(value: number, property: string): void {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) {
    throw new DubboError(
      `${property} must be a positive integer up to 2147483647`,
      Code.InvalidArgument
    )
  }
}

interface ConnectionCheck {
  candidates(): readonly ServiceEndpoint[] | undefined
  mode: ConnectionMode
}

export class Connections {
  private readonly entries = new Map<string, Connection>()
  private readonly draining = new Map<Connection, NodeJS.Timeout>()
  private readonly failures = new Map<string, ConnectionFailure>()
  private readonly retained = new Map<string, number>()
  // Retained targets can keep their verification after an idle pool entry is evicted.
  private readonly verified = new Map<string, string>()
  private readonly checks = new Set<ConnectionCheck>()
  private readonly probes = new Set<Connection>()
  private readonly availabilityListeners = new Set<() => void>()
  private readonly endpointListeners = new Map<string, Set<() => void>>()
  private readonly poolSlotListeners = new Set<() => void>()
  private readonly tlsProfiles = new WeakMap<
    ClientTlsOptions,
    { triple: TripleProfile; json: HttpJsonProfile }
  >()
  private readonly timer: NodeJS.Timeout
  private closed = false
  private nextProfile = 0
  private readonly maxProbes: number
  private readonly maxConnections: number
  private readonly perAddress: number
  private sharedTriple?: TripleProfile
  private readonly maxCalls: number
  private readonly threshold: number
  private readonly initialDelay: number
  private readonly maxDelay: number

  constructor(
    private readonly options: ConnectionOptions,
    private readonly onHealth?: (
      action: 'quarantined' | 'recovered',
      connection: ConnectionStatus
    ) => void,
    private readonly onGoAway?: (
      url: string,
      errorCode: number,
      lastStreamId: number
    ) => void
  ) {
    this.maxConnections = options.maxConnections ?? 256
    this.perAddress = options.maxConnectionsPerAddress ?? 1
    this.maxProbes = Math.min(8, this.maxConnections)
    this.maxCalls = options.maxConcurrentCallsPerConnection ?? 100
    this.threshold = options.failureThreshold ?? 1
    this.initialDelay = options.recoveryInitialDelayMs ?? 500
    this.maxDelay = options.recoveryMaxDelayMs ?? 30_000
    const positive = {
      connectTimeoutMs: options.connectTimeoutMs ?? 3000,
      idleConnectionTimeoutMs: options.idleConnectionTimeoutMs ?? 900_000,
      pingIntervalMs: options.pingIntervalMs ?? 1,
      pingTimeoutMs: options.pingTimeoutMs ?? 15_000,
      maxConnections: this.maxConnections,
      maxConnectionsPerAddress: this.perAddress,
      maxConcurrentCallsPerConnection: this.maxCalls,
      failureThreshold: this.threshold,
      recoveryInitialDelayMs: this.initialDelay,
      recoveryMaxDelayMs: this.maxDelay
    }
    for (const [key, value] of Object.entries(positive))
      assertPositive(value, key)
    if (options.tcpKeepAliveMs !== undefined && options.tcpKeepAliveMs !== 0) {
      assertPositive(options.tcpKeepAliveMs, 'tcpKeepAliveMs')
    }
    if (this.initialDelay > this.maxDelay)
      throw new Error('recovery delay exceeds its maximum')
    this.timer = setInterval(
      () => {
        this.recover()
        // Also revisit setup failures below the quarantine threshold.
        for (const listener of this.availabilityListeners) listener()
      },
      Math.min(1000, this.initialDelay)
    ).unref()
  }

  status(): ConnectionStatus[] {
    const result = [...this.entries.values()].map((entry) =>
      status(entry, entry, this.failures.get(entry.key))
    )
    for (const [key, failure] of this.failures) {
      if (!this.entries.has(key))
        result.push(status(failure, undefined, failure))
    }
    for (const entry of this.draining.keys()) {
      result.push({ ...status(entry, undefined, undefined), state: 'draining', activeCalls: entry.active })
    }
    return result
  }

  rotateTls(patch: ClientTlsOptions, drainTimeoutMs: number): void {
    if (this.closed) throw new DubboError('connection pool is closed', Code.FailedPrecondition)
    assertPositive(drainTimeoutMs, 'drainTimeoutMs')
    const tls = { ...this.options.tls, ...patch }
    try {
      validateCertificateAuthorities(patch.ca)
      if (tls.checkServerIdentity !== undefined && typeof tls.checkServerIdentity !== 'function')
        throw new Error('expected a TLS identity verifier')
      if (tls.key && tls.cert && !tls.pfx && !Array.isArray(tls.key) && !Array.isArray(tls.cert)) {
        const key = createPrivateKey({ key: tls.key, passphrase: tls.passphrase })
        if (!new X509Certificate(tls.cert).checkPrivateKey(key))
          throw new Error('client certificate does not match its private key')
      }
      createSecureContext(tls)
    } catch (cause) {
      throw new DubboError('invalid client TLS settings', Code.InvalidArgument, undefined, undefined, cause)
    }
    this.options.tls = tls
    for (const [key, url] of this.verified) if (isTls(url)) this.verified.delete(key)
    for (const [key, failure] of this.failures) if (isTls(failure.url)) this.failures.delete(key)
    for (const [key, entry] of this.entries) {
      if (!isTls(entry.url)) continue
      this.entries.delete(key)
      if (entry.active) {
        this.draining.set(entry, setTimeout(() => this.finishDraining(entry), drainTimeoutMs).unref())
        entry.retire()
        entry.cancelOpening?.(new DubboError('client TLS settings changed', Code.Unavailable))
      } else entry.close()
    }
    for (const listener of this.availabilityListeners) listener()
  }

  isCurrent(entry: Connection): boolean {
    return this.entries.get(entry.key) === entry
  }

  triple(tls?: ClientTlsOptions, connections = 0, isolate = false): ConnectionMode {
    if (connections !== 0) assertPositive(connections, 'connections')
    const isolated = isolate || connections > 0
    const limit = Math.min(connections || this.perAddress, this.maxConnections)
    if (!isolated && !tls && limit === 1) return false
    const root: TripleProfile = isolated
      ? { id: ++this.nextProfile, httpVersion: '2', tls: { ...tls }, isolated }
      : tls ? this.tlsProfile(tls).triple
        : this.sharedTriple ??= { id: ++this.nextProfile, httpVersion: '2', tls: {} }
    if (limit > 1 && !root.group) {
      root.group = { limit, slots: [root] }
      root.sessionIndex = 0
    }
    return root
  }

  httpJson(options?: HttpJsonOptions, tls?: ClientTlsOptions, isolated = false): ConnectionMode {
    if (isolated && options?.agent)
      throw new DubboError('isolated HTTP JSON references cannot share a custom agent', Code.InvalidArgument)
    if (isolated || (options && Object.keys(options).length)) {
      return {
        id: ++this.nextProfile,
        httpVersion: '1.1',
        isolated,
        options: { ...tls, ...options }
      }
    }
    return tls ? this.tlsProfile(tls).json : true
  }

  private tlsProfile(tls: ClientTlsOptions) {
    const existing = this.tlsProfiles.get(tls)
    if (existing) return existing
    const id = ++this.nextProfile
    const settings = { ...tls }
    const profile = {
      triple: { id, httpVersion: '2', tls: settings },
      json: { id, httpVersion: '1.1', options: settings }
    } as const
    this.tlsProfiles.set(tls, profile)
    return profile
  }

  available(endpoint: ServiceEndpoint, mode: ConnectionMode): boolean {
    return this.verifiedKey(endpoint, mode) !== undefined
  }

  private verifiedKey(endpoint: ServiceEndpoint, mode: ConnectionMode): string | undefined {
    let previous: string | undefined
    for (const slot of slots(mode)) {
      const key = connectionKey(endpoint.url, slot)
      if (!this.verified.has(key) || this.failures.get(key)?.retryAt) continue
      const state = this.entries.get(key)?.state()
      if (state === 'open' || state === 'idle') return key
      if (state !== 'error') previous = key
    }
    return previous
  }

  hasReadyConnection(endpoint: ServiceEndpoint, mode: ConnectionMode): boolean {
    return slots(mode).some(slot => {
      const key = connectionKey(endpoint.url, slot)
      const entry = this.entries.get(key)
      const state = entry?.state()
      return entry !== undefined && entry.active < this.maxCalls && !this.failures.get(key)?.retryAt &&
        (state === 'open' || state === 'idle') && (usesHttp1(slot) || entry.manager.hasRequestCapacity())
    })
  }

  monitor(
    candidates: ConnectionCheck['candidates'],
    mode: ConnectionMode
  ): () => void {
    const check = { candidates, mode }
    this.checks.add(check)
    return () => this.checks.delete(check)
  }

  observe(
    mode?: ConnectionMode
  ): (endpoints: readonly ServiceEndpoint[]) => void {
    const modes = mode === undefined ? [this.triple(), true] : [mode]
    let previous = new Map<string, ConnectionTarget>()
    return (endpoints) => {
      if (this.closed) return
      const keys = new Map(
        endpoints.flatMap(({ url }) =>
          modes.map((item) => [connectionKey(url, item), { url, mode: item }] as const)
        )
      )
      for (const [key, target] of previous) {
        if (keys.has(key)) continue
        const count = this.retained.get(key) ?? 0
        if (count > 1) this.retained.set(key, count - 1)
        else {
          this.retained.delete(key)
          for (const slot of slots(target.mode)) {
            const id = connectionKey(target.url, slot)
            this.verified.delete(id)
            this.failures.delete(id)
            const entry = this.entries.get(id)
            if (entry) this.removeIfUnused(entry)
          }
        }
      }
      for (const key of keys.keys()) {
        if (!previous.has(key))
          this.retained.set(key, (this.retained.get(key) ?? 0) + 1)
      }
      previous = keys
    }
  }

  canAttempt(endpoint: ServiceEndpoint, mode: ConnectionMode): boolean {
    const group = groupOf(mode)
    if (group && group.slots.length < group.limit) return true
    return slots(mode).some(slot => {
      const key = connectionKey(endpoint.url, slot)
      const connection = this.entries.get(key)
      return !this.failures.get(key)?.retryAt &&
        (!connection || connection.active < this.maxCalls)
    })
  }

  watchAvailability(
    candidates: readonly ServiceEndpoint[],
    mode: ConnectionMode,
    waitingForPoolSlot: boolean,
    listener: () => void
  ): () => void {
    if (this.closed)
      throw new DubboError('connection pool is closed', Code.Unavailable)
    const keys = candidates.map(({ url }) => connectionKey(url, mode))
    for (const key of keys) {
      const listeners = this.endpointListeners.get(key) ?? new Set<() => void>()
      listeners.add(listener)
      this.endpointListeners.set(key, listeners)
    }
    if (keys.length) this.availabilityListeners.add(listener)
    if (waitingForPoolSlot) this.poolSlotListeners.add(listener)
    return () => {
      this.availabilityListeners.delete(listener)
      this.poolSlotListeners.delete(listener)
      for (const key of keys) {
        const listeners = this.endpointListeners.get(key)
        if (listeners?.delete(listener) && listeners.size === 0)
          this.endpointListeners.delete(key)
      }
    }
  }

  private notifyEndpoint(key: string): void {
    const listeners = this.endpointListeners.get(key)
    if (listeners) for (const listener of listeners) listener()
  }

  private notifyPoolSlot(): void {
    for (const listener of this.poolSlotListeners) listener()
  }

  prepare(
    endpoint: ServiceEndpoint,
    mode: ConnectionMode,
    preserve?: ReadonlySet<string>
  ): Connection | undefined {
    const group = groupOf(mode)
    if (group) {
      let unused: TripleProfile | undefined
      let ready: Connection | undefined
      let fallback: Connection | undefined
      for (const slot of group.slots) {
        const key = connectionKey(endpoint.url, slot)
        const entry = this.entries.get(key)
        if (entry) this.recordSessionError(entry)
        if (this.failures.get(key)?.retryAt) continue
        if (!entry) {
          unused ??= slot
          continue
        }
        if (entry.active >= this.maxCalls) continue
        if (entry.manager.hasImmediateCapacity(entry.active)) {
          if (!ready || entry.active < ready.active) ready = entry
        } else if (!entry.active && !entry.connecting && entry.state() === 'closed') {
          unused ??= slot
        } else if (!fallback || entry.active < fallback.active) fallback = entry
      }
      if (ready) return ready
      if (!unused && group.slots.length < group.limit) {
        unused = { ...group.slots[0], id: ++this.nextProfile, sessionIndex: group.slots.length }
        group.slots.push(unused)
      }
      // Prefer expansion to queuing. A busy global pool may still admit a queued stream.
      return (unused && this.getOrCreate(endpoint.url, unused, preserve)) || fallback
    }
    const key = connectionKey(endpoint.url, mode)
    if (this.failures.get(key)?.retryAt) return
    const entry = this.getOrCreate(endpoint.url, mode, preserve)
    if (!entry) return
    this.recordSessionError(entry)
    if (this.failures.get(key)?.retryAt || entry.active >= this.maxCalls) return
    return entry
  }

  private getOrCreate(
    url: string,
    mode: ConnectionMode,
    preserve?: ReadonlySet<string>
  ): Connection | undefined {
    if (this.closed) return
    const key = connectionKey(url, mode)
    const existing = this.entries.get(key)
    if (existing) return existing
    if (this.entries.size >= this.maxConnections ||
        this.entries.size + this.draining.size >= 2 * this.maxConnections) {
      const connections = [...this.entries.values()]
      // A handshake without a caller or check waiting for it can give up its slot.
      const idle = (item: Connection) => !item.active && !item.openingWaiters
      // An idle failed entry can give up its slot while its backoff stays in effect.
      const evicted =
        connections.find((item) => idle(item) && this.failures.has(item.key)) ??
        connections.find((item) => idle(item) && !preserve?.has(item.key)) ??
        (preserve
          ? connections.find(idle)
          : connections.find((item) => !item.active && this.probes.has(item)))
      if (!evicted) return
      this.recordSessionError(evicted)
      this.remove(evicted)
    }
    const options =
      this.onGoAway && !usesHttp1(mode)
        ? {
            ...this.options,
            onGoAway: (errorCode: number, lastStreamId: number) => {
              this.onGoAway?.(url, errorCode, lastStreamId)
              this.options.onGoAway?.(errorCode, lastStreamId)
            }
          }
        : { ...this.options }
    const ownerKey = connectionKey(url, groupOf(mode)?.slots[0] ?? mode)
    const entry = new Connection(url, options, mode, () => this.notifyEndpoint(ownerKey))
    this.entries.set(key, entry)
    return entry
  }

  async open(
    entry: Connection,
    waitForConnection?: (opening: Promise<void>) => Promise<void>
  ): Promise<void> {
    if (this.closed || !this.isCurrent(entry)) {
      throw new DubboError('connection pool is closed', Code.Unavailable)
    }
    if (!entry.connecting) {
      let opening = entry
        .connect()
        .then(() => this.verify(entry))
        .catch((error: unknown) => {
          this.fail(entry)
          const failure = DubboError.from(error, Code.Unavailable)
          if (failure !== error) failure.cause = error
          throw failure
        })
      if (isTls(entry.url) && !['open', 'idle'].includes(entry.state())) {
        const interrupted = new Promise<void>((_resolve, reject) => {
          entry.cancelOpening = reject
        })
        opening = Promise.race([opening, interrupted])
      }
      entry.connecting = opening.finally(() => {
        entry.connecting = undefined
        entry.cancelOpening = undefined
      })
    }
    entry.openingWaiters++
    try {
      await (waitForConnection?.(entry.connecting) ?? entry.connecting)
    } finally {
      if (--entry.openingWaiters === 0 && !entry.active) this.notifyPoolSlot()
    }
    if (!this.isCurrent(entry)) {
      throw new DubboError('connection was released', Code.Unavailable)
    }
  }

  release(entry: Connection, dispatched = true): void {
    const wasFull = entry.active === this.maxCalls
    entry.active--
    if (entry.active === 0 && this.draining.has(entry)) {
      this.finishDraining(entry)
      return
    }
    const removed = this.removeIfUnused(entry)
    if (dispatched || (wasFull &&
        (usesHttp1(entry.mode) || entry.manager.hasRequestCapacity())))
      this.notifyEndpoint(entry.ownerKey)
    if (!removed && !entry.active && !entry.openingWaiters) this.notifyPoolSlot()
  }

  failed(entry: Connection, reason: unknown): boolean {
    const sessionFailed = entry.state() === 'error'
    if (!sessionFailed && !isConnectionFailure(reason)) return false
    // A stream on a draining session can fail after a replacement session is ready.
    if (
      (sessionFailed || entry.httpAgent) &&
      !this.failures.get(entry.key)?.retryAt &&
      !entry.connecting
    ) {
      this.fail(entry)
    }
    return true
  }

  succeeded(entry: Connection): void {
    if (this.entries.get(entry.key) !== entry) return
    const recovering = this.failures.get(entry.key)?.retryAt
    this.verify(entry)
    this.failures.delete(entry.key)
    if (recovering) {
      this.onHealth?.('recovered', status(entry, entry, undefined))
      this.notifyEndpoint(entry.ownerKey)
    }
  }

  close(): void {
    this.closed = true
    clearInterval(this.timer)
    for (const listener of this.availabilityListeners) listener()
    this.availabilityListeners.clear()
    this.endpointListeners.clear()
    this.poolSlotListeners.clear()
    for (const entry of this.entries.values()) this.remove(entry)
    for (const entry of this.draining.keys()) this.finishDraining(entry)
    this.failures.clear()
    this.retained.clear()
    this.verified.clear()
    this.checks.clear()
  }

  private verify(entry: Connection): void {
    if (this.entries.get(entry.key) === entry && this.retained.has(entry.ownerKey))
      this.verified.set(entry.key, entry.url)
  }

  private finishDraining(entry: Connection): void {
    clearTimeout(this.draining.get(entry))
    this.draining.delete(entry)
    entry.close()
    this.notifyEndpoint(entry.ownerKey)
    this.notifyPoolSlot()
  }

  private remove(entry: Connection): void {
    if (entry.state() === 'error') this.verified.delete(entry.key)
    this.entries.delete(entry.key)
    entry.close()
  }

  private removeIfUnused(entry: Connection): boolean {
    if (
      this.retained.has(entry.ownerKey) ||
      entry.active ||
      this.entries.get(entry.key) !== entry
    )
      return false
    this.remove(entry)
    this.notifyPoolSlot()
    return true
  }

  private fail(entry: Connection): void {
    if (this.entries.get(entry.key) !== entry || !this.retained.has(entry.ownerKey))
      return
    this.verified.delete(entry.key)
    const previous = this.failures.get(entry.key)
    const count = (previous?.count ?? 0) + 1
    const failure: ConnectionFailure = {
      url: entry.url,
      mode: entry.mode,
      count,
      retryAt: 0
    }
    if (count >= this.threshold) {
      const backoff =
        this.initialDelay * 2 ** Math.min(count - this.threshold, 30)
      failure.retryAt =
        Date.now() +
        Math.min(this.maxDelay, Math.round(backoff * (1 + randomInt(1000) / 5000)))
    }
    this.failures.set(entry.key, failure)
    if (failure.retryAt && !previous?.retryAt)
      this.onHealth?.('quarantined', status(entry, entry, failure))
  }

  private recordSessionError(entry: Connection): void {
    if (
      entry.state() === 'error' &&
      !entry.connecting &&
      !this.failures.has(entry.key)
    )
      this.fail(entry)
  }

  private recover(): void {
    for (const entry of this.entries.values()) {
      if (this.removeIfUnused(entry)) continue
      this.recordSessionError(entry)
    }
    const preserve = this.checkConnections()
    if (this.probes.size >= this.maxProbes) return
    const now = Date.now()
    const due = [...this.failures.values()]
      .filter(({ retryAt }) => retryAt && retryAt <= now)
      .sort((a, b) => a.retryAt - b.retryAt)
    for (const { url, mode } of due) {
      if (this.probes.size >= this.maxProbes) break
      const entry = this.getOrCreate(url, mode, preserve)
      if (!entry) break
      this.probe(entry)
    }
  }

  private checkConnections(): ReadonlySet<string> {
    const preserve = new Set<string>()
    if (this.probes.size >= this.maxProbes) return preserve
    const pending: {
      endpoints: readonly ServiceEndpoint[]
      mode: ConnectionMode
    }[] = []
    for (const { candidates, mode } of this.checks) {
      const endpoints = candidates()
      if (!endpoints?.length) continue
      const confirmed = endpoints.find((endpoint) =>
        this.available(endpoint, mode)
      )
      if (!confirmed) {
        pending.push({ endpoints, mode })
        continue
      }
      const key = this.verifiedKey(confirmed, mode)!
      preserve.add(key)
      const state = this.entries.get(key)?.state()
      if (!usesHttp1(mode) && (state === 'closed' || state === 'draining')) {
        pending.push({ endpoints: [confirmed], mode })
      }
    }
    for (const { endpoints, mode } of pending) {
      if (this.probes.size >= this.maxProbes) break
      if (
        endpoints.some(
          (endpoint) => slots(mode).some(slot =>
            this.entries.get(connectionKey(endpoint.url, slot))?.connecting !== undefined)
        )
      )
        continue
      for (const endpoint of endpoints) {
        const entry = this.prepare(endpoint, mode, preserve)
        if (entry && this.probe(entry)) break
      }
    }
    return preserve
  }

  private probe(entry: Connection): boolean {
    if (entry.connecting || entry.active) return false
    this.probes.add(entry)
    void this.open(entry)
      .then(
        () => this.succeeded(entry),
        () => undefined
      )
      .finally(() => this.probes.delete(entry))
    return true
  }
}

function isTls(url: string): boolean {
  return url.startsWith('https:')
}

function validateCertificateAuthorities(ca: ClientTlsOptions['ca']): void {
  if (ca === undefined) return
  for (const bundle of Array.isArray(ca) ? ca : [ca]) {
    const certificates = bundle.toString().match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g)
    if (!certificates?.length) throw new Error('expected a PEM certificate authority')
    for (const certificate of certificates) void new X509Certificate(certificate)
  }
}

function connectionKey(url: string, mode: ConnectionMode): string {
  const protocol = usesHttp1(mode) ? 'http1' : 'http2'
  return typeof mode === 'object' ? `${protocol}:${mode.id}:${url}` : `${protocol}:${url}`
}

function closedDuringCheck(): DubboError {
  return new DubboError('connection closed during the check', Code.Unavailable)
}

function onProbeSocket(
  this: ClientRequest,
  socket: Socket | undefined,
  error?: Error
): void {
  const assign = ClientRequest.prototype.onSocket
  if (socket && !error && !(socket instanceof TLSSocket)) {
    // A proxy agent can return a plain stream with its HTTP tunnel error.
    assign.call(this, socket)
    return
  }
  process.nextTick(() => {
    if (this.destroyed) {
      // Use Node's cancellation path to return a late assignment to the agent.
      if (socket && !error) assign.call(this, socket)
      else socket?.destroy()
      return
    }
    if (error || !socket) {
      this.emit('error', error ?? closedDuringCheck())
      return
    }
    // Leave the socket with the configured agent and observe TLS without the HTTP parser.
    Object.assign(this, { socket })
    this.emit('socket', socket)
  })
}

class UnpooledProbeRequest extends ClientRequest {
  override onSocket(socket: Socket | undefined, error?: Error): void {
    onProbeSocket.call(this, socket, error)
  }
}

type RequestAgent = HttpAgent & {
  addRequest(request: ClientRequest, options: RequestOptions): void
}

function createProbeRequest(url: URL, options: HttpJsonOptions): ClientRequest {
  const secure = url.protocol === 'https:'
  const request = secure ? requestHttps : requestHttp
  const defaults = secure ? httpsAgent : httpAgent
  const settings = { ...options, method: 'POST', headers: undefined }
  if (
    settings.agent === false ||
    (settings.agent == null && typeof settings.createConnection === 'function')
  ) {
    // Keep Node's one-off Agent and custom socket-factory behavior.
    const unpooled = {
      ...urlToHttpOptions(url),
      ...settings,
      _defaultAgent: defaults
    }
    return new UnpooledProbeRequest(unpooled)
  }

  const agent = (settings.agent ?? defaults) as RequestAgent
  if (typeof agent.addRequest !== 'function') return request(url, settings)
  const probeAgent = new Proxy(agent, {
    get(target, property) {
      if (property === 'addRequest') {
        return (probe: ClientRequest, socketOptions: RequestOptions) => {
          Object.assign(probe, { agent: target, onSocket: onProbeSocket })
          target.addRequest(probe, { ...socketOptions, agent: target })
        }
      }
      return Reflect.get(target, property, target)
    }
  })
  // Keep the native HTTPS entry point and the real Agent's socket selection and configuration.
  return request(url, { ...settings, agent: probeAgent })
}

export class Connection {
  readonly key: string
  readonly ownerKey: string
  readonly manager: Http2SessionManager
  readonly transport: Transport
  private readonly httpTransports = new Map<UnaryContentType, Transport>()
  private readonly limited = new WeakMap<object, Map<string, Transport>>()
  private binaryTransport?: Transport
  private jsonTransport?: Transport
  readonly httpAgent?: HttpAgent
  readonly httpOptions?: HttpJsonOptions
  active = 0
  openingWaiters = 0
  connecting?: Promise<void>
  cancelOpening?: (error: Error) => void
  private cancelProbe?: (error: Error) => void
  private readonly retirementListeners = new Set<() => void>()

  constructor(
    readonly url: string,
    private readonly options: ConnectionOptions,
    readonly mode: ConnectionMode = false,
    onRequestAvailable?: () => void
  ) {
    this.key = connectionKey(url, mode)
    this.ownerKey = connectionKey(url, groupOf(mode)?.slots[0] ?? mode)
    if (usesHttp1(mode)) {
      const referenceOptions = typeof mode === 'object' ? mode.options : undefined
      const agentOptions = {
        keepAlive: options.tcpKeepAliveMs !== 0,
        keepAliveMsecs: options.tcpKeepAliveMs || undefined,
        maxSockets: options.maxConcurrentCallsPerConnection ?? 100,
        maxFreeSockets: 2,
        timeout: options.idleConnectionTimeoutMs ?? 900_000
      }
      this.httpAgent =
        new URL(url).protocol === 'https:'
          ? new HttpsAgent({
              ...agentOptions,
              ...options.tls,
              // Node applies agent settings after request settings. Each reference owns this profile.
              ...Object.fromEntries(clientTlsKeys.flatMap((key) =>
                referenceOptions && key in referenceOptions ? [[key, referenceOptions[key]]] : []
              ))
            })
          : new HttpAgent(agentOptions)
      this.httpOptions = {
        ...(isTls(url) ? options.tls : undefined),
        agent: this.httpAgent,
        ...referenceOptions
      }
    }
    this.manager = new Http2SessionManager(
      url,
      {
        ...options,
        connectTimeoutMs: options.connectTimeoutMs ?? 3000,
        maxPendingRequests: options.maxPendingRequests ?? 0
      },
      {
        ...options.nodeOptions,
        ...options.tls,
        ...(typeof mode === 'object' && mode.httpVersion === '2' ? mode.tls : undefined),
        createConnection: (origin, settings) => {
          const secured = origin.protocol === 'https:'
          const host = origin.hostname.replace(/^\[|\]$/g, '')
          const port = Number(origin.port || (secured ? 443 : 80))
          let customSocket = options.nodeOptions?.createConnection?.(
            origin,
            settings
          )
          if (!customSocket && secured) {
            const tls = connectTls({
              servername: isIP(host) ? undefined : host,
              ...settings,
              host,
              port,
              ALPNProtocols: ['h2']
            })
            tls.once('secureConnect', () => {
              if (tls.alpnProtocol !== 'h2')
                tls.destroy(
                  new Error(
                    `TLS endpoint ${origin.origin} did not negotiate HTTP/2`
                  )
                )
            })
            customSocket = tls
          }
          const socket =
            customSocket ?? createConnection({ ...settings, host, port })
          if (socket instanceof Socket) {
            socket.setNoDelay(options.tcpNoDelay ?? true)
            const keepAlive = options.tcpKeepAliveMs ?? 60_000
            socket.setKeepAlive(keepAlive > 0, keepAlive)
          }
          return socket
        }
      },
      onRequestAvailable
    )
    this.transport = this.createTransport()
  }

  // Share the physical session and its flow control, never the format of an
  // in-flight call. Keep the legacy response policy separate from explicit modes.
  transportFor(contentType?: IdlContentType, codecs?: ReadonlyMap<CustomContentType, TripleCodec>,
               limits?: Pick<ConnectionOptions, 'readMaxBytes' | 'writeMaxBytes'>): Transport {
    if (!limits && contentType === undefined) return this.transport
    let cache: Map<string, Transport> | undefined
    if (limits) {
      cache = this.limited.get(limits)
      if (!cache) this.limited.set(limits, cache = new Map())
      const existing = cache.get(contentType ?? '')
      if (existing) return existing
    }
    if (contentType === 'application/json' || contentType === 'application/proto' || isCustomType(contentType)) {
      let transport = limits ? undefined : this.httpTransports.get(contentType)
      if (!transport) {
        transport = createHttpTransport({
          baseUrl: this.url, contentType, codecs: codecs && [...codecs.values()],
          ...(this.httpOptions
            ? { httpVersion: '1.1' as const, nodeOptions: this.httpOptions }
            : { httpVersion: '2' as const, sessionManager: this.manager }),
          readMaxBytes: limits?.readMaxBytes ?? this.options.readMaxBytes ?? 4 * 1024 * 1024,
          writeMaxBytes: limits?.writeMaxBytes ?? this.options.writeMaxBytes ?? 4 * 1024 * 1024
        })
        if (cache) cache.set(contentType, transport)
        else this.httpTransports.set(contentType, transport)
      }
      return transport
    }
    if (cache) {
      const transport = this.createTransport(contentType, limits)
      cache.set(contentType ?? '', transport)
      return transport
    }
    if (contentType === 'application/grpc+json')
      return this.jsonTransport ??= this.createTransport(contentType)
    return this.binaryTransport ??= this.createTransport('application/grpc+proto')
  }

  private createTransport(contentType?: TripleTransportOptions['contentType'], limits?: Pick<ConnectionOptions, 'readMaxBytes' | 'writeMaxBytes'>) {
    return createTripleTransport({
      baseUrl: this.url,
      contentType,
      sessionManager: this.manager,
      readMaxBytes: limits?.readMaxBytes ?? this.options.readMaxBytes ?? 4 * 1024 * 1024,
      writeMaxBytes: limits?.writeMaxBytes ?? this.options.writeMaxBytes ?? 4 * 1024 * 1024
    })
  }

  state(): ConnectionStatus['state'] {
    if (!this.httpAgent) return this.manager.state()
    if (this.connecting) return 'connecting'
    if (Object.keys(this.httpAgent.sockets).length) return 'open'
    return Object.keys(this.httpAgent.freeSockets).length ? 'idle' : 'closed'
  }

  async connect(): Promise<void> {
    if (this.httpOptions) {
      const options = this.httpOptions
      await new Promise<void>((resolve, reject) => {
        const probe = createProbeRequest(new URL(this.url), options)
        const finish = (error?: Error) => {
          if (this.cancelProbe !== finish) return
          this.cancelProbe = undefined
          clearTimeout(timer)
          probe.destroy()
          if (error) reject(error)
          else resolve()
        }
        this.cancelProbe = finish
        const timer = setTimeout(() => {
          finish(
            Object.assign(new Error(`connection to ${this.url} timed out`), {
              code: 'ETIMEDOUT'
            })
          )
        }, this.options.connectTimeoutMs ?? 3000).unref()
        probe.on('error', finish)
        probe.once('response', (response) => {
          finish(
            new DubboError(
              `connection check received HTTP ${response.statusCode}`,
              Code.Unavailable
            )
          )
        })
        probe.once('socket', (socket) => {
          if (socket.destroyed) return finish(closedDuringCheck())
          socket.on('error', finish)
          if (socket instanceof TLSSocket) {
            let secure = false
            socket.once('close', (hadError) =>
              finish(secure && !hadError ? undefined : closedDuringCheck())
            )
            const connected = () => {
              secure = true
              // The peer can still reject a TLS 1.3 client certificate after secureConnect.
              socket.end()
            }
            if (
              probe.reusedSocket ||
              socket.authorized ||
              socket.authorizationError
            )
              connected()
            else socket.once('secureConnect', connected)
            socket.resume()
            return
          }
          socket.once('close', () => finish(closedDuringCheck()))
          if (!socket.writable) return
          if (socket.connecting) socket.once('connect', () => finish())
          else finish()
        })
      })
    } else if ((await this.manager.connect()) === 'error') {
      throw this.manager.error()
    }
  }

  watchRetirement(listener: () => void): () => void {
    this.retirementListeners.add(listener)
    return () => this.retirementListeners.delete(listener)
  }

  retire(): void {
    for (const listener of this.retirementListeners) listener()
    this.retirementListeners.clear()
  }

  close(): void {
    this.retire()
    this.cancelProbe?.(new DubboError('connection was released', Code.Canceled))
    this.httpAgent?.destroy()
    this.manager.abort()
  }
}
