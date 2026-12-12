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

type Release = () => void
interface Queued {
  method: string
  releaseSlot(): void
  methodLimit: number
  readLimit(): number
  admit(release: Release): void
  reject(error: unknown): void
}

export class CallAdmission {
  private total = 0
  private readonly active = new Map<string, number>()
  private readonly queue = new Set<Queued>()
  private waiting = 0
  private stopWatching?: Release

  constructor(
    private readonly limit: number,
    private readonly queueLimit: number,
    private readonly watchLimits: (listener: () => void) => Release
  ) {}

  waitForEndpoint(): Release {
    return this.queueSlot('consumer waiting queue is full')
  }

  reserve(
    method: string,
    readLimit: () => number,
    queueBudget: CallAdmission = this
  ): Release | { ready: Promise<Release>; cancel(): void } {
    const methodLimit = readLimit()
    if (this.available(method, methodLimit)) return this.start(method)
    // Endpoint counters can be shared while each reference owns its queue budget.
    const releaseSlot = queueBudget.queueSlot('consumer execution limit exhausted')
    let release: Release | undefined
    let entry: Queued | undefined
    const ready = new Promise<Release>((resolve, reject) => {
      entry = {
        method,
        methodLimit,
        releaseSlot,
        readLimit,
        admit: (finish) => {
          release = finish
          resolve(finish)
        },
        reject
      }
      this.queue.add(entry)
    })
    this.stopWatching ??= this.watchLimits(() => this.refreshLimits())
    return {
      ready,
      cancel: () => {
        if (entry) this.remove(entry)
        release?.()
      }
    }
  }

  private refreshLimits(): void {
    for (const entry of this.queue) {
      try {
        entry.methodLimit = entry.readLimit()
      } catch (error) {
        this.remove(entry)
        entry.reject(error)
      }
    }
    this.admitPending()
  }

  private admitPending(): void {
    for (const entry of this.queue) {
      if (!this.available(entry.method, entry.methodLimit)) continue
      this.remove(entry)
      entry.admit(this.start(entry.method))
    }
  }

  private remove(entry: Queued): void {
    if (!this.queue.delete(entry)) return
    entry.releaseSlot()
    if (this.queue.size) return
    this.stopWatching?.()
    this.stopWatching = undefined
  }

  private queueSlot(message: string): Release {
    if (this.waiting >= this.queueLimit)
      throw new DubboError(message, Code.ResourceExhausted)
    this.waiting++
    return () => { this.waiting-- }
  }

  private available(method: string, methodLimit: number): boolean {
    return (
      (!this.limit || this.total < this.limit) &&
      (!methodLimit || (this.active.get(method) ?? 0) < methodLimit)
    )
  }

  private start(method: string): Release {
    this.total++
    this.active.set(method, (this.active.get(method) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      this.total--
      const active = this.active.get(method)! - 1
      if (active) this.active.set(method, active)
      else this.active.delete(method)
      this.admitPending()
    }
  }
}
