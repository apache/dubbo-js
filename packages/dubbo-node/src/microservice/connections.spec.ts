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

import { Agent, createServer } from 'node:http'
import type { ClientRequest } from 'node:http'
import { Agent as HttpsAgent } from 'node:https'
import { Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { Code } from '@apachedubbo/dubbo'
import { createDubbo } from '../index.js'
import { defineJavaInterface, java } from '../java.js'
import { useNodeServer } from '../use-node-server-helper.spec.js'
import { Connection, Connections } from './connections.js'
import type { ServiceEndpoint } from './metadata.js'

const service = defineJavaInterface('example.Probe', {
  read: java.method({ args: [], returns: java.string() })
})

function endpoint(port: number): ServiceEndpoint {
  return {
    url: `http://127.0.0.1:${port}`,
    service: { name: 'example.Probe', path: 'example.Probe', port, protocol: 'tri', params: {} },
    instance: {
      application: 'provider', host: '127.0.0.1', port,
      healthy: true, enabled: true, weight: 100, metadata: {}
    }
  }
}

it('reclaims a stalled connection only after its last handshake waiter leaves', async () => {
  const original = endpoint(50051)
  const replacement = endpoint(50052)
  const pool = new Connections({ maxConnections: 1 })
  pool.observe(false)([original, replacement])
  const connection = pool.prepare(original, false)!
  const handshake = spyOn(connection, 'connect').and.returnValue(new Promise(() => undefined))
  const slotAvailable = jasmine.createSpy('slot available')
  const stopWatching = pool.watchAvailability([replacement], false, true, slotAvailable)
  const waitForHandshake = () => {
    let cancel!: (error: Error) => void
    const waiting = new Promise<void>((_resolve, reject) => (cancel = reject))
    const opened = pool.open(connection, () => waiting)
    const verified = expectAsync(opened).toBeRejectedWithError('selection changed')
    return async () => {
      cancel(new Error('selection changed'))
      await verified
    }
  }
  const cancelFirst = waitForHandshake()
  const cancelSecond = waitForHandshake()
  try {
    expect(handshake).toHaveBeenCalledTimes(1)
    await cancelFirst()
    expect(slotAvailable).not.toHaveBeenCalled()
    expect(pool.prepare(replacement, false)).toBeUndefined()
    await cancelSecond()
    expect(slotAvailable).toHaveBeenCalledTimes(1)
    expect(pool.prepare(replacement, false)?.url).toBe(replacement.url)
    expect(pool.status().map(({ url }) => url)).toEqual([replacement.url])
  } finally {
    stopWatching()
    pool.close()
  }
})

it('wakes an endpoint waiter when a reservation releases local and peer capacity', () => {
  const target = endpoint(50051)
  const pool = new Connections({ maxConcurrentCallsPerConnection: 1 })
  pool.observe(false)([target])
  const connection = pool.prepare(target, false)!
  const available = jasmine.createSpy('endpoint available')
  const stopWatching = pool.watchAvailability([target], false, false, available)
  const peerCapacity = spyOn(connection.manager, 'hasRequestCapacity').and.returnValue(false)
  try {
    connection.active++
    pool.release(connection, false)
    expect(available).not.toHaveBeenCalled()

    peerCapacity.and.returnValue(true)
    connection.active++
    pool.release(connection, false)
    expect(available).toHaveBeenCalledOnceWith()
  } finally {
    stopWatching()
    pool.close()
  }
})

describe('HTTP JSON connection probes', () => {
  let requestCount: number
  let requestReceived: () => void
  let releaseResponse: (() => void) | undefined
  const server = useNodeServer(() =>
    createServer((_request, response) => {
      const respond = () => {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('"ok"')
      }
      if (++requestCount === 1) {
        releaseResponse = () => {
          releaseResponse = undefined
          respond()
        }
        requestReceived()
      } else respond()
    })
  )

  it('recovers a direct startup check after a transient handshake timeout', async () => {
    const connect = Connection.prototype.connect
    let attempts = 0
    spyOn(Connection.prototype, 'connect').and.callFake(function (this: Connection) {
      if (++attempts === 1) {
        const failure = Object.assign(new Error('handshake timed out'), { code: 'ETIMEDOUT' })
        return Promise.reject(failure)
      }
      return connect.call(this)
    })
    const app = createDubbo({
      name: 'retry-startup-probe',
      connection: { health: { recoveryInitialDelayMs: 10 } }
    })
    try {
      app.reference(service, {
        target: { url: server.getUrl() },
        contentType: 'application/json',
        startup: { mode: 'check', timeoutMs: 1000 }
      })
      await app.start()
      expect(attempts).toBe(2)
      expect(app.status().ready).toBeTrue()
    } finally {
      await app.close()
    }
  })

  it('releases a managed HTTP JSON call queued for an Agent socket before it sends headers', async () => {
    requestCount = 0
    const received = new Promise<void>((resolve) => (requestReceived = resolve))
    const agent = new Agent({ keepAlive: true, maxSockets: 1 })
    const queued = () => Object.values(agent.requests).flat().length
    const config = { target: { url: server.getUrl() }, contentType: 'application/json' as const, transport: { nodeOptions: { agent } } }
    const completed: Array<[number, number | undefined]> = []
    const app = createDubbo({
      name: 'release-agent-queue',
      diagnostics: { onEvent(event) {
        if (event.type === 'rpc' && event.phase === 'complete')
          completed.push([event.code, event.attempts])
      } }
    })
    try {
      const live = app.reference(service, config)
      const released = app.createReference(service, config)
      await app.start()
      const first = live.read()
      void first.catch(() => undefined)
      await received
      const waiting = expectAsync(released.client.read()).toBeRejectedWith(
        jasmine.objectContaining({ code: Code.FailedPrecondition })
      )
      for (let attempt = 0; attempt < 100 && queued() === 0; attempt++) await delay(5)
      expect(queued()).toBe(1)
      await released.close()
      await waiting
      expect(completed).toEqual([[Code.FailedPrecondition, 0]])
      releaseResponse?.()
      expect(await first).toBe('ok')
      expect(await live.read()).toBe('ok')
      expect(completed).toEqual([[Code.FailedPrecondition, 0], [0, 1], [0, 1]])
      expect(requestCount).toBe(2)
      expect(queued()).toBe(0)
    } finally {
      releaseResponse?.()
      await app.close()
      agent.destroy()
    }
  })

  it('returns late socket assignments after queued probes time out or are cancelled', async () => {
    requestCount = 0
    const received = new Promise<void>((resolve) => (requestReceived = resolve))
    const agent = new Agent({ keepAlive: true, maxSockets: 1 })
    const queued = () => Object.values(agent.requests).flat().length
    const options = {
      target: { url: server.getUrl() },
      contentType: 'application/json' as const,
      transport: { nodeOptions: { agent } }
    }
    const active = createDubbo({ name: 'active-rpc' })
    const timed = createDubbo({
      name: 'probe-timeout',
      connection: { connectTimeoutMs: 100, health: { recoveryInitialDelayMs: 1000 } }
    })
    const cancelled = createDubbo({ name: 'probe-cancelled' })
    try {
      const client = active.reference(service, options)
      await active.start()
      const call = client.read()
      void call.catch(() => undefined)
      await received

      timed.reference(service, { ...options, startup: { mode: 'check', timeoutMs: 500 } })
      const timeout = await timed.start().catch((error: unknown) => error)
      expect(timeout).toEqual(
        jasmine.objectContaining({
          cause: jasmine.objectContaining({
            cause: jasmine.objectContaining({ code: 'ETIMEDOUT' })
          })
        })
      )
      expect(queued()).toBe(1)

      cancelled.reference(service, { ...options, startup: { mode: 'check' } })
      const startup = cancelled.start().then(
        () => 'started',
        () => 'cancelled'
      )
      for (let attempt = 0; attempt < 100 && queued() < 2; attempt++) {
        await delay(5)
      }
      expect(queued()).toBe(2)
      await cancelled.close()
      expect(await startup).toBe('cancelled')

      releaseResponse?.()
      expect(await call).toBe('ok')
      expect(await client.read()).toBe('ok')
      expect(queued()).toBe(0)
      expect(requestCount).toBe(2)
    } finally {
      releaseResponse?.()
      await Promise.all([active.close(), timed.close(), cancelled.close()])
      agent.destroy()
    }
  })
})

it('reports the HTTP response supplied by a rejecting HTTPS proxy agent', async () => {
  const agent = new (class extends HttpsAgent {
    addRequest(request: ClientRequest): void {
      const socket = new Socket({ writable: false })
      socket.readable = true
      request.once('socket', () => {
        socket.push(
          'HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n'
        )
        socket.push(null)
      })
      request.onSocket(socket)
    }
  })()
  const app = createDubbo({ name: 'proxy-rejected' })
  try {
    app.reference(service, {
      target: { url: 'https://127.0.0.1' },
      contentType: 'application/json',
      startup: { mode: 'check' },
      transport: { nodeOptions: { agent } }
    })
    const result = await app.start().catch((error: unknown) => error)
    expect(result).toEqual(
      jasmine.objectContaining({
        cause: jasmine.objectContaining({
          message: '[unavailable] connection check received HTTP 407'
        })
      })
    )
    expect(app.status().ready).toBeFalse()
  } finally {
    await app.close()
    agent.destroy()
  }
})
