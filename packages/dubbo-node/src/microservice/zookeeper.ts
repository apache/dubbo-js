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
  ACL,
  CreateMode,
  Exception,
  Id,
  Permission,
  State,
  createClient
} from 'node-zookeeper-client'
import type { Client, Stat } from 'node-zookeeper-client'
import { getAbortSignalReason } from '@apachedubbo/dubbo/protocol'
import type {
  ObserveRegistryRequest,
  Registry,
  RegistryConfig,
  RegistryInstance,
  RegistryRegistration,
  StopWatching,
  WatchError
} from './registry.js'
import {
  applications,
  assertPathSegment,
  isInstanceAddress,
  isInstanceMetadata,
  watchSnapshot
} from './registry.js'
import { ZookeeperWatches } from './zookeeper-watches.js'
import type { PathWatch } from './zookeeper-watches.js'
import { compareJavaStrings } from './java-interop.js'

type WatchPath = (path: string) => PathWatch | undefined

interface WatchScope {
  refresh(reason?: Error): void
  stop(): void
}

interface InstanceNode {
  id: string
  name: string
  address: string
  port: number
  payload: { id: string; name: string; metadata: Record<string, string> }
}

interface NodeValue {
  data: Buffer
  stat: Stat
}

const instanceReadsPerWatch = 4
const instanceReadsPerSession = 16
const concurrentRegistrationRestores = 4

class InstanceReadQueue {
  private readonly waiting = new Set<() => void>()
  private active = 0

  async read<T>(
    signal: AbortSignal,
    timeoutMs: number,
    dispatch: (release: () => void) => Promise<T>
  ): Promise<T> {
    if (signal.aborted) throw getAbortSignalReason(signal)
    if (this.active < instanceReadsPerSession) {
      this.active++
    } else {
      await new Promise<void>((resolve, reject) => {
        const clear = () => {
          clearTimeout(timer)
          signal.removeEventListener('abort', cancel)
        }
        const start = () => {
          clear()
          resolve()
        }
        const fail = (error: unknown) => {
          this.waiting.delete(start)
          clear()
          reject(error)
        }
        const cancel = () => fail(getAbortSignalReason(signal))
        const timer = setTimeout(() => {
          fail(new Error('ZooKeeper instance read admission timed out'))
        }, timeoutMs).unref()
        this.waiting.add(start)
        signal.addEventListener('abort', cancel, { once: true })
      })
    }
    if (signal.aborted) {
      this.release()
      throw getAbortSignalReason(signal)
    }
    return dispatch(this.release)
  }

  private readonly release = () => {
    const next = this.waiting.values().next()
    if (next.done) {
      this.active--
    } else {
      this.waiting.delete(next.value)
      next.value()
    }
  }
}

function zkCode(error: unknown, code: number): boolean {
  return (
    !!error &&
    typeof error === 'object' &&
    'code' in error &&
    error.code === code
  )
}

function root(path: string) {
  return '/' + path.split('/').filter(Boolean).map(assertPathSegment).join('/')
}

function prepareClientClose(client: Client): () => void {
  const { connectionManager } = client as Client & {
    connectionManager?: {
      socket?: { destroy(): void }
      findNextServer(
        select: (address: { host: string; port: number }) => void
      ): void
    }
  }
  let closed = false
  if (connectionManager) {
    // node-zookeeper-client can select a server on a delayed callback after close().
    const findNextServer =
      connectionManager.findNextServer.bind(connectionManager)
    connectionManager.findNextServer = (select) => {
      findNextServer((address) => {
        if (!closed) select(address)
      })
    }
  }
  return () => {
    if (closed) return
    closed = true
    const state = client.getState()
    client.close()
    // In CLOSING the client can read a late ConnectResponse as an RPC reply.
    if (state !== State.SYNC_CONNECTED && state !== State.CONNECTED_READ_ONLY)
      connectionManager?.socket?.destroy()
  }
}

/** Stores the Curator ServiceDiscovery instance records used by Dubbo Java. */
export class ZookeeperRegistry implements Registry {
  private readonly ensemble: string
  private readonly instancesRoot: string
  private readonly metadataRoot: string
  private readonly configRoot: string
  private readonly intervalMs: number
  private readonly timeoutMs: number
  private readonly acls: ACL[]
  private readonly desired = new Map<string, Buffer>()
  private readonly registrationOperations = new Map<string, Promise<void>>()
  private readonly withdrawals = new Set<string>()
  private readonly watchScopes = new Set<WatchScope>()
  private instanceReads = new InstanceReadQueue()
  private client?: Client
  private watches?: ZookeeperWatches
  private disconnectClient?: () => void
  private connecting?: Promise<void>
  private reconnectTimer?: NodeJS.Timeout
  private closed = false

  constructor(
    url: URL,
    private readonly config: RegistryConfig,
    private readonly observe?: ObserveRegistryRequest
  ) {
    this.ensemble =
      [
        `${url.hostname}:${url.port || '2181'}`,
        ...url.searchParams.getAll('backup')
      ].join(',') + (url.pathname && url.pathname !== '/' ? url.pathname : '')
    this.instancesRoot = root(config.rootPath ?? config.group ?? '/services')
    this.metadataRoot = root(config.group ?? '/dubbo')
    this.configRoot = root(
      url.searchParams.get('configRootPath') ??
        `/${config.namespace ?? 'dubbo'}/config`
    )
    this.intervalMs = config.pollIntervalMs ?? 2500
    this.timeoutMs = config.timeoutMs ?? 5000
    this.acls = [
      new ACL(
        Permission.ALL,
        config.username ? new Id('auth', '') : new Id('world', 'anyone')
      )
    ]
  }

  start(): Promise<void> {
    if (this.closed)
      return Promise.reject(new Error('ZooKeeper client is closed'))
    if (this.connecting) return this.connecting
    if (this.client) return Promise.resolve()

    const client = createClient(this.ensemble, {
      sessionTimeout: this.config.sessionTimeoutMs ?? 30_000,
      spinDelay: 100,
      retries: 1
    })
    this.client = client
    this.withdrawals.clear()
    this.instanceReads = new InstanceReadQueue()
    const watches = new ZookeeperWatches(client, this.timeoutMs)
    this.watches = watches
    const closeClient = prepareClientClose(client)
    const disconnect = () => {
      watches.close()
      closeClient()
    }
    this.disconnectClient = disconnect
    const unavailable = (message: string) => {
      if (this.client !== client) return
      const reason = new Error(message)
      for (const scope of this.watchScopes) scope.refresh(reason)
    }
    if (this.config.username) {
      client.addAuthInfo(
        'digest',
        Buffer.from(`${this.config.username}:${this.config.password ?? ''}`)
      )
    }
    this.connecting = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('ZooKeeper connection timed out')),
        this.timeoutMs
      ).unref()
      client.once('authenticationFailed', () =>
        reject(new Error('ZooKeeper authentication failed'))
      )
      client.once('connected', () => {
        clearTimeout(timer)
        this.restoreInstances(client).then(resolve, reject)
      })
      client.once('expired', () => {
        if (this.client !== client) return
        unavailable('ZooKeeper session expired')
        this.client = undefined
        this.watches = undefined
        this.disconnectClient = undefined
        disconnect()
        reject(new Error('ZooKeeper session expired'))
        this.scheduleReconnect()
      })
      client.once('connectedReadOnly', () =>
        reject(new Error('ZooKeeper connection is read-only'))
      )
      client.on('disconnected', () => unavailable('ZooKeeper is disconnected'))
      client.on('connectedReadOnly', () =>
        unavailable('ZooKeeper connection is read-only')
      )
      client.on('connected', () => {
        if (this.client === client) {
          void this.retryWithdrawals(client)
          for (const scope of this.watchScopes) scope.refresh()
        }
      })
      client.connect()
    })
      .catch((error: unknown) => {
        if (this.client === client) {
          this.client = undefined
          this.watches = undefined
          this.disconnectClient = undefined
          disconnect()
        }
        throw error
      })
      .finally(() => {
        this.connecting = undefined
      })
    return this.connecting
  }

  async register(instance: RegistryInstance): Promise<RegistryRegistration> {
    const name = assertPathSegment(instance.application)
    const id = assertPathSegment(`${instance.host}:${instance.port}`)
    const path = `${this.instancesRoot}/${name}/${id}`
    const serialize = (instance: RegistryInstance) => Buffer.from(
      JSON.stringify({
        name,
        id,
        address: instance.host,
        port: instance.port,
        sslPort: null,
        // Curator uses this fixed discriminator to deserialize the Dubbo payload.
        payload: {
          '@class': 'org.apache.dubbo.registry.zookeeper.ZookeeperInstance',
          id,
          name,
          metadata: instance.metadata
        },
        registrationTimeUTC: Date.now(),
        serviceType: 'DYNAMIC',
        uriSpec: null
      })
    )
    let value = serialize(instance)
    await this.registrationOperation(path, async () => {
      const client = this.connected()
      await this.putInstance(client, path, value)
      if (this.client !== client) throw new Error('ZooKeeper session changed')
      this.withdrawals.delete(path)
      this.desired.set(path, value)
    })
    const stop = async () => {
      if (this.desired.get(path) !== value) return
      this.desired.delete(path)
      const client = this.client
      if (!client) return
      this.withdrawals.add(path)
      await this.registrationOperation(path, () => this.withdraw(client, path))
    }
    return Object.assign(stop, {
      update: (next: RegistryInstance) => {
        if (
          next.application !== name ||
          next.host !== instance.host ||
          next.port !== instance.port
        ) {
          return Promise.reject(new Error('cannot change the identity of a ZooKeeper registration'))
        }
        return this.registrationOperation(path, async () => {
          if (this.desired.get(path) !== value)
            throw new Error('ZooKeeper registration is closed')
          const client = this.connected()
          const updated = serialize(next)
          await this.putInstance(client, path, updated)
          if (this.client !== client) throw new Error('ZooKeeper session changed')
          if (this.desired.get(path) === value) {
            value = updated
            this.desired.set(path, value)
          }
        })
      }
    })
  }

  watchInstances(
    app: string,
    update: (instances: RegistryInstance[]) => void,
    error: WatchError,
    onChecked?: () => void
  ): StopWatching {
    const path = `${this.instancesRoot}/${assertPathSegment(app)}`
    return this.watch(
      async (client, watchPath, signal) => {
        const instanceReads = this.instanceReads
        const children = (
          await this.children(client, path, watchPath, signal)
        ).sort(compareJavaStrings)
        const records = new Array<NodeValue | undefined>(children.length)
        let next = 0
        const readNext = async () => {
          while (next < children.length) {
            const index = next++
            records[index] = await this.read(`${path}/${children[index]}`, {
              client,
              watchPath,
              signal,
              instanceReads
            })
          }
        }
        await Promise.all(
          Array.from(
            { length: Math.min(children.length, instanceReadsPerWatch) },
            readNext
          )
        )
        return records.flatMap((record) => {
          if (!record) return []
          let node: InstanceNode
          try {
            node = JSON.parse(record.data.toString('utf8')) as InstanceNode
          } catch {
            // A malformed child must not invalidate the other instance records.
            return []
          }
          if (
            node?.name !== app ||
            !isInstanceAddress(node.address, node.port) ||
            !isInstanceMetadata(node.payload?.metadata)
          )
            return []
          return [
            {
              application: app,
              host: node.address,
              port: node.port,
              enabled: true,
              healthy: true,
              weight: 1,
              metadata: node.payload.metadata
            }
          ]
        })
      },
      update,
      error,
      onChecked
    )
  }

  watchApplications(
    service: string,
    update: (apps: string[]) => void,
    error: WatchError,
    onChecked?: () => void
  ): StopWatching {
    const path = this.mappingPath(service)
    return this.watch(
      async (client, watchPath, signal) =>
        applications(
          (await this.read(path, { client, watchPath, signal }))?.data.toString(
            'utf8'
          )
        ),
      update,
      error,
      onChecked
    )
  }

  async addApplication(service: string, app: string): Promise<void> {
    const path = this.mappingPath(service)
    for (let attempt = 0; attempt < 12; attempt++) {
      const client = this.connected()
      const current = await this.read(path)
      const names = applications(current?.data.toString('utf8'))
      if (names.includes(app)) return
      const value = Buffer.from([...names, app].sort(compareJavaStrings).join(','))
      try {
        if (current) await this.set(client, path, value, current.stat.version)
        else await this.create(client, path, value, CreateMode.PERSISTENT)
        return
      } catch (error) {
        if (
          !zkCode(error, Exception.NODE_EXISTS) &&
          !zkCode(error, Exception.BAD_VERSION) &&
          !zkCode(error, Exception.NO_NODE)
        )
          throw error
      }
    }
    throw new Error(
      `could not update ZooKeeper application mapping for ${service}`
    )
  }

  async getMetadata(
    app: string,
    revision: string,
    signal?: AbortSignal
  ): Promise<string | undefined> {
    return (
      await this.read(this.metadataPath(app, revision), { signal })
    )?.data.toString('utf8')
  }

  async putMetadata(
    app: string,
    revision: string,
    data: string
  ): Promise<void> {
    const path = this.metadataPath(app, revision)
    try {
      await this.create(
        this.connected(),
        path,
        Buffer.from(data),
        CreateMode.PERSISTENT
      )
    } catch (error) {
      if (!zkCode(error, Exception.NODE_EXISTS)) throw error
      const current = await this.read(path)
      if (!current?.data.equals(Buffer.from(data)))
        throw new Error(`metadata revision conflict at ${path}`)
    }
  }

  async getConfig(group: string, key: string): Promise<string | undefined> {
    return (await this.read(this.configPath(group, key)))?.data.toString('utf8')
  }

  watchConfig(
    group: string,
    key: string,
    update: (value: string | undefined) => void,
    error: WatchError
  ): StopWatching {
    const path = this.configPath(group, key)
    return this.watch(
      async (client, watchPath, signal) =>
        (await this.read(path, { client, watchPath, signal }))?.data.toString(
          'utf8'
        ),
      update,
      error
    )
  }

  async close(): Promise<void> {
    this.closed = true
    clearTimeout(this.reconnectTimer)
    this.desired.clear()
    this.withdrawals.clear()
    this.client = undefined
    this.watches = undefined
    this.disconnectClient?.()
    this.disconnectClient = undefined
    for (const scope of this.watchScopes) scope.stop()
  }

  private connected(): Client {
    if (this.client?.getState() !== State.SYNC_CONNECTED)
      throw new Error('ZooKeeper is disconnected')
    return this.client
  }

  private scheduleReconnect(): void {
    if (this.closed) return
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = setTimeout(() => {
      void this.start().catch(() => this.scheduleReconnect())
    }, this.intervalMs).unref()
  }

  private registrationOperation<T>(
    path: string,
    run: () => Promise<T>
  ): Promise<T> {
    // Writes and withdrawals for one path must finish in order, including replay.
    const previous = this.registrationOperations.get(path) ?? Promise.resolve()
    const operation = previous.then(run)
    const settled = operation.then(
      () => undefined,
      () => undefined
    )
    this.registrationOperations.set(path, settled)
    void settled.then(() => {
      if (this.registrationOperations.get(path) === settled)
        this.registrationOperations.delete(path)
    })
    return operation
  }

  private async restoreInstances(client: Client): Promise<void> {
    const entries = [...this.desired]
    let next = 0
    const restore = async () => {
      while (next < entries.length && this.client === client) {
        const [path, data] = entries[next++]
        await this.registrationOperation(path, async () => {
          const desired = () => this.desired.get(path) === data
          if (!desired()) return
          await this.putInstance(client, path, data, desired)
        })
      }
    }
    await Promise.all(
      Array.from(
        { length: Math.min(entries.length, concurrentRegistrationRestores) },
        restore
      )
    )
    if (this.client !== client) throw new Error('ZooKeeper session changed')
  }

  private async retryWithdrawals(client: Client): Promise<void> {
    for (const path of [...this.withdrawals]) {
      if (this.client !== client || client.getState() !== State.SYNC_CONNECTED)
        return
      await this.registrationOperation(path, () =>
        this.withdraw(client, path)
      ).catch(() => undefined)
    }
  }

  private async withdraw(client: Client, path: string): Promise<void> {
    const connected = () =>
      this.client === client && client.getState() === State.SYNC_CONNECTED
    if (!connected() || !this.withdrawals.has(path)) return
    const node = await this.read(path, { client })
    if (!connected()) return
    if (node?.stat.ephemeralOwner.equals(client.getSessionId()))
      await this.remove(client, path, node.stat.version)
    if (this.client === client) this.withdrawals.delete(path)
  }

  private async putInstance(
    client: Client,
    path: string,
    data: Buffer,
    desired: () => boolean = () => true
  ): Promise<void> {
    const current = () => this.client === client && desired()
    if (!current()) return
    try {
      await this.create(client, path, data, CreateMode.EPHEMERAL, current)
    } catch (error) {
      if (!zkCode(error, Exception.NODE_EXISTS)) throw error
      if (!current()) return
      const existing = await this.read(path, { client })
      if (!current()) return
      if (!existing?.stat.ephemeralOwner.equals(client.getSessionId())) {
        throw new Error(`ZooKeeper instance ${path} belongs to another session`)
      }
      await this.set(client, path, data, existing.stat.version)
    }
  }

  private mappingPath(service: string): string {
    return `${this.metadataRoot}/mapping/${assertPathSegment(service)}`
  }

  private metadataPath(app: string, revision: string): string {
    return `${this.metadataRoot}/metadata/${assertPathSegment(
      app
    )}/${assertPathSegment(revision)}`
  }

  private configPath(group: string, key: string): string {
    return `${this.configRoot}/${assertPathSegment(group)}/${assertPathSegment(
      key
    )}`
  }

  private watch<T>(
    read: (
      client: Client,
      watchPath: WatchPath,
      signal: AbortSignal
    ) => Promise<T>,
    update: (value: T) => void,
    error: WatchError,
    onChecked?: () => void
  ): StopWatching {
    if (this.closed) throw new Error('ZooKeeper client is closed')
    let stopped = false
    let session: ZookeeperWatches | undefined
    let refresh: ((reason?: Error) => void) | undefined
    const active = new Map<string, PathWatch>()
    const clear = () => {
      for (const watch of active.values()) watch.stop()
      active.clear()
    }
    const stopSnapshot = watchSnapshot(
      this.intervalMs,
      async (invalidate, signal) => {
        refresh = invalidate
        const client = this.connected()
        const watches = this.watches!
        if (session !== watches) {
          clear()
          session = watches
        }
        const native = await watches.supported()
        let finished = false
        const visited = new Set<string>()
        const watchPath = (path: string) => {
          if (stopped || finished || signal.aborted || client !== this.client)
            throw new Error('ZooKeeper watch is no longer active')
          if (!native) return undefined
          visited.add(path)
          let watch = active.get(path)
          if (!watch) {
            watch = watches.subscribe(path, invalidate)
            active.set(path, watch)
          }
          return watch
        }
        try {
          const snapshot = await read(client, watchPath, signal)
          if (signal.aborted) throw getAbortSignalReason(signal)
          if (client !== this.client)
            throw new Error('ZooKeeper session changed')
          if (client.getState() !== State.SYNC_CONNECTED)
            throw new Error('ZooKeeper is disconnected')
          // Only a complete snapshot can retire watches on omitted paths.
          for (const [path, watch] of active) {
            if (visited.has(path)) continue
            active.delete(path)
            watch.stop()
          }
          return snapshot
        } finally {
          finished = true
        }
      },
      update,
      error,
      onChecked
    )
    const scope: WatchScope = {
      refresh: (reason) => refresh?.(reason),
      stop: () => {
        if (stopped) return
        stopped = true
        stopSnapshot()
        this.watchScopes.delete(scope)
        clear()
        session = undefined
        refresh = undefined
      }
    }
    this.watchScopes.add(scope)
    return scope.stop
  }

  private async read(
    path: string,
    {
      client = this.connected(),
      watchPath,
      signal,
      instanceReads
    }: {
      client?: Client
      watchPath?: WatchPath
      signal?: AbortSignal
      instanceReads?: InstanceReadQueue
    } = {}
  ): Promise<NodeValue | undefined> {
    const getData = (release?: () => void) =>
      this.operation<NodeValue>(
        (resolve, reject) => {
          const callback = (error: unknown, data: Buffer, stat: Stat) => {
            // A timed-out or canceled request still occupies the SDK queue
            // until the SDK calls back.
            release?.()
            if (error) reject(error)
            else resolve({ data, stat })
          }
          try {
            const watch = watchPath?.(path)
            if (watch)
              watch.request(
                (notify, done) => client.getData(path, notify, done),
                callback
              )
            else client.getData(path, callback)
          } catch (error) {
            release?.()
            throw error
          }
        },
        signal,
        'read'
      )
    try {
      return await (instanceReads && signal
        ? instanceReads.read(signal, this.timeoutMs, getData)
        : getData())
    } catch (error) {
      if (!zkCode(error, Exception.NO_NODE)) throw error
      // The application's child-list watch handles removed instance paths.
      if (instanceReads) return undefined
      const watch = watchPath?.(path)
      if (watch && (await this.exists(client, path, watch, signal)))
        watch.notify()
      return undefined
    }
  }

  private async children(
    client: Client,
    path: string,
    watchPath: WatchPath,
    signal: AbortSignal
  ): Promise<string[]> {
    try {
      return await this.operation<string[]>(
        (resolve, reject) => {
          const watch = watchPath(path)
          const callback = (error: unknown, children: string[]) =>
            error ? reject(error) : resolve(children)
          if (watch)
            watch.request(
              (notify, done) => client.getChildren(path, notify, done),
              callback
            )
          else client.getChildren(path, callback)
        },
        signal,
        'read'
      )
    } catch (error) {
      if (!zkCode(error, Exception.NO_NODE)) throw error
      const watch = watchPath(path)
      if (watch && (await this.exists(client, path, watch, signal)))
        watch.notify()
      return []
    }
  }

  private exists(
    client: Client,
    path: string,
    watch: PathWatch,
    signal?: AbortSignal
  ): Promise<Stat | null> {
    return this.operation(
      (resolve, reject) => {
        watch.request(
          (notify, done) => client.exists(path, notify, done),
          (error: unknown, stat: Stat) =>
            error ? reject(error) : resolve(stat)
        )
      },
      signal,
      'read'
    )
  }

  private async create(
    client: Client,
    path: string,
    data: Buffer,
    mode: number,
    allowed?: () => boolean
  ): Promise<void> {
    const parent = path.slice(0, path.lastIndexOf('/'))
    await this.operation<void>((resolve, reject) => {
      client.mkdirp(parent, this.acls, (error) =>
        error ? reject(error) : resolve()
      )
    })
    if (allowed && !allowed()) return
    await this.operation<void>((resolve, reject) => {
      client.create(path, data, this.acls, mode, (error) =>
        error ? reject(error) : resolve()
      )
    })
  }

  private set(
    client: Client,
    path: string,
    data: Buffer,
    version: number
  ): Promise<void> {
    return this.operation((resolve, reject) => {
      client.setData(path, data, version, (error) =>
        error ? reject(error) : resolve()
      )
    })
  }

  private async remove(
    client: Client,
    path: string,
    version: number
  ): Promise<void> {
    try {
      await this.operation<void>((resolve, reject) => {
        client.remove(path, version, (error) =>
          error ? reject(error) : resolve()
        )
      })
    } catch (error) {
      if (!zkCode(error, Exception.NO_NODE)) throw error
    }
  }

  private operation<T>(
    run: (
      resolve: (value: T) => void,
      reject: (error: unknown) => void
    ) => void,
    signal?: AbortSignal,
    operation: 'read' | 'write' = 'write'
  ): Promise<T> {
    if (signal?.aborted) return Promise.reject(getAbortSignalReason(signal))
    const startedAt = this.observe ? Date.now() : 0
    let outcome: 'ok' | 'missing' | 'permission' | 'timeout' | 'error' = 'ok'
    let timer: NodeJS.Timeout
    let abort: () => void
    return new Promise<T>((resolve, reject) => {
      abort = () => reject(signal?.reason)
      signal?.addEventListener('abort', abort, { once: true })
      timer = setTimeout(() => {
        outcome = 'timeout'
        reject(new Error('ZooKeeper operation timed out'))
      }, this.timeoutMs).unref()
      run(resolve, reject)
    })
      .catch((error: unknown) => {
        if (zkCode(error, Exception.NO_NODE)) outcome = 'missing'
        else if (zkCode(error, Exception.NO_AUTH)) outcome = 'permission'
        else if (outcome === 'ok') outcome = 'error'
        throw error
      })
      .finally(() => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        this.observe?.({
          operation,
          outcome,
          durationMs: Date.now() - startedAt
        })
      })
  }
}
