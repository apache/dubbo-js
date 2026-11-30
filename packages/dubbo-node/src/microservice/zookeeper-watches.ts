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

import type { EventEmitter } from 'node:events'
import { Exception, State } from 'node-zookeeper-client'
import type { Client } from 'node-zookeeper-client'

const removeWatchesOpcode = 18
const anyWatchType = 3
const noWatcher = -121
const maxConcurrentRemovals = 8

type Invalidate = () => void
type RequestError = (Error & { code?: number }) | null
type Watchers = Record<string, EventEmitter | undefined>

interface RemoveWatchesRequest {
  header: { type: number; xid: number }
  payload: { setChrootPath(prefix: string): void }
  toBuffer(): Buffer
}

interface WatchConnectionManager {
  watcherManager: {
    dataWatchers: Watchers
    childWatchers: Watchers
    existenceWatchers: Watchers
  }
  queue(
    request: RemoveWatchesRequest,
    callback: (error: RequestError) => void
  ): void
}

export interface PathWatch {
  readonly notify: Invalidate
  request<Args extends unknown[]>(
    run: (notify: Invalidate, callback: (...args: Args) => void) => void,
    done: (...args: Args) => void
  ): void
  stop(): void
}

interface WatchEntry {
  subscribers: Set<Invalidate>
  notify: Invalidate
  pending: number
  removing: boolean
}

let handlesNoWatcher = false

function removeWatchesRequest(path: string): RemoveWatchesRequest {
  if (!handlesNoWatcher) {
    // The pinned node-zookeeper-client 1.2.1 throws on this standard reply code.
    const factory = Exception as typeof Exception & {
      create(code: number, path?: string): Exception
    }
    const create = factory.create
    factory.create = (code, path) => {
      if (code !== noWatcher) return create(code, path)
      return Object.assign(create(Exception.NO_NODE, path), {
        code: noWatcher,
        name: 'NOWATCHER',
        message: 'ZooKeeper watch is already absent'
      })
    }
    handlesNoWatcher = true
  }
  // The SDK uses the local type to select its response decoder. DELETE and
  // RemoveWatches both return an empty success body. Only the latter goes on the wire.
  const header = { type: 2, xid: 0 }
  return {
    header,
    payload: {
      setChrootPath(prefix) {
        path = path === '/' ? prefix : prefix + path
      }
    },
    toBuffer() {
      const name = Buffer.from(path)
      const frame = Buffer.alloc(20 + name.length)
      frame.writeInt32BE(frame.length - 4)
      frame.writeInt32BE(header.xid, 4)
      frame.writeInt32BE(removeWatchesOpcode, 8)
      frame.writeInt32BE(name.length, 12)
      name.copy(frame, 16)
      frame.writeInt32BE(anyWatchType, 16 + name.length)
      return frame
    }
  }
}

/** Shares each native watch within one private SDK session. */
export class ZookeeperWatches {
  private readonly manager?: WatchConnectionManager
  private readonly entries = new Map<string, WatchEntry>()
  private readonly retired = new Map<string, WatchEntry>()
  private removals = 0
  private cleanup?: NodeJS.Immediate
  private support?: Promise<boolean>

  constructor(
    private readonly client: Client,
    private readonly timeoutMs: number
  ) {
    this.manager = (
      client as Client & {
        connectionManager?: WatchConnectionManager
      }
    ).connectionManager
    client.on('connected', this.removeRetired)
  }

  supported(): Promise<boolean> {
    const manager = this.manager
    if (!manager) return Promise.resolve(false)
    if (!this.support) {
      // Probe before leaving any native registrations on an older ensemble.
      this.support = new Promise<boolean>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error('ZooKeeper watch capability check timed out'))
        }, this.timeoutMs).unref()
        manager.queue(removeWatchesRequest('/'), (error) => {
          clearTimeout(timer)
          if (!error || error.code === noWatcher) resolve(true)
          else if (error.code === Exception.UNIMPLEMENTED) resolve(false)
          else reject(error)
        })
      }).catch((error: unknown) => {
        this.support = undefined
        throw error
      })
    }
    return this.support
  }

  subscribe(path: string, invalidate: Invalidate): PathWatch {
    // A new read will rearm this path. Do not send a queued removal after it.
    this.retired.delete(path)
    let entry = this.entries.get(path)
    if (!entry) {
      const subscribers = new Set<Invalidate>()
      entry = {
        subscribers,
        notify: () => {
          for (const subscriber of [...subscribers]) subscriber()
        },
        pending: 0,
        removing: false
      }
      this.entries.set(path, entry)
    }
    const current = entry
    current.subscribers.add(invalidate)
    return {
      notify: current.notify,
      request: (run, done) => {
        current.pending++
        // The SDK attaches a watch before calling back and can retry internally,
        // even after the registry read's timeout has already elapsed.
        const finish = () => {
          current.pending--
          this.retire(path, current)
        }
        try {
          run(current.notify, (...args) => {
            finish()
            done(...args)
          })
        } catch (error) {
          finish()
          throw error
        }
      },
      stop: () => {
        current.subscribers.delete(invalidate)
        this.retire(path, current)
      }
    }
  }

  close(): void {
    this.client.removeListener('connected', this.removeRetired)
    clearImmediate(this.cleanup)
    this.cleanup = undefined
    this.retired.clear()
    for (const [path, entry] of this.entries) {
      entry.subscribers.clear()
      this.detach(path, entry)
    }
    this.entries.clear()
  }

  private readonly removeRetired = () => {
    for (const [path, entry] of this.entries) this.retire(path, entry)
  }

  private detach(path: string, entry: WatchEntry): void {
    const watchersByType = this.manager?.watcherManager
    if (!watchersByType) return
    const { dataWatchers, childWatchers, existenceWatchers } = watchersByType
    for (const watchers of [dataWatchers, childWatchers, existenceWatchers]) {
      const emitter = watchers[path]
      emitter?.removeListener('notification', entry.notify)
      if (emitter?.listenerCount('notification') === 0) delete watchers[path]
    }
  }

  private retire(path: string, entry: WatchEntry): void {
    if (entry.subscribers.size) return
    this.detach(path, entry)
    if (
      !this.manager ||
      this.entries.get(path) !== entry ||
      entry.pending ||
      entry.removing
    )
      return

    this.retired.set(path, entry)
    this.scheduleCleanup()
  }

  private scheduleCleanup(): void {
    if (
      this.cleanup ||
      !this.retired.size ||
      this.removals >= maxConcurrentRemovals ||
      this.client.getState() !== State.SYNC_CONNECTED
    )
      return
    // Yield after a batch, including when the SDK completes a request inline.
    this.cleanup = setImmediate(() => this.drainRetired()).unref()
  }

  private drainRetired(): void {
    this.cleanup = undefined
    const manager = this.manager
    if (!manager || this.client.getState() !== State.SYNC_CONNECTED) return
    const available = maxConcurrentRemovals - this.removals
    for (let slot = 0; slot < available; slot++) {
      const next = this.retired.entries().next()
      if (next.done) break
      const [path, entry] = next.value
      this.retired.delete(path)
      entry.removing = true
      this.removals++
      const complete = (removed: boolean) => {
        this.removals--
        entry.removing = false
        // Keep failed removals for the next connected event. Once a removal
        // is dispatched, a new watched read follows it on the same session.
        if (removed && !entry.subscribers.size && !entry.pending)
          this.entries.delete(path)
        this.scheduleCleanup()
      }
      try {
        manager.queue(removeWatchesRequest(path), (error) =>
          complete(!error || error.code === noWatcher)
        )
      } catch {
        complete(false)
      }
    }
    this.scheduleCleanup()
  }
}
