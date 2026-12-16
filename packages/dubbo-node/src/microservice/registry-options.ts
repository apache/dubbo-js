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

import type { RegistryConfig } from './registry.js'
import { fields, integer, invalid, oneOf } from './validation.js'

type Credentials = { username: string; password: string }
type Common = Pick<
  RegistryConfig,
  | 'address'
  | 'group'
  | 'namespace'
  | 'preferred'
  | 'zone'
  | 'weight'
  | 'timeoutMs'
  | 'pollIntervalMs'
  | 'check'
  | 'register'
  | 'subscribe'
> & {
  credentials?: Credentials
  roles?: { metadata?: boolean; config?: boolean }
}

export type NacosOptions = Common &
  Pick<RegistryConfig, 'cluster' | 'clusters' | 'emptyProtectionMs'> &
  ({ apiVersion: 'v3'; configWriter?: Credentials } | { apiVersion?: 'v1' | 'v2'; configWriter?: never })
export type ZookeeperOptions = Common & Pick<RegistryConfig, 'rootPath' | 'sessionTimeoutMs'>

const definition = Symbol('registry')
export interface RegistryOptions {
  readonly [definition]: RegistryConfig
}
export function registryConfig(value: RegistryOptions, path: string) {
  return value?.[definition] ?? invalid(path, 'use a registry factory')
}

export function registry(
  kind: 'nacos' | 'zookeeper',
  input: string | NacosOptions | ZookeeperOptions
): RegistryOptions {
  const options = typeof input === 'string' ? { address: input } : input
  fields(
    options,
    kind,
    'address group namespace preferred zone weight timeoutMs pollIntervalMs check register subscribe credentials roles ' +
      (kind === 'nacos'
        ? 'apiVersion configWriter cluster clusters emptyProtectionMs'
        : 'rootPath sessionTimeoutMs')
  )
  const { address, credentials, roles, ...specific } = options
  if (
    typeof address !== 'string' ||
    !address.trim() ||
    (address.includes('://') && !address.startsWith(kind + '://'))
  )
    invalid(kind + '.address', 'expected a ' + kind + ' server')
  fields(credentials, kind + '.credentials', 'username password')
  fields(roles, kind + '.roles', 'metadata config')
  for (const key of ['pollIntervalMs', 'timeoutMs'] as const) integer(options[key], kind + '.' + key, 1)
  const { apiVersion, configWriter, ...rest } = specific as Partial<NacosOptions>
  oneOf(apiVersion, 'nacos.apiVersion', 'v1 v2 v3')
  fields(configWriter, 'nacos.configWriter', 'username password')
  if (configWriter && apiVersion !== 'v3') invalid('nacos.configWriter', 'requires apiVersion v3')
  const config = {
    ...rest,
    ...credentials,
    address: address.includes('://') ? address : kind + '://' + address,
    useAsMetadataCenter: roles?.metadata,
    useAsConfigCenter: roles?.config,
    nacosApiVersion: apiVersion,
    nacosConfigWriter: configWriter
  }
  return Object.freeze({ [definition]: Object.freeze(config) })
}
