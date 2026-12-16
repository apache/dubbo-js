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

import type { IdlContentType, WrapperContentType } from '@apachedubbo/dubbo/protocol'
import type { PropertySource } from './config-center.js'
import type { ReferenceConfig } from './runtime-options.js'
import type { ClusterStrategy } from './cluster.js'

export type PolicySource = PropertySource['source'] | 'call' | 'reference' | 'consumer' | 'protocol' |
  'referenceDefault' | 'method' | 'consumerMethod' | 'defaultMethod' | 'configurator' |
  'provider' | 'direct' | 'javaDefault' | 'sdkDefault' | 'deadline' | 'cluster' | 'idl'

export interface PolicyOrigin {
  source: PolicySource
  key?: string
  document?: string
}

export interface PolicyValue<T> extends PolicyOrigin {
  value: T
}

/** Only scalar RPC controls are exposed. No request, arbitrary parameters, headers or URLs. */
export interface CallPolicy {
  service: string
  method: string
  selected: boolean
  contentType?: PolicyValue<IdlContentType | WrapperContentType>
  timeoutMs: PolicyValue<number>
  retries: PolicyValue<number>
  ordinaryRetriesEnabled: boolean
  retryBackoffMs: PolicyValue<number>
  idempotent: PolicyValue<boolean>
  cluster: PolicyValue<ClusterStrategy>
  loadbalance: PolicyValue<string>
  forks?: PolicyValue<number>
  broadcastFailPercent?: PolicyValue<number>
  merger?: PolicyValue<string>
  mergeErrors?: PolicyValue<string>
  failbackTasks?: PolicyValue<number>
  failbackDelayMs?: PolicyValue<number>
}

export type CallPolicyListener = (policy: Readonly<CallPolicy>) => void

const keys = ['contentType', 'timeoutMs', 'retries', 'cluster', 'loadbalance', 'retryBackoffMs', 'idempotent',
  'forks', 'broadcastFailPercent', 'merger', 'mergeErrors', 'failbackTasks', 'failbackDelayMs'] as const
export type TracedKey = typeof keys[number]

/** Capture provenance when each typed layer is merged, before a caller can mutate the original options. */
export function captureOrigins(layers: readonly (ReferenceConfig | undefined)[], methodScopes?: readonly number[]) {
  const names: PolicySource[] = methodScopes
    ? ['defaultMethod', 'consumerMethod', 'method'] : ['referenceDefault', 'consumer', 'reference']
  const origins: Partial<Record<TracedKey, PolicyOrigin>> = {}
  layers.forEach((layer, i) => {
    if (!layer) return
    for (const key of keys)
      if (layer[key] !== undefined) origins[key] = { source: names[methodScopes?.[i] ?? i], key }
  })
  return origins
}

export function reportPolicy(listener: CallPolicyListener, policy: CallPolicy) {
  try {
    const result: unknown = listener(Object.freeze(policy))
    if (result instanceof Promise) void result.catch(() => undefined)
  } catch { /* Diagnostics cannot reject the call or change its policy. */ }
}

/** The origin contains only scheme, host and port. One selection id follows a choice through dispatch. */
export interface SelectionEvent {
  callId: string
  /** Failback job when this invocation is a background retry. */
  job?: string
  service: string
  method: string
  selection: number
  phase: 'selected' | 'empty' | 'dispatch' | 'response' | 'failed' | 'reselect' | 'cached'
  strategy: ClusterStrategy
  origin?: string
  group?: string
  version?: string
  registryId?: string
  reason: string
  directorySize: number
  routed: number
  eligible: number
  code?: number
  background: boolean
}
export type SelectionListener = (event: Readonly<SelectionEvent>) => void
export function reportSelection(listener: SelectionListener, event: SelectionEvent) {
  try {
    const result: unknown = listener(Object.freeze(event))
    if (result instanceof Promise) void result.catch(() => undefined)
  } catch { /* Observation must not break dispatch. */ }
}
