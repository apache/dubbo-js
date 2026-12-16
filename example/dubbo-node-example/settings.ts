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

import { nacos } from '@apachedubbo/dubbo-node/nacos'
import { zookeeper } from '@apachedubbo/dubbo-node/zookeeper'

export const scope = { group: 'dubbo', version: '1.0.0' }
export const registryAddress = process.env.DUBBO_REGISTRY_URL
export const secondRegistry = process.env.DUBBO_SECOND_REGISTRY_URL
export const region = process.env.DUBBO_REGION

const username = process.env.DUBBO_RPC_USERNAME
const password = process.env.DUBBO_RPC_PASSWORD
if ((username !== undefined || password !== undefined) && (!username || !password)) {
  throw new Error('Set both DUBBO_RPC_USERNAME and DUBBO_RPC_PASSWORD')
}
export const rpcAuth = username && password ? { username, password } : undefined

function registry(address: string, zone: string, prefix: string, publish: boolean) {
  const username = process.env[prefix + '_USERNAME']
  const credentials = username ? { username, password: process.env[prefix + '_PASSWORD'] ?? '' } : undefined
  if (address.startsWith('zookeeper://')) return zookeeper({ address, zone, credentials })
  const writer = publish && process.env.DUBBO_NACOS_WRITER_USERNAME
  if (writer)
    return nacos({
      address,
      zone,
      credentials,
      apiVersion: 'v3',
      configWriter: { username: writer, password: process.env.DUBBO_NACOS_WRITER_PASSWORD ?? '' }
    })
  return nacos({ address, zone, credentials })
}

export function discoveryOptions(publish = false) {
  if (!registryAddress) return {}
  const governance = !publish && process.env.DUBBO_GOVERNANCE === '1'
  return {
    registries: {
      main: registry(registryAddress, 'east', 'DUBBO_REGISTRY', publish),
      ...(!publish &&
        secondRegistry && { secondary: registry(secondRegistry, 'west', 'DUBBO_SECOND_REGISTRY', false) })
    },
    configCenter:
      process.env.DUBBO_CONFIG_CENTER === '1'
        ? {
            registry: 'main',
            rules: {
              providerConfigurators: publish && process.env.DUBBO_PROVIDER_CONFIGURATORS === '1',
              routes: governance,
              affinity: governance,
              configurators: governance
            }
          }
        : undefined
  }
}
