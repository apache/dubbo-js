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

import { Code } from '@apachedubbo/dubbo'
import { decodeHessian } from './java-hessian.js'
import type { HessianDecodeLimits } from './hessian-options.js'

describe('Hessian2 reply budgets', () => {
  const decode = (hex: string, limits?: HessianDecodeLimits) =>
    decodeHessian(
      Buffer.from(hex.split(' ').join(''), 'hex'),
      undefined,
      limits
    )

  it('bounds declared collection and field counts before reading their elements', () => {
    for (const data of [
      '58 497fffffff',
      '43 0141 497fffffff',
      '7a 90 91',
      '57 90 91 5a',
      '48 90 91 90 92 5a'
    ]) {
      expect(() => decode(data, { maxCollectionSize: 1 })).toThrowMatching(
        (error) => error.code === Code.ResourceExhausted
      )
    }
    expect(decode('79 90', { maxCollectionSize: 1 })).toEqual([0])
    expect(() => decode('58 8f')).toThrow()
    expect(() => decode('58 92 90')).toThrow()
  })

  it('checks reference indices and counts without expanding shared or cyclic nodes', () => {
    const value = decode('79 51 90', { maxReferences: 1 }) as unknown[]
    expect(value[0]).toBe(value)
    expect(() => decode('79 78', { maxReferences: 1 })).toThrowMatching(
      (error) => error.code === Code.ResourceExhausted
    )
    expect(() => decode('51 90')).toThrow()
    expect(() => decode('79 51 91')).toThrow()
    expect(() => decode('70 90')).toThrow()
    expect(() =>
      decode('43 0141 90 43 0142 90 61', { maxReferences: 1 })
    ).toThrow()
  })

  it('checks depth before recursion and consumes non-final chunks iteratively', () => {
    expect(decode('79 79 90', { maxDepth: 3 })).toEqual([[0]])
    expect(() => decode('79'.repeat(50000) + '90')).toThrowMatching(
      (error) => error.code === Code.ResourceExhausted
    )
    expect(decode('520000'.repeat(25000) + '0141')).toBe('A')
    expect(decode('410000'.repeat(25000) + '2141')).toEqual(Buffer.from('A'))
    expect(() => decode('42 ffff 01')).toThrow()
    expect(() => decode('4e 4e')).toThrow()
    expect(() => decode('57 90')).toThrow()
    expect(() => decode('48 90 91')).toThrow()
  })

  it('validates typed lists, maps and classes before reading fields', () => {
    const strict = { allowedTypes: ['A'] }
    expect(decode('43 0141 91 0178 60 91', strict)).toEqual({ x: 1 })
    for (const data of ['43 0142 91', '70 0142', '55 0142 5a', '4d 0142 5a']) {
      expect(() => decode(data, strict)).toThrowMatching(
        (error) => error.code === Code.PermissionDenied
      )
    }
    expect(() => decode('43 0141 91 095f5f70726f746f5f5f 60 90')).toThrow()
    expect(() => decode('4e', { maxDepth: 257 })).toThrow()
    expect(() => decode('4e', { maxReferences: 0 })).toThrow()
  })
})
