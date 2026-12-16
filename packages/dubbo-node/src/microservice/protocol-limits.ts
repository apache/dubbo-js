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

import type { Settings } from 'node:http2'
import { Code, DubboError } from '@apachedubbo/dubbo'
import type { ProtocolConfig } from './runtime-options.js'
import type { ApplicationProperties } from './config-center.js'

export interface TripleConfig {
  /** Cap each incoming and outgoing RPC message, including decoded requests. */
  maxMessageSize?: number
  /** Total request body bytes on the wire, including the five-byte frame prefixes. */
  maxBodySize?: number
  /** Total wire bytes of response messages, excluding final status and trailers. */
  maxResponseBodySize?: number
  /** Additional limit for the output of each request decompression. */
  maxDecompressedMessageSize?: number
  /** HTTP/1 parser limit in bytes. HTTP/2 uses maxHeaderListSize. */
  maxHeaderSize?: number
  maxHeaderListSize?: number
  maxConcurrentStreams?: number
  headerTableSize?: number
  initialWindowSize?: number
  connectionInitialWindowSize?: number
  maxFrameSize?: number
}

export function protocolLimits(id: string, config: ProtocolConfig, properties: ApplicationProperties) {
  const prefixes = ['dubbo.protocols.' + id, 'dubbo.protocol']
  const triple = prefixes.map(prefix => prefix + '.triple')
  const check = (key: string, value: number | undefined, min = 1, max = 0x7fffffff) => {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < min || value > max))
      throw new DubboError(`invalid ${key}, expected an integer from ${min} to ${max}`, Code.InvalidArgument)
    return value
  }
  const read = (key: keyof TripleConfig, min?: number, max?: number) => check(
    key, config.triple?.[key] ?? properties.integer(triple, key.replace(/[A-Z]/g, c => '-' + c.toLowerCase())),
    min, max
  )
  const settings: Settings = { ...config.tls?.settings }
  for (const key of ['maxConcurrentStreams', 'maxHeaderListSize', 'headerTableSize', 'initialWindowSize', 'maxFrameSize'] as const) {
    const value = key === 'maxFrameSize' ? read(key, 16384, 16777215)
      : read(key, key === 'headerTableSize' || key === 'maxConcurrentStreams' ? 0 : 1)
    if (value !== undefined) settings[key] = value
  }
  const options = config.router
  const maxMessage = read('maxMessageSize')
  const messageLimit = (limit?: number) => maxMessage === undefined ? limit ?? 4 * 1024 * 1024
    : Math.min(limit ?? maxMessage, maxMessage)
  return {
    accepts: check('accepts', config.accepts ?? properties.integer(prefixes, 'accepts'), 0),
    maxHeaderSize: read('maxHeaderSize'),
    connectionWindow: read('connectionInitialWindowSize', 65535),
    settings,
    router: {
      ...options,
      readMaxBytes: messageLimit(options?.readMaxBytes),
      writeMaxBytes: messageLimit(options?.writeMaxBytes),
      maxBodySize: read('maxBodySize') ?? options?.maxBodySize,
      maxResponseBodySize: read('maxResponseBodySize') ?? options?.maxResponseBodySize,
      maxDecompressedMessageSize: read('maxDecompressedMessageSize') ?? options?.maxDecompressedMessageSize
    }
  }
}
