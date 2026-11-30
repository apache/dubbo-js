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
import type { ConfigCenter, StopWatching, WatchError } from './registry.js'

function propertyKey(prefix: string | undefined, property: string): string {
  return prefix ? `${prefix}.${property}` : property
}

export interface ConfigCenterOptions {
  registry: string
  group?: string
  configFile?: string
  appConfigFile?: string
  check?: boolean
  routes?: boolean
}

function unescapeProperty(text: string): string {
  return text.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_, escaped: string) => {
    if (escaped.startsWith('u') && escaped.length === 5) {
      return String.fromCodePoint(Number.parseInt(escaped.slice(1), 16))
    }
    return (
      ({ t: '\t', r: '\r', n: '\n', f: '\f' } as Record<string, string>)[
        escaped
      ] ?? escaped
    )
  })
}

export function parseProperties(content = ''): Record<string, string> {
  const result: Record<string, string> = Object.create(null)
  const lines = content.split(/\r\n|\r|\n/)
  for (let index = 0; index < lines.length; index++) {
    let line = lines[index].trimStart()
    if (!line || line.startsWith('#') || line.startsWith('!')) continue
    while (index + 1 < lines.length && /(?:^|[^\\])(?:\\\\)*\\$/.test(line)) {
      line = line.slice(0, -1) + lines[++index].trimStart()
    }
    const key = /^(?:\\.|[^\\=: \t\f])*/.exec(line)![0]
    const value = line.slice(key.length).replace(/^[ \t\f]*(?:[=:][ \t\f]*)?/, '')
    result[unescapeProperty(key)] = unescapeProperty(value)
  }
  return result
}

type Parameters = Readonly<Record<string, string>>

interface PropertyDocument {
  values: Record<string, string>
  parameters: Map<string, Parameters>
}

function parseInlineParameters(value: string): Parameters {
  const parameters: Record<string, string> = Object.create(null)
  if (!value.startsWith('[') || !value.endsWith(']')) return parameters
  const body = value.slice(1, -1).trim()
  if (!body) return parameters
  for (const pair of body.replace(/,$/, '').split(',')) {
    const entry = pair.trim()
    const separator = entry.indexOf(':')
    if (!entry.startsWith('{') || !entry.endsWith('}') || separator < 0)
      return Object.create(null)
    const key = entry.slice(1, separator).trim()
    const parameter = entry.slice(separator + 1, -1).trim()
    if (!/^[\w.-]+$/.test(key) || !parameter) return Object.create(null)
    parameters[key] = parameter
  }
  return parameters
}

function readDocument(content: string | undefined): PropertyDocument {
  const values = parseProperties(content)
  const entries = Object.entries(values)
  const maps = new Map<string, Record<string, string>>()
  const marker = '.parameters'
  for (const [key, value] of entries) {
    for (
      let start = key.indexOf(marker);
      start !== -1;
      start = key.indexOf(marker, start + marker.length)
    ) {
      const end = start + marker.length
      if (key[end] !== '.' || end + 1 === key.length) continue
      const prefix = key.slice(0, start)
      const parameters: Record<string, string> =
        maps.get(prefix) ?? Object.create(null)
      parameters[key.slice(end + 1)] = value
      maps.set(prefix, parameters)
    }
  }
  for (const [key, value] of entries) {
    if (key.endsWith(marker) && value.trim()) {
      maps.set(
        key.slice(0, -marker.length),
        parseInlineParameters(value.trim())
      )
    }
  }
  return { values, parameters: maps }
}

export class ApplicationProperties {
  private readonly documents = new Map<string, PropertyDocument>()
  private readonly stops: StopWatching[] = []
  private readonly listeners = new Set<() => void>()

  async start(
    center: ConfigCenter,
    options: ConfigCenterOptions,
    application: string,
    onError: WatchError
  ): Promise<void> {
    const globalFile = options.configFile ?? 'dubbo.properties'
    const keys = [
      { scope: 'global', group: options.group ?? 'dubbo', file: globalFile },
      {
        scope: 'application',
        group: application,
        file: options.appConfigFile ?? globalFile
      }
    ]
    await Promise.all(
      keys.map(async ({ scope, group, file }) => {
        try {
          this.update(scope, await center.getConfig(group, file))
        } catch (error) {
          if (options.check !== false) throw error
          onError(error)
        }
      })
    )
    for (const { scope, group, file } of keys) {
      this.stops.push(
        center.watchConfig(
          group,
          file,
          (value) => this.update(scope, value),
          onError
        )
      )
    }
  }

  watch(listener: () => void): StopWatching {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  get(prefixes: readonly string[], property: string): string | undefined {
    return this.findProperty(
      prefixes,
      (values, prefix) => values[propertyKey(prefix, property)]
    )
  }

  private findProperty(
    prefixes: readonly string[],
    read: (values: Record<string, string>, prefix: string) => string | undefined
  ): string | undefined {
    if (!this.documents.size) return undefined
    for (const document of [
      this.documents.get('application'),
      this.documents.get('global')
    ]) {
      if (!document) continue
      for (const prefix of prefixes) {
        const value = read(document.values, prefix)
        if (value !== undefined) return value
      }
    }
    return undefined
  }

  parameters(prefixes: readonly string[]): Parameters | undefined {
    if (!this.documents.size) return undefined
    let merged: Record<string, string> | undefined
    for (const document of [
      this.documents.get('global'),
      this.documents.get('application')
    ]) {
      if (!document) continue
      for (let index = prefixes.length - 1; index >= 0; index--) {
        const parameters = document.parameters.get(prefixes[index])
        if (parameters)
          merged = Object.assign(merged ?? Object.create(null), parameters)
      }
    }
    return merged
  }

  integer(prefixes: readonly string[], property: string): number | undefined {
    return this.parseInteger(
      this.get(prefixes, property),
      propertyKey(prefixes[0], property)
    )
  }

  retryCount(
    methodPrefixes: readonly string[],
    referencePrefixes: readonly string[]
  ): number | undefined {
    const prefixes = [...methodPrefixes, ...referencePrefixes]
    // Java converts method retry=false to retries=0 before reading the count.
    let retryEnabled: boolean | undefined
    const value = this.findProperty(prefixes, (values, prefix) => {
      if (methodPrefixes.includes(prefix) && retryEnabled === undefined) {
        const key = `${prefix}.retry`
        retryEnabled = this.parseBoolean(values[key], key)
        if (retryEnabled === false) return '0'
      }
      return values[`${prefix}.retries`]
    })
    return this.parseInteger(value, `${prefixes[0]}.retries`)
  }

  private parseInteger(value: string | undefined, key: string): number | undefined {
    if (value === undefined) return
    if (!/^\d+$/.test(value) || Number(value) > 2_147_483_647) {
      throw new DubboError(
        `invalid numeric configuration for ${key}`,
        Code.InvalidArgument
      )
    }
    return Number(value)
  }

  boolean(prefixes: readonly string[], property: string): boolean | undefined {
    return this.parseBoolean(
      this.get(prefixes, property),
      `${prefixes[0]}.${property}`
    )
  }

  private parseBoolean(value: string | undefined, key: string): boolean | undefined {
    if (value === undefined) return undefined
    if (value === 'true' || value === 'false') return value === 'true'
    throw new DubboError(
      `invalid boolean configuration for ${key}`,
      Code.InvalidArgument
    )
  }

  list(prefixes: readonly string[], property: string): string[] | undefined {
    const values = this.get(prefixes, property)
      ?.split(',')
      .map((value) => value.trim())
      .filter(Boolean)
    return values?.length ? values : undefined
  }

  close(): void {
    for (const stop of this.stops.splice(0)) stop()
    this.listeners.clear()
  }

  private update(scope: string, value: string | undefined): void {
    this.documents.set(scope, readDocument(value))
    for (const listener of this.listeners) listener()
  }
}
