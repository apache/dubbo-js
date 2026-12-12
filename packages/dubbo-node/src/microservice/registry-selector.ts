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
import type { ServiceEndpoint } from './metadata.js'
import type { RegistryConfig } from './registry.js'

export interface RegistryZone {
  zone?: string
  force?: boolean
}

interface Center {
  id: string
  preferred: boolean
  zone?: string
  weight: number
}

export type RegistryChoice = {
  id: string
  reason: 'preferred' | 'zone' | 'weight'
  endpoints: readonly ServiceEndpoint[]
}

/** Dubbo's zone-aware cluster chooses a registry before balancing its providers. */
export class RegistrySelector {
  private readonly centers = new Map<string, Center>()

  constructor(
    ids: readonly string[],
    configs: Readonly<Record<string, RegistryConfig>>,
    private readonly random = Math.random
  ) {
    for (const id of ids) {
      const { preferred = false, zone, weight = 100 } = configs[id]
      if (!Number.isSafeInteger(weight) || weight < 0 || weight > 2_147_483_647)
        throw new DubboError('registry weight must be an integer from 0 to 2147483647', Code.InvalidArgument)
      if (typeof preferred !== 'boolean' || (zone !== undefined && (typeof zone !== 'string' || !zone.trim())))
        throw new DubboError('invalid registry preferred or zone', Code.InvalidArgument)
      this.centers.set(id, { id, preferred, zone, weight })
    }
  }

  scope(endpoints: readonly ServiceEndpoint[], policy: RegistryZone): readonly ServiceEndpoint[] {
    if (!policy.force || !policy.zone) return endpoints
    // Java checks preferred before consulting registry_zone_force.
    return endpoints.filter(endpoint => {
      const center = this.centers.get(endpoint.registryId!)
      return center && (center.preferred || center.zone === policy.zone)
    })
  }

  choose(available: readonly ServiceEndpoint[], policy: RegistryZone): RegistryChoice | undefined {
    const eligible = this.scope(available, policy)
    if (!eligible.length) return
    const fresh = eligible.some(endpoint => !endpoint.registryStale)
    const groups = new Map<string, ServiceEndpoint[]>()
    for (const endpoint of eligible) {
      if (fresh && endpoint.registryStale) continue
      const id = endpoint.registryId!
      const group = groups.get(id)
      if (group) group.push(endpoint)
      else groups.set(id, [endpoint])
    }
    const centers = [...this.centers.values()].filter(center => groups.has(center.id))
    if (!centers.length) return
    const result = (center: Center, reason: RegistryChoice['reason']): RegistryChoice =>
      ({ id: center.id, reason, endpoints: groups.get(center.id)! })
    const preferred = centers.find(center => center.preferred)
    if (preferred) return result(preferred, 'preferred')
    if (policy.zone) {
      const local = centers.find(center => center.zone === policy.zone)
      if (local) return result(local, 'zone')
      if (policy.force) return
    }
    const total = centers.reduce((sum, center) => sum + center.weight, 0)
    let offset = this.random() * (total || centers.length)
    for (const center of centers) {
      offset -= total ? center.weight : 1
      if (offset < 0) return result(center, 'weight')
    }
    return result(centers[centers.length - 1], 'weight')
  }
}
