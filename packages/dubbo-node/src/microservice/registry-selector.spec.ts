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

import { RegistrySelector } from './registry-selector.js'
import type { ServiceEndpoint } from './metadata.js'

function endpoint(registryId: string, port: number, registryStale = false): ServiceEndpoint {
  return {
    registryId, registryStale,
    url: 'http://127.0.0.1:' + port,
    service: { name: 'Order', protocol: 'tri', path: 'Order', port, params: {} },
    instance: { application: 'shop', host: '127.0.0.1', port, enabled: true, healthy: true, weight: 1, metadata: {} }
  }
}

describe('zone-aware registry selection', () => {
  const east = { address: 'zookeeper://east', zone: 'a' }
  const west = { address: 'nacos://west', zone: 'b', cluster: 'a' }
  const ids = ['east', 'west']
  const one = endpoint('east', 5001)
  const nine = Array.from({ length: 9 }, (_, i) => endpoint('west', 5010 + i))
  const all = [one, ...nine]
  it('uses the registry weight exactly once for a one-versus-nine directory', () => {
    let sample = 0
    const selector = new RegistrySelector(ids, {
      east: { ...east, weight: 3 }, west: { ...west, weight: 1 }
    }, () => sample)
    const sizes = []
    for (sample of [0, 0.25, 0.5, 0.7499, 0.75, 0.9999])
      sizes.push(selector.choose(all, {})?.endpoints.length)
    expect(sizes).toEqual([1, 1, 1, 1, 9, 9])
    expect(selector.choose(nine, { zone: 'a', force: true })).toBeUndefined()
    expect(selector.choose(nine, { zone: 'a' })?.id).toBe('west')
  })
  it('matches the Java registry vector and keeps stale data behind current candidates', () => {
    const preferred = new RegistrySelector(ids, { east: { ...east, preferred: true, weight: 0 }, west })
    const normal = new RegistrySelector(ids, { east: { ...east, weight: 0 }, west })
    const forced = { zone: 'b', force: true }
    expect([
      preferred.choose(all, forced)?.id, preferred.choose(nine, forced)?.id,
      normal.choose(all, { zone: 'a', force: true })?.id,
      normal.choose(all, { zone: 'missing', force: true })?.id,
      normal.choose(all, { zone: 'missing' })?.id, normal.choose(all, {})?.id
    ]).toEqual(['east', 'west', 'east', undefined, 'west', 'west'])
    const stale = endpoint('east', 5001, true)
    expect(preferred.choose([...nine, stale], {})?.id).toBe('west')
    expect(preferred.choose([stale], {})?.id).toBe('east')
    expect(normal.choose([stale, ...nine], { zone: 'a', force: true })?.id).toBe('east')
  })
  it('breaks ties in registry declaration order and rejects unsafe weights', () => {
    const selector = new RegistrySelector(['west', 'east'], {
      east: { ...east, preferred: true }, west: { ...west, preferred: true }
    })
    expect(selector.choose(all, {})?.id).toBe('west')
    for (const weight of [-1, NaN, 1.3, 2147483648])
      expect(() => new RegistrySelector(ids, { east, west: { ...west, weight } })).toThrow()
  })
})
