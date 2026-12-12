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

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import { mkdir, open, rename, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { Code, DubboError } from '@apachedubbo/dubbo'
import { parseMetadata } from './metadata.js'
import type { ApplicationMetadata } from './metadata.js'
import type { WatchError } from './registry.js'

export interface DiscoveryCacheOptions {
  /** Absolute path to a private directory. No registry URLs or application names appear in filenames. */
  directory: string
  /** A secret 32-byte key supplied by the application, never written to disk. */
  key: Uint8Array
  maxAgeMs: number
}

interface Entry {
  at: number
  value: unknown
}

const maxBytes = 8 * 1024 * 1024
const maxEntries = 256

export function validateDiscoveryCache(options?: DiscoveryCacheOptions): void {
  if (!options) return
  if (typeof options.directory !== 'string' || !isAbsolute(options.directory) ||
      !(options.key instanceof Uint8Array) || options.key.byteLength !== 32 ||
      !Number.isSafeInteger(options.maxAgeMs) || options.maxAgeMs <= 0)
    throw new DubboError('discovery.cache requires an absolute directory, a 32-byte key and a positive maxAgeMs', Code.InvalidArgument)
}

/** A bounded, authenticated restart cache. It never stores instance lists. */
export class DiscoveryCache {
  private readonly file: string
  private readonly key: Buffer
  private readonly entries = new Map<string, Entry>()
  private timer?: NodeJS.Timeout
  private writes = Promise.resolve()
  private dirty = false
  private closed = false

  constructor(
    private readonly options: DiscoveryCacheOptions,
    scope: readonly unknown[],
    private readonly onError: WatchError
  ) {
    const derive = (label: string) => createHmac('sha256', options.key)
      .update(JSON.stringify(['dubbo-discovery-v1', label, scope])).digest()
    this.file = join(options.directory, derive('name').toString('hex') + '.cache')
    this.key = derive('content')
  }

  async restore(): Promise<void> {
    try {
      const handle = await open(this.file, 'r')
      let data: Buffer
      try {
        const stat = await handle.stat()
        if (!stat.isFile() || stat.size < 28 || stat.size > maxBytes + 28) throw new Error()
        data = Buffer.alloc(stat.size)
        if ((await handle.read(data)).bytesRead !== stat.size) throw new Error()
      } finally {
        await handle.close()
      }
      const cipher = createDecipheriv('aes-256-gcm', this.key, data.subarray(0, 12))
      cipher.setAuthTag(data.subarray(12, 28))
      const plain = Buffer.concat([cipher.update(data.subarray(28)), cipher.final()])
      const entries: unknown = JSON.parse(plain.toString('utf8'))
      if (!Array.isArray(entries) || entries.length > maxEntries) throw new Error()
      const restored = new Map<string, Entry>()
      for (const pair of entries) {
        if (!Array.isArray(pair) || typeof pair[0] !== 'string' || !Number.isSafeInteger(pair[1]?.at))
          throw new Error()
        if (this.fresh(pair[1])) restored.set(pair[0], pair[1])
      }
      for (const [key, entry] of restored) this.entries.set(key, entry)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT')
        this.onError(new Error('discarding unreadable Dubbo discovery cache'))
    }
  }

  mapping(service: string): string[] {
    const value = this.get(JSON.stringify(['mapping', service]))
    return Array.isArray(value) && value.every(app => typeof app === 'string')
      ? value.slice(0, 16) : []
  }

  saveMapping(service: string, apps: readonly string[]): void {
    this.put(JSON.stringify(['mapping', service]), apps.slice(0, 16))
  }

  metadata(app: string, revision: string): ApplicationMetadata | undefined {
    const value = this.get(JSON.stringify(['remote', app, revision]))
    if (!value) return
    try {
      return parseMetadata(JSON.parse(String(value)), app, revision)
    } catch {
      this.onError(new Error('discarding invalid cached Dubbo metadata'))
      return
    }
  }

  saveMetadata(metadata: ApplicationMetadata): void {
    // Detach the snapshot before an application can mutate a public endpoint.
    const value = JSON.stringify(metadata)
    if (Buffer.byteLength(value) <= maxBytes)
      this.put(JSON.stringify(['remote', metadata.app, metadata.revision]), value)
  }

  async close(): Promise<void> {
    this.closed = true
    clearTimeout(this.timer)
    this.flush()
    await this.writes
    this.key.fill(0)
    this.entries.clear()
  }

  private fresh(entry: Entry): boolean {
    const age = Date.now() - entry.at
    return age >= 0 && age < this.options.maxAgeMs
  }

  private get(key: string): unknown {
    const entry = this.entries.get(key)
    return entry && this.fresh(entry) ? entry.value : undefined
  }

  private put(key: string, value: unknown): void {
    if (this.closed) return
    this.entries.delete(key)
    this.entries.set(key, { at: Date.now(), value })
    if (this.entries.size > maxEntries) this.entries.delete(this.entries.keys().next().value!)
    this.dirty = true
    this.timer ??= setTimeout(() => this.flush(), 100).unref()
  }

  private flush(): void {
    this.timer = undefined
    if (!this.dirty) return
    this.dirty = false
    this.writes = this.writes.then(() => this.write()).catch(() => {
      this.onError(new Error('could not persist Dubbo discovery cache'))
    })
  }

  private async write(): Promise<void> {
    const records: string[] = []
    let size = 2
    for (const pair of [...this.entries].reverse()) {
      if (!this.fresh(pair[1])) continue
      const text = JSON.stringify(pair)
      const length = Buffer.byteLength(text) + 1
      if (size + length > maxBytes) continue
      size += length
      records.push(text)
    }
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce)
    const encrypted = Buffer.concat([cipher.update('[' + records.reverse().join(',') + ']'), cipher.final()])
    await mkdir(this.options.directory, { recursive: true, mode: 0o700 })
    const temporary = this.file + '.' + randomBytes(16).toString('hex')
    try {
      await writeFile(temporary, Buffer.concat([nonce, cipher.getAuthTag(), encrypted]), { flag: 'wx', mode: 0o600 })
      await rename(temporary, this.file)
    } finally {
      await unlink(temporary).catch(() => undefined)
    }
  }
}
