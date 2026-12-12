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
import { mergeValues, normalizeMerger } from './cluster.js'

describe('group result mergers', () => {
  it('accepts Java default and disabled merger parameters', () => {
    for (const value of ['', false, 'False', '0', 'NULL', 'N/A']) expect(normalizeMerger(value)).toBeUndefined()
    for (const value of [true, 'true', 'DEFAULT']) expect(normalizeMerger(value)).toBeTrue()
    expect(() => normalizeMerger('.mergeByReflection')).toThrowError(DubboError)
  })

  it('merges list, set and map replies in group order', () => {
    expect(mergeValues(true, [[1, 2], [2]])).toEqual([1, 2, 2])
    expect(mergeValues('set', [[1, 2], [2, 3]])).toEqual([1, 2, 3])
    expect(mergeValues(true, [new Set([1]), new Set([1, 2])])).toEqual(new Set([1, 2]))
    expect(mergeValues('map', [new Map([['a', 1]]), new Map([['a', 2]])])).toEqual(new Map([['a', 2]]))
    const result = mergeValues('map', [JSON.parse('{"__proto__":3}'), { a: 2 }]) as Record<string, number>
    expect(Object.getPrototypeOf(result)).toBeNull()
    expect(result['__proto__']).toBe(3)
    expect(result.a).toBe(2)
  })

  it('rejects heterogeneous values and promise-returning mergers', () => {
    expect(() => mergeValues(true, [new Map(), []])).toThrowError(DubboError, /incompatible/)
    try { mergeValues(async () => 1, [1, 2]); fail('expected synchronous validation') }
    catch (error) { expect(DubboError.from(error).code).toBe(Code.InvalidArgument) }
  })
})
