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

import { setTimeout as delay } from 'node:timers/promises'
import { Code, DubboError } from '@apachedubbo/dubbo'
import type { ApplicationMetadata } from './metadata.js'
import type { MetadataCenter } from './registry.js'

export interface MetadataReportConfig {
  /** Select a dedicated metadata registry, or use the registry of each publication. */
  registry?: string
  /** False allows startup to proceed while reporting and publication run in the background. */
  check?: boolean
  /** Additional report attempts per revision. Omit to preserve the registry's recovery policy. */
  retryTimes?: number
  retryPeriodMs?: number
  /** Reconcile immutable metadata and mappings at this interval. Zero disables periodic writes. */
  cycleReportMs?: number
}

export interface MetadataReportStatus {
  stage: 'connect' | 'metadata' | 'mapping'
  state: 'pending' | 'failed' | 'succeeded'
  attempt: number
  updatedAt: number
}

export function validateMetadataReport(config?: MetadataReportConfig): void {
  if (!config) return
  if (config.check !== undefined && typeof config.check !== 'boolean')
    throw new DubboError('metadataReport.check must be a boolean', Code.InvalidArgument)
  for (const key of ['retryTimes', 'retryPeriodMs', 'cycleReportMs'] as const) {
    const value = config[key]
    const minimum = key === 'retryPeriodMs' ? 1 : 0
    if (value !== undefined && (!Number.isSafeInteger(value) || value < minimum || value > 2_147_483_647))
      throw new DubboError(`invalid metadataReport.${key}`, Code.InvalidArgument)
  }
}

export class ReportRetriesExhausted extends Error {
  constructor(readonly cause: unknown) {
    super('metadata report retries exhausted')
  }
}

/** Complete the revision and every mapping write before advertising the instance. */
export async function reportMetadata(
  center: MetadataCenter,
  connect: () => Promise<void>,
  metadata: ApplicationMetadata,
  names: readonly string[],
  remote: boolean,
  config: MetadataReportConfig | undefined,
  signal: AbortSignal,
  current: () => boolean,
  observe: (status: MetadataReportStatus) => void
): Promise<void> {
  const pending = new Set(names)
  let written = !remote
  const active = () => !signal.aborted && current()
  for (let attempt = 1; active(); attempt++) {
    let stage: MetadataReportStatus['stage'] = 'connect'
    const update = (state: MetadataReportStatus['state']) =>
      observe({ stage, state, attempt, updatedAt: Date.now() })
    try {
      update('pending')
      await connect()
      if (!active()) return
      if (!written) {
        stage = 'metadata'
        update('pending')
        await center.putMetadata(metadata.app, metadata.revision, JSON.stringify(metadata))
        written = true
        if (!active()) return
      }
      stage = 'mapping'
      update('pending')
      const settled = await Promise.allSettled([...pending].map(async name => {
        await center.addApplication(name, metadata.app)
        pending.delete(name)
      }))
      const failure = settled.find(result => result.status === 'rejected')
      if (failure?.status === 'rejected') throw failure.reason
      update('succeeded')
      return
    } catch (error) {
      if (!active()) return
      update('failed')
      if (config?.retryTimes === undefined) throw error
      if (attempt > config.retryTimes) throw new ReportRetriesExhausted(error)
      await delay(config.retryPeriodMs ?? 250, undefined, { signal }).catch(error => {
        if (!signal.aborted) throw error
      })
    }
  }
}
