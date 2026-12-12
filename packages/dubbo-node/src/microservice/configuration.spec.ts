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
import {
  callDefaults, interfacePropertyPrefixes, referenceStartup, resolveReferenceConfig, resolveServiceConfig
} from './configuration.js'
import { ApplicationProperties } from './config-center.js'
import type { DubboOptions } from './application.js'

describe('Dubbo configuration layers', () => {
  const application = { name: 'shop', parameters: { region: 'east', owner: 'app' } }
  it('keeps the JS startup contract and makes Java init and check opt-in', () => {
    const properties = new ApplicationProperties()
    const js = { application }
    const java = { application, compatibility: { javaReferenceStartup: true } }
    expect(referenceStartup(js, {}, properties, [])).toEqual({
      subscribe: false, check: false, probe: false, timeout: undefined
    })
    expect(referenceStartup(js, { check: true, init: false, timeoutMs: 450 }, properties, []).timeout).toBe(450)
    expect(referenceStartup(java, { timeoutMs: 450 }, properties, [])).toEqual({
      subscribe: true, check: true, probe: true, timeout: 30_000
    })
    expect(referenceStartup(java, { init: false, check: true }, properties, []).subscribe).toBeFalse()
    expect(referenceStartup(java, { check: false, lazy: true }, properties, [])).toEqual({
      subscribe: true, check: false, probe: false, timeout: undefined
    })
    const module = { checkReferenceTimeoutMs: 900 }
    expect(referenceStartup({ ...java, module }, {}, properties, []).timeout).toBe(900)
    expect(referenceStartup({ ...java, module }, { checkTimeoutMs: 800 }, properties, []).timeout).toBe(800)
  })

  it('opts into Java unary timeout and retry fallbacks independently and never replays streams', () => {
    const js = { application }
    const timeout = { javaUnaryTimeout: true }
    const retries = { javaFailoverRetries: true }
    expect(callDefaults(js, true)).toEqual({ timeoutMs: 5000, retries: 0 })
    expect(callDefaults({ application, compatibility: timeout }, true)).toEqual({ timeoutMs: 3000, retries: 0 })
    expect(callDefaults({ application, compatibility: retries }, true)).toEqual({ timeoutMs: 5000, retries: 2 })
    expect(callDefaults({ application, compatibility: { ...timeout, ...retries } }, false))
      .toEqual({ timeoutMs: 5000, retries: 0 })
  })
  it('applies service method aliases within each layer and preserves explicit zero and false', () => {
    const options: DubboOptions = {
      application,
      service: {
        register: true, weight: 50, provider: 'normal',
        methods: { say: { timeoutMs: 100, parameters: { fromDefault: '1' } } }
      },
      provider: {
        normal: { weight: 10 },
        fast: {
          register: false, weight: 20, parameters: { owner: 'template' },
          methods: { Say: { timeoutMs: 200 }, say: { timeoutMs: 300, executes: 2 } }
        }
      }
    }
    const resolved = resolveServiceConfig(options, {
      provider: 'fast', weight: 0, register: undefined,
      methods: { Say: { timeoutMs: 400 }, say: { executes: 0, parameters: { owner: 'method' } } }
    })
    expect(resolved.config.weight).toBe(0)
    expect(resolved.config.register).toBeFalse()
    expect(resolved.config.parameters).toEqual({ region: 'east', owner: 'template' })
    expect(resolved.method('say', 'Say')).toEqual({
      timeoutMs: 400, executes: 0, parameters: { fromDefault: '1', owner: 'method' }
    })
    expect(resolveServiceConfig(options).config.weight).toBe(10)
    expect(options.service?.methods?.say.timeoutMs).toBe(100)
  })

  it('merges endpoint exclusions and headers across consumer layers without leaking between references', () => {
    const options: DubboOptions = {
      application,
      reference: {
        providedBy: 'base', headers: { 'x-base': 'on', 'x-mode': 'default' },
        excludedEndpoints: ['a'], methods: { say: { retries: 3, headers: { 'x-method': 'default' } } }
      },
      consumer: {
        reads: {
          application: 'store', headers: { 'X-Mode': 'read' }, excludedEndpoints: ['b'],
          parameters: { owner: 'reader' },
          methods: { Say: { headers: { 'x-flag': 'on' }, excludedEndpoints: ['c'] } }
        }
      }
    }
    const read = resolveReferenceConfig(options, {
      consumer: 'reads', excludedEndpoints: ['d'],
      methods: { say: { retries: 0, headers: { 'x-Method': 'leaf' }, excludedEndpoints: ['e'] } }
    })
    expect(read.config.providedBy).toBe('store')
    expect(read.config.excludedEndpoints).toEqual(['a', 'b', 'd'])
    expect(read.config.parameters).toEqual({ region: 'east', owner: 'reader' })
    const method = read.method('say', 'Say')
    expect(method.excludedEndpoints).toEqual(['c', 'e'])
    expect(method.retries).toBe(0)
    const headers = read.headers(method, { 'x-mode': 'call' })
    expect(headers.get('x-mode')).toBe('call')
    expect(headers.get('x-flag')).toBe('on')
    expect(headers.get('x-base')).toBe('on')
    expect(headers.get('x-method')).toBe('leaf')
    expect(read.headers(method).get('x-mode')).toBe('read')
    const base = resolveReferenceConfig(options)
    expect(base.config.providedBy).toBe('base')
    expect(base.method('say', 'Say').retries).toBe(3)
    expect(base.headers(base.method('say', 'Say')).has('x-flag')).toBeFalse()
  })

  it('rejects missing or inherited template names before starting any subscription', () => {
    for (const name of ['missing', '__proto__', 'constructor', '']) {
      for (const resolve of [
        () => resolveServiceConfig({ application, provider: {} }, { provider: name }),
        () => resolveReferenceConfig({ application, consumer: {} }, { consumer: name })
      ]) {
        let error
        try { resolve() } catch (e) { error = e }
        expect(error).toEqual(jasmine.objectContaining<DubboError>({ code: Code.InvalidArgument }))
      }
    }
  })

  it('orders specific properties ahead of the named and global defaults', () => {
    expect(interfacePropertyPrefixes('reference', 'demo.Order', 'reads')).toEqual([
      'dubbo.reference.demo.Order', 'dubbo.references.demo.Order', 'dubbo.consumers.reads', 'dubbo.consumer'
    ])
    expect(interfacePropertyPrefixes('service', 'demo.Order', 'exports', 'say', 'Say')).toEqual([
      'dubbo.service.demo.Order.say', 'dubbo.service.demo.Order.Say',
      'dubbo.services.demo.Order.methods.say', 'dubbo.services.demo.Order.methods.Say',
      'dubbo.providers.exports.methods.say', 'dubbo.providers.exports.methods.Say'
    ])
  })
})

describe('Java compatibility and publication defaults', () => {
  const application = { name: 'shop' }
  it('enables the startup and unary defaults together and honors explicit opt-outs', () => {
    const properties = new ApplicationProperties()
    const preset = { application, compatibility: { javaDefaults: true } }
    expect(referenceStartup(preset, {}, properties, [])).toEqual({
      subscribe: true, check: true, probe: true, timeout: 30000
    })
    expect(callDefaults(preset, true)).toEqual({ timeoutMs: 3000, retries: 2 })
    expect(callDefaults(preset, false)).toEqual({ timeoutMs: 5000, retries: 0 })
    const custom = { application, compatibility: {
      javaDefaults: true, javaReferenceStartup: false, javaUnaryTimeout: false, javaFailoverRetries: false
    } }
    expect(referenceStartup(custom, {}, properties, []).subscribe).toBeFalse()
    expect(callDefaults(custom, true)).toEqual({ timeoutMs: 5000, retries: 0 })
  })

  it('applies the selected listener between provider and service without merging unrelated options', () => {
    const options: DubboOptions = {
      application, service: { parameters: { tier: 'default' } },
      provider: { api: { protocol: 'blue', register: true, parameters: { owner: 'template' } } },
      protocol: {
        blue: { port: 4001, register: false, parameters: { owner: 'listener', region: 'blue' } },
        green: { register: true, parameters: { region: 'green' } }
      }
    }
    const config = resolveServiceConfig(options, { provider: 'api' }).config
    expect(config.parameters).toEqual({ tier: 'default', owner: 'listener', region: 'blue' })
    expect(config.register).toBeFalse()
    expect('port' in config).toBeFalse()
    const service = resolveServiceConfig(options, {
      provider: 'api', register: true, parameters: { owner: 'service' }
    }).config
    expect(service.register).toBeTrue()
    expect(service.parameters?.owner).toBe('service')
    const green = resolveServiceConfig(options, { provider: 'api', protocol: 'green' }).config
    expect(green.parameters).toEqual({ tier: 'default', owner: 'template', region: 'green' })
  })

  it('rejects identity, token and TLS changes in shared protocol metadata', () => {
    for (const key of ['group', 'version', 'token', 'ssl-enabled', 'password', 'register']) {
      const protocol = { tri: { parameters: { [key]: 'secret-value' } } }
      expect(() => resolveServiceConfig({ application, protocol }))
        .toThrowError(/invalid or reserved protocol metadata parameter$/)
    }
  })
})
