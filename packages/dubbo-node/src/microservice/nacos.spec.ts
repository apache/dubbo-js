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

import { once } from 'node:events'
import { createServer } from 'node:http'
import type { RequestListener, ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { createRegistry } from './registry.js'
import type { RegistryInstance } from './registry.js'

const instance = {
  application: 'registration-faults',
  host: '127.0.0.1',
  port: 50052,
  enabled: true,
  healthy: true,
  weight: 1,
  metadata: {}
}

it('bounds mixed Nacos polls, keeps lifecycle requests available, and cancels stopped watches', async () => {
  const active = new Set<ServerResponse>()
  const sockets = new Set<Socket>()
  const seen: string[] = []
  const server = createServer((request, response) => {
    if (request.method !== 'GET') {
      request.resume()
      respond(response)
      return
    }
    const query = new URL(request.url ?? '/', 'http://localhost').searchParams
    const key = query.get('dataId') ?? query.get('serviceName') ?? ''
    if (key === 'live') {
      response.end(JSON.stringify({ code: 0, data: 'available' }))
      return
    }
    seen.push(key)
    active.add(response)
    response.once('close', () => active.delete(response))
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  const observe = jasmine.createSpy('registry request')
  const registry = await createRegistry(
    {
      address: `nacos://127.0.0.1:${port}?nacosApiVersion=v3`,
      timeoutMs: 10_000
    },
    observe
  )
  const update = jasmine.createSpy('watch update')
  const error = jasmine.createSpy('watch error')
  try {
    const watches = Array.from({ length: 40 }, (_, index) => {
      const key = `stop-${index}`
      return index % 2
        ? registry.watchConfig('routing', key, update, error)
        : registry.watchInstances(key, update, error)
    })
    await waitFor(() => active.size >= 16)
    const unregister = await Promise.race([
      registry.register(instance),
      delay(700).then(() => {
        throw new Error('instance registration waited behind slow watches')
      })
    ])
    await unregister()
    expect(active.size).toBe(16)
    expect(seen.length).toBe(16)

    watches[16]()
    watches[0]()
    await waitFor(() => seen.includes('stop-17'))
    expect(seen).not.toContain('stop-16')
    for (const stop of watches) stop()
    await waitFor(() => active.size === 0)
    expect(seen.length).toBe(17)
    expect(await registry.getConfig('routing', 'live')).toBe('available')

    registry.watchConfig('routing', 'close', update, error)
    registry.watchApplications('mapping', update, error)
    registry.watchInstances('instances', update, error)
    await waitFor(() => active.size === 3)
    await registry.close()
    await waitFor(() => active.size === 0)
    expect(update).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
    expect(observe.calls.allArgs().map(([request]) => request.outcome)).toEqual(
      ['ok', 'ok', 'ok']
    )
  } finally {
    await registry.close()
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

it('releases poll slots when watches stop during a shared Nacos login', async () => {
  const logins: ServerResponse[] = []
  const fixture = await serveAuthenticated((request, response) => {
    if (request.url?.endsWith('/v3/auth/user/login')) {
      request.resume()
      logins.push(response)
      return
    }
    expect(request.headers.accesstoken).toBe('replacement')
    response.end('{"code":0,"data":"restored"}')
  })
  const { registry, observe } = fixture
  const update = jasmine.createSpy('stopped watch update')
  const error = jasmine.createSpy('watch error')
  const resumed = jasmine.createSpy('replacement watch update')
  const status = () => registry.pollStatus!()
  try {
    const watches = Array.from({ length: 20 }, (_, index) =>
      index % 2
        ? registry.watchConfig('routing', `config-${index}`, update, error)
        : registry.watchInstances(`app-${index}`, update, error)
    )
    await waitFor(() => logins.length === 1)
    expect(status()).toEqual(jasmine.objectContaining({ active: 16, queued: 4 }))

    for (const stop of watches.slice(1).reverse()) stop()
    await waitFor(() => status().active === 1 && status().queued === 0)
    expect(logins[0].destroyed).toBeFalse()
    expect(logins.length).toBe(1)

    watches[0]()
    const stop = registry.watchConfig('routing', 'replacement', resumed, error)
    await waitFor(() => logins[0].destroyed && logins.length === 2)
    logins[1].end('{"accessToken":"replacement","tokenTtl":30}')
    await waitFor(() => resumed.calls.count() === 1 && status().active === 0)
    stop()

    expect(resumed).toHaveBeenCalledOnceWith('restored')
    expect(update).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
    expect(observe.calls.allArgs().map(([event]) => [event.operation, event.outcome])).toEqual([
      ['authenticate', 'ok'], ['readConfig', 'ok']
    ])
  } finally {
    await fixture.close()
  }
})

it('reuses a refreshed Nacos login when a stale rejection arrives for the same token', async () => {
  let logins = 0
  const oldRequests = new Map<string, ServerResponse>()
  const fixture = await serveAuthenticated((request, response) => {
    if (request.url?.endsWith('/v3/auth/user/login')) {
      request.resume()
      logins++
      response.end('{"accessToken":"same-token","tokenTtl":30}')
      return
    }
    const key = new URL(request.url!, 'http://localhost').searchParams.get('dataId')!
    if (!oldRequests.has(key)) oldRequests.set(key, response)
    else response.end(JSON.stringify({ code: 0, data: key }))
  })
  const { registry } = fixture
  try {
    const read = Promise.all([
      registry.getConfig('routing', 'early'),
      registry.getConfig('routing', 'late')
    ])
    void read.catch(() => undefined)
    await waitFor(() => oldRequests.size === 2)
    expect(logins).toBe(1)
    const reject = (key: string) => oldRequests.get(key)!.writeHead(401).end()
    reject('early')
    await waitFor(() => logins === 2 && fixture.observe.calls.allArgs().some(([event]) =>
      event.operation === 'readConfig' && event.outcome === 'ok'))
    reject('late')
    expect(await read).toEqual(['early', 'late'])
    expect(logins).toBe(2)
  } finally {
    await fixture.close()
  }
})

it('shares an instance poll, replays a snapshot, and cancels the last watch', async () => {
  const responses: ServerResponse[] = []
  const fixture = await serveNaming((_method, _body, response) => {
    responses.push(response)
  }, 60_000)
  const { registry } = fixture
  const snapshots: RegistryInstance[][] = []
  const closed = jasmine.createSpy('closed watch')
  const checked = jasmine.createSpy('cached snapshot check')
  const error = jasmine.createSpy('watch error')
  try {
    const discarded = Array.from({ length: 32 }, () =>
      registry.watchInstances('app', closed, error)
    )
    const active = Array.from({ length: 32 }, () =>
      registry.watchInstances('app', (value) => snapshots.push(value), error)
    )
    await waitFor(() => responses.length > 0)
    for (const stop of discarded) stop()
    const [initial] = responses
    expect(initial.destroyed).toBeFalse()
    initial.end(
      JSON.stringify({
        code: 0,
        data: [
          {
            ip: instance.host,
            port: instance.port,
            metadata: { revision: '1' }
          }
        ]
      })
    )
    await waitFor(() => snapshots.length === 32)
    expect(responses.length).toBe(1)
    snapshots[0][0].metadata.revision = 'modified'
    expect(snapshots[1][0].metadata.revision).toBe('1')
    const replay = registry.watchInstances(
      'app',
      (value) => snapshots.push(value),
      error,
      checked
    )
    await waitFor(() => snapshots.length === 33)
    expect(snapshots[32][0].metadata.revision).toBe('1')
    expect(checked).toHaveBeenCalledTimes(1)
    expect(responses.length).toBe(1)
    for (const stop of [...active, replay]) stop()

    const first = registry.watchInstances('app', closed, error)
    const last = registry.watchInstances('app', closed, error)
    await waitFor(() => responses.length === 2)
    first()
    expect(responses[1].destroyed).toBeFalse()
    last()
    await waitFor(() => responses[1].destroyed)
    expect(closed).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
  } finally {
    await fixture.close()
  }
})

it('keeps valid Nacos instance rows and treats an invalid list as a failed read', async () => {
  const responses: ServerResponse[] = []
  const fixture = await serveNaming((_method, _body, response) => {
    responses.push(response)
  }, 30)
  const snapshots: RegistryInstance[][] = []
  const error = jasmine.createSpy('instance watch error')
  const send = async (index: number, data: unknown) => {
    await waitFor(() => responses.length > index)
    responses[index].end(JSON.stringify({ code: 0, data }))
  }
  try {
    fixture.registry.watchInstances(
      instance.application,
      (value) => snapshots.push(value),
      error
    )
    await send(0, [
      null,
      { ip: instance.host, port: '50051' },
      { ip: instance.host, port: 50053, healthy: 'false' },
      { ip: instance.host, port: instance.port }
    ])
    await waitFor(() => snapshots.length === 1 || error.calls.any())
    expect(snapshots).toEqual([[instance]])
    expect(error).not.toHaveBeenCalled()

    await send(1, { unexpected: [] })
    await waitFor(() => error.calls.any())
    expect(snapshots).toEqual([[instance]])

    await send(2, [])
    await waitFor(() => snapshots.length === 2)
    expect(snapshots).toEqual([[instance], []])
    expect(error).toHaveBeenCalledTimes(1)
  } finally {
    await fixture.close()
  }
})

it('shares mapping and config polls while preserving their update and recovery semantics', async () => {
  const responses: ServerResponse[] = []
  const fixture = await serveNaming((_method, _body, response) => {
    responses.push(response)
  }, 30)
  const { registry } = fixture
  const mappings: string[][] = []
  const configs: (string | undefined)[] = []
  const recovered: string[][] = []
  const checked = jasmine.createSpy('mapping checked')
  const mappingError = jasmine.createSpy('mapping error')
  const configError = jasmine.createSpy('config error')
  const lateError = jasmine.createSpy('late error')
  const send = async (index: number, content: string) => {
    await waitFor(() => responses.length > index)
    responses[index].end(JSON.stringify({ code: 0, data: { content } }))
  }
  try {
    registry.watchApplications(
      'service',
      (value) => mappings.push(value),
      mappingError,
      checked
    )
    registry.watchConfig(
      'mapping',
      'service',
      (value) => configs.push(value),
      configError
    )
    await send(0, 'b,a')
    await waitFor(() => mappings.length === 1 && configs.length === 1)
    await send(1, 'a, b')
    await waitFor(() => configs.length === 2)
    expect(mappings).toEqual([['a', 'b']])
    expect(checked).toHaveBeenCalledTimes(2)

    await waitFor(() => responses.length === 3)
    responses[2].writeHead(503).end()
    await waitFor(
      () => mappingError.calls.count() === 1 && configError.calls.count() === 1
    )
    registry.watchApplications(
      'service',
      (value) => recovered.push(value),
      lateError
    )
    await waitFor(() => lateError.calls.count() === 1)
    expect(recovered).toEqual([])

    await send(3, 'a, b')
    await waitFor(() => recovered.length === 1)
    expect(mappings).toEqual([
      ['a', 'b'],
      ['a', 'b']
    ])
    expect(configs).toEqual(['b,a', 'a, b', 'a, b'])
    expect(checked).toHaveBeenCalledTimes(3)
  } finally {
    await fixture.close()
  }
})

it('withdraws a Nacos registration that completes while the registry closes', async () => {
  let pending: ServerResponse | undefined
  let withdrawals = 0
  const fixture = await serveNaming((method, body, response) => {
    if (method === 'POST') pending = response
    else {
      withdrawals++
      respond(response)
    }
  })
  const { registry } = fixture
  try {
    const registration = expectAsync(
      registry.register(instance)
    ).toBeRejectedWithError('Nacos client is closed')
    await waitFor(() => !!pending)
    const closed = registry.close()
    await expectAsync(registry.register(instance)).toBeRejectedWithError(
      'Nacos client is closed'
    )
    expect(withdrawals).toBe(0)
    respond(pending!)
    await Promise.all([registration, closed])
    expect(withdrawals).toBe(1)
    expect(registry.close()).toBe(closed)
  } finally {
    await fixture.close()
  }
})

it('withdraws a registration with a lost acknowledgement and leaves explicit failures alone', async () => {
  let withdrawals = 0
  let rejectWrite = false
  const fixture = await serveNaming((method, body, response) => {
    if (method === 'DELETE') {
      withdrawals++
      respond(response)
    } else if (rejectWrite) {
      response.writeHead(400).end('{"code":10000}')
    } else {
      response.destroy()
    }
  })
  try {
    await expectAsync(
      fixture.registry.register(instance)
    ).toBeRejectedWithError(/connection failed/)
    expect(withdrawals).toBe(1)
    rejectWrite = true
    await expectAsync(
      fixture.registry.register(instance)
    ).toBeRejectedWithError(/HTTP 400/)
    expect(withdrawals).toBe(1)
  } finally {
    await fixture.close()
  }
})

it('shares a Nacos registration across handles and registry clients', async () => {
  let pendingRegistration: ServerResponse | undefined
  let registrationCount = 0
  let withdrawals = 0
  const fixture = await serveNaming((method, body, response) => {
    if (method === 'DELETE') {
      withdrawals++
      respond(response)
    } else {
      registrationCount++
      pendingRegistration = response
    }
  })
  const other = await createRegistry({
    address: fixture.address,
    namespace: '',
    group: ' ',
    cluster: ''
  })
  const incompatible = await createRegistry({
    address: fixture.address,
    cluster: 'BLUE'
  })
  const metadata = { version: '2', revision: '1' }
  try {
    const left = fixture.registry.register({
      ...instance,
      metadata: { revision: '1', version: '2' }
    })
    const duplicate = fixture.registry.register({ ...instance, metadata })
    const right = other.register({ ...instance, metadata })
    await expectAsync(
      incompatible.register({ ...instance, metadata })
    ).toBeRejectedWithError(/Conflicting Nacos registration/)
    await waitFor(() => !!pendingRegistration)
    respond(pendingRegistration!)
    const [releaseLeft, releaseDuplicate, releaseRight] = await Promise.all([
      left,
      duplicate,
      right
    ])
    expect(registrationCount).toBe(1)
    await releaseLeft()
    await fixture.registry.close()
    await releaseDuplicate()
    expect(withdrawals).toBe(0)
    await releaseRight()
    expect(withdrawals).toBe(1)
  } finally {
    try {
      await Promise.all([other.close(), incompatible.close()])
    } finally {
      await fixture.close()
    }
  }
})

it('waits for the previous withdrawal before publishing the same Nacos identity again', async () => {
  const requests: string[] = []
  let withdrawal: ServerResponse | undefined
  const fixture = await serveNaming((method, body, response) => {
    requests.push(method ?? '')
    if (method === 'DELETE' && !withdrawal) withdrawal = response
    else respond(response)
  })
  const second = await createRegistry({ address: fixture.address })
  try {
    const release = await fixture.registry.register(instance)
    const firstWithdrawal = release()
    await waitFor(() => !!withdrawal)
    const replacement = second.register({ ...instance, weight: 2 })
    await delay(20)
    expect(requests).toEqual(['POST', 'DELETE'])
    respond(withdrawal!)
    const [, releaseReplacement] = await Promise.all([
      firstWithdrawal,
      replacement
    ])
    await releaseReplacement()
    expect(requests).toEqual(['POST', 'DELETE', 'POST', 'DELETE'])
  } finally {
    try {
      await second.close()
    } finally {
      await fixture.close()
    }
  }
})

it('renews through another owner when the first Nacos route is unavailable', async () => {
  let renewed = false
  let failed = false
  const first = await serveNaming((method, body, response) => {
    if (body.get('heartBeat') === 'true') {
      failed = true
      response.writeHead(503).end()
    } else respond(response)
  })
  const second = await serveNaming((method, body, response) => {
    if (body.get('heartBeat') === 'true') renewed = true
    respond(response)
  })
  const alternative = new URL(second.address)
  alternative.searchParams.append('backup', new URL(first.address).host)
  const other = await createRegistry({ address: alternative.href })
  try {
    await first.registry.register(instance)
    await other.register(instance)
    await waitFor(() => failed && renewed, 8000)
    await first.registry.close()
  } finally {
    try {
      await other.close()
    } finally {
      await Promise.all([first.close(), second.close()])
    }
  }
}, 10_000)

it('repairs only a confirmed previous v3 revision after an acknowledged update', async () => {
  const key = 'dubbo.metadata.revision'
  const rows = ['old', 'current', 'third-party', 'disabled', 'changed', 'unknown', 'retired', 'handoff']
  const writes = rows.map(() => [] as string[])
  const checked = new Set<number>()
  const index = (name: string | null) => rows.indexOf(name!)
  let delayed: ServerResponse | undefined
  const fixture = await serveNaming((method, body, response) => {
    const i = index(body.get('serviceName'))
    const variant = rows[i]
    if (method === 'GET') {
      checked.add(i)
      if (variant === 'handoff') {
        delayed = response
        return
      }
      if (variant === 'unknown') {
        response.writeHead(403).end()
        return
      }
      const revision = variant === 'current' ? 'two' : variant === 'third-party' ? 'three' : 'one'
      const row = { ip: instance.host, port: instance.port, enabled: variant !== 'disabled',
        weight: variant === 'changed' ? 2 : 1, metadata: { [key]: revision } }
      response.end(JSON.stringify({ code: 0, data: [row] }))
      return
    }
    if (method === 'POST' && !body.has('heartBeat'))
      writes[i].push(JSON.parse(body.get('metadata')!)[key])
    respond(response)
  })
  try {
    const publications = rows.map(() => ({}))
    const payload = (application: string, revision: string) =>
      ({ ...instance, application, metadata: { [key]: revision } })
    const leases = await Promise.all(rows.map(async (name, i) => {
      const publisher = publications[i]
      const lease = await fixture.registry.register(payload(name, 'one'), { publisher, generation: 1 })
      await lease.update(payload(name, 'two'), { publisher, generation: 2 })
      if (name === 'retired') await lease()
      return lease
    }))
    await waitFor(() => checked.size === rows.length - 1 && writes[0].length === 3, 4200)
    const last = index('handoff')
    await leases[last].update(payload('handoff', 'three'), { publisher: publications[last], generation: 3 })
    await waitFor(() => !!delayed?.destroyed)
    expect(checked.has(index('retired'))).toBeFalse()
    expect(writes[0]).toEqual(['one', 'two', 'two'])
    for (const sent of writes.slice(1, -1)) expect(sent).toEqual(['one', 'two'])
    expect(writes[last]).toEqual(['one', 'two', 'three'])
    // The old revision is still visible even after acknowledging the first
    // repair. A second read is required before sending another update.
    await waitFor(() => writes[0].length === 4, 3500)
    expect(writes[0]).toEqual(['one', 'two', 'two', 'two'])
    for (const sent of writes.slice(1, -1)) expect(sent).toEqual(['one', 'two'])
  } finally {
    await fixture.close()
  }
}, 8000)

it('cancels a stalled v3 renewal before withdrawing the registration', async () => {
  let renewal: ServerResponse | undefined
  let announcements = 0
  let withdrawals = 0
  const fixture = await serveNaming((method, body, response) => {
    if (method === 'DELETE') {
      withdrawals++
      respond(response)
    } else if (body.get('heartBeat') === 'true') {
      renewal = response
    } else {
      announcements++
      respond(response)
    }
  })
  try {
    const stop = await fixture.registry.register(instance)
    await waitFor(() => !!renewal, 7000)
    const withdrawn = stop()
    await waitFor(() => withdrawals === 1 && !!renewal?.destroyed)
    await withdrawn
    expect(announcements).toBe(1)
  } finally {
    await fixture.close()
  }
}, 9000)

it('does not reopen Nacos connections after closing during authentication', async () => {
  let loginStarted = false
  let backupRequests = 0
  const primary = createServer((request) => {
    request.resume()
    loginStarted = true
  })
  const backup = createServer((request, response) => {
    request.resume()
    backupRequests++
    response.end('{"accessToken":"backup-token","tokenTtl":30}')
  })
  const servers = [primary, backup]
  const sockets = new Set<Socket>()
  await Promise.all(
    servers.map(async (server) => {
      server.on('connection', (socket) => {
        sockets.add(socket)
        socket.once('close', () => sockets.delete(socket))
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
    })
  )
  const authority = (server: typeof primary) =>
    `127.0.0.1:${(server.address() as AddressInfo).port}`
  const registry = await createRegistry({
    address: `nacos://${authority(
      primary
    )}?nacosApiVersion=v3&backup=${authority(backup)}`,
    username: 'fixture',
    timeoutMs: 1000
  })
  try {
    const reading = expectAsync(
      registry.getConfig('group', 'key')
    ).toBeRejectedWithError('Nacos client is closed')
    await waitFor(() => loginStarted)
    await registry.close()
    await reading
    expect(backupRequests).toBe(0)
  } finally {
    await registry.close()
    for (const socket of sockets) socket.destroy()
    await Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolve) => server.close(() => resolve()))
      )
    )
  }
})

function respond(response: ServerResponse): void {
  response.end('{"code":0,"data":"ok"}')
}

async function serveAuthenticated(handler: RequestListener) {
  const sockets = new Set<Socket>()
  const server = createServer(handler)
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  const observe = jasmine.createSpy('registry request')
  const registry = await createRegistry({
    address: `nacos://127.0.0.1:${port}?nacosApiVersion=v3`,
    username: 'fixture',
    timeoutMs: 10_000,
    pollIntervalMs: 60_000
  }, observe)
  return {
    registry,
    observe,
    async close() {
      await registry.close()
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

async function serveNaming(
  respond: (
    method: string | undefined,
    body: URLSearchParams,
    response: ServerResponse
  ) => void,
  pollIntervalMs?: number
) {
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    respond(
      request.method,
      request.method === 'GET' ? new URL(request.url!, 'http://localhost').searchParams :
        new URLSearchParams(Buffer.concat(chunks).toString()),
      response
    )
  })
  // Keep the socket alive across the five-second renewal interval.
  server.keepAliveTimeout = 20_000
  const sockets = new Set<Socket>()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  const address = `nacos://127.0.0.1:${port}?nacosApiVersion=v3`
  const registry = await createRegistry({
    address,
    timeoutMs: 2000,
    pollIntervalMs
  })
  return {
    address,
    registry,
    async close() {
      try {
        await registry.close()
      } finally {
        for (const socket of sockets) socket.destroy()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    }
  }
}

async function waitFor(ready: () => boolean, timeout = 1000): Promise<void> {
  const deadline = Date.now() + timeout
  while (!ready()) {
    if (Date.now() >= deadline) throw new Error('Nacos requests did not settle')
    await delay(10)
  }
}
