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

import type { RegistryInstance, RegistryPublicationRevision } from './registry.js'

export interface RegistrationClient {
  owner: object
  endpoints: readonly string[]
  instance: RegistryInstance
  revision?: RegistryPublicationRevision
  cluster: string
  data: string
  credentials: string
  canCancelRenewal: boolean
  retryIntervalMs: number
  publish(
    operation: 'register' | 'reregister',
    onAmbiguousWrite: () => void,
    instance?: RegistryInstance
  ): Promise<void>
  renew(signal?: AbortSignal, instance?: RegistryInstance): Promise<number>
  /** Only a positive match on our prior publication permits a repair. */
  stillPublished?(previous: RegistryInstance, signal: AbortSignal): Promise<boolean>
  withdraw(): Promise<void>
}

interface RegistrationLease {
  ready: Promise<void>
  release(): Promise<void>
  update(client: RegistrationClient): Promise<void>
}

type RegistrationPayload = Pick<RegistrationClient, 'instance' | 'revision' | 'cluster' | 'data'>

function payload({ instance, revision, cluster, data }: RegistrationPayload): RegistrationPayload {
  return { instance, revision, cluster, data }
}

// Applications in one runtime can load both the ESM and CJS entry points.
const registrationsKey = Symbol.for(
  '@apachedubbo/dubbo-node/nacos-registration-v1'
)
const runtime = globalThis as typeof globalThis & {
  [registrationsKey]?: Map<string, Set<Registration>>
}
const registrations = (runtime[registrationsKey] ??= new Map<
  string,
  Set<Registration>
>())

export function acquireNacosRegistration(
  identity: string,
  name: string,
  client: RegistrationClient
): RegistrationLease | { drained: Promise<void> } {
  const candidates = registrations.get(identity) ?? new Set<Registration>()
  const peers = [...candidates].filter((entry) =>
    client.endpoints.some((endpoint) => entry.endpoints.has(endpoint))
  )
  for (const peer of peers) {
    if (peer.draining) return { drained: peer.draining }
    if (peer.updating) return { drained: peer.updating }
  }
  if (peers.length > 1) {
    throw new Error(
      `Nacos server lists for ${name} overlap with separate active registrations`
    )
  }
  let entry = peers[0]
  if (!entry) {
    const created = new Registration(client, () => {
      candidates.delete(created)
      if (candidates.size === 0) registrations.delete(identity)
    })
    candidates.add(created)
    registrations.set(identity, candidates)
    entry = created
  } else if (
    typeof entry.canJoin === 'function'
      ? !entry.canJoin(client)
      : entry.data !== client.data || entry.credentials !== client.credentials
  ) {
    throw new Error(`Conflicting Nacos registration for ${name}`)
  }
  return entry.acquire(client)
}

class Registration {
  readonly endpoints = new Set<string>()
  readonly credentials: string
  private ready?: Promise<void>
  draining?: Promise<void>
  updating?: Promise<void>

  private readonly owners = new Map<
    object,
    { client: RegistrationClient; leases: Set<RegistrationClient> }
  >()
  private current: RegistrationPayload
  private confirmed = false
  private pending?: { owner: object; task: Promise<void> }
  private needsWithdrawal = false
  private timer?: NodeJS.Timeout
  private renewal?: AbortController
  private previous?: RegistryInstance
  private remainingChecks = 0
  private verification?: AbortController

  constructor(client: RegistrationClient, private readonly forget: () => void) {
    this.current = payload(client)
    this.credentials = client.credentials
  }

  private start(client: RegistrationClient): Promise<void> {
    this.pending = {
      owner: client.owner,
      task: this.publish(client, 'register')
    }
    return this.pending.task.then(
      () => {
        this.pending = undefined
        this.confirmed = true
        this.schedule(5000)
      },
      async (error: unknown) => {
        try {
          const owner = this.owners.values().next()
          await this.drain(owner.done ? client : owner.value.client)
        } catch (withdrawal) {
          throw Object.assign(
            new Error('Nacos registration failed and could not be withdrawn'),
            { cause: error, withdrawal }
          )
        }
        throw error
      }
    )
  }

  get data(): string {
    return this.current.data
  }

  canJoin(client: RegistrationClient): boolean {
    if (client.credentials !== this.credentials) return false
    if (client.data === this.data) return true
    return this.coordinates(client) &&
      client.revision!.generation !== this.current.revision!.generation
  }

  acquire(client: RegistrationClient): RegistrationLease {
    for (const endpoint of client.endpoints) this.endpoints.add(endpoint)
    let owner = this.owners.get(client.owner)
    if (!owner) {
      owner = { client, leases: new Set() }
      this.owners.set(client.owner, owner)
    }
    owner.leases.add(client)
    const ready = (this.ready ??= this.start(client))
    let releasing: Promise<void> | undefined
    const release = () => (releasing ??= this.release(client))
    return {
      ready: client.revision
        ? ready.then(() => this.update(client, client)).catch(async (error) => {
            await release()
            throw error
          })
        : ready,
      release,
      update: (next) => this.update(client, next)
    }
  }

  private coordinates(client: RegistrationClient): boolean {
    const publisher = client.revision?.publisher
    if (!publisher || publisher !== this.current.revision?.publisher ||
        client.cluster !== this.current.cluster) return false
    for (const { leases } of this.owners.values())
      for (const lease of leases)
        if (lease.revision?.publisher !== publisher) return false
    return true
  }

  private async update(lease: RegistrationClient, client: RegistrationClient): Promise<void> {
    const ownerId = lease.owner
    const owner = this.owners.get(ownerId)
    if (!owner?.leases.has(lease) || this.draining || client.owner !== ownerId)
      throw new Error('Nacos registration is closed')
    while (this.updating) await this.updating.catch(() => undefined)
    if (this.draining || !owner.leases.has(lease))
      throw new Error('Nacos registration is closed')
    const ordered = this.coordinates(client)
    if (ordered) {
      const generation = client.revision!.generation
      const currentGeneration = this.current.revision!.generation
      if (generation < currentGeneration) return
      if (generation === currentGeneration && this.data !== client.data)
        throw new Error('Conflicting Nacos registration payload for the same generation')
    }
    if (this.data === client.data && this.confirmed) {
      if (ordered) this.current = payload(client)
      return
    }
    if (!ordered && (this.owners.size !== 1 || owner.leases.size !== 1))
      throw new Error('Cannot update a shared Nacos registration')
    clearTimeout(this.timer)
    this.verification?.abort()
    const task = (async () => {
      await this.pending?.task.catch(() => undefined)
      if (this.draining || !owner.leases.has(lease))
        throw new Error('Nacos registration is closed')
      const previous = this.current.instance
      const write = this.publish(client, 'register', client.instance, () => {
        // An unacknowledged write may already be visible. Renewal must not
        // republish stale metadata while the latest generation is retried.
        this.current = payload(client)
        this.previous = undefined
        this.confirmed = false
      })
      this.pending = { owner: ownerId, task: write }
      try {
        await write
        this.previous = ordered && client.stillPublished ? previous : undefined
        this.remainingChecks = this.previous ? 3 : 0
        this.current = payload(client)
        this.confirmed = true
        owner.client = client
      } finally {
        this.pending = undefined
      }
    })()
    this.updating = task
    try {
      await task
    } finally {
      this.updating = undefined
      // Give Nacos Distro a replication window before reading back this change.
      this.schedule(this.previous ? 1500 : 5000)
    }
  }

  private async release(client: RegistrationClient): Promise<void> {
    if (this.draining) return this.draining
    const owner = this.owners.get(client.owner)
    if (!owner?.leases.delete(client) || owner.leases.size) return
    this.owners.delete(client.owner)
    if (this.owners.size === 0) return this.drain(client)
    if (this.pending?.owner !== client.owner) return
    this.renewal?.abort()
    this.verification?.abort()
    // A releasing registry keeps its HTTP client open until its last write settles.
    await this.pending.task.catch(() => undefined)
  }

  private drain(client: RegistrationClient): Promise<void> {
    if (this.draining) return this.draining
    this.owners.clear()
    clearTimeout(this.timer)
    this.renewal?.abort()
    this.verification?.abort()
    this.draining = (async () => {
      await this.pending?.task.catch(() => undefined)
      if (this.needsWithdrawal) await client.withdraw()
    })().finally(this.forget)
    return this.draining
  }

  private async publish(
    client: RegistrationClient,
    operation: 'register' | 'reregister',
    instance = this.current.instance,
    ambiguous?: () => void
  ): Promise<void> {
    await client.publish(operation, () => {
      this.needsWithdrawal = true
      ambiguous?.()
    }, instance)
    this.needsWithdrawal = true
  }

  private schedule(interval: number): void {
    if (this.owners.size === 0 || this.updating) return
    this.timer = setTimeout(() => {
      const first = this.owners.values().next()
      if (first.done) return
      const { client } = first.value
      this.pending = { owner: client.owner, task: this.heartbeat(client) }
    }, interval).unref()
  }

  private async heartbeat(client: RegistrationClient): Promise<void> {
    let interval = 5000
    try {
      // A v3 renewal cannot recreate an expired instance. Legacy heartbeats
      // and full registration writes must settle before withdrawal or handoff.
      this.renewal = client.canCancelRenewal ? new AbortController() : undefined
      const next = await client.renew(this.renewal?.signal, this.current.instance)
      this.renewal = undefined
      const previous = this.previous
      let repair = false
      if (next && previous && client.stillPublished && !this.updating && this.owners.has(client.owner)) {
        // An acknowledged v3 update can leave the old revision on every member.
        // A missing read grant or an inconclusive read must not cause a write.
        this.verification = new AbortController()
        try {
          repair = await client.stillPublished(previous, this.verification.signal)
          if (!repair) this.previous = undefined
        } finally {
          this.verification = undefined
          if (--this.remainingChecks <= 0) this.previous = undefined
        }
      } else if (!next) this.previous = undefined
      if (next && (!repair || this.updating)) interval = next
      else if (this.owners.has(client.owner)) {
        await this.publish(client, 'reregister')
        this.confirmed = true
        // Distro can also acknowledge a repair before it is visible. Verify
        // again only after a positive stale read and only for this generation.
        if (this.previous) interval = 1500
      } else interval = 0
    } catch {
      const owner = this.owners.get(client.owner)
      interval = owner ? client.retryIntervalMs : 0
      if (owner && this.owners.size > 1) {
        // Another owner may have a reachable route to the same Nacos cluster.
        this.owners.delete(client.owner)
        this.owners.set(client.owner, owner)
      }
    } finally {
      this.renewal = undefined
      this.pending = undefined
      this.schedule(interval)
    }
  }
}
