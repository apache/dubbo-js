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

import { performance } from 'node:perf_hooks'
import { getAbortSignalReason } from '@apachedubbo/dubbo/protocol'
import { watchSnapshot } from './registry.js'
import type {
  ObserveRegistryPoll,
  RegistryPollObservation,
  RegistryPollStatus,
  StopWatching,
  WatchError
} from './registry.js'

interface Listener<T> {
  update(value: T): void
  error: WatchError
  onChecked?: (value: T) => void
}

type Result<T> = { value: T } | { error: unknown }

interface Watch<T> {
  listeners: Set<Listener<T>>
  latest?: Result<T>
  stop?: StopWatching
}

export class NacosPollScheduler {
  private readonly waiting = new Map<() => void, number>()
  private active = 0

  constructor(
    private readonly limit: number,
    private readonly observe?: ObserveRegistryPoll
  ) {}

  status(): RegistryPollStatus {
    const oldest = this.waiting.values().next()
    return {
      limit: this.limit,
      active: this.active,
      queued: this.waiting.size,
      ...(oldest.done
        ? {}
        : { oldestQueuedMs: performance.now() - oldest.value })
    }
  }

  read<T>(
    operation: RegistryPollObservation['operation'],
    signal: AbortSignal,
    read: (signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    if (signal.aborted) return Promise.reject(getAbortSignalReason(signal))
    return new Promise((resolve, reject) => {
      let queuedAt: number | undefined
      const start = () => {
        signal.removeEventListener('abort', cancel)
        this.active++
        if (queuedAt !== undefined && !signal.aborted) {
          try {
            this.observe?.({
              operation,
              queueWaitMs: performance.now() - queuedAt
            })
          } catch {
            // Observers cannot prevent a poll from running.
          }
        }
        void this.run(signal, read).then(resolve, reject)
      }
      const cancel = () => {
        this.waiting.delete(start)
        reject(getAbortSignalReason(signal))
      }
      if (this.active < this.limit) start()
      else {
        queuedAt = performance.now()
        this.waiting.set(start, queuedAt)
        signal.addEventListener('abort', cancel, { once: true })
      }
    })
  }

  private async run<T>(
    signal: AbortSignal,
    read: (signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    try {
      if (signal.aborted) throw getAbortSignalReason(signal)
      return await read(signal)
    } finally {
      this.active--
      const next = this.waiting.keys().next()
      if (!next.done) {
        this.waiting.delete(next.value)
        next.value()
      }
    }
  }
}

/** Shares one HTTP poll per query within a Nacos registry client. */
export class NacosWatches<T> {
  private readonly watches = new Map<string, Watch<T>>()
  private closed = false

  constructor(
    private readonly intervalMs: number,
    private readonly scheduler: NacosPollScheduler,
    private readonly operation: RegistryPollObservation['operation']
  ) {}

  subscribe(
    key: string,
    read: (signal: AbortSignal) => Promise<T>,
    listener: Listener<T>
  ): StopWatching {
    if (this.closed) throw new Error('Nacos client is closed')
    let watch = this.watches.get(key)
    if (!watch) {
      watch = { listeners: new Set([listener]) }
      this.watches.set(key, watch)
      this.start(watch, read)
    } else {
      watch.listeners.add(listener)
      this.replay(watch, listener)
    }
    const current = watch
    return () => {
      if (!current.listeners.delete(listener) || current.listeners.size) return
      this.watches.delete(key)
      this.stop(current)
    }
  }

  close(): void {
    this.closed = true
    for (const watch of this.watches.values()) this.stop(watch)
    this.watches.clear()
  }

  private start(
    watch: Watch<T>,
    read: (signal: AbortSignal) => Promise<T>
  ): void {
    const controller = new AbortController()
    const stop = watchSnapshot(
      this.intervalMs,
      () => this.scheduler.read(this.operation, controller.signal, read),
      (value) => this.publish(watch, { value }),
      (error) => this.publish(watch, { error }),
      (value) => {
        for (const listener of [...watch.listeners]) {
          if (watch.listeners.has(listener)) check(listener, value)
        }
      }
    )
    watch.stop = () => {
      stop()
      controller.abort()
    }
  }

  private replay(watch: Watch<T>, listener: Listener<T>): void {
    const latest = watch.latest
    if (!latest) return
    queueMicrotask(() => {
      if (!watch.listeners.has(listener) || watch.latest !== latest) return
      if ('value' in latest) check(listener, latest.value)
      if (watch.listeners.has(listener)) deliver(listener, latest)
    })
  }

  private publish(watch: Watch<T>, result: Result<T>): void {
    if (watch.listeners.size === 0) return
    watch.latest = result
    for (const listener of [...watch.listeners]) {
      if (watch.listeners.has(listener)) deliver(listener, result)
    }
  }

  private stop(watch: Watch<T>): void {
    watch.latest = undefined
    watch.listeners.clear()
    watch.stop?.()
    watch.stop = undefined
  }
}

function check<T>(listener: Listener<T>, value: T): void {
  try {
    listener.onChecked?.(value)
  } catch (error) {
    report(listener, error)
  }
}

function deliver<T>(listener: Listener<T>, result: Result<T>): void {
  if ('error' in result) {
    report(listener, result.error)
    return
  }
  try {
    listener.update(result.value)
  } catch (error) {
    report(listener, error)
  }
}

function report<T>(listener: Listener<T>, error: unknown): void {
  try {
    listener.error(error)
  } catch {
    // An error callback must not affect other subscribers or the poll schedule.
  }
}
