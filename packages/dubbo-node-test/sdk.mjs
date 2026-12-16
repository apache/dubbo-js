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

import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MethodKind, StringValue } from '@bufbuild/protobuf'
import { createClient, Code } from '@apachedubbo/dubbo'
import {
  createDubbo,
  createTripleTransport,
  createHttpTransport,
  defineMiddleware,
  Http2SessionManager,
  DubboConfigError,
  DubboStateError
} from '@apachedubbo/dubbo-node'
import { defineJavaInterface, java } from '@apachedubbo/dubbo-node/java'
import { zookeeper } from '@apachedubbo/dubbo-node/zookeeper'
import { nacos } from '@apachedubbo/dubbo-node/nacos'

const say = { name: 'Say', kind: MethodKind.Unary, I: StringValue, O: StringValue }
const service = { typeName: 'example.Greeter', methods: { say } }
const streams = {
  typeName: 'example.Streams',
  methods: {
    watch: { ...say, name: 'Watch', kind: MethodKind.ServerStreaming }
  }
}
const users = defineJavaInterface('example.Users', {
  byId: java.method({ name: 'find', args: [java.long()], returns: java.string() }),
  byName: java.method({ name: 'find', args: [java.string()], returns: java.string() })
})
const loopback = { host: '127.0.0.1', port: 0, http1: { port: 0 } }
const origin = (app, http1 = false) =>
  'http://127.0.0.1:' + (http1 ? app.address().httpJsonPort : app.address().port)
const configError = (path) => (e) => e instanceof DubboConfigError && e.path === path

test('plain JS rejects obsolete options, wrong local names and policy conflicts at binding', async (t) => {
  const app = createDubbo({ name: 'shop' })
  t.after(() => app.close())
  assert.throws(() => createDubbo({ application: { name: 'shop' } }), configError('application'))
  assert.throws(
    () => zookeeper({ address: 'localhost', apiVersion: 'v3' }),
    configError('zookeeper.apiVersion')
  )
  assert.throws(
    () => createDubbo({ name: 'shop', registry: nacos('localhost:8848'), registries: {} }),
    configError('registries')
  )
  for (const [options, path] of [
    [{ javaDefaults: { referenceStartup: 'no' } }, 'javaDefaults.referenceStartup'],
    [{ authenticators: { token: { sign: 1 } } }, 'authenticators.token.sign'],
    [{ connection: { health: { failureThreshold: 0 } } }, 'connection.health.failureThreshold'],
    [{ metadataReport: { intervalMs: -1 } }, 'metadataReport.intervalMs'],
    [{ discovery: { metadataTimeoutMs: -1 } }, 'discovery.metadataTimeoutMs']
  ])
    assert.throws(() => createDubbo({ name: 'shop', ...options }), configError(path))
  for (const [descriptor, options, path] of [
    [service, { methods: { sya: { timeoutMs: 350 } } }, 'methods.sya'],
    [service, { methods: { Say: { timeoutMs: 350 } } }, 'methods.Say'],
    [
      service,
      { methods: { say: { cluster: { strategy: 'failfast', parallelism: 3 } } } },
      'methods.say.cluster.parallelism'
    ],
    [service, { target: { url: 'http://localhost', registries: ['primary'] } }, 'target.registries'],
    [service, { contentType: 'application/triple+wrapper' }, 'contentType'],
    [service, { contentType: 'application/vnd.triple.missing' }, 'contentType'],
    [service, { template: 'missing' }, 'template'],
    [service, { connection: { poolSize: 2, isolated: false } }, 'connection.isolated'],
    [users, { methods: { find: { timeoutMs: 300 } } }, 'methods.find'],
    [users, { encoding: 'wrapper' }, 'encoding'],
    [users, { contentType: 'application/json' }, 'methods.byId.contentType'],
    [streams, { methods: { watch: { cache: false } } }, 'methods.watch.cache']
  ])
    assert.throws(() => app.reference(descriptor, options), configError('reference.' + path))
  assert.throws(() => app.publish(service, {}), configError('implementation.say'))
  assert.throws(
    () => app.publish(service, { say() {} }, { methods: { sya: {} } }),
    configError('service.methods.sya')
  )
})

test('strict method options, shared reference ownership and stable re-export handles', async (t) => {
  const trace = [],
    policies = []
  const timing = (name) =>
    defineMiddleware(async (ctx, next) => {
      trace.push(name)
      ctx.onFinish((code) => trace.push(name + ':' + code))
      await next()
      trace.push('-' + name)
    })
  const app = createDubbo({
    name: 'shop',
    templates: { client: { read: { timeoutMs: 1700, middleware: [timing('template')] } } },
    diagnostics: { onPolicy: (value) => policies.push(value) }
  })
  t.after(() => app.close())
  const handle = app.publish(
    service,
    {
      say({ value }) {
        return { value }
      }
    },
    { registration: 'private' }
  )
  await app.listen(loopback)
  assert.equal(handle.status().phase, 'serving')
  assert.equal(app.getService({ name: service.typeName }), handle)
  const target = { url: origin(app) }
  const ref = app.createReference(service, {
    target,
    template: 'read',
    middleware: [timing('client')],
    methods: {
      say: {
        timeoutMs: 350,
        middleware: [timing('say')],
        validate(request) {
          assert.ok(request instanceof StringValue)
        }
      }
    }
  })
  await ref.ready({ timeoutMs: 1000 })
  const subscription = app.subscribe(service, target)
  assert.equal((await subscription.ready({ timeoutMs: 500 })).length, 1)
  assert.equal(ref.endpoints().length, 1)
  const unwatch = ref.watch(() => {})
  assert.equal((await ref.client.say({ value: 'ok' }, { middleware: [timing('call')] })).value, 'ok')
  assert.deepEqual(policies.at(-1).timeoutMs, { source: 'method', key: 'timeoutMs', value: 350 })
  assert.deepEqual(trace.slice(0, 4), ['template', 'client', 'say', 'call'])
  assert.deepEqual(
    trace.filter((x) => x.endsWith(':0')),
    ['call:0', 'say:0', 'client:0', 'template:0']
  )
  await assert.rejects(
    ref.client.say({}, { policy: { cluster: { strategy: 'failfast', parallelism: 3 } } }),
    configError('call.policy.cluster.parallelism')
  )
  await assert.rejects(
    ref.client.say({}, { policy: { waitForReady: 'false' } }),
    configError('call.policy.waitForReady')
  )
  await assert.rejects(
    ref.client.say({}, { policy: { idempotent: true } }),
    configError('call.policy.idempotent')
  )
  unwatch()
  await subscription.close()
  const other = app.reference(service, { target })
  await ref.close()
  await ref.close()
  await assert.rejects(ref.client.say({}), { code: Code.FailedPrecondition })
  assert.equal((await other.say({ value: 'live' })).value, 'live')
  const limited = app.reference(service, { target, transport: { writeMaxBytes: 2 } })
  await assert.rejects(limited.say({ value: 'long' }), { code: Code.ResourceExhausted })
  assert.equal((await other.say({ value: 'long' })).value, 'long')
  await handle.reexport({ version: 'v2' }, { timeoutMs: 1000 })
  assert.equal(app.getService({ name: service.typeName, version: 'v2' }), handle)
  assert.equal(handle.status().version, 'v2')
  await handle.drain({ timeoutMs: 500 })
  await handle.unexport()
  await handle.restore()
  await Promise.all([app.close(), app.close()])
  await assert.rejects(app.start(), DubboStateError)
})

test('closing a Node transport cancels only its own HTTP/1 and HTTP/2 calls', async (t) => {
  const app = createDubbo({ name: 'transport' })
  t.after(() => app.close())
  let received
  app.publish(service, {
    async say({ value }, { signal }) {
      if (value === 'hold') {
        received()
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
      }
      return { value }
    }
  })
  await app.listen(loopback)
  const manager = new Http2SessionManager(origin(app))
  t.after(() => manager.abort())
  for (const open of [
    () => createTripleTransport({ baseUrl: origin(app), sessionManager: manager }),
    () => createTripleTransport({ baseUrl: origin(app) }),
    () =>
      createHttpTransport({ baseUrl: origin(app, true), httpVersion: '1.1', contentType: 'application/json' })
  ]) {
    const owned = open(),
      live = open()
    const one = createClient(service, owned),
      two = createClient(service, live)
    try {
      const started = new Promise((resolve) => {
        received = resolve
      })
      const pending = one.say({ value: 'hold' }, { timeoutMs: 1500 })
      await Promise.race([started, pending])
      await Promise.all([owned.close(), owned.close()])
      await assert.rejects(pending, { code: Code.Canceled })
      await assert.rejects(one.say({}), { code: Code.FailedPrecondition })
      assert.equal((await two.say({ value: 'second' })).value, 'second')
    } finally {
      await owned.close()
      await live.close()
    }
  }
})

test('auth runs before middleware and an abandoned stream releases its one logical call', async (t) => {
  const events = []
  const app = createDubbo({ name: 'guards' })
  t.after(() => app.close())
  const auth = { username: 'fixture', password: randomUUID() }
  app.publish(
    streams,
    {
      async *watch({ value }, { signal }) {
        yield { value }
        if (!signal.aborted)
          await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
      }
    },
    {
      auth,
      middleware: [
        async (ctx, next) => {
          events.push(ctx.side)
          ctx.onFinish(() => {
            events.push('server-done')
          })
          await next()
        }
      ]
    }
  )
  await app.listen(loopback)
  const target = { url: origin(app) }
  const bad = app.reference(streams, { target })
  await assert.rejects(bad.watch({})[Symbol.asyncIterator]().next(), { code: Code.Unauthenticated })
  assert.deepEqual(events, [])
  const live = app.reference(streams, {
    target,
    auth,
    middleware: [
      async (ctx, next) => {
        events.push(ctx.side)
        ctx.onFinish(() => {
          events.push('client-done')
        })
        await next()
      }
    ]
  })
  const stream = live.watch({ value: 'first' }, { timeoutMs: 1500 })[Symbol.asyncIterator]()
  const first = await stream.next()
  assert.equal(first.done, false)
  assert.equal(first.value.value, 'first')
  await stream.return()
  for (let i = 0; i < 100 && events.length < 4; i++) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(events.slice(0, 2), ['consumer', 'provider'])
  assert.deepEqual(events.slice(2).sort((a, b) => a.localeCompare(b)), ['client-done', 'server-done'])
  assert.equal(app.connectionStatus()[0].activeCalls, 0)
})

test('aborting before admission completes cleanup once and never dispatches', async (t) => {
  const app = createDubbo({ name: 'admission' })
  t.after(() => app.close())
  let dispatches = 0
  app.publish(service, {
    say(input) {
      dispatches++
      return input
    }
  })
  await app.listen(loopback)
  const client = app.reference(service, { target: { url: origin(app) } })
  let enter, resume
  const entered = new Promise((resolve) => {
    enter = resolve
  })
  const waiting = new Promise((resolve) => {
    resume = resolve
  })
  const controller = new AbortController()
  const outcomes = []
  const pending = client.say(
    {},
    {
      signal: controller.signal,
      timeoutMs: 1500,
      middleware: [
        async (ctx, next) => {
          ctx.onFinish((code) => {
            outcomes.push(code)
          })
          enter()
          await waiting
          await next()
        }
      ]
    }
  )
  await Promise.race([entered, pending])
  controller.abort()
  await assert.rejects(pending, { code: Code.Canceled })
  resume()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(outcomes, [Code.Canceled])
  await assert.rejects(client.say({}, { middleware: [() => {}] }), { code: Code.FailedPrecondition })
  assert.equal(dispatches, 0)
})

test('partial implementations and a rejected publication change preserve the live route', async (t) => {
  const app = createDubbo({ name: 'partial' })
  t.after(() => app.close())
  const descriptor = { ...service, methods: { say, omitted: { ...say, name: 'Omitted' } } }
  const implementation = { say: (request) => request }
  assert.throws(() => app.publish(descriptor, implementation), configError('implementation.omitted'))
  const handle = app.publish(descriptor, implementation, { partial: true })
  await app.listen(loopback)
  const client = app.reference(descriptor, { target: { url: origin(app) } })
  await assert.rejects(client.omitted({}), { code: Code.Unimplemented })
  await assert.rejects(
    handle.reexport({ methods: { typo: { timeoutMs: 100 } } }),
    configError('reexport.methods.typo')
  )
  assert.equal((await client.say({ value: 'still live' })).value, 'still live')
  assert.equal(handle.status().phase, 'serving')
  await app.close()
  assert.throws(() => app.reference(service), DubboStateError)
  assert.throws(() => app.subscribe(service), DubboStateError)
  assert.throws(() => app.publish(service, implementation), DubboStateError)
})
