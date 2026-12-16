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

import type { Code } from '@apachedubbo/dubbo'
import type { DubboAddress } from './runtime-options.js'
import type { ConnectionStatus } from './connections.js'
import type { MetadataReportStatus } from './metadata-report.js'
import type { FailbackPhase } from './failback.js'
import type { ServicePhase } from './service-lifecycle.js'
import type {
  RegistryPollObservation,
  RegistryPollStatus,
  RegistryRequestObservation
} from './registry.js'

export type DubboApplicationState =
  | 'new'
  | 'starting'
  | 'running'
  | 'closing'
  | 'closed'

export interface DubboStatus {
  state: DubboApplicationState
  ready: boolean
  /** All references required at startup currently have a reachable provider. */
  referencesReady: boolean
  /** All enabled routes are live and registered with their selected registries. */
  exportsReady: boolean
  services: readonly DubboServiceStatus[]
  addresses: Readonly<Record<string, DubboAddress>>
  connections: readonly ConnectionStatus[]
  registries: Readonly<Record<string, DubboRegistryStatus>>
  references: readonly DubboReferenceStatus[]
  subscriptions: number
  routingRules: number
  configuratorRules: number
}

export interface DubboServiceStatus {
  service: string
  group?: string
  version?: string
  protocol: string
  path: string
  listening: boolean
  exported: boolean
  phase: ServicePhase
  activeCalls: number
  registration: 'private' | 'manual' | 'pending' | 'partial' | 'registered' | 'withdrawn'
  registeredRegistryIds: readonly string[]
  /** Registries still publishing the desired application metadata revision. */
  pendingRegistryIds: readonly string[]
  /** Applied provider rules only. Does not include extension parameters or credentials. */
  providerOverrides: Readonly<Record<string, string>>
}

export interface DubboSnapshotStatus {
  current: number
  pending: number
  unavailable: number
  stale: number
  expired: number
  oldestSnapshotAgeMs?: number
}

export interface DubboRegistryOperationStatus {
  state: 'idle' | 'pending' | 'succeeded' | 'failed'
  updatedAt?: number
}

export interface DubboRegistryStatus {
  report?: MetadataReportStatus
  required: boolean
  connect: DubboRegistryOperationStatus
  publish: DubboRegistryOperationStatus
  instances: DubboSnapshotStatus
  mappings: DubboSnapshotStatus
  polls?: RegistryPollStatus
}

export interface DubboReferenceStatus {
  service: string
  group?: string
  version?: string
  endpoints: number
  eligible: number
  state: 'checking' | 'no-address' | 'routing' | 'unreachable' | 'available'
}

export type DubboEventDetails =
  | { type: 'failback'; job: string; callId?: string; phase: FailbackPhase; attempt: number; service: string; method: string }
  | { type: 'deprecated' | 'cacheHit'; service: string; method: string }
  | { type: 'fallback'; service: string; method: string; code: Code }
  | {
      type: 'registrySelection'
      service: string
      method: string
      id: string
      reason: 'preferred' | 'zone' | 'weight'
      candidates: number
    }
  | {
      type: 'affinity'
      service: string
      method: string
      key: string
      ratio: number
      candidates: number
      matched: number
      fallback: boolean
    }
  | { type: 'configurator'; service: string; sources: readonly string[]; disabled: number; eligible: number }
  | { type: 'hashFallback'; service: string; method: string }
  | { type: 'application'; state: DubboApplicationState }
  | {
      type: 'registry'
      id: string
      operation: 'connect' | 'publish'
      success: boolean
    }
  | { type: 'subscription'; service: string; outcome: 'replaced' | 'blocked' | 'retained' }
  | { type: 'discovery'; service: string; endpoints: number }
  | ({ type: 'registryRequest'; id: string } & RegistryRequestObservation)
  | ({ type: 'registryPoll'; id: string } & RegistryPollObservation)
  | { type: 'shutdown'; reason: 'deadline'; sessions: number; sockets: number }
  | { type: 'goaway'; url: string; errorCode: number; lastStreamId: number }
  | {
      type: 'connection'
      action: 'quarantined' | 'recovered'
      connection: ConnectionStatus
    }
  | {
      type: 'rpc'
      service: string
      method: string
      httpVersion: '1.1' | '2'
      phase: 'headers' | 'complete'
      durationMs: number
      attempts?: number
      code: 0 | Code
    }

export type DubboEvent = DubboEventDetails & { timestamp: number }
