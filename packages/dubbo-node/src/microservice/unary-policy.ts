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

import { createHash } from 'node:crypto'
import { Code, DubboError } from '@apachedubbo/dubbo'
import type { ServiceEndpoint } from './metadata.js'

export type UnaryValidator = (args: readonly unknown[]) => void
export type UnaryFallback = (cause: DubboError, args: readonly unknown[]) => unknown

export interface UnaryCacheOptions {
  ttlMs: number
  /** Maximum cached results for this method of this reference. Default 64. */
  maxEntries?: number
  /** Maximum serialized response bytes for this method. Default 4 MiB. */
  maxBytes?: number
  /** Return undefined to bypass caching, e.g. for an unidentified caller. */
  partition: (args: readonly unknown[]) => string | undefined
}

export function validateUnary(validate: UnaryValidator | undefined, args: readonly unknown[]) {
  if (!validate) return
  try {
    const result: unknown = validate(args)
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(result).catch(() => undefined)
      throw new TypeError('validate must be synchronous')
    }
  } catch (reason) {
    if (reason instanceof DubboError) throw reason
    throw new DubboError('RPC validation failed', Code.InvalidArgument, undefined, undefined, reason)
  }
}

interface RecordValue {
  expires: number
  bytes: Uint8Array
}

/** One bounded LRU per method and reference. Never retain request headers or response metadata. */
export class UnaryCache {
  private readonly records = new Map<string, RecordValue>()
  private size = 0
  private readonly maxEntries: number
  private readonly maxBytes: number

  constructor(private readonly options: UnaryCacheOptions) {
    this.maxEntries = options.maxEntries ?? 64
    this.maxBytes = options.maxBytes ?? 4 * 1024 * 1024
    if (typeof options.partition !== 'function' ||
        [this.maxEntries, this.maxBytes, options.ttlMs].some(value => !Number.isSafeInteger(value) || value <= 0))
      throw new DubboError('invalid unary cache configuration', Code.InvalidArgument)
  }

  key(args: readonly unknown[], request: Uint8Array, headers: Headers, endpoint: ServiceEndpoint,
    contentType: string | undefined): string | undefined {
    const partition = this.options.partition(args)
    if (partition === undefined) return
    if (typeof partition !== 'string' || !partition)
      throw new DubboError('expected a non-empty cache partition', Code.InvalidArgument)
    const fields: [string, string][] = []
    headers.forEach((value, key) => fields.push([key, value]))
    const { name, group, version, path, params } = endpoint.service
    const identity = JSON.stringify([
      name, group, version, path, endpoint.url, endpoint.instance.metadata['dubbo.metadata.revision'],
      params.token, partition, contentType, fields
    ])
    return createHash('sha256').update(identity).update(request).digest('hex')
  }

  read(key: string): Uint8Array | undefined {
    const entry = this.records.get(key)
    if (!entry) return
    this.records.delete(key)
    if (performance.now() >= entry.expires) {
      this.size -= entry.bytes.length
      return
    }
    this.records.set(key, entry)
    return entry.bytes
  }

  write(key: string, bytes: Uint8Array) {
    const previous = this.records.get(key)
    if (previous) {
      this.records.delete(key)
      this.size -= previous.bytes.length
    }
    if (bytes.length > this.maxBytes) return
    while (this.records.size >= this.maxEntries || this.size + bytes.length > this.maxBytes) {
      const oldest = this.records.entries().next().value!
      this.records.delete(oldest[0])
      this.size -= oldest[1].bytes.length
    }
    this.records.set(key, { expires: performance.now() + this.options.ttlMs, bytes })
    this.size += bytes.length
  }
}
