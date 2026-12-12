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

import { CallStatistics, consistentHashOptions, LoadBalancer } from './load-balance.js'
import type { ServiceEndpoint } from './metadata.js'

function endpoint(port: number, group = 'a', weight = '100'): ServiceEndpoint {
  const host = '127.0.0.1'
  return {
    url: `http://${host}:${port}`,
    service: {
      name: 'example.Greeter', group, version: '2', path: 'example.Greeter',
      protocol: 'tri', port, params: { weight }
    },
    instance: {
      application: 'greeter', host, port, enabled: true, healthy: true,
      weight: 1, metadata: {}
    }
  }
}

describe('shared load balancing statistics', () => {
  it('retains active attempts across directory removal and isolates service identities', () => {
    const primary = endpoint(50001)
    const alias = { ...primary, service: { ...primary.service, name: 'example.GreeterAlias' } }
    const otherGroup = endpoint(50001, 'b')
    const alternate = endpoint(50002, 'a', '0')
    const statistics = new CallStatistics()
    const first = new LoadBalancer(statistics)
    const second = new LoadBalancer(statistics)
    first.update([primary])
    second.update([primary, alternate])
    const finish = statistics.begin(primary, 'Greet')
    expect(second.select('greet', [primary, alternate], 'leastactive', 'Greet')).toBe(alternate)
    expect(second.select('greet', [primary, alternate], 'leastactive', 'Other')).toBe(primary)
    expect(statistics.get(alias, 'Greet')?.active).toBe(1)
    expect(statistics.get(otherGroup, 'Greet')).toBeUndefined()

    first.update([])
    second.update([])
    expect(statistics.get(primary, 'Greet')?.active).toBe(1)
    finish()
    finish(20)
    expect(statistics.get(primary, 'Greet')).toBeUndefined()
  })

  it('shares successful response samples and starts a fresh window when its period changes', () => {
    const primary = endpoint(50001)
    const alternate = endpoint(50002, 'a', '0')
    const endpoints = [primary, alternate]
    const statistics = new CallStatistics()
    const caller = new LoadBalancer(statistics)
    const chooser = new LoadBalancer(statistics)
    caller.update(endpoints)
    chooser.update(endpoints)
    statistics.begin(primary, 'Greet')(150)
    statistics.begin(alternate, 'Greet')(10)
    statistics.begin(primary, 'Greet')()
    expect(statistics.get(primary, 'Greet')?.successes).toBe(1)
    expect(chooser.select('greet', endpoints, 'shortestresponse', 'Greet')).toBe(alternate)

    caller.update([])
    expect(chooser.select('greet', endpoints, 'shortestresponse', 'Greet')).toBe(alternate)
    statistics.setWindowSize(60_000)
    expect(chooser.select('greet', endpoints, 'shortestresponse', 'Greet')).toBe(primary)
  })
})

describe('consistent hash options', () => {
  const input = {
    method: 'greet', wireMethod: 'Greet',
    advertised: { 'hash.nodes': '128', 'Greet.hash.nodes': '64', 'Greet.hash.arguments': '1,0,5' },
    args: [9223372036854775807n, '租户-1']
  }
  it('uses provider method parameters unless the consumer supplies its own', () => {
    expect(consistentHashOptions(input)).toEqual({ key: '租户-19223372036854775807', nodes: 64 })
    expect(consistentHashOptions({ ...input, args: [null, '租户-0'] }).key).toBe('租户-0null')
    expect(consistentHashOptions({
      ...input, parameters: { 'hash.nodes': '32', 'hash.arguments': '1' }
    })).toEqual({ key: '租户-1', nodes: 32 })
  })

  it('does not stringify an arbitrary object or read a streaming request', () => {
    const selector = jasmine.createSpy('selector').and.returnValue('tenant')
    expect(consistentHashOptions({ ...input, args: [{}] }).key).toBeUndefined()
    expect(consistentHashOptions({ ...input, args: undefined, selector }).key).toBeUndefined()
    expect(consistentHashOptions({ ...input, key: '', selector }).key).toBe('')
    expect(selector).not.toHaveBeenCalled()
    expect(consistentHashOptions({ ...input, selector }).key).toBe('tenant')
    expect(() => consistentHashOptions({ ...input, args: [], missing: 'reject' })).toThrow()
    expect(() => consistentHashOptions({ ...input, parameters: { 'hash.nodes': '2048' } })).toThrow()
    expect(() => consistentHashOptions({ ...input, parameters: { 'hash.arguments': '0,x' } })).toThrow()
  })
})
