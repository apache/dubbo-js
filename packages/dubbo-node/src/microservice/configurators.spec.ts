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

import { ConfiguratorRules } from './configurators.js'
import type { ConfigCenter } from './registry.js'
import type { ServiceEndpoint } from './metadata.js'
import { RouteRules } from './route-rules.js'

const context = {
  application: 'shop', host: '10.0.1.1', name: 'example.Order', group: 'blue', version: '1',
  parameters: { region: 'east' }
}
const appKey = 'shop.configurators'
const serviceKey = 'example.Order:1:blue.configurators'
const service = 'blue/example.Order:1'
function provider(port: number, region = 'east', tag = ''): ServiceEndpoint {
  return {
    instance: {
      application: 'store', host: '127.0.0.1', port, healthy: true, enabled: true, weight: 1, metadata: {}
    },
    service: {
      name: context.name, group: 'blue', version: '1', port, protocol: 'tri', path: context.name,
      params: { weight: '100', region, 'dubbo.tag': tag }
    },
    url: 'http://127.0.0.1:' + port
  }
}
function fixture() {
  const errors: string[] = []
  const live = new Map<string, (value?: string) => void>()
  const center: ConfigCenter = {
    getConfig: async () => undefined,
    watchConfig(_group, key, update) {
      expect(live.has(key)).toBeFalse()
      live.set(key, update)
      return () => { live.delete(key) }
    }
  }
  const report = (error: unknown) => errors.push(String(error))
  const rules = new ConfiguratorRules(center, 'dubbo', report)
  const put = (key: string, value?: unknown) => live.get(key)!(JSON.stringify(value))
  return { center, live, rules, errors, put, report }
}

describe('Java consumer configurators', () => {
  const base = { configVersion: 'v3.0', scope: 'service', key: service }
  const item = { side: 'consumer', parameters: { timeout: 500 } }
  it('waits for both initial documents and discards retired callbacks on resubscription', () => {
    const { rules, live, put } = fixture()
    const binding = rules.bind(context)
    const other = rules.bind(context)
    expect(live.size).toBe(2)
    put(serviceKey, { ...base, configs: [item] })
    expect(binding.current()).toBeUndefined()
    expect(binding.project([provider(5001)])).toEqual([])
    put(appKey)
    expect(binding.current()?.policy('say', 'Say').timeoutMs).toBe(500)
    const late = live.get(serviceKey)!
    binding.close()
    expect(live.size).toBe(2)
    other.close()
    expect(live.size).toBe(0)
    const next = rules.bind(context)
    put(appKey)
    put(serviceKey)
    late(JSON.stringify({ ...base, configs: [item] }))
    expect(next.current()?.policy('say', 'Say').timeoutMs).toBeUndefined()
    next.close()
    expect(rules.size).toBe(0)
  })

  it('applies methods, application, host, priority, side and provider address without mutating metadata', () => {
    const { rules, put } = fixture()
    const binding = rules.bind(context)
    put(appKey, { configVersion: 'v2.7', scope: 'application', key: 'shop', configs: [
      { side: 'consumer', parameters: { timeout: 1800, retries: 2 } },
      { side: 'consumer', services: ['red/example.Order:1'], parameters: { timeout: 99 } }
    ] })
    put(serviceKey, { ...base, configs: [
      { ...item, addresses: ['10.0.1.1'], parameters: { timeout: 700, priority: 1 } },
      { ...item, addresses: ['10.0.1.1'], parameters: { timeout: 650, priority: 0 } },
      { ...item, parameters: { timeout: 800, priority: 8 } },
      { ...item, applications: ['other'] },
      { ...item, side: 'provider' },
      { ...item, addresses: ['10.0.1.2'] },
      { ...item, match: { app: { oneof: [{ exact: 'shop' }] },
        service: { oneof: [{ prefix: 'blue/' }] }, param: [{ key: 'region', value: { exact: 'east' } }] },
        parameters: { 'Say.timeout': 400, 'Say.retries': 0 } },
      { ...item, providerAddresses: ['0.0.0.0:5001'], parameters: { weight: 0 } },
      { ...item, match: { providerAddress: { exact: '127.0.0.1:5002' } }, parameters: { disabled: true } }
    ] })
    const pinned = binding.current()!
    expect(pinned.policy('say', 'Say')).toEqual({ timeoutMs: 400, retries: 0 })
    expect(pinned.policy('read', 'Read')).toEqual({ timeoutMs: 700, retries: 2 })
    const first = provider(5001)
    const selected = binding.project([first, provider(5002)])
    expect(selected.length).toBe(1)
    expect(selected[0].service.params.weight).toBe('0')
    expect(first.service.params.weight).toBe('100')
    put(serviceKey)
    expect(binding.current()?.policy('say', 'Say')).toEqual({ timeoutMs: 1800, retries: 2 })
    expect(pinned.policy('say', 'Say').timeoutMs).toBe(400)
    binding.close()
  })

  it('retains the last valid policy atomically on malformed, unsafe, or misdirected updates', () => {
    const { rules, live, put, errors } = fixture()
    const binding = rules.bind(context)
    put(appKey)
    put(serviceKey, { ...base, configs: [item] })
    const before = binding.current()
    for (const bad of [
      { ...base, configs: [item], configVersion: 'v4' },
      { ...base, configs: [item], key: 'red/example.Order:1' },
      { ...base, configs: [{ ...item, parameters: { disabled: 'maybe' } }] },
      { ...base, configs: [item, { ...item, parameters: { retries: 11 } }] },
      { ...base, configs: [{ ...item, match: { unknown: 'secret' } }] },
      { ...base, configs: [{ ...item, parameters: { token: 'secret' } }] }
    ]) {
      put(serviceKey, bad)
      expect(binding.current()).toBe(before)
    }
    live.get(serviceKey)!('secret: [')
    live.get(serviceKey)!('x'.repeat(262145))
    expect(errors.length).toBe(8)
    expect(errors.join()).not.toContain('secret')
    put(serviceKey, { ...base, enabled: false, configs: [item] })
    expect(binding.current()?.policy('say', 'Say').timeoutMs).toBeUndefined()
    binding.close()
  })
})

describe('Java service affinity', () => {
  const key = 'example.Order:1:blue.affinity-router'
  const rule = (ratio: number) => ({
    configVersion: 'v3.1', scope: 'service', key: service, affinityAware: { key: 'region', ratio }
  })
  it('matches the Java vectors including an exact threshold and no match at ratio zero', () => {
    const { center, live, report, put, errors } = fixture()
    const routes = new RouteRules(center, 'dubbo', report, { affinity: true, routes: false })
    const update = routes.observe(context)
    const endpoints = [provider(5010), provider(5011), provider(5012, 'west'), provider(5013, 'west')]
    update(endpoints)
    expect([...live.keys()]).toEqual([key])
    const sizes = []
    for (const region of ['east', 'missing']) {
      for (const ratio of [0, 50, 51]) {
        put(key, rule(ratio))
        sizes.push(routes.current({ ...context, parameters: { region } }, endpoints)?.length)
      }
    }
    expect(sizes).toEqual([2, 2, 4, 0, 4, 4])
    put(key, rule(50))
    put(key, rule(101))
    expect(errors.length).toBe(1)
    expect(routes.current(context, endpoints)?.length).toBe(2)
    put(key)
    expect(routes.current(context, endpoints)?.length).toBe(4)
    update([])
    expect(live.size).toBe(0)
  })
  it('never brings back a provider removed by a forced tag or a condition', () => {
    const { center, live, put, report } = fixture()
    const routes = new RouteRules(center, 'dubbo', report, { affinity: true })
    const update = routes.observe(context)
    const endpoints = [provider(5001, 'east', 'tag'), provider(5002, 'west', 'tag'), provider(5003)]
    update(endpoints)
    for (const name of live.keys()) put(name)
    put('shop.condition-router', { force: true, conditions: ['=> port!=5001'] })
    put(key, rule(50))
    expect(routes.current(context, endpoints, 'tag', true)).toEqual([endpoints[1]])
    expect(routes.current(context, endpoints, 'absent', true)).toEqual([])
    update([])
    expect(live.size).toBe(0)
  })
})
