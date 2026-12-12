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


import { parseDocument } from 'yaml'
import { serviceKey } from './metadata.js'
import type { ServiceEndpoint, ServiceIdentity } from './metadata.js'
import type { ConfigCenter, StopWatching, WatchError } from './registry.js'

interface RuleContext extends ServiceIdentity {
  application: string
  host: string
  parameters?: Readonly<Record<string, string>>
}

type Side = 'consumer' | 'provider'
type Values = Readonly<Record<string, string>>
type Match = (value: string | undefined) => boolean

interface Override {
  document: string
  priority: number
  host: string
  parameters: Values
  matches: (context: RuleContext) => boolean
  provider?: (endpoint: Pick<ServiceEndpoint, 'url'>) => boolean
}

interface Document {
  rules?: readonly Override[]
  listeners: Set<() => void>
  stop?: StopWatching
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('expected a mapping')
  return value as Record<string, unknown>
}

function strings(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item))
    throw new Error('expected a list of strings')
  return value
}

function flag(value: unknown, fallback: boolean): boolean {
  if (value === undefined) return fallback
  if (value === true || value === 'true') return true
  if (value === false || value === 'false') return false
  throw new Error('expected a boolean')
}

function integer(value: unknown, min: number, max: number): number {
  if ((typeof value !== 'string' && typeof value !== 'number') ||
      !/^-?\d+$/.test(String(value)) || Number(value) < min || Number(value) > max)
    throw new Error('invalid numeric override')
  return Number(value)
}

function overrides(value: unknown) {
  const input = object(value)
  const parameters: Record<string, string> = Object.create(null)
  for (const [key, raw] of Object.entries(input)) {
    if (key === 'priority') continue
    if (key === 'disabled') {
      parameters[key] = String(flag(raw, false))
      continue
    }
    const match = /^(?:[a-zA-Z_$][\w$]*\.)?(timeout|retries|weight)$/.exec(key)
    if (!match) throw new Error('unsupported override parameter')
    parameters[key] = String(integer(raw, match[1] === 'timeout' ? 1 : 0,
      match[1] === 'retries' ? 10 : 2_147_483_647))
  }
  if (!Object.keys(parameters).length) throw new Error('empty override')
  return { parameters, priority: integer(input.priority ?? 0, -2_147_483_648, 2_147_483_647) }
}

function matcher(value: unknown, address = false): Match {
  const entries = Object.entries(object(value))
  if (entries.length !== 1) throw new Error('invalid matcher')
  const [[kind, pattern]] = entries
  if (typeof pattern !== 'string') throw new Error('expected a string pattern')
  if (kind === 'exact') return input => input === pattern
  if (kind === 'wildcard') {
    if (pattern === '*' || (address && pattern === '0.0.0.0')) return input => input !== undefined
    const star = address ? pattern.lastIndexOf('*') : -1
    if (star < 0) return input => input === pattern
    return input => !!input && input.startsWith(pattern.slice(0, star)) && input.endsWith(pattern.slice(star + 1))
  }
  if (!address && kind === 'prefix') return input => input?.startsWith(pattern) === true
  if (!address && kind === 'empty') return input => !input
  if (!address && kind === 'noempty') return input => !!input
  throw new Error('unsupported matcher')
}

function oneOf(value: unknown): Match {
  const { oneof } = object(value)
  if (!Array.isArray(oneof) || !oneof.length) throw new Error('expected oneof')
  const matches = oneof.map(item => matcher(item))
  return input => matches.some(match => match(input))
}

function conditions(value: unknown) {
  const match = value === undefined ? {} : object(value)
  const tests: ((context: RuleContext) => boolean)[] = []
  let providerAddress: Match | undefined
  for (const [kind, pattern] of Object.entries(match)) {
    if (kind === 'address') {
      const matches = matcher(pattern, true)
      tests.push(context => matches(context.host))
    } else if (kind === 'providerAddress') providerAddress = matcher(pattern, true)
    else if (kind === 'service' || kind === 'app') {
      const matches = oneOf(pattern)
      tests.push(context => matches(kind === 'app' ? context.application : serviceKey(context)))
    } else if (kind === 'param' && Array.isArray(pattern)) {
      for (const entry of pattern) {
        const { key, value } = object(entry)
        if (typeof key !== 'string' || !key) throw new Error('missing match key')
        const matches = matcher(value)
        tests.push(context => matches(context.parameters?.[key]))
      }
    } else throw new Error('unsupported match condition')
  }
  return { tests, providerAddress }
}

function ruleKey(identity: ServiceIdentity) {
  return [identity.name, identity.version ?? '', identity.group ?? ''].join(':')
}

function ruleKeys(context: RuleContext) {
  return [...new Set([context.application, ruleKey(context)].map(key => key + '.configurators'))]
}

/** Validate each side independently. Unsupported fields cannot partially update a document. */
function parse(raw: string | undefined, document: string, side: Side): Override[] {
  if (!raw?.trim()) return []
  if (Buffer.byteLength(raw) > 256 * 1024) throw new Error('rule exceeds the size limit')
  const parsed = parseDocument(raw)
  if (parsed.errors.length) throw new Error('malformed YAML')
  const root = object(parsed.toJS({ maxAliasCount: 0 }))
  if (root.configVersion !== 'v3.0' && root.configVersion !== 'v2.7')
    throw new Error('unsupported configurator version')
  const app = root.scope === 'application'
  if (!app && root.scope !== 'service') throw new Error('invalid scope')
  const key = root.key
  if (typeof key !== 'string' || !key) throw new Error('missing key')
  const parts = /^(?:([^/:]+)\/)?([^/:]+)(?::([^/:]+))?$/.exec(key)
  const expected = app ? key : parts && ruleKey({ name: parts[2], group: parts[1], version: parts[3] })
  if (!expected || document !== expected + '.configurators') throw new Error('key does not match document')
  const enabled = flag(root.enabled, true)
  if (!enabled && root.configs === undefined) return []
  if (!Array.isArray(root.configs)) throw new Error('missing configs')
  const rules: Override[] = []
  for (const value of root.configs) {
    const item = object(value)
    if (item.side !== 'consumer' && item.side !== 'provider') throw new Error('expected a side')
    if (item.side !== side) continue
    if (!(item.type === undefined || item.type === 'general' ? enabled : flag(item.enabled, false))) continue
    const services = app ? strings(item.services) : [key]
    const applications = app ? [key] : strings(item.applications)
    const addresses = strings(item.addresses)
    const providers = strings(item.providerAddresses)
    if (item.match !== undefined && root.configVersion !== 'v3.0') throw new Error('match requires v3.0')
    const { tests, providerAddress } = conditions(item.match)
    const settings = overrides(item.parameters)
    if (side === 'provider' && settings.parameters.disabled !== undefined)
      throw new Error('provider disabling requires an explicit lifecycle change')
    const provider = providers.length || providerAddress ? (endpoint: Pick<ServiceEndpoint, 'url'>) => {
      const url = new URL(endpoint.url)
      const port = url.port || (url.protocol === 'https:' ? '443' : '80')
      const address = url.hostname + ':' + port
      return (!providerAddress || providerAddress(address)) && (!providers.length ||
        providers.some(p => p === address || p === url.hostname || p === '0.0.0.0' ||
          p === '0.0.0.0:*' || p === '0.0.0.0:' + port))
    } : undefined
    for (const address of addresses.length ? addresses : ['0.0.0.0']) {
      const host = address.replace(/^(\[[^\]]+\]|[^:]+):\d+$/, '$1').replace(/^\[|\]$/g, '')
      rules.push({
        ...settings, document, host, provider,
        matches: context =>
          (host === '0.0.0.0' || host === context.host) &&
          (!applications.length || applications.includes('*') || applications.includes(context.application)) &&
          (!services.length || services.includes('*') || services.includes(serviceKey(context))) &&
          tests.every(test => test(context))
      })
    }
  }
  return rules.sort((a, b) => a.host === b.host ? a.priority - b.priority : a.host < b.host ? -1 : 1)
}

export class ConfiguratorSnapshot {
  constructor(private readonly rules: readonly Override[], readonly sources: readonly string[]) {}

  parameters(endpoint?: Pick<ServiceEndpoint, 'url'>): Values {
    const result: Record<string, string> = Object.create(null)
    for (const rule of this.rules)
      if (!rule.provider || (endpoint && rule.provider(endpoint))) Object.assign(result, rule.parameters)
    return result
  }

  /** Publish only known methods, under their protobuf wire names. */
  providerParameters(url: string, methods: ReadonlyMap<string, string>): Values {
    const values = this.parameters({ url })
    const result: Record<string, string> = Object.create(null)
    for (const [key, value] of Object.entries(values)) {
      const dot = key.indexOf('.')
      if (dot < 0) result[key] = value
      else {
        const wire = methods.get(key.slice(0, dot))
        if (!wire) continue
        const name = wire + key.slice(dot)
        result[name] = values[name] ?? value
      }
    }
    return result
  }

  origin(local: string, wire: string, property: string, endpoint?: ServiceEndpoint) {
    for (const key of [wire + '.' + property, local + '.' + property, property])
      for (let i = this.rules.length - 1; i >= 0; i--) {
        const rule = this.rules[i]
        if (rule.parameters[key] !== undefined && (!rule.provider || (endpoint && rule.provider(endpoint))))
          return { source: 'configurator' as const, key, document: rule.document }
      }
    return undefined
  }

  policy(local: string, wire: string, endpoint?: ServiceEndpoint) {
    const values = this.parameters(endpoint)
    const read = (key: string) => {
      const value = values[`${wire}.${key}`] ?? values[`${local}.${key}`] ?? values[key]
      return value === undefined ? undefined : Number(value)
    }
    return { timeoutMs: read('timeout'), retries: read('retries') }
  }
}

export interface ConfiguratorBinding {
  current(): ConfiguratorSnapshot | undefined
  project(endpoints: readonly ServiceEndpoint[]): readonly ServiceEndpoint[]
  watch(listener: () => void): StopWatching
  close(): void
}

/** Share each document across references. Late callbacks cannot replace a newer watch. */
export class ConfiguratorRules {
  private readonly documents = new Map<string, Document>()
  private readonly initial = new Map<string, Override[]>()

  constructor(
    private readonly center: ConfigCenter,
    private readonly group: string,
    private readonly onError: WatchError,
    private readonly onSelection?: (service: string, sources: readonly string[], disabled: number, eligible: number) => void,
    private readonly side: Side = 'consumer'
  ) {}

  get size(): number { return this.documents.size }

  /** Fetch each key once before publishing the first revision. Watches refresh it afterwards. */
  async preload(contexts: readonly RuleContext[], check: boolean): Promise<void> {
    const keys = new Set(contexts.flatMap(ruleKeys))
    await Promise.all([...keys].map(async key => {
      try {
        const raw = await this.center.getConfig(this.group, key)
        try {
          this.initial.set(key, parse(raw, key, this.side))
        } catch {
          throw new Error(`invalid Dubbo configurator ${key}`)
        }
      } catch (error) {
        if (check) throw error
        this.onError(error)
        this.initial.set(key, [])
      }
    }))
  }

  bind(context: RuleContext): ConfiguratorBinding {
    const keys = ruleKeys(context)
    const listeners = new Set<() => void>()
    let current: ConfiguratorSnapshot | undefined
    const entries = new Map<string, Document>()
    const refresh = () => {
      const rules: Override[] = []
      const sources: string[] = []
      for (const [key, entry] of entries) {
        if (!entry.rules) return
        const matches = entry.rules.filter(rule => rule.matches(context))
        if (matches.length) sources.push(key)
        rules.push(...matches)
      }
      current = new ConfiguratorSnapshot(rules, sources)
      for (const listener of listeners) listener()
    }
    const close = () => {
      listeners.clear()
      for (const [key, entry] of entries) {
        entry.listeners.delete(refresh)
        if (!entry.listeners.size) {
          this.documents.delete(key)
          entry.stop?.()
        }
      }
      entries.clear()
    }
    try {
      for (const key of keys) {
        const entry = this.retain(key)
        entries.set(key, entry)
        entry.listeners.add(refresh)
      }
      refresh()
    } catch (error) {
      close()
      throw error
    }
    return {
      current: () => current,
      project: endpoints => {
        if (!current) return []
        if (!current.sources.length) return endpoints
        const selected: ServiceEndpoint[] = []
        for (const endpoint of endpoints) {
          const changes = current.parameters(endpoint)
          if (changes.disabled === 'true') continue
          if (!Object.keys(changes).length) selected.push(endpoint)
          else selected.push({
            ...endpoint,
            service: { ...endpoint.service, params: { ...endpoint.service.params, ...changes } }
          })
        }
        this.onSelection?.(context.name, current.sources, endpoints.length - selected.length, selected.length)
        return selected
      },
      watch: listener => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      close
    }
  }

  private retain(key: string): Document {
    const previous = this.documents.get(key)
    if (previous) { this.initial.delete(key); return previous }
    const entry: Document = { listeners: new Set(), rules: this.initial.get(key) }
    this.initial.delete(key)
    this.documents.set(key, entry)
    const active = () => this.documents.get(key) === entry
    try {
      entry.stop = this.center.watchConfig(this.group, key, raw => {
        if (!active()) return
        try {
          entry.rules = parse(raw, key, this.side)
        } catch {
          // Parser errors can contain raw YAML, including credentials from an invalid document.
          this.onError(new Error(`invalid Dubbo configurator ${key}, retaining previous policy`))
          return
        }
        for (const update of entry.listeners) update()
      }, error => { if (active()) this.onError(error) })
      return entry
    } catch (error) {
      this.documents.delete(key)
      throw error
    }
  }
}
