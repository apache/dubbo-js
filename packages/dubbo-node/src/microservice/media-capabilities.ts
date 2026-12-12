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
  normalizeContentType,
  isCustomType,
  wrapperMedia,
  type ProviderContentType
} from '@apachedubbo/dubbo/protocol'
import { compareJavaStrings } from './java-interop.js'
import type { ServiceEndpoint } from './metadata.js'
import type { ServiceSubscription } from './discovery.js'

const types = 'tri.content-types'
const binary = 'application/grpc+proto'

/** Construct a fresh service snapshot. Keep implicit legacy exports byte-for-byte unchanged. */
export function mediaParameters(
  methods: ReadonlyMap<string, readonly ProviderContentType[] | undefined>,
  http1Port?: number
): Record<string, string> {
  const params: Record<string, string> = {}
  if (![...methods.values()].some((value) => value !== undefined)) return params
  const union = new Set<string>()
  const effective = new Map<string, string[]>()
  for (const [name, allowed] of methods) {
    const values = [...new Set<string>(allowed ?? [binary])].sort(compareJavaStrings)
    for (const value of values) union.add(value)
    effective.set(name, values)
  }
  const publish = (prefix: string, values: string[]) => {
    params[prefix + types] = params[prefix + types + '.h2'] = values.join(',')
    const h1 = values.filter(
      (type) =>
        type === 'application/json' ||
        type === 'application/proto' ||
        isCustomType(type)
    )
    if (http1Port && h1.length) {
      params[prefix + types + '.h1'] = h1.join(',')
      params['tri.http1.port'] = String(http1Port)
    }
  }
  publish('', [...union].sort(compareJavaStrings))
  for (const [name, values] of effective)
    if (values.length !== union.size) publish(name + '.', values)
  return params
}

function includes(list: string | undefined, expected: string) {
  if (typeof list !== 'string') return false
  return list.split(',').some((item) => {
    const type = item.trim().toLowerCase()
    if (expected === 'hessian2') return type === 'hessian4' || type === expected
    return wrapperMedia(expected)
      ? type === expected
      : normalizeContentType(type) === expected
  })
}

function keys(prefix: string) {
  const all = prefix + types
  return {
    all,
    h1: all + '.h1',
    h2: all + '.h2',
    serialization: prefix + 'tri.serializations'
  }
}
const service = keys('')

/** Prepare method keys once for the entire candidate list. Only cache the last
 * list string, never an endpoint or revision that can change before retry. */
export function createMediaMatcher(
  wire: string,
  method: string,
  requested: string | undefined,
  http1: boolean,
  legacyJson: boolean
) {
  const expected = requested ?? (legacyJson ? 'application/json' : binary)
  const legacy = legacyJson || (!http1 && expected === binary)
  const serialization = !!wrapperMedia(expected)
  const lower = wire.charAt(0).toLowerCase() + wire.slice(1)
  const scopes: (typeof service)[] = []
  if (wire) scopes.push(keys(wire + '.'))
  if (method && method !== wire) scopes.push(keys(method + '.'))
  if (lower && lower !== wire && lower !== method)
    scopes.push(keys(lower + '.'))
  const selected = http1 ? 'h1' : 'h2'
  const alternate = http1 ? 'h2' : 'h1'
  let last: string | undefined
  let accepted = false
  const matches = (list: string) => {
    if (list === expected) return true
    if (list !== last) {
      last = list
      accepted = includes(list, expected)
    }
    return accepted
  }
  return (endpoint: ServiceEndpoint) => {
    const params = endpoint.service.params
    if (!params) return legacy
    if (serialization && !includes(params[service.serialization], 'hessian2'))
      return false
    let declared = false
    // The service is intersected with the first matching method spelling.
    for (let i = -1; i < scopes.length; i++) {
      const scope = i < 0 ? service : scopes[i]
      const all = params[scope.all]
      const list = params[scope[selected]]
      const other = params[scope[alternate]]
      if (all === undefined && list === undefined && other === undefined) {
        if (i < 0 || params[scope.serialization] === undefined) continue
      } else {
        declared = true
        if (all !== undefined && !matches(all)) return false
        if (list !== undefined ? !matches(list) : http1 || other !== undefined)
          return false
      }
      if (i >= 0) {
        if (
          serialization &&
          params[scope.serialization] !== undefined &&
          !includes(params[scope.serialization], 'hessian2')
        )
          return false
        break
      }
    }
    if (!declared) return legacy
    if (!http1) return true
    if (
      expected !== 'application/json' &&
      expected !== 'application/proto' &&
      !isCustomType(expected)
    )
      return false
    return (
      params['tri.http1.port'] === undefined ||
      validPort(params['tri.http1.port'])
    )
  }
}

function validPort(port: string) {
  return /^[1-9][0-9]{0,4}$/.test(port) && Number(port) <= 65535
}

/** Rebind only the port before connection tracking. The registry host and TLS policy are authoritative. */
export function http1Directory(
  source: ServiceSubscription
): ServiceSubscription {
  const cache = new WeakMap<
    readonly ServiceEndpoint[],
    readonly ServiceEndpoint[]
  >()
  const map = (values: readonly ServiceEndpoint[]) => {
    const found = cache.get(values)
    if (found) return found
    const mapped = values.map((endpoint) => {
      const port = endpoint.service.params?.['tri.http1.port']
      if (
        !port ||
        !validPort(port) ||
        !endpoint.service.params?.[types + '.h1']
      )
        return endpoint
      const target = new URL(endpoint.url)
      target.port = port
      return { ...endpoint, url: target.origin }
    })
    cache.set(values, mapped)
    return mapped
  }
  return {
    current: () => map(source.current()),
    ready: async (timeout, signal) => map(await source.ready(timeout, signal)),
    watch: (listener) => source.watch((values) => listener(map(values))),
    close: () => source.close()
  }
}

export function advertisedHttp1Port(
  configured: number | undefined,
  bound: number | undefined,
  main: number,
  advertised: number
): number | undefined {
  if (configured !== undefined && !validPort(String(configured)))
    throw new DubboError(
      'invalid advertised HTTP/1.1 port',
      Code.InvalidArgument
    )
  if (bound === undefined) return undefined
  return configured ?? (bound === main ? advertised : undefined)
}
