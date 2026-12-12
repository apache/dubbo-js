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

import {
  advertisedHttp1Port,
  http1Directory,
  mediaParameters,
  createMediaMatcher
} from './media-capabilities.js'
import type { ServiceEndpoint } from './metadata.js'

function supportsMedia(
  target: ServiceEndpoint,
  ...args: Parameters<typeof createMediaMatcher>
) {
  return createMediaMatcher(...args)(target)
}

function endpoint(params: Record<string, string>): ServiceEndpoint {
  return {
    url: 'https://[::1]:20880',
    service: {
      name: 'Order',
      protocol: 'tri',
      path: 'Order',
      port: 20880,
      params
    },
    instance: {
      application: 'shop',
      host: '::1',
      port: 20880,
      enabled: true,
      healthy: true,
      weight: 1,
      metadata: {}
    }
  }
}

describe('Triple service media capabilities', () => {
  const binary = 'application/grpc+proto'
  const json = 'application/json'
  const wrapper = 'application/triple+wrapper'

  it('orders service and method media as Java strings regardless of the host locale', () => {
    const web = 'application/grpc-web+proto'
    const params = mediaParameters(
      new Map([
        ['List', [web, binary]],
        ['Get', [json, web]]
      ])
    )
    // Java String.compareTo sorts '+' before '-' even when a locale collates them differently.
    expect(params['tri.content-types']).toBe([binary, web, json].join(','))
    expect(params['List.tri.content-types.h2']).toBe([binary, web].join(','))
  })

  it('keeps unconfigured revisions and checks both scopes before transport selection', () => {
    expect(mediaParameters(new Map([['List', undefined]]), 20880)).toEqual({})
    const params = mediaParameters(
      new Map([
        ['List', [json, binary, json]],
        ['Watch', [binary]]
      ]),
      8443
    )
    expect(params).toEqual({
      'tri.content-types': binary + ',' + json,
      'tri.content-types.h2': binary + ',' + json,
      'tri.content-types.h1': json,
      'tri.http1.port': '8443',
      'Watch.tri.content-types': binary,
      'Watch.tri.content-types.h2': binary
    })
    const target = endpoint(params)
    expect(supportsMedia(target, 'List', 'list', json, true, false)).toBeTrue()
    expect(
      supportsMedia(target, 'Watch', 'stream', json, true, false)
    ).toBeFalse()
    expect(
      supportsMedia(target, 'Watch', 'stream', undefined, false, false)
    ).toBeTrue()
    params['tri.http1.port'] = '65536'
    expect(supportsMedia(target, 'List', 'list', json, true, false)).toBeFalse()
  })

  it('matches mixed revisions without retaining a previous result after reexport', () => {
    const both = binary + ',' + json
    const match = createMediaMatcher('List', 'listOrders', json, false, false)
    const replicas = Array.from({ length: 256 }, (_, i) =>
      endpoint({
        'tri.content-types': both,
        'tri.content-types.h2': both,
        'list.tri.content-types': i % 2 ? binary : json
      })
    )
    expect(replicas.filter(match).length).toBe(128)
    const params = replicas[0].service.params
    params['listOrders.tri.content-types'] = binary
    expect(match(replicas[0])).toBeFalse()
    params['List.tri.content-types'] = json
    expect(match(replicas[0])).toBeTrue()
    params['tri.content-types.h2'] = binary
    expect(match(replicas[0])).toBeFalse()
  })

  it('preserves old IDL, implicit Wrapper and HTTP JSON while rejecting new unadvertised modes', () => {
    const target = endpoint({})
    expect(
      supportsMedia(target, 'Greet', 'greet', undefined, false, false)
    ).toBeTrue()
    expect(
      supportsMedia(target, 'Greet', 'greet', undefined, true, true)
    ).toBeTrue()
    for (const format of [
      wrapper,
      'application/proto',
      'application/grpc+json'
    ]) {
      expect(
        supportsMedia(target, 'Greet', 'greet', format, false, false)
      ).toBeFalse()
    }
    const params = target.service.params
    params['Greet.tri.content-types'] = wrapper
    expect(
      supportsMedia(target, 'Greet', 'greet', wrapper, false, false)
    ).toBeFalse()
    delete params['Greet.tri.content-types']
    params['tri.content-types'] = wrapper
    expect(
      supportsMedia(target, 'Greet', 'greet', wrapper, false, false)
    ).toBeFalse()
    params['tri.serializations'] = 'hessian4'
    expect(
      supportsMedia(target, 'Greet', 'greet', wrapper, false, false)
    ).toBeTrue()
    params['greet.tri.serializations'] = 'other'
    expect(
      supportsMedia(target, 'Greet', 'greet', wrapper, false, false)
    ).toBeFalse()
  })

  it('keeps fixed Hessian and custom HTTP capabilities independent', () => {
    const fixed = 'application/triple+hessian2'
    const custom = 'application/vnd.triple.sample'
    const target = endpoint({
      'tri.content-types': wrapper,
      'tri.serializations': 'hessian2'
    })
    const match = createMediaMatcher('Say', 'say', fixed, false, false)
    expect(match(target)).toBeFalse()
    target.service.params['tri.content-types'] = fixed
    expect(match(target)).toBeTrue()
    delete target.service.params['tri.serializations']
    expect(match(target)).toBeFalse()
    const params = mediaParameters(new Map([['Say', [custom]]]), 8181)
    expect(params['tri.content-types.h1']).toBe(custom)
    expect(params['tri.content-types.h2']).toBe(custom)
    expect(
      supportsMedia(endpoint(params), 'Say', 'say', custom, true, false)
    ).toBeTrue()
    expect(
      supportsMedia(endpoint(params), 'Say', 'say', wrapper, false, false)
    ).toBeFalse()
  })

  it('only exposes a reachable HTTP port and leaves the source endpoints intact', async () => {
    expect(advertisedHttp1Port(undefined, 40000, 20880, 443)).toBeUndefined()
    expect(advertisedHttp1Port(undefined, 20880, 20880, 443)).toBe(443)
    expect(advertisedHttp1Port(8080, undefined, 20880, 443)).toBeUndefined()
    expect(() => advertisedHttp1Port(65536, 8080, 20880, 443)).toThrow()
    const source = [
      endpoint({ 'tri.content-types.h1': json, 'tri.http1.port': '8443' })
    ]
    const view = http1Directory({
      current: () => source,
      ready: async () => source,
      watch: () => () => {},
      close() {}
    })
    expect((await view.ready())[0].url).toBe('https://[::1]:8443')
    expect(view.current()).toBe(await view.ready())
    expect(source[0].url).toBe('https://[::1]:20880')
  })
})
