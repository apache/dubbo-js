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
import { createLinkedAbortController } from '@apachedubbo/dubbo/protocol'

export type FailbackPhase = 'queued' | 'retry' | 'succeeded' | 'exhausted' | 'canceled'
interface JobOptions {
  retries: number
  delayMs: number
  limit: number
  caller?: AbortSignal
  shutdown: AbortSignal
  run(signal: AbortSignal): Promise<unknown>
  notify(phase: FailbackPhase, attempt: number): void
}

/** Process-local, per-reference queue. Pending and running jobs both consume capacity. */
export class FailbackQueue {
  private readonly active = new Set<AbortController>()
  cancel(): void { for (const job of this.active) job.abort() }

  assertCapacity(limit: number): void {
    if (this.active.size >= limit) throw new DubboError('failback queue is full', Code.ResourceExhausted)
  }

  enqueue(options: JobOptions) {
    this.assertCapacity(options.limit)
    const controller = createLinkedAbortController(options.caller, options.shutdown)
    if (controller.signal.aborted) throw new DubboError('failback canceled', Code.Canceled)
    this.active.add(controller)
    let attempt = 0
    let timer: NodeJS.Timeout
    const end = (phase: FailbackPhase) => {
      if (!this.active.delete(controller)) return
      clearTimeout(timer)
      controller.signal.removeEventListener('abort', canceled)
      controller.abort()
      options.notify(phase, attempt)
    }
    const canceled = () => end('canceled')
    const schedule = () => { timer = setTimeout(() => void retry(), options.delayMs).unref() }
    const retry = async () => {
      if (controller.signal.aborted) return
      options.notify('retry', ++attempt)
      try {
        await options.run(controller.signal)
        end('succeeded')
      } catch (error) {
        if (controller.signal.aborted) return
        if (attempt >= options.retries || DubboError.from(error).code !== Code.Unavailable) end('exhausted')
        else schedule()
      }
    }
    controller.signal.addEventListener('abort', canceled, { once: true })
    schedule()
    options.notify('queued', 0)
  }
}
