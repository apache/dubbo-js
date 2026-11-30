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

import { ApplicationProperties, parseProperties } from './config-center.js'
import type { ConfigCenter } from './registry.js'

describe('Java properties', () => {
  it('parses escaped keys and long whitespace separators', () => {
    const key = String.raw`some\ key\:name`
    const whitespace = ' '.repeat(65_536)
    const value = String.raw`\u4e2d\tvalue`
    const parsed = parseProperties(
      key + whitespace + '=' + whitespace + value + '\nempty' + whitespace
    )
    expect(parsed['some key:name']).toBe('中\tvalue')
    expect(parsed.empty).toBe('')
  })
})

describe('configuration center retry policy', () => {
  it('applies method retry flags in document and prefix order', async () => {
    const reference = 'dubbo.reference.example.Greeter'
    const method = `${reference}.greet`
    const wire = `${reference}.Greet`
    const globalConfig = `${wire}.retry=false\ndubbo.consumer.retries=2\nshortestResponseSlidePeriod=30000`
    const updates = new Map<string, (value?: string) => void>()
    const center: ConfigCenter = {
      getConfig: (group) => Promise.resolve(group === 'dubbo' ? globalConfig : undefined),
      watchConfig(group, _key, update) {
        updates.set(group, update)
        return () => updates.delete(group)
      }
    }
    const config = new ApplicationProperties()
    await config.start(center, { registry: 'main' }, 'consumer', fail)
    const retries = () => config.retryCount([method, wire], [reference, 'dubbo.consumer'])
    const update = updates.get('consumer')!
    try {
      expect(retries()).toBe(0)
      expect(config.integer([''], 'shortestResponseSlidePeriod')).toBe(30_000)
      update(`${reference}.retries=1\nshortestResponseSlidePeriod=5000`)
      expect(retries()).toBe(1)
      expect(config.integer([''], 'shortestResponseSlidePeriod')).toBe(5000)
      update(`${wire}.retry=true`)
      expect(retries()).toBe(2)
      update(`${method}.retry=false\n${method}.retries=4`)
      expect(retries()).toBe(0)
      update(`${method}.retry=invalid`)
      expect(retries).toThrowError(/invalid boolean configuration for .*\.retry/)
    } finally {
      config.close()
    }
  })
})

describe('configuration center parameter maps', () => {
  it('merges per key and replaces a document on reload', async () => {
    const method = 'dubbo.reference.example.Greeter.greet'
    const reference = 'dubbo.reference.example.Greeter'
    const defaults = 'dubbo.consumer'
    const global = [
      `${defaults}.parameters.region=global`,
      `${defaults}.parameters.hash.arguments=0,1`,
      `${method}.parameters.tier=global-method`,
      `${method}.parameters.lane=global-only`
    ].join('\n')
    const application = [
      `${reference}.parameters=[{tier:app},{endpoint:https://example.com:9443},{__proto__:data},]`,
      `${reference}.parameters.ignored=inline-wins`,
      `${defaults}.parameters.region=local`,
      `${method}.parameters= `,
      `${method}.parameters.match.parameters.mode=on`
    ].join('\n')
    const watchers = new Map<string, (value?: string) => void>()
    const center: ConfigCenter = {
      getConfig: (group) =>
        Promise.resolve(group === 'dubbo' ? global : application),
      watchConfig(group, _key, update) {
        watchers.set(group, update)
        return () => watchers.delete(group)
      }
    }
    const config = new ApplicationProperties()
    await config.start(center, { registry: 'main' }, 'consumer', fail)
    const prefixes = [method, reference, defaults]
    try {
      expect(config.parameters(prefixes)).toEqual({
        region: 'local',
        'hash.arguments': '0,1',
        tier: 'app',
        lane: 'global-only',
        endpoint: 'https://example.com:9443',
        ['__proto__']: 'data',
        'match.parameters.mode': 'on'
      })
      watchers.get('consumer')!(`${method}.parameters.tier=updated`)
      expect(config.parameters(prefixes)).toEqual({
        region: 'global',
        'hash.arguments': '0,1',
        tier: 'updated',
        lane: 'global-only'
      })
      watchers.get('consumer')!()
      expect(config.parameters(prefixes)?.tier).toBe('global-method')
    } finally {
      config.close()
    }
    expect(watchers.size).toBe(0)
  })
})
