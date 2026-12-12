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
import type { ServiceEndpoint, ServiceIdentity } from './metadata.js'
import type { ConfigCenter, StopWatching, WatchError } from './registry.js'
import { providerTag } from './routing.js'

type ValueOf = (key: string) => string | undefined
type Matcher = (value: string | undefined) => boolean
type Predicate = (valueOf: ValueOf, consumer?: ValueOf) => boolean
type EndpointMatch = (endpoint: ServiceEndpoint) => boolean

interface Affinity {
  key: string
  ratio: number
}

interface RouteOptions {
  routes?: boolean
  affinity?: boolean
  onAffinity?: (service: string, method: string, key: string, ratio: number,
    candidates: number, matched: number, fallback: boolean) => void
}

interface RuleSet {
  affinity?: Affinity
  force: boolean
  conditions?: { when: Predicate; providers?: Predicate }[]
  tags?: Map<string, EndpointMatch>
}

interface RuleDocument {
  users: number
  loaded: boolean
  value?: RuleSet
  stop?: StopWatching
  listeners: Set<() => void>
}

function ruleKeys(
  context: RoutingContext,
  endpoints: readonly ServiceEndpoint[]
) {
  const serviceKey = [
    context.name,
    context.version ?? '',
    context.group ?? ''
  ].join(':')
  return {
    consumer: context.application + '.condition-router',
    exactService: serviceKey + '.condition-router',
    affinity: serviceKey + '.affinity-router',
    service: context.name + '.condition-router',
    providers: [
      ...new Set(endpoints.map((endpoint) => endpoint.instance.application))
    ].map((app) => ({
      app,
      condition: app + '.condition-router',
      tag: app + '.tag-router'
    }))
  }
}

export interface RoutingContext extends ServiceIdentity {
  application: string
  host: string
  method?: string
  headers?: { get(name: string): string | null }
  arguments?: readonly unknown[]
  parameters?: Readonly<Record<string, string>>
}

export interface PendingRouteSelection {
  pending: Promise<readonly ServiceEndpoint[]>
  stop: StopWatching
}

export class RouteRules {
  private readonly documents = new Map<string, RuleDocument>()
  private closed = false

  constructor(
    private readonly center: ConfigCenter,
    private readonly group: string,
    private readonly onError: WatchError,
    private readonly options: RouteOptions = {}
  ) {}

  private documentKeys(keys: ReturnType<typeof ruleKeys>): string[] {
    const names = this.options.routes === false ? [] : [
      keys.consumer, keys.exactService, keys.service,
      ...keys.providers.flatMap(({ condition, tag }) => [condition, tag])
    ]
    if (this.options.affinity) names.push(keys.affinity)
    return names
  }

  get watchedRules(): number {
    return this.documents.size
  }

  observe(
    context: RoutingContext,
    onChange?: () => void
  ): (endpoints: readonly ServiceEndpoint[]) => void {
    let owned = new Set<string>()
    return (endpoints) => {
      if (this.closed) return
      const next = new Set(
        endpoints.length ? this.documentKeys(ruleKeys(context, endpoints)) : []
      )
      for (const key of next) {
        if (owned.has(key)) continue
        const document = this.retain(key)
        if (onChange) document.listeners.add(onChange)
      }
      for (const key of owned) {
        if (next.has(key)) continue
        const document = this.documents.get(key)
        if (!document) continue
        if (onChange) document.listeners.delete(onChange)
        if (--document.users === 0) {
          this.documents.delete(key)
          document.stop?.()
          for (const listener of document.listeners) listener()
        }
      }
      owned = next
    }
  }

  apply(
    context: RoutingContext,
    endpoints: readonly ServiceEndpoint[],
    tag?: string,
    forceTag?: boolean
  ): PendingRouteSelection {
    const keys = ruleKeys(context, endpoints)
    const names = this.documentKeys(keys)
    const documents = names.map((key) => this.documents.get(key))
    let stop: StopWatching = () => undefined
    const pending = new Promise<readonly ServiceEndpoint[]>((resolve) => {
      const finish = (selection: readonly ServiceEndpoint[]) => {
        for (const document of documents) document?.listeners.delete(update)
        resolve(selection)
      }
      const update = () => {
        if (
          this.closed ||
          documents.some(
            (document, index) =>
              !document || document !== this.documents.get(names[index])
          )
        )
          finish([])
        else if (documents.every((document) => document?.loaded))
          finish(this.evaluate(context, endpoints, keys, tag, forceTag))
      }
      stop = () => finish([])
      for (const document of documents) document?.listeners.add(update)
      update()
    })
    return { pending, stop }
  }

  current(
    context: RoutingContext,
    endpoints: readonly ServiceEndpoint[],
    tag?: string,
    forceTag?: boolean
  ): readonly ServiceEndpoint[] | undefined {
    if (this.closed || !endpoints.length) return []
    const keys = ruleKeys(context, endpoints)
    if (this.documentKeys(keys).some((key) => !this.documents.get(key)?.loaded))
      return
    return this.evaluate(context, endpoints, keys, tag, forceTag)
  }

  private evaluate(
    context: RoutingContext,
    endpoints: readonly ServiceEndpoint[],
    keys: ReturnType<typeof ruleKeys>,
    tag?: string,
    forceTag?: boolean
  ): readonly ServiceEndpoint[] {
    const consumer = getConsumerValue(context)
    const filtered = applyConditions(
      applyConditions(
        endpoints,
        this.documents.get(keys.consumer)?.value,
        consumer
      ),
      this.documents.get(keys.exactService)?.value ??
        this.documents.get(keys.service)?.value,
      consumer
    )
    const matching: ServiceEndpoint[] = []
    const untagged: ServiceEndpoint[] = []
    const all: ServiceEndpoint[] = []
    for (const { app, condition, tag: tagKey } of keys.providers) {
      const rules = this.documents.get(condition)?.value
      const tags = this.documents.get(tagKey)?.value
      const inputs = filtered.filter(
        (endpoint) => endpoint.instance.application === app
      )
      const candidates =
        app === context.application
          ? inputs
          : applyConditions(inputs, rules, consumer)
      if (tag === '*') {
        all.push(...candidates)
        continue
      }
      let configured = tag ? tags?.tags?.get(tag) : undefined
      if (!configured && tag && !forceTag && tag.includes('|')) {
        const levels = tag.split('|')
        while (!configured && levels.length > 1) {
          levels.pop()
          configured = tags?.tags?.get(levels.join('|'))
        }
      }
      if (tag) {
        matching.push(
          ...candidates.filter(
            (endpoint) =>
              configured ? configured(endpoint) : providerTag(endpoint) === tag
          )
        )
      }
      if (!forceTag || !tag) {
        if (configured && tags?.force) continue
        const assigned = [...(tags?.tags?.values() ?? [])]
        untagged.push(
          ...candidates.filter(
            (endpoint) =>
              !providerTag(endpoint) &&
              !assigned.some((match) => match(endpoint))
          )
        )
      }
    }
    // Affinity can only narrow the result of hard isolation rules. Its
    // fallback must never restore a disabled, excluded or untagged provider.
    const eligible = tag === '*' ? all : matching.length ? matching : untagged
    const affinity = this.documents.get(keys.affinity)?.value?.affinity
    if (!affinity || !eligible.length) return eligible
    const { key, ratio } = affinity
    const local = consumer(key)
    const preferred = eligible.filter(endpoint =>
      local !== undefined && getProviderValue(endpoint, key) === local)
    const fallback = preferred.length / eligible.length < ratio / 100
    if (context.method)
      this.options.onAffinity?.(context.name, context.method, key, ratio,
        eligible.length, preferred.length, fallback)
    return fallback ? eligible : preferred
  }

  close(): void {
    this.closed = true
    for (const document of this.documents.values()) {
      document.stop?.()
      for (const listener of document.listeners) listener()
    }
    this.documents.clear()
  }

  private retain(key: string): RuleDocument {
    const existing = this.documents.get(key)
    if (existing) {
      existing.users++
      return existing
    }
    const entry: RuleDocument = {
      users: 1,
      loaded: false,
      listeners: new Set()
    }
    this.documents.set(key, entry)
    const kind = key.endsWith('.tag-router') ? 'tag' :
      key.endsWith('.affinity-router') ? 'affinity' : 'condition'
    entry.stop = this.center.watchConfig(
      this.group,
      key,
      (raw) => {
        if (this.documents.get(key) !== entry) return
        try {
          entry.value = parseRules(raw, kind)
          entry.loaded = true
          for (const listener of entry.listeners) listener()
        } catch (error) {
          this.onError(
            Object.assign(new Error(`invalid Dubbo routing rule ${key}`), {
              cause: error
            })
          )
        }
      },
      this.onError
    )
    return entry
  }
}

function parseRules(
  raw: string | undefined,
  kind: 'tag' | 'condition' | 'affinity'
): RuleSet | undefined {
  if (!raw?.trim()) return
  if (Buffer.byteLength(raw) > 256 * 1024)
    throw new Error('routing rule exceeds the size limit')
  const document = parseDocument(raw)
  if (document.errors.length) throw document.errors[0]
  const root = object(document.toJS({ maxAliasCount: 0 }))
  if (kind === 'affinity') {
    if (root.configVersion !== 'v3.1' || root.scope !== 'service')
      throw new Error('affinity requires a v3.1 service rule')
    if (root.enabled === false) return
    if (root.enabled !== undefined && root.enabled !== true)
      throw new Error('invalid affinity enabled flag')
    const { key, ratio = 0 } = object(root.affinityAware)
    if (typeof key !== 'string' || !/^[a-zA-Z0-9_.-]+$/.test(key) ||
        (typeof ratio !== 'number' && typeof ratio !== 'string') ||
        !String(ratio).trim() || !Number.isFinite(Number(ratio)) ||
        Number(ratio) < 0 || Number(ratio) > 100)
      throw new Error('invalid affinity key or ratio')
    return { force: false, affinity: { key, ratio: Number(ratio) } }
  }
  if (root.enabled === false) return
  if (root.configVersion !== undefined && root.configVersion !== 'v3.0')
    throw new Error('routing rule requires configVersion v3.0')
  const force = root.force === true
  if (kind === 'tag') {
    if (!Array.isArray(root.tags)) throw new Error('tag rule requires tags')
    return { force, tags: new Map(root.tags.map(parseTag)) }
  }
  if (!Array.isArray(root.conditions))
    throw new Error('condition rule requires conditions')
  return { force, conditions: root.conditions.map(parseCondition) }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('expected a mapping in the routing rule')
  return value as Record<string, unknown>
}

function parseTag(value: unknown): [string, EndpointMatch] {
  const tag = object(value)
  if (typeof tag.name !== 'string' || !tag.name)
    throw new Error('tag rule requires a name')
  if (Array.isArray(tag.addresses) && tag.addresses.length) {
    const matches = tag.addresses.map(parseAddress)
    return [tag.name, (endpoint) => matches.some((match) => match(endpoint))]
  }
  if (!Array.isArray(tag.match) || !tag.match.length)
    throw new Error('tag rule requires addresses or label matches')
  const matches = tag.match.map((item: unknown) => {
    const { key, value } = object(item)
    if (typeof key !== 'string' || !key)
      throw new Error('tag label requires a key')
    const match = parseLabelMatch(value)
    return (endpoint: ServiceEndpoint) => match(getProviderValue(endpoint, key))
  })
  return [tag.name, (endpoint) => matches.every((match) => match(endpoint))]
}

function parseAddress(value: unknown): EndpointMatch {
  if (typeof value !== 'string' || !value)
    throw new Error('invalid tag address')
  const address =
    /^\[([^\]]+)\](?::(\d+|\*))?$/.exec(value) ??
    /^([^:]+)(?::(\d+|\*))?$/.exec(value)
  const host = address?.[1] ?? value
  const port = address?.[2]
  return (endpoint) => {
    const url = new URL(endpoint.url)
    return (
      (host === '0.0.0.0' || glob(host, getProviderValue(endpoint, 'host'))) &&
      (!port ||
        port === '*' ||
        port === (url.port || (url.protocol === 'https:' ? '443' : '80')))
    )
  }
}

function parseLabelMatch(value: unknown): Matcher {
  const selectors = Object.entries(object(value))
  if (selectors.length !== 1)
    throw new Error('tag label requires one string matcher')
  const [operator, pattern] = selectors[0]
  switch (operator) {
  case 'empty':
    return (input) => !input
  case 'noempty':
    return (input) => !!input
  case 'exact':
    if (typeof pattern === 'string') return (input) => input === pattern
    break
  case 'prefix':
    if (typeof pattern === 'string')
      return (input) => input?.startsWith(pattern) ?? false
    break
  case 'wildcard':
    if (typeof pattern === 'string')
      return (input) =>
        input !== undefined && (pattern === '*' || pattern === input)
    break
  }
  throw new Error(`unsupported tag label matcher ${operator}`)
}

function parseCondition(value: unknown): { when: Predicate; providers?: Predicate } {
  if (typeof value !== 'string' || !value.trim())
    throw new Error('routing condition must be a string')
  const sections = value.split('=>')
  if (sections.length > 2)
    throw new Error('routing condition has multiple arrows')
  const when = sections.length === 2 ? sections[0].trim() : ''
  const providers = sections[sections.length - 1].trim()
  return {
    when: parsePredicate(when),
    providers: providers && providers !== 'false'
      ? parsePredicate(providers)
      : undefined
  }
}

function parsePredicate(expression: string): Predicate {
  if (!expression || expression === 'true') return () => true
  if (expression === 'false') return () => false
  const terms = new Map<string, { equals: string[]; excludes: string[] }>()
  for (const term of expression.split('&')) {
    const item =
      /^(?:(?:consumer|provider)\.)?([^!=\s]+)\s*(!=|=)([^=]+)$/.exec(
        term.trimStart()
      )
    if (!item) throw new Error(`invalid routing condition ${term}`)
    const [, key, op, patterns] = item
    const match = terms.get(key) ?? { equals: [], excludes: [] }
    const values = patterns.split(',').map((pattern) => pattern.trim())
    if (values.some((pattern) => !pattern))
      throw new Error('empty routing condition value')
    match[op === '=' ? 'equals' : 'excludes'].push(...values)
    terms.set(key, match)
  }
  return (valueOf, consumer) => {
    const matches = (pattern: string, value?: string) =>
      glob(
        pattern.startsWith('$') && consumer
          ? consumer(pattern.slice(1))
          : pattern,
        value
      )
    for (const [key, { equals, excludes }] of terms) {
      const value = valueOf(key)
      if (value === undefined && equals.length) return false
      if (
        value !== undefined &&
        (excludes.some((pattern) => matches(pattern, value)) ||
          (equals.length > 0 &&
            !equals.some((pattern) => matches(pattern, value))))
      )
        return false
    }
    return true
  }
}

function glob(pattern: string | undefined, value: string | undefined): boolean {
  if (pattern === '*' || pattern === value) return true
  if (!pattern || !value) return false
  const asterisk = pattern.lastIndexOf('*')
  return (
    asterisk >= 0 &&
    value.startsWith(pattern.slice(0, asterisk)) &&
    value.endsWith(pattern.slice(asterisk + 1))
  )
}

function applyConditions(
  candidates: readonly ServiceEndpoint[],
  rules: RuleSet | undefined,
  consumer: ValueOf
): readonly ServiceEndpoint[] {
  for (const { when, providers } of rules?.conditions ?? []) {
    if (!when(consumer)) continue
    if (!providers) return []
    const selected = candidates.filter((endpoint) =>
      providers((key) => getProviderValue(endpoint, key), consumer)
    )
    if (selected.length || rules?.force) candidates = selected
  }
  return candidates
}

function getProviderValue(
  endpoint: ServiceEndpoint,
  key: string
): string | undefined {
  switch (key) {
  case 'host':
    return endpoint.instance.host.replace(/^\[|\]$/g, '')
  case 'address':
    return new URL(endpoint.url).host
  case 'port': {
    const url = new URL(endpoint.url)
    return url.port || (url.protocol === 'https:' ? '443' : '80')
  }
  case 'application':
    return endpoint.instance.application
  case 'interface':
    return endpoint.service.name
  case 'group':
    return endpoint.service.group
  case 'version':
    return endpoint.service.version
  case 'protocol':
    return endpoint.service.protocol
  default:
    return endpoint.service.params?.[key] ?? endpoint.instance.metadata[key]
  }
}

function getConsumerValue(context: RoutingContext): ValueOf {
  return (key) => {
    switch (key) {
    case 'host':
      return context.host
    case 'application':
      return context.application
    case 'method':
    case 'methods':
      return context.method
    case 'interface':
      return context.name
    case 'group':
      return context.group
    case 'version':
      return context.version
    case 'protocol':
      return 'tri'
    }
    const attachment = /^attachments\[([^\]]+)\]$/.exec(key)
    if (attachment) return context.headers?.get(attachment[1]) ?? undefined
    const argument = /^arguments\[(\d+)\]$/.exec(key)
    if (argument) {
      const value = context.arguments?.[Number(argument[1])]
      if (
        value === null ||
        ['string', 'number', 'boolean', 'bigint'].includes(typeof value)
      )
        return String(value)
    }
    return context.parameters?.[key]
  }
}
