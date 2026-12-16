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

import type { ServiceConfig } from './runtime-options.js'

const reexportKeys = ['contentTypes', 'group', 'version', 'path', 'javaDiscoveryAlias', 'useJavaPackageAsPath', 'token', 'auth',
  'filters', 'rpcObservers', 'timeoutMs', 'maxTimeoutMs', 'retries', 'weight', 'executes', 'executesScope',
  'loadbalance', 'tag', 'warmupMs', 'deprecated', 'validate', 'parameters', 'methods'] as const
export type ReexportConfig = Pick<ServiceConfig, typeof reexportKeys[number]>
export function validateReexport(patch: ReexportConfig) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) ||
      Object.keys(patch).some(k => !(reexportKeys as readonly string[]).includes(k)))
    throw new DubboError('unsupported service re-export configuration', Code.InvalidArgument)
}

export type ServicePhase = 'pending' | 'serving' | 'draining' | 'drained' | 'unexported'

export interface ServiceHandle {
  reexport(config: ReexportConfig, drainTimeoutMs?: number): Promise<void>
  /** Publish this route to its configured registries. */
  register(): Promise<void>
  /** Withdraw from discovery without stopping direct calls. */
  unregister(): Promise<void>
  /** Stop admission, withdraw from discovery and await active handlers. */
  drain(timeoutMs?: number): Promise<void>
  /** Drain and detach the route without closing its shared listener. */
  unexport(timeoutMs?: number): Promise<void>
  /** Reattach the route and publish it unless it is configured for direct access only. */
  restore(): Promise<void>
}

/** A single gate covers all methods and wire aliases of one exported service. */
export class ServiceActivity {
  phase: ServicePhase = 'pending'
  active = 0
  private onIdle?: () => void
  private tail: Promise<void> = Promise.resolve()

  serialize(change: () => Promise<void>): Promise<void> {
    const task = this.tail.then(change)
    this.tail = task.catch(() => undefined)
    return task
  }

  enter(): void {
    if (this.phase !== 'serving')
      throw new DubboError('service is not accepting calls', Code.Unavailable)
    this.active++
  }

  leave(): void {
    if (--this.active === 0) this.onIdle?.()
  }

  wait(timeoutMs: number, signal: AbortSignal): Promise<void> {
    if (!this.active) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const finish = (error?: DubboError) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
        this.onIdle = undefined
        if (error) reject(error)
        else resolve()
      }
      const cancel = () => finish(new DubboError('application closed during drain', Code.Canceled))
      const timer = setTimeout(() =>
        finish(new DubboError('service drain timed out', Code.DeadlineExceeded)), timeoutMs)
      this.onIdle = () => finish()
      signal.addEventListener('abort', cancel, { once: true })
      if (signal.aborted) cancel()
    })
  }
}
