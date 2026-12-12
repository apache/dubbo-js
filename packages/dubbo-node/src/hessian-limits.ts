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
import { DecoderV2 } from 'hessian.js'

import type { HessianDecodeLimits } from "./hessian-options.js";

export function hessianLimits(options?: HessianDecodeLimits) {
  const limits = {
    maxDepth: options?.maxDepth ?? 64,
    maxCollectionSize: options?.maxCollectionSize ?? 65536,
    maxReferences: options?.maxReferences ?? 65536
  }
  for (const [name, value] of Object.entries(limits)) {
    if (
      !Number.isSafeInteger(value) ||
      value < 1 ||
      value > (name === 'maxDepth' ? 256 : 0x7fffffff)
    ) {
      throw new DubboError('invalid Hessian2 ' + name, Code.InvalidArgument)
    }
  }
  const names = options?.allowedTypes
  if (
    names !== undefined &&
    (!Array.isArray(names) ||
      names.some((name) => typeof name !== 'string' || !name.length))
  ) {
    throw new DubboError('invalid Hessian2 allowedTypes', Code.InvalidArgument)
  }
  return {
    ...limits,
    allowedTypes: names === undefined ? undefined : new Set(names)
  }
}

function exceeded(name: string): never {
  throw new DubboError('Hessian2 reply exceeds ' + name, Code.ResourceExhausted)
}

/** Enforce budgets while reading the wire, before hessian.js fills containers. */
export class BoundedHessianDecoder extends DecoderV2 {
  private depth = 0

  constructor(
    private readonly data: Buffer,
    private readonly limits: ReturnType<typeof hessianLimits>
  ) {
    super(data)
  }

  decode(): unknown {
    const value = this.read()
    if (this.byteBuffer.position() !== this.data.length)
      throw new TypeError('unexpected Hessian2 reply length')
    return value
  }

  override read(withType?: boolean): unknown {
    if (this.depth >= this.limits.maxDepth) exceeded('maxDepth')
    this.depth++
    try {
      // The upstream decoder recursively calls readObject for adjacent class
      // definitions. Process them iteratively and check counts before reading fields.
      while (this.data[this.byteBuffer.position()] === 0x43) {
        this.byteBuffer.skip(1)
        if (this.classes.length >= this.limits.maxReferences)
          exceeded('maxReferences')
        const name = this.readString()
        this.checkType(name)
        const count = this.readInt()
        this.checkSize(count)
        const fields: string[] = []
        for (let i = 0; i < count; i++) {
          const field = this.readString()
          if (field === '__proto__')
            throw new TypeError('invalid Hessian2 field')
          fields.push(
            /^this\$\d+$/.test(field) ? '$$ignore_inner_property$$' : field
          )
        }
        this.classes.push({ name, fields })
      }
      return this.readValue(withType)
    } finally {
      this.depth--
    }
  }

  protected readValue(withType?: boolean): unknown {
    return super.read(withType)
  }

  protected checkSize(value: number): void {
    if (!Number.isSafeInteger(value) || value < 0)
      throw new TypeError('invalid Hessian2 collection length')
    if (value > this.limits.maxCollectionSize) exceeded('maxCollectionSize')
  }

  private checkType(name: string): void {
    if (
      typeof name !== 'string' ||
      Object.prototype.hasOwnProperty.call(Object.prototype, name)
    )
      throw new TypeError('invalid Hessian2 type')
    if (name && this.limits.allowedTypes && !this.limits.allowedTypes.has(name))
      throw new DubboError(
        'Hessian2 reply type is not allowed',
        Code.PermissionDenied
      )
  }

  protected override readType(): string {
    const name = super.readType()
    if (this.types.length > this.limits.maxReferences) exceeded('maxReferences')
    this.checkType(name)
    return name
  }

  protected override _addRef(value: object): void {
    if (this.refId >= this.limits.maxReferences) exceeded('maxReferences')
    super._addRef(value)
  }

  protected override readRefId(): number {
    const index = super.readRefId()
    if (!Number.isSafeInteger(index) || index < 0 || index >= this.refId)
      throw new TypeError('invalid Hessian2 reference')
    return index
  }

  protected override _readFixedLengthItems(
    length: number,
    list: unknown[],
    withType?: boolean
  ): void {
    this.checkSize(length)
    if (length > this.data.length - this.byteBuffer.position())
      throw new TypeError('truncated Hessian2 list')
    super._readFixedLengthItems(length, list, withType)
  }

  // Avoid recursion on a sequence of non-final string chunks. Hessian counts
  // UTF-16 code units, so retain the dependency's CESU-8 reader.
  override readString(): string {
    let prefix = ''
    while (this.data[this.byteBuffer.position()] === 0x52) {
      this.byteBuffer.skip(1)
      prefix += this._readUTF8String()
    }
    return prefix + super.readString()
  }

  override readBytes(): Buffer {
    let offset = this.byteBuffer.position()
    const readChunk = () => {
      const code = this.data[offset++]
      let length: number
      if (code === 0x41 || code === 0x42) {
        length = this.data.readUInt16BE(offset)
        offset += 2
      } else if (code >= 0x20 && code <= 0x2f) length = code - 0x20
      else if (code >= 0x34 && code <= 0x37)
        length = (code - 0x34) * 256 + this.data.readUInt8(offset++)
      else throw new TypeError('invalid Hessian2 binary chunk')
      offset += length
      if (offset > this.data.length)
        throw new TypeError('truncated Hessian2 binary')
      return length
    }
    // Count without allocating a Buffer per chunk. The payload is already
    // bounded by readMaxBytes at the Triple Wrapper layer.
    const start = offset
    let total = 0
    while (this.data[offset] === 0x41) total += readChunk()
    total += readChunk()
    const result = Buffer.alloc(total)
    const end = offset
    offset = start
    let written = 0
    while (offset < end) {
      const length = readChunk()
      this.data.copy(result, written, offset - length, offset)
      written += length
    }
    this.byteBuffer.skip(end - start)
    return result
  }
}
