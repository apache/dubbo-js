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

import { MethodKind, ScalarType, proto3 } from '@bufbuild/protobuf'
import type { Message } from '@bufbuild/protobuf'
import { createPromiseClient } from '@apachedubbo/dubbo'
import type { RegistryInstance } from './registry.js'
import {
  createJavaInterfaceClient,
  defineJavaInterface,
  javaUnary
} from '../java-interface-client.js'
import { Connection } from './connections.js'
import type { ConnectionOptions } from './connections.js'
import { compareJavaStrings, javaInteropDigest } from './java-interop.js'
import { isServicePath } from './service-path.js'

export const metadataRevisionKey = 'dubbo.metadata.revision'
export const metadataStorageKey = 'dubbo.metadata.storage-type'
export const metadataUrlKey = 'dubbo.metadata-service.url-params'
export const endpointsKey = 'dubbo.endpoints'
export const metadataVersion = '2.0.0'

export interface ServiceIdentity {
  name: string
  group?: string
  version?: string
}

export interface ExportedService extends ServiceIdentity {
  protocol: string
  path: string
  port: number
  params: Record<string, string>
}

export interface ApplicationMetadata {
  app: string
  revision: string
  services: Record<string, ExportedService>
}

interface MetadataRequest extends Message<MetadataRequest> {
  revision: string
}

interface ServiceInfoV2 extends Message<ServiceInfoV2>, ExportedService {}

interface MetadataInfoV2 extends Message<MetadataInfoV2> {
  app: string
  version: string
  services: Record<string, ServiceInfoV2>
}

const ServiceInfo = proto3.makeMessageType<ServiceInfoV2>(
  'org.apache.dubbo.metadata.ServiceInfoV2',
  [
    { no: 1, name: 'name', kind: 'scalar', T: ScalarType.STRING },
    { no: 2, name: 'group', kind: 'scalar', T: ScalarType.STRING },
    { no: 3, name: 'version', kind: 'scalar', T: ScalarType.STRING },
    { no: 4, name: 'protocol', kind: 'scalar', T: ScalarType.STRING },
    { no: 5, name: 'port', kind: 'scalar', T: ScalarType.INT32 },
    { no: 6, name: 'path', kind: 'scalar', T: ScalarType.STRING },
    {
      no: 7,
      name: 'params',
      kind: 'map',
      K: ScalarType.STRING,
      V: { kind: 'scalar', T: ScalarType.STRING }
    }
  ]
)

export const metadataService = {
  typeName: 'org.apache.dubbo.metadata.MetadataServiceV2',
  methods: {
    getMetadataInfo: {
      name: 'GetMetadataInfo',
      kind: MethodKind.Unary,
      I: proto3.makeMessageType<MetadataRequest>(
        'org.apache.dubbo.metadata.MetadataRequest',
        [{ no: 1, name: 'revision', kind: 'scalar', T: ScalarType.STRING }]
      ),
      O: proto3.makeMessageType<MetadataInfoV2>(
        'org.apache.dubbo.metadata.MetadataInfoV2',
        [
          { no: 1, name: 'app', kind: 'scalar', T: ScalarType.STRING },
          { no: 2, name: 'version', kind: 'scalar', T: ScalarType.STRING },
          {
            no: 3,
            name: 'services',
            kind: 'map',
            K: ScalarType.STRING,
            V: { kind: 'message', T: ServiceInfo }
          }
        ]
      )
    }
  }
} as const

const legacyMetadataService = defineJavaInterface(
  'org.apache.dubbo.metadata.MetadataService',
  {
    getMetadataInfo: javaUnary<[string], unknown>({
      method: 'getMetadataInfo',
      parameterTypes: ['java.lang.String'],
      returnType: 'org.apache.dubbo.metadata.MetadataInfo'
    })
  }
)

export function serviceKey(service: ServiceIdentity): string {
  return `${service.group ? `${service.group}/` : ''}${service.name}${
    service.version ? `:${service.version}` : ''
  }`
}

export function createMetadata(
  app: string,
  exported: readonly ExportedService[]
): ApplicationMetadata {
  const sorted = exported
    .map((service) => ({
      key: `${serviceKey(service)}:${service.protocol}`,
      service: {
        ...service,
        params: Object.fromEntries(
          Object.keys(service.params)
            .sort(compareJavaStrings)
            .map((name) => [name, service.params[name]])
        )
      }
    }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  const services = Object.fromEntries(
    sorted.map(({ key, service }) => [key, service])
  )
  if (Object.keys(services).length !== sorted.length)
    throw new Error('duplicate service and protocol in a Dubbo metadata revision')
  // Java MetadataInfo uses TreeMap order and Java Map.toString for each service's parameters.
  const description = sorted.map(({ key, service }) => {
    const params = Object.keys(service.params)
      .sort(compareJavaStrings)
      .map((name) => `${name}=${service.params[name]}`)
    return `${key}${service.port}${service.path}{${params.join(', ')}}`
  })
  let revision = '0'
  if (description.length > 0) {
    revision = javaInteropDigest(app + description.join('')).toString('hex')
  }
  return { app, revision, services }
}

export function metadataResponse(metadata: ApplicationMetadata) {
  return {
    app: metadata.app,
    version: metadata.revision,
    services: metadata.services
  }
}

export function parseMetadata(
  value: unknown,
  app: string,
  revision: string
): ApplicationMetadata {
  const metadata = value as Partial<ApplicationMetadata> | null
  if (
    !metadata ||
    metadata.app !== app ||
    metadata.revision !== revision ||
    !metadata.services ||
    typeof metadata.services !== 'object' ||
    Array.isArray(metadata.services)
  ) {
    throw new Error(
      `metadata does not match application ${app} revision ${revision}`
    )
  }
  const services = Object.entries(metadata.services)
  if (revision !== '0' && services.length === 0) {
    throw new Error(
      `metadata has no services for application ${app} revision ${revision}`
    )
  }
  for (const [key, service] of services) {
    if (!validServiceInfo(service)) {
      throw new Error(
        `invalid service ${JSON.stringify(
          key
        )} in metadata for application ${app} revision ${revision}`
      )
    }
  }
  return { app, revision, services: metadata.services }
}

function validServiceInfo(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const { name, protocol, group, version, path, port, params } =
    value as Partial<ExportedService>
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    typeof protocol === 'string' &&
    protocol.length > 0 &&
    [group, version, path].every(
      (field) => field == null || typeof field === 'string'
    ) &&
    (port == null ||
      (Number.isInteger(port) && port >= -2_147_483_648 && port <= 65535)) &&
    (params == null ||
      (typeof params === 'object' &&
        !Array.isArray(params) &&
        Object.values(params).every(
          (field) => field === null || typeof field === 'string'
        )))
  )
}

export function endpointUrl(host: string, port: number, tls: boolean): string {
  return new URL(
    `${tls ? 'https' : 'http'}://${
      host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
    }:${port}`
  ).origin
}

export interface ServiceEndpoint {
  /** Preserved separately for each source with registryStrategy: 'zone-aware'. */
  registryId?: string
  registryStale?: boolean
  instance: RegistryInstance
  service: ExportedService
  url: string
}

function tripleInstancePort(instance: RegistryInstance): number {
  const endpoints = JSON.parse(instance.metadata[endpointsKey] ?? '[]') as {
    protocol: string
    port: number
  }[]
  return (
    endpoints.find((endpoint) => endpoint.protocol === 'tri')?.port ??
    instance.port
  )
}

export function resolveEndpoints(
  instance: RegistryInstance,
  metadata: ApplicationMetadata,
  identity: ServiceIdentity,
  requireTls = false
): ServiceEndpoint[] {
  let instancePort: number | undefined
  return Object.values(metadata.services)
    .filter(
      (service) =>
        service.protocol === 'tri' &&
        service.name === identity.name &&
        isServicePath(service.path || service.name) &&
        (identity.group === '*' ||
          (identity.group ?? '').split(',').some(group => group.trim() === (service.group ?? ''))) &&
        (identity.version === '*' ||
          (service.version ?? '') === (identity.version ?? ''))
    )
    .map((service) => {
      const port =
        service.port > 0
          ? service.port
          : (instancePort ??= tripleInstancePort(instance))
      const tls =
        requireTls ||
        (service.params?.['ssl-enabled'] ??
          instance.metadata['ssl-enabled']) === 'true'
      return { instance, service, url: endpointUrl(instance.host, port, tls) }
    })
}

export function getLocalMetadataEndpoint(
  instance: RegistryInstance,
  requireTls = false
): { baseUrl: string; version: '1.0.0' | typeof metadataVersion } {
  const advertised = JSON.parse(
    instance.metadata[metadataUrlKey] ?? '{}'
  ) as Record<string, string>
  if (advertised.protocol !== 'tri' || !Number(advertised.port)) {
    throw new Error(
      `application ${instance.application} does not advertise a Triple metadata service`
    )
  }
  const baseUrl = endpointUrl(
    instance.host,
    Number(advertised.port),
    requireTls ||
      (advertised['ssl-enabled'] ?? instance.metadata['ssl-enabled']) === 'true'
  )
  const version =
    instance.metadata['meta-v'] === metadataVersion ? metadataVersion : '1.0.0'
  return { baseUrl, version }
}

export async function fetchLocalMetadata(
  instance: RegistryInstance,
  revision: string,
  timeoutMs: number,
  options?: ConnectionOptions,
  signal?: AbortSignal,
  requireTls = false
): Promise<ApplicationMetadata> {
  const { baseUrl, version } = getLocalMetadataEndpoint(instance, requireTls)
  if (version === '1.0.0') {
    const client = createJavaInterfaceClient(legacyMetadataService, {
      baseUrl,
      group: instance.application,
      version,
      encoding: 'http-json',
      nodeOptions: { ...options?.tls, agent: false },
      timeoutMs
    })
    return parseMetadata(
      await client.getMetadataInfo(revision, { signal }),
      instance.application,
      revision
    )
  }
  const connection = new Connection(baseUrl, {
    ...options,
    connectTimeoutMs: Math.min(options?.connectTimeoutMs ?? 3000, timeoutMs)
  })
  try {
    const client = createPromiseClient(metadataService, connection.transport, {
      serviceGroup: instance.application,
      serviceVersion: version
    })
    const response = await client.getMetadataInfo(
      { revision },
      { timeoutMs, signal }
    )
    return parseMetadata(
      { ...response, revision: response.version },
      instance.application,
      revision
    )
  } finally {
    connection.close()
  }
}
