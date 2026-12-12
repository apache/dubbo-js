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
import { serviceKey } from './metadata.js'
import { checkCallSignal, createLinkedAbortController } from '@apachedubbo/dubbo/protocol'
import type { ServiceEndpoint } from './metadata.js'

export type ClusterStrategy = 'available' | 'failfast' | 'failover' | 'forking' | 'broadcast' | 'mergeable' | 'failback'

type Send<T> = (endpoint: ServiceEndpoint, signal?: AbortSignal) => Promise<T>

export function distinctTargets(
  first: ServiceEndpoint,
  eligible: readonly ServiceEndpoint[],
  limit: number,
  pick: (choices: readonly ServiceEndpoint[], attempt: number) => ServiceEndpoint
) {
  const remaining = new Map<string, ServiceEndpoint>()
  for (const endpoint of eligible) {
    if (endpoint.url !== first.url && !remaining.has(endpoint.url)) remaining.set(endpoint.url, endpoint)
  }
  if (!limit || limit > remaining.size) return [first, ...remaining.values()]
  const targets = [first]
  while (targets.length < limit) {
    const next = pick([...remaining.values()], targets.length + 1)
    remaining.delete(next.url)
    targets.push(next)
  }
  return targets
}

/** Never repeat a failed leg. Abort losing requests and wait for local reservations to be released. */
export async function forking<T>(targets: ServiceEndpoint[], signal: AbortSignal | undefined, send: Send<T>) {
  const cancel = createLinkedAbortController(signal)
  let winner: { result: T } | undefined
  let lastError: unknown
  try {
    await Promise.all(targets.map(async target => {
      try {
        const result = await send(target, cancel.signal)
        if (!winner) {
          winner = { result }
          cancel.abort()
        }
      } catch (error) {
        lastError = error
      }
    }))
    if (signal) checkCallSignal(signal)
    if (!winner) throw lastError
    return winner.result
  } finally {
    cancel.abort()
  }
}

/** Java stops after floor(size * percent / 100) failures, and reports any failure even below that threshold. */
export async function broadcast<T>(
  targets: ServiceEndpoint[], percent: number, signal: AbortSignal | undefined, send: Send<T>, checkActive: () => void
) {
  let last!: T
  let lastError: unknown
  let failures = 0
  const stopAt = Math.floor(targets.length * percent / 100)
  for (const target of targets) {
    // A peer can return e.g. ABORTED without canceling the logical call.
    // Check local cancellation and subscription changes outside the failure count.
    checkActive()
    try {
      last = await send(target, signal)
    } catch (error) {
      lastError = error
      if (++failures >= stopAt) break
    }
  }
  if (signal) checkCallSignal(signal)
  if (failures) throw lastError
  return last
}

type ActiveMerger = 'list' | 'set' | 'map' | true | ((values: readonly unknown[]) => unknown)
export type ResultMerger = ActiveMerger | false | 'default' | 'true' | 'false'

export function normalizeMerger(setting?: ResultMerger | string): ActiveMerger | undefined {
  if (setting === undefined || setting === false) return
  if (setting === true || typeof setting === 'function') return setting
  if (typeof setting === 'string') {
    if (setting === '' || /^(?:false|0|null|n\/a)$/i.test(setting)) return
    if (/^(true|default)$/i.test(setting)) return true
    if (setting === 'list' || setting === 'set' || setting === 'map') return setting
  }
  throw new DubboError('unsupported result merger', Code.InvalidArgument)
}
export type MergeErrors = 'fail' | 'skip'

/** Check the same group/version identity used by groupTargets, before dispatch. */
export function missingMediaGroup(routed: readonly ServiceEndpoint[], compatible: readonly ServiceEndpoint[], registryId?: string) {
  const groups = new Set<string>()
  for (const endpoint of compatible) {
    if (registryId === undefined || endpoint.registryId === registryId) groups.add(serviceKey(endpoint.service))
  }
  return routed.some(endpoint =>
    (registryId === undefined || endpoint.registryId === registryId) && !groups.has(serviceKey(endpoint.service)))
}

/** Each service group/version is a logical target, even if two share one origin. */
export function groupTargets(eligible: readonly ServiceEndpoint[],
  pick: (choices: readonly ServiceEndpoint[], attempt: number) => ServiceEndpoint, all: boolean) {
  const groups = new Map<string, Map<string, ServiceEndpoint>>()
  for (const endpoint of eligible) {
    const key = serviceKey(endpoint.service)
    let group = groups.get(key)
    if (!group) groups.set(key, group = new Map())
    if (!group.has(endpoint.url)) group.set(endpoint.url, endpoint)
  }
  return [...groups.values()].slice(0, all ? undefined : 1).map((group, index) => pick([...group.values()], index + 1))
}

export function mergeValues(merger: ActiveMerger, values: unknown[]): unknown {
  if (values.length === 1) return values[0]
  if (typeof merger === 'function') {
    const result = merger(values)
    if (result instanceof Promise) {
      void result.catch(() => undefined)
      throw new DubboError('result merger must be synchronous', Code.InvalidArgument)
    }
    return result
  }
  if ((merger === 'list' || merger === true) && values.every(Array.isArray)) return values.flat()
  if ((merger === 'set' || merger === true) && values.every(v => v instanceof Set))
    return new Set((values as Set<unknown>[]).flatMap(v => [...v]))
  if (merger === 'set' && values.every(Array.isArray)) return [...new Set(values.flat())]
  if (merger === 'map' || merger === true) {
    if (values.every(v => v instanceof Map)) return new Map((values as Map<unknown, unknown>[]).flatMap(v => [...v]))
    if (values.every(v => v && (Object.getPrototypeOf(v) === null || Object.getPrototypeOf(v) === Object.prototype)))
      return Object.assign(Object.create(null), ...values)
  }
  throw new DubboError('incompatible group results for the configured merger', Code.InvalidArgument)
}

export async function mergeGroups<T>(targets: ServiceEndpoint[], signal: AbortSignal | undefined, send: Send<T>,
  errors: MergeErrors): Promise<T[]> {
  const controller = createLinkedAbortController(signal)
  let first: { error: unknown } | undefined
  try {
    const replies = await Promise.allSettled(targets.map(async target => {
      try { return await send(target, controller.signal) }
      catch (error) {
        const { code } = DubboError.from(error)
        if (errors === 'fail' || [Code.Unauthenticated, Code.PermissionDenied, Code.Canceled, Code.DeadlineExceeded,
          Code.Aborted, Code.FailedPrecondition].includes(code)) {
          first ??= { error }
          controller.abort()
        }
        throw error
      }
    }))
    if (signal) checkCallSignal(signal)
    if (first) throw first.error
    const success = replies.flatMap(reply => reply.status === 'fulfilled' ? [reply.value] : [])
    if (!success.length) throw (replies[0] as PromiseRejectedResult).reason
    return success
  } finally { controller.abort() }
}
