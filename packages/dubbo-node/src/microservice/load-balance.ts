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

import { randomInt } from 'node:crypto'
import { Code, DubboError } from '@apachedubbo/dubbo'
import { parseAdaptiveFeedback } from './adaptive-load.js'
import type { AdaptiveFeedback } from './adaptive-load.js'
import type { ServiceEndpoint } from './metadata.js'
import { compareJavaStrings, javaInteropDigest } from './java-interop.js'

const algorithms = ['random', 'roundrobin', 'leastactive', 'shortestresponse', 'consistenthash', 'adaptive'] as const
export type LoadBalance = typeof algorithms[number]

/** Select the origin of a candidate using application-specific load balancing. */
export type LoadBalanceSelector = (context: {
  readonly service: string
  readonly method: string
  /** The next dispatch attempt, starting at one. Selection can run before dispatch. */
  readonly attempt: number
  readonly candidates: readonly {
    readonly url: string
    readonly application: string
    readonly parameters: Readonly<Record<string, string>>
    readonly activeCalls: number
    readonly ready: boolean
  }[]
}) => string

export function isLoadBalance(value: string): value is LoadBalance {
  return (algorithms as readonly string[]).includes(value)
}

interface HashInput {
  method: string
  wireMethod: string
  parameters?: Readonly<Record<string, string>>
  advertised?: Readonly<Record<string, string>>
  args?: readonly unknown[]
  key?: string
  selector?: (args: readonly unknown[]) => string | undefined
  missing?: 'random' | 'reject'
}

export function consistentHashOptions(input: HashInput): { key?: string; nodes: number } {
  const { method, wireMethod, parameters, advertised, args, selector, missing } = input
  const parameter = (name: string) => parameters?.[name] ??
    advertised?.[`${wireMethod}.${name}`] ?? advertised?.[`${method}.${name}`] ?? advertised?.[name]
  const nodes = Number(parameter('hash.nodes') ?? 160)
  if (!Number.isInteger(nodes) || nodes < 4 || nodes > 1024)
    throw new DubboError('hash.nodes must be an integer from 4 to 1024', Code.InvalidArgument)
  if (missing !== undefined && missing !== 'random' && missing !== 'reject')
    throw new DubboError('missingHashKey must be random or reject', Code.InvalidArgument)
  let key = input.key
  if (key === undefined && args) {
    if (selector) key = selector(args)
    else {
      const indices = (parameter('hash.arguments') ?? '0').split(',')
      if (indices.some((index) => !/^\d+$/.test(index.trim())))
        throw new DubboError('hash.arguments must contain argument indices', Code.InvalidArgument)
      // Java skips out-of-range positions and appends null as the literal string "null".
      const values = indices.map(Number).filter(i => i < args.length).map(i => args[i])
      if (values.length && values.every(value => value === null ||
        ['string', 'number', 'boolean', 'bigint'].includes(typeof value)))
        key = values.map(String).join('')
    }
  }
  if (key !== undefined && typeof key !== 'string')
    throw new DubboError('consistent hash key must be a string', Code.InvalidArgument)
  if (key === undefined && missing === 'reject')
    throw new DubboError('consistenthash requires a hashKey or a usable unary key', Code.InvalidArgument)
  return { key, nodes }
}

const randomRange = 2 ** 48 - 1

function randomFraction(): number {
  return randomInt(randomRange) / randomRange
}

const responseWindowMs = 30_000
interface Stats {
  active: number
  window: number
  successes: number
  elapsed: number
}
interface EndpointStatistics {
  observers: number
  active: number
  methods?: Map<string, Stats>
}

const endpointIdentities = new WeakMap<ServiceEndpoint, string>()

function endpointIdentity(endpoint: ServiceEndpoint): string {
  let identity = endpointIdentities.get(endpoint)
  if (identity === undefined) {
    const { name, group, version, path } = endpoint.service
    identity = JSON.stringify([endpoint.url, path || name, group ?? '', version ?? ''])
    endpointIdentities.set(endpoint, identity)
  }
  return identity
}

export class CallStatistics {
  private readonly endpoints = new Map<string, EndpointStatistics>()
  private windowSize = responseWindowMs
  private window = 0
  private resetAt = performance.now() + responseWindowMs

  observe(): (endpoints: readonly ServiceEndpoint[]) => void {
    let previous = new Set<string>()
    return (endpoints) => {
      const current = new Set(endpoints.map(endpointIdentity))
      for (const key of previous) {
        if (current.has(key)) continue
        const state = this.endpoints.get(key)!
        state.observers--
        this.removeUnused(key, state)
      }
      for (const key of current) {
        if (!previous.has(key)) this.getOrCreate(key).observers++
      }
      previous = current
    }
  }

  get(endpoint: ServiceEndpoint, method: string): Stats | undefined {
    return this.endpoints.get(endpointIdentity(endpoint))?.methods?.get(method)
  }

  begin(endpoint: ServiceEndpoint, method: string): (elapsedMs?: number) => void {
    const key = endpointIdentity(endpoint)
    const state = this.getOrCreate(key)
    const methods = state.methods ??= new Map()
    const stats = methods.get(method) ?? { active: 0, window: 0, successes: 0, elapsed: 0 }
    methods.set(method, stats)
    state.active++
    stats.active++
    let finished = false
    return (elapsedMs) => {
      if (finished) return
      finished = true
      state.active--
      stats.active--
      if (elapsedMs !== undefined) {
        const window = this.responseWindow()
        if (stats.window !== window) {
          stats.window = window
          stats.successes = 0
          stats.elapsed = 0
        }
        stats.successes++
        stats.elapsed += elapsedMs
      }
      this.removeUnused(key, state)
    }
  }

  setWindowSize(size = responseWindowMs): void {
    if (size === this.windowSize) return
    this.windowSize = size
    this.resetAt = performance.now() + size
    this.window++
  }

  responseWindow(): number {
    const now = performance.now()
    if (now >= this.resetAt) {
      this.resetAt = now + this.windowSize
      this.window++
    }
    return this.window
  }

  private getOrCreate(key: string): EndpointStatistics {
    let state = this.endpoints.get(key)
    if (!state) {
      state = { observers: 0, active: 0 }
      this.endpoints.set(key, state)
    }
    return state
  }

  private removeUnused(key: string, state: EndpointStatistics): void {
    if (!state.observers && !state.active) this.endpoints.delete(key)
  }
}

interface AdaptiveStats {
  active: number
  requests: number
  successes: number
  latency?: { value: number; measuredAt: number }
  pickedAt: number
  feedback?: AdaptiveFeedback & { receivedAt: number }
}
type HashNode = { hash: number; url: string }
export class LoadBalancer {
  private readonly roundRobin = new Map<string, Map<string, number>>()
  private readonly adaptive = new Map<string, AdaptiveStats>()
  private readonly rings = new Map<string, { key: string; nodes: HashNode[] }>()
  private readonly observeStatistics: (endpoints: readonly ServiceEndpoint[]) => void
  private directory?: readonly ServiceEndpoint[]

  constructor(private readonly statistics: CallStatistics) {
    this.observeStatistics = statistics.observe()
  }

  update(endpoints: readonly ServiceEndpoint[]): void {
    if (endpoints === this.directory) return
    this.directory = endpoints
    this.observeStatistics(endpoints)
    const urls = new Set(endpoints.map(({ url }) => url))
    for (const entries of this.roundRobin.values())
      for (const url of entries.keys()) if (!urls.has(url)) entries.delete(url)
    for (const url of this.adaptive.keys()) if (!urls.has(url)) this.adaptive.delete(url)
    this.rings.clear()
  }

  beginAdaptive(url: string, timeoutMs: number) {
    const started = performance.now()
    const stats: AdaptiveStats = this.adaptive.get(url) ?? {
      active: 0, requests: 0, successes: 0, pickedAt: started
    }
    this.adaptive.set(url, stats)
    stats.pickedAt = started
    stats.active++
    return (success: boolean, dispatched: boolean, response?: string | null, headersAt?: number) => {
      stats.active--
      if (!dispatched) return
      stats.requests++
      if (!success) return
      stats.successes++
      const now = performance.now()
      const elapsed = (headersAt ?? now) - started
      const previous = stats.latency
      stats.latency = {
        value: previous && now - previous.measuredAt <= timeoutMs * 2
          ? (previous.value + elapsed) / 2
          : elapsed,
        measuredAt: now
      }
      const feedback = parseAdaptiveFeedback(response)
      if (feedback && (!stats.feedback || feedback.time >= stats.feedback.time ||
          now - stats.feedback.receivedAt > timeoutMs * 2))
        stats.feedback = { ...feedback, receivedAt: now }
    }
  }

  select(
    method: string,
    endpoints: readonly ServiceEndpoint[],
    algorithm: LoadBalance,
    wireMethod = method,
    hashKey?: string,
    hashNodes = 160,
    timeoutMs = 5000
  ): ServiceEndpoint {
    if (endpoints.length === 1) return endpoints[0]
    if (algorithm === 'adaptive')
      return this.selectAdaptive(endpoints, method, wireMethod, timeoutMs)
    if (algorithm === 'consistenthash' && hashKey !== undefined)
      return this.hash(method, endpoints, hashKey, hashNodes)
    if (algorithm === 'leastactive' || algorithm === 'shortestresponse') {
      const window = algorithm === 'shortestresponse' ? this.statistics.responseWindow() : undefined
      let minimum = Infinity
      const best: ServiceEndpoint[] = []
      for (const endpoint of endpoints) {
        const sample = this.statistics.get(endpoint, wireMethod)
        const active = sample?.active ?? 0
        const cost =
          algorithm === 'leastactive'
            ? active
            : sample && sample.window === window && sample.successes > 0
              ? (sample.elapsed / sample.successes) * (active + 1)
              : 0
        if (cost > minimum) continue
        if (cost < minimum) best.length = 0
        minimum = cost
        best.push(endpoint)
      }
      endpoints = best
    }
    const now = Date.now()
    const weights = endpoints.map((endpoint) =>
      providerWeight(endpoint, method, wireMethod, now)
    )
    const total = weights.reduce((sum, weight) => sum + weight, 0)
    if (algorithm !== 'roundrobin') {
      if (total <= 0)
        return endpoints[randomInt(endpoints.length)]
      let remaining = randomFraction() * total
      for (const [index, endpoint] of endpoints.entries()) {
        remaining -= weights[index]
        if (remaining < 0) return endpoint
      }
      return endpoints[endpoints.length - 1]
    }
    const center = endpoints[0].registryId
    const counter = center === undefined ? method : JSON.stringify([center, method])
    const previous = this.roundRobin.get(counter) ?? new Map<string, number>()
    const next = new Map<string, number>()
    const balancedTotal = total > 0 ? total : endpoints.length
    let selected = endpoints[0]
    let greatest = Number.NEGATIVE_INFINITY
    for (const [index, endpoint] of endpoints.entries()) {
      const weight = total > 0 ? weights[index] : 1
      const current = (previous.get(endpoint.url) ?? 0) + weight
      if (weight <= 0) continue
      next.set(endpoint.url, current)
      if (current > greatest) {
        selected = endpoint
        greatest = current
      }
    }
    next.set(selected.url, greatest - balancedTotal)
    this.roundRobin.set(counter, next)
    return selected
  }

  private selectAdaptive(
    endpoints: readonly ServiceEndpoint[],
    method: string,
    wireMethod: string,
    timeoutMs: number
  ): ServiceEndpoint {
    // Sample two distinct endpoints before comparing their current load.
    const first = randomInt(endpoints.length)
    const other = randomInt(endpoints.length - 1)
    const left = endpoints[first]
    const right = endpoints[other < first ? other : other + 1]
    const a = this.adaptive.get(left.url)
    const b = this.adaptive.get(right.url)
    const now = performance.now()
    const horizon = timeoutMs * 2
    const idleA = a ? now - a.pickedAt : Infinity
    const idleB = b ? now - b.pickedAt : Infinity
    // Give new or idle endpoints another chance to supply a current sample.
    if (idleA !== idleB && Math.max(idleA, idleB) > horizon)
      return idleA > idleB ? left : right
    const wall = Date.now()
    const weightA = providerWeight(left, method, wireMethod, wall)
    const weightB = providerWeight(right, method, wireMethod, wall)
    const loadA = freshLoad(a, now, horizon)
    const loadB = freshLoad(b, now, horizon)
    // Compare local load on the same scale when either provider lacks feedback.
    const comparable = loadA !== undefined && loadB !== undefined
    const scoreA = adaptiveScore(a, weightA, comparable ? loadA : undefined, now, horizon)
    const scoreB = adaptiveScore(b, weightB, comparable ? loadB : undefined, now, horizon)
    if (scoreA !== scoreB) return scoreA < scoreB ? left : right
    const total = weightA + weightB
    return randomFraction() * (total || 2) < (total ? weightA : 1) ? left : right
  }

  private hash(
    method: string,
    endpoints: readonly ServiceEndpoint[],
    value: string,
    replicas: number
  ): ServiceEndpoint {
    const byUrl = new Map(endpoints.map((endpoint) => [endpoint.url, endpoint]))
    const urls = [...byUrl.keys()].sort(compareJavaStrings)
    const key = JSON.stringify([replicas, urls])
    let ring = this.rings.get(method)
    if (ring?.key !== key) {
      const nodes: HashNode[] = []
      for (const url of urls) {
        const address = new URL(url)
        const port = address.port || (address.protocol === 'https:' ? '443' : '80')
        for (let index = 0; index < Math.floor(replicas / 4); index++) {
          const digest = javaInteropDigest(`${address.hostname}:${port}${index}`)
          for (let offset = 0; offset < 16; offset += 4)
            nodes.push({ hash: digest.readUInt32LE(offset), url })
        }
      }
      nodes.sort((a, b) => a.hash - b.hash)
      ring = { key, nodes }
      this.rings.set(method, ring)
    }
    const hash = javaInteropDigest(value).readUInt32LE()
    let left = 0
    let right = ring.nodes.length
    while (left < right) {
      const middle = (left + right) >>> 1
      if (ring.nodes[middle].hash < hash) left = middle + 1
      else right = middle
    }
    return byUrl.get(ring.nodes[left % ring.nodes.length].url)!
  }
}

function freshLoad(stats: AdaptiveStats | undefined, now: number, horizon: number): number | undefined {
  const feedback = stats?.feedback
  return feedback && now - feedback.receivedAt <= horizon ? feedback.load : undefined
}

function adaptiveScore(
  stats: AdaptiveStats | undefined,
  weight: number,
  load: number | undefined,
  now: number,
  horizon: number
): number {
  if (!stats) return 1
  const sample = stats.latency
  const latency = sample && now - sample.measuredAt <= horizon ? sample.value : 0
  const success = stats.requests ? stats.successes / (stats.requests + stats.active + 1) : 0
  return Math.max(1, load ?? 1) * (Math.sqrt(latency) + 1) * (stats.active + 1) /
    (success * weight + 1)
}

function providerWeight(
  endpoint: ServiceEndpoint,
  method: string,
  wireMethod: string,
  now: number
): number {
  const { params } = endpoint.service
  const configured = Number(
    params?.[`${wireMethod}.weight`] ??
      params?.[`${method}.weight`] ??
      params?.weight ??
      100
  )
  if (!Number.isFinite(configured) || configured <= 0) return 0
  const instanceWeight = endpoint.instance.weight
  if (!Number.isFinite(instanceWeight) || instanceWeight <= 0) return 0
  const start = Number(
    params?.timestamp ?? endpoint.instance.metadata.timestamp
  )
  if (!Number.isFinite(start) || start <= 0) return configured * instanceWeight
  const uptime = now - start
  const warmup = Number(params?.warmup ?? 600_000)
  if (uptime < 0) return instanceWeight
  if (uptime > 0 && uptime < warmup) {
    return (
      Math.max(
        1,
        Math.min(configured, Math.floor((uptime * configured) / warmup))
      ) * instanceWeight
    )
  }
  return configured * instanceWeight
}
