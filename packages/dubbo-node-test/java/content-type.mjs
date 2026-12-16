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

import { createJavaTransport } from "@apachedubbo/dubbo-node/java";
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { request, createServer as createHttpServer } from 'node:http'
import { codec, hessian } from './codec.mjs'
import { connect, createServer } from 'node:http2'
import { join } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { Code, createClient } from '@apachedubbo/dubbo'
import { createTripleTransport as createWebTransport, createGrpcWebTransport } from '@apachedubbo/dubbo-web'
import {
  createDubbo,
  dubboNodeAdapter,
  createHttpTransport,
  createGrpcTransport,
  createTripleTransport,
  Http2SessionManager
} from '@apachedubbo/dubbo-node'

// Shared with dubbo-rpc-triple/src/test/resources/content-type-vectors.json.
// Send independent header/body combinations, including the legacy Java mismatch.
const data = readFileSync(
  new URL('./content-type-vectors.json', import.meta.url)
)
assert.equal(
  createHash('sha256').update(data).digest('hex'),
  '8d7a404b65fe5e51eb1f803e4c51950a38cc9a650e80420405e8287c64a8695d'
)
const wire = JSON.parse(data)
assert.equal(wire.format, '1')
assert.equal(wire.fixedHessianContentType, hessian)
assert.equal(wire.codecContentType, codec.contentType)
const path = `/${wire.service}/${wire.method}`
const describe = `/${wire.legacy}/${wire.legacyMethod}`
const scope = {
  'tri-service-group': wire.group,
  'tri-service-version': wire.version
}
const bytes = (key) => Buffer.from(wire[key], 'hex')

function unframe(body) {
  assert.equal(body[0], 0)
  assert.equal(body.readUInt32BE(1), body.length - 5)
  return body.subarray(5)
}

function frame(payload) {
  const bytes = Buffer.alloc(5 + payload.length)
  bytes.writeUInt32BE(payload.length, 1)
  bytes.set(payload, 5)
  return bytes
}

function postHttp1(port, type, body, extra = {}) {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port, path, method: 'POST', agent: false,
      headers: { ...scope, ...extra, 'content-type': type, 'content-length': Buffer.byteLength(body) }
    }, res => {
      const chunks = []
      res.on('error', reject)
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({
        status: res.statusCode,
        type: res.headers['content-type']?.split(';')[0],
        body: Buffer.concat(chunks)
      }))
    })
    req.setTimeout(5000, () => req.destroy(new Error('HTTP/1.1 fixture timeout')))
    req.on('error', reject)
    req.end(body)
  })
}

async function post(session, type, body, route = path, extra = {}) {
  const stream = session.request({
    ':method': 'POST',
    ':path': route,
    ...scope,
    ...extra,
    'content-type': type,
    ...(type.startsWith('application/grpc') ? { te: 'trailers' } : {})
  })
  let headers
  let trailers
  stream.on('response', (value) => {
    headers = value
  })
  stream.on('trailers', (value) => {
    trailers = value
  })
  stream.setTimeout(5000, () =>
    stream.destroy(new Error(`Timeout for ${route} ${type}`))
  )
  stream.end(body)
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return {
    status: headers[':status'],
    type: headers['content-type']?.split(';')[0],
    grpcStatus: trailers?.['grpc-status'] ?? headers['grpc-status'],
    body: Buffer.concat(chunks)
  }
}

function checkGrpc(reply, type) {
  assert.equal(reply.status, 200)
  assert.equal(reply.grpcStatus, '0')
  assert.equal(reply.type, type)
  return unframe(reply.body)
}

// Forward the original HTTP/2 request and wait for a complete success, then
// drop the connection without sending headers or data to the caller.
async function dropResponse(target, type, listen, close, invoke) {
  const peer = createServer()
  const authority = `127.0.0.1:${target}`
  const upstream = connect(`http://${authority}`)
  const sessions = new Set()
  const errors = []
  const attempts = []
  upstream.on('error', error => errors.push(error))
  peer.on('session', session => {
    sessions.add(session)
    session.on('close', () => sessions.delete(session))
  })
  peer.on('stream', (stream, headers) => {
    const session = stream.session
    const sent = { type: headers['content-type'], size: 0 }
    attempts.push(sent)
    const outbound = upstream.request({ ...headers, ':authority': authority })
    outbound.on('error', error => errors.push(error))
    outbound.on('response', response => {
      sent.status = response[':status']
      sent.response = response['content-type']
    })
    outbound.on('trailers', trailers => { sent.grpc = trailers['grpc-status'] })
    outbound.on('data', chunk => { sent.size += chunk.length })
    outbound.on('end', () => session.destroy())
    stream.pipe(outbound)
  })
  try {
    await invoke(await listen(peer, '::1'))
    assert.deepEqual(errors, [])
    assert.equal(attempts.length, 1)
    const [sent] = attempts
    const canonical = value => value === 'application/grpc' ? 'application/grpc+proto' : value
    assert.equal(canonical(sent.type), type)
    assert.equal(sent.status, 200)
    assert.equal(canonical(sent.response?.split(';')[0]), type)
    if (type.startsWith('application/grpc')) assert.equal(sent.grpc, '0')
    assert.ok(sent.size > 0)
  } finally {
    upstream.destroy()
    for (const session of sessions) session.destroy()
    await close(peer)
  }
}

export function registerContentTypeTests(fixture) {
  const options = { serviceGroup: wire.group, serviceVersion: wire.version }
  const call = { timeoutMs: 5000 }
  if (process.env.DUBBO_TEST_TRIPLE_CODECS === '1') {
    test('Content-Type P2: registration alone cannot enable routes or bypass HTTP limits', async () => {
      const { TripleInterop, Payload, listen, close } = fixture()
      const contentType = codec.contentType
      const formats = ['application/grpc+proto', contentType]
      const routes = (contentTypes, onCall) => router => router.service(TripleInterop, {
        unary(input) { onCall(); return input }
      }, { ...options, contentTypes })
      assert.throws(() => dubboNodeAdapter({ routes: routes(formats) }), { code: Code.InvalidArgument })
      let calls = 0
      const servers = [undefined, formats].map(allowed => createHttpServer(dubboNodeAdapter({
        codecs: [codec], readMaxBytes: 128, routes: routes(allowed, () => { calls++ })
      })))
      const ports = await Promise.all(servers.map(server => listen(server)))
      const baseUrl = `http://127.0.0.1:${ports[1]}`
      const input = new Payload({ text: 'before' })
      const body = codec.serialize(input)
      try {
        assert.equal((await postHttp1(ports[0], contentType, body)).status, 415)
        assert.equal((await postHttp1(ports[1], contentType + ';unknown=x', body)).status, 415)
        assert.equal((await postHttp1(ports[1], contentType, body, { accept: 'application/json' })).status, 406)
        for (const invalid of ['!!!', 'CgJBQg', 'CgJBQh==']) {
          assert.equal((await postHttp1(ports[1], contentType, Buffer.from(invalid))).status, 400)
        }
        assert.equal((await postHttp1(ports[1], contentType, Buffer.alloc(129))).status, 429)
        assert.equal(calls, 0)
        for (const create of [createWebTransport, createHttpTransport]) {
          const base = { baseUrl, httpVersion: '1.1', contentType }
          assert.throws(() => create(base), { code: Code.InvalidArgument })
          assert.throws(() => create({ ...base, codecs: [codec, codec] }), { code: Code.InvalidArgument })
          const client = extra => createClient(TripleInterop, create({ ...base, codecs: [codec], ...extra }), options)
          const before = calls
          await assert.rejects(client({ writeMaxBytes: 2 }).unary(input, call), { code: Code.ResourceExhausted })
          await assert.rejects(client({ interceptors: [next => req => {
            req.header.set('content-type', 'application/json')
            return next(req)
          }] }).unary(input, call), { code: Code.InvalidArgument })
          assert.equal(calls, before)
          await assert.rejects(client({ readMaxBytes: 2 }).unary(input, call), { code: Code.ResourceExhausted })
          const defaultProto = client({ contentType: 'application/proto' })
          assert.equal((await defaultProto.unary(input, { ...call, contentType })).text, input.text)
          assert.equal(calls, before + 2)
        }
      } finally { await Promise.all(servers.map(server => close(server))) }
    })

    test('Content-Type P2: successful replies must echo the exact custom type before decode', async () => {
      const { TripleInterop, Payload, listen, close } = fixture()
      let decoded = 0
      const instrumented = { ...codec, parse(...args) { decoded++; return codec.parse(...args) } }
      const response = codec.serialize(new Payload({ text: 'must-not-decode' }))
      const server = createHttpServer((req, res) => {
        req.resume()
        res.writeHead(200, { 'content-type': 'application/vnd.triple.other' })
        res.end(response)
      })
      try {
        const baseUrl = `http://127.0.0.1:${await listen(server)}`
        for (const create of [createWebTransport, createHttpTransport]) {
          const transport = create({ baseUrl, httpVersion: '1.1', contentType: codec.contentType, codecs: [instrumented] })
          const client = createClient(TripleInterop, transport, options)
          await assert.rejects(client.unary({}, call), { code: Code.DataLoss })
        }
        assert.equal(decoded, 0)
      } finally { await close(server) }
    })

    test('Content-Type P2: dedicated Hessian2 preserves Wrapper bytes and overload selection', async () => {
      const { javaPort, javaMethods, assertJavaConsumer } = fixture()
      const baseUrl = `http://127.0.0.1:${javaPort}`
      const session = connect(baseUrl)
      const sessionManager = new Http2SessionManager(baseUrl)
      try {
        const reply = await post(session, hessian, bytes('wrapperFrame'), describe)
        checkGrpc(reply, hessian)
        assert.deepEqual(reply.body, bytes('wrapperReplyFrame'))
        const client = createClient(javaMethods, createJavaTransport({ baseUrl, sessionManager, contentType: hessian,
          group: wire.group, version: wire.version }))
        assert.equal(await client.describe('Ada', 3, call), 'Ada:3')
        assert.equal(await client.identifyLong(9007199254740993n, call), 'long:9007199254740993')
        assert.equal(await client.identifyText('x', call), 'string:x')
        assert.equal(await client.describe('Ada', 3, { ...call, contentType: 'application/triple+wrapper' }), 'Ada:3')
        await assert.rejects(client.describe('x', 1, { ...call, headers: { 'content-type': 'application/triple+wrapper' } }),
          { code: Code.InvalidArgument })
        for (const type of [hessian + '; serialization=hessian2', 'application/hessian2']) {
          const rejected = await post(session, type, bytes('wrapperFrame'), describe)
          assert.ok(rejected.status >= 400 || rejected.grpcStatus && rejected.grpcStatus !== '0')
        }
        await assertJavaConsumer('java-peer', javaPort, hessian, '2')
      } finally { session.destroy(); sessionManager.abort() }
    })

    test('Content-Type P2: Node and Fetch call Java with a local codec over bare HTTP', async () => {
      const { javaPort, TripleInterop, Payload } = fixture()
      const baseUrl = `http://127.0.0.1:${javaPort}`
      const sessionManager = new Http2SessionManager(baseUrl)
      const session = connect(baseUrl)
      const contentType = codec.contentType
      const opts = { baseUrl, contentType, codecs: [codec] }
      try {
        const input = new Payload({ text: 'codec', count: 9007199254740993n })
        const encoded = codec.serialize(input)
        const reply = await post(session, contentType, encoded)
        assert.equal(reply.status, 200, reply.body.toString())
        assert.equal(reply.type, contentType)
        assert.deepEqual(reply.body, codec.serialize(new Payload({ text: 'java:codec', count: input.count })))
        for (const transport of [createHttpTransport({ ...opts, httpVersion: '2', sessionManager }),
          createHttpTransport({ ...opts, httpVersion: '1.1' }), createWebTransport(opts)]) {
          const client = createClient(TripleInterop, transport, options)
          const actual = await client.unary(input, call)
          assert.equal(actual.text, 'java:codec')
          assert.equal(actual.count, input.count)
          assert.equal((await client.unary(input, { ...call, contentType: 'application/json' })).text, 'java:codec')
          await assert.rejects(client.unary(input, { ...call, contentType: 'application/vnd.triple.missing' }),
            { code: Code.InvalidArgument })
          await assert.rejects(client.unary(input, { ...call, headers: { accept: 'application/json' } }),
            { code: Code.InvalidArgument })
        }
        const direct = createClient(TripleInterop, createTripleTransport({ baseUrl, sessionManager }), options)
        const count = async () => (await direct.unary({ text: 'wire-calls' }, call)).count
        const before = await count()
        for (const type of [contentType + '; charset=utf8', 'application/vnd.triple.missing']) {
          assert.equal((await post(session, type, encoded)).status, 415)
        }
        assert.equal((await post(session, contentType, encoded, path, { accept: 'application/json' })).status, 406)
        // A lenient decoder accepts both malformed encodings of the valid message {text: "AB"}.
        for (const invalid of ['!!!', 'CgJBQg', 'CgJBQh==']) {
          assert.ok((await post(session, contentType, Buffer.from(invalid))).status >= 400)
        }
        assert.equal(await count(), before)
      } finally { session.destroy(); sessionManager.abort() }
    })

    for (const version of ['2', '1.1']) {
      test(`Content-Type P2: Java calls Node with an explicit HTTP/${version} codec`, async () => {
        const { TripleInterop, listen, close, assertJavaConsumer } = fixture()
        const seen = []
        const handler = dubboNodeAdapter({
          codecs: [codec],
          routes(router) {
            router.service(TripleInterop, {
              unary(request, ctx) {
                seen.push(ctx.requestHeader.get('content-type'))
                return { text: 'js:' + request.text, count: request.count }
              }
            }, { ...options, contentTypes: ['application/grpc+proto', codec.contentType] })
          }
        })
        const server = version === '2' ? createServer(handler) : createHttpServer(handler)
        try {
          await assertJavaConsumer('codec-client', await listen(server, '::1'), codec.contentType, version)
          assert.deepEqual(seen, [codec.contentType, codec.contentType])
        } finally { await close(server) }
      })
    }
  }

  const compareMedia = process.env.DUBBO_TEST_TRIPLE_PROFILE === 'media'
  if (compareMedia || process.env.DUBBO_TEST_TRIPLE_PROFILE === '1') {
    test('Triple profile of ' + (compareMedia ? 'HTTP/2 media types' : 'the default unary path') +
      ' against the selected Java runtime', { timeout: compareMedia ? 600000 : 180000 }, async t => {
      const { javaPort, TripleInterop, javaMethods } = fixture()
      const baseUrl = `http://127.0.0.1:${javaPort}`
      const clients = []
      function add(label, core, node) {
        const sessionManager = new node.Http2SessionManager(baseUrl)
        const transport = node.createTripleTransport({ baseUrl, sessionManager })
        clients.push({ label, sessionManager, client: core.createClient(TripleInterop, transport, options) })
      }
      const concurrency = 32
      function addMedia() {
        assert.equal(process.env.DUBBO_TEST_TRIPLE_CODECS, '1', 'media profile needs a TripleCodec provider')
        const sessionManager = new Http2SessionManager(baseUrl)
        for (const contentType of [undefined, 'application/grpc+json', 'application/proto', 'application/json', codec.contentType]) {
          const settings = { baseUrl, sessionManager, contentType, httpVersion: '2' }
          const transport = !contentType || contentType.startsWith('application/grpc')
            ? createTripleTransport(settings)
            : createHttpTransport({ ...settings, codecs: [codec] })
          clients.push({
            label: 'idl/' + (contentType ?? 'default'), sessionManager,
            client: createClient(TripleInterop, transport, options)
          })
        }
        for (const contentType of [undefined, 'application/triple+wrapper', hessian, 'application/grpc+json']) {
          const client = createClient(javaMethods, createJavaTransport({
            baseUrl, sessionManager, group: wire.group, version: wire.version,
            contentType
          }))
          clients.push({ label: 'interface/' + (contentType ?? 'legacy'), sessionManager, client })
        }
      }
      const run = async (client, batches) => {
        const samples = []
        await Promise.all(Array.from({ length: concurrency }, async (_, worker) => {
          for (let index = 0; index < batches; index++) {
            const text = `${worker}-${index}`
            const start = performance.now()
            if (client.describe) {
              const reply = await client.describe(text, 3, call)
              samples.push(performance.now() - start)
              assert.equal(reply, text + ':3')
            } else {
              const reply = await client.unary({ text }, call)
              samples.push(performance.now() - start)
              assert.equal(reply.text, 'java:' + text)
            }
          }
        }))
        return samples
      }
      const lag = monitorEventLoopDelay({ resolution: 10 })
      try {
        const baseline = !compareMedia && process.env.DUBBO_TEST_TRIPLE_BASELINE
        if (baseline) {
          const load = pkg => import(pathToFileURL(join(baseline, 'node_modules', '@apachedubbo', pkg, 'dist/esm/index.js')))
          const core = await load('dubbo')
          const node = await load('dubbo-node')
          assert.notEqual(node.createTripleTransport, createTripleTransport, 'Expected a separately installed baseline')
          const factory = { createClient: core.createClient ?? core.createPromiseClient }
          add('baseline', factory, node)
          if (process.env.DUBBO_TEST_PROFILE_CONTROL === '1') add('control', factory, node)
        }
        if (compareMedia) addMedia()
        else if (clients.length < 2) add('current', { createClient }, { createTripleTransport, Http2SessionManager })
        const paired = baseline || compareMedia
        for (const { client } of clients) await run(client, paired ? 256 : 64)
        // Alternate the order within each pair and rotate the starting media between pairs.
        for (let round = 0; round < (paired ? 6 : 1); round++) {
          const startAt = compareMedia ? Math.floor(round / 2) * 3 : 0
          const order = clients.slice(startAt).concat(clients.slice(0, startAt))
          for (const { label, client } of round % 2 ? order.reverse() : order) {
            await new Promise(resolve => setImmediate(resolve))
            globalThis.gc?.()
            const heap = process.memoryUsage().heapUsed
            lag.reset()
            lag.enable()
            const cpu = process.cpuUsage()
            const start = performance.now()
            const samples = await run(client, 256)
            const elapsed = performance.now() - start
            const used = process.cpuUsage(cpu)
            lag.disable()
            globalThis.gc?.()
            const heapDeltaBytes = globalThis.gc ? process.memoryUsage().heapUsed - heap : undefined
            samples.sort((a, b) => a - b)
            t.diagnostic(JSON.stringify({
              label, round, concurrency, requests: samples.length, rssBytes: process.memoryUsage().rss,
              requestsPerSecond: Math.round(samples.length * 1000 / elapsed),
              p50Ms: samples[Math.floor(0.50 * samples.length)],
              p99Ms: samples[Math.floor(0.99 * samples.length)],
              eventLoopP99Ms: lag.percentile(99) / 1e6,
              cpuMicrosPerRequest: (used.system + used.user) / samples.length,
              heapDeltaBytes
            }))
          }
        }
      } finally {
        lag.disable()
        for (const manager of new Set(clients.map(c => c.sessionManager))) manager.abort()
      }
    })
  }

  test('Content-Type: Node and Web select bare HTTP formats without gRPC frames', async () => {
    const { TripleInterop, httpPort } = fixture()
    const baseUrl = `http://127.0.0.1:${httpPort}`
    for (const contentType of ['application/proto', 'application/json']) {
      for (const transport of [
        createHttpTransport({ baseUrl, contentType, httpVersion: '1.1' }),
        createWebTransport({ baseUrl, contentType })
      ]) {
        const client = createClient(TripleInterop, transport, options)
        const response = await client.unary({ text: 'OK', count: 7n }, call)
        assert.equal(response.text, 'js:OK')
        assert.equal(response.count, 7n)
        const other = contentType === 'application/json' ? 'application/proto' : 'application/json'
        assert.equal((await client.unary({ text: 'one' }, { ...call, contentType: other })).text, 'js:one')
        await assert.rejects(client.unary({}, { ...call, contentType: 'application/grpc' }), { code: Code.InvalidArgument })
        await assert.rejects(async () => {
          for await (const ignored of client.serverStream({ text: 'no' }, call)) {
            assert.fail(ignored.text)
          }
        }, { code: Code.InvalidArgument })
      }
    }
  })

  test('Content-Type: Fetch and gRPC-Web keep per-call choices local to one invocation', async () => {
    const { TripleInterop, httpPort } = fixture()
    const baseUrl = `http://127.0.0.1:${httpPort}`
    const seen = []
    const transport = createGrpcWebTransport({
      baseUrl, fetch(input, init) {
        seen.push(new Headers(init.headers).get('content-type'))
        return fetch(input, init)
      }
    })
    const client = createClient(TripleInterop, transport, options)
    for (const contentType of [undefined, 'application/grpc-web+json', undefined]) {
      const reply = await client.unary({ text: '浏览器', count: 9007199254740993n }, { ...call, contentType })
      assert.equal(reply.text, 'js:浏览器')
      assert.equal(reply.count, 9007199254740993n)
    }
    await assert.rejects(client.unary({}, { ...call, contentType: 'application/grpc+proto' }), { code: Code.InvalidArgument })
    assert.deepEqual(seen, ['application/grpc-web+proto', 'application/grpc-web+json', 'application/grpc-web+proto'])
  })

  test('Content-Type: conflicting options and interceptors cannot change the wire format', async () => {
    const { TripleInterop, listen, close } = fixture()
    let sent = 0
    const server = createServer((req, res) => {
      sent++
      req.resume()
      res.writeHead(200, { 'content-type': 'application/grpc+proto' })
      res.end(bytes('protoFrame'))
    })
    const baseUrl = `http://127.0.0.1:${await listen(server)}`
    const sessionManager = new Http2SessionManager(baseUrl)
    try {
      const config = { baseUrl, sessionManager, contentType: 'application/grpc+json' }
      assert.throws(() => createGrpcTransport({
        ...config, httpVersion: '2', useBinaryFormat: true
      }), { code: Code.InvalidArgument })
      assert.throws(() => createTripleTransport({
        ...config, contentType: 'application/json'
      }), { code: Code.InvalidArgument })
      const intercepted = createClient(TripleInterop, createTripleTransport({
        ...config,
        interceptors: [next => req => {
          req.header.set('content-type', wire.contentType)
          return next(req)
        }]
      }), options)
      await assert.rejects(intercepted.unary({}, call), { code: Code.InvalidArgument })
      assert.equal(sent, 0)
      const client = createClient(TripleInterop, createTripleTransport(config), options)
      await assert.rejects(client.unary({}, {
        ...call, headers: { 'Content-Type': 'application/json' }
      }), { code: Code.InvalidArgument })
      assert.equal(sent, 0)
      await assert.rejects(client.unary({}, call), { code: Code.DataLoss })
      assert.equal(sent, 1)
    } finally {
      sessionManager.abort()
      await close(server)
    }
  })

  if (process.env.DUBBO_TEST_TRIPLE_HTTP === '1') {
    test('Content-Type: bare Java POST validates Accept and frame boundaries before invocation', async () => {
      const { javaPort, Payload } = fixture()
      const session = connect(`http://127.0.0.1:${javaPort}`)
      const proto = 'application/proto'
      const calls = async () => {
        const counter = new Payload({ text: 'wire-calls' }).toBinary()
        const result = await post(session, proto, counter)
        assert.equal(result.status, 200)
        assert.equal(result.type, proto)
        return Payload.fromBinary(result.body).count
      }
      try {
        const before = await calls()
        for (const accept of ['text/plain', 'application/proto;q=0', '*/*, application/proto;q=0']) {
          const result = await post(session, proto, bytes('proto'), path, { accept })
          assert.equal(result.status, 406, accept)
        }
        for (const [type, body] of [[proto, bytes('protoFrame')], [proto + '; charset=utf8', bytes('proto')],
          ['application/json; charset=latin1', wire.protoJson], ['application/json', bytes('jsonFrame')]]) {
          const result = await post(session, type, body)
          assert.ok(result.status >= 400, type + ': ' + result.status)
        }
        assert.equal(await calls(), before)
        const result = await post(session, proto, bytes('proto'), path, { accept: proto })
        assert.equal(Payload.fromBinary(result.body).text, 'java:OK')
        assert.equal(await calls(), before + 1n)
      } finally {
        session.destroy()
      }
    })
  }

  if (process.env.DUBBO_TEST_GRPC_JSON === '1') {
    test('Content-Type: strict Java rejects mislabeled messages before invoking the provider', async () => {
      const { javaPort, Payload } = fixture()
      const session = connect(`http://127.0.0.1:${javaPort}`)
      async function calls() {
        const payload = new Payload({ text: 'wire-calls' }).toBinary()
        const result = await post(session, wire.contentType, frame(payload))
        return Payload.fromBinary(checkGrpc(result, 'application/grpc')).count
      }
      try {
        const before = await calls()
        for (const [type, body] of [
          ['application/grpc+json', 'protoFrame'],
          [wire.contentType, 'jsonFrame'],
          ['application/grpc+json; charset=gbk', 'jsonFrame'],
          ['application/grpc+json; charset=utf8; charset=utf8', 'jsonFrame']
        ]) {
          const reply = await post(session, type, bytes(body))
          assert.ok(reply.status >= 400 || (reply.grpcStatus && reply.grpcStatus !== '0'), type)
        }
        for (const raw of [Buffer.alloc(0), Buffer.from([2, 0, 0, 0, 0]), Buffer.from([1, 0, 0, 0, 0]),
          bytes('protoFrame').subarray(0, 7), Buffer.concat([bytes('protoFrame'), bytes('protoFrame')])]) {
          const invalid = await post(session, wire.contentType, raw)
          assert.ok(invalid.status >= 400 || (invalid.grpcStatus && invalid.grpcStatus !== '0'), raw.toString('hex'))
        }
        assert.equal(await calls(), before)
        const reply = await post(session, 'application/grpc+json; charset="UTF-8"', bytes('jsonFrame'))
        assert.equal(JSON.parse(checkGrpc(reply, 'application/grpc+json')).text, 'java:OK')
        assert.equal(await calls(), before + 1n)
      } finally {
        session.destroy()
      }
    })
  }

  if (process.env.DUBBO_TEST_TRIPLE_MEDIA === '1') {
    if (process.env.DUBBO_TEST_TRIPLE_HTTP === '1' && process.env.DUBBO_TEST_GRPC_JSON === '1') {
      test('Content-Type: the unary cache isolates formats within one per-method limit', async () => {
        const { javaPort, TripleInterop } = fixture()
        const baseUrl = `http://127.0.0.1:${javaPort}`
        const app = createDubbo({ name: 'cache-formats' })
        const sessionManager = new Http2SessionManager(baseUrl)
        const direct = createClient(TripleInterop, createTripleTransport({ baseUrl, sessionManager }), options)
        const calls = async () => (await direct.unary({ text: 'wire-calls' }, call)).count
        try {
          await app.start()
          const client = app.reference(TripleInterop, {
            target:{url:baseUrl}, group: wire.group, version: wire.version, timeoutMs: 5000, idempotent: true,
            methods:{unary:{cache: { ttlMs: 30000, maxEntries: 2, partition: () => 'one' }}}
          })
          const before = await calls()
          const request = { text: 'cached' }
          const run = async (contentType, expected) => {
            const reply = await client.unary(request, { contentType })
            assert.equal(reply.text, 'java:cached')
            assert.equal(await calls(), before + expected)
          }
          await run('application/grpc+proto', 1n)
          await run('application/grpc+json', 2n)
          await run('application/grpc+proto', 2n)
          await run('application/json', 3n)
          // The bare entry evicted gRPC JSON, the least recently used entry.
          await run('application/grpc+json', 4n)
          await run('application/proto', 5n)
          await run('application/proto', 5n)
        } finally {
          sessionManager.abort()
          await app.close()
        }
      })

      test('Content-Type: response loss after execution never replays a non-idempotent call in either direction',
        { timeout: 120000 }, async () => {
        const { javaPort, TripleInterop, assertJavaConsumer, listen, close } = fixture()
        const formats = ['application/grpc+proto', 'application/grpc+json', 'application/proto', 'application/json']
        const hits = []
        const provider = createServer(dubboNodeAdapter({
          routes(router) {
            router.service(TripleInterop, {
              unary(request) {
                hits.push(request.text)
                return request
              }
            }, options)
          }
        }))
        const port = await listen(provider)
        const app = createDubbo({ name: 'lost-reply' })
        const baseUrl = `http://127.0.0.1:${javaPort}`
        const sessionManager = new Http2SessionManager(baseUrl)
        const direct = createClient(TripleInterop, createTripleTransport({ baseUrl, sessionManager }), options)
        const calls = async () => (await direct.unary({ text: 'wire-calls' }, call)).count
        try {
          await app.start()
          for (const type of formats) {
            await dropResponse(javaPort, type, listen, close, async relay => {
              const client = app.reference(TripleInterop, {
                target:{url:`http://[::1]:${relay}`}, group: wire.group, version: wire.version,
                timeoutMs: 5000, cluster:{strategy:"failover",retries:3}, idempotent: false
              })
              const before = await calls()
              await assert.rejects(client.unary({ text: 'lost-reply' }, { contentType: type }), { code: Code.Unavailable })
              assert.equal(await calls(), before + 1n)
            })
            hits.length = 0
            await dropResponse(port, type, listen, close, async relay => {
              await assertJavaConsumer('lost-reply', relay, type)
              assert.deepEqual(hits, ['lost-reply'])
            })
          }
        } finally {
          sessionManager.abort()
          await app.close()
          await close(provider)
        }
      })
    }
    test('Content-Type: Java interface JSON uses signatures and rejects ambiguous overloads', async () => {
      const { javaPort, javaMethods, assertJavaConsumer } = fixture()
      const baseUrl = `http://127.0.0.1:${javaPort}`
      const sessionManager = new Http2SessionManager(baseUrl)
      const contentType = 'application/grpc+json'
      const options = { baseUrl, group: wire.group, version: wire.version }
      const session = connect(baseUrl)
      try {
        const client = createClient(javaMethods, createJavaTransport({ ...options, contentType, sessionManager }))
        const headers = []
        assert.equal(await client.describe('Ada', 3, { ...call, onHeader: h => headers.push(h.get('content-type')) }), 'Ada:3')
        assert.deepEqual(headers, [contentType])
        assert.equal(await client.echoLong(9007199254740993n, call), 9007199254740993n)
        assert.deepEqual(await client.echoList(['a', 'b'], call), ['a', 'b'])
        assert.deepEqual(await client.echoInts([1, 3], call), [1, 3])
        const user = { id: 9007199254740993n, name: 'Alice' }
        assert.deepEqual(await client.echoUser(user, call), user)
        assert.equal(await client.echoUser(null, call), null)
        assert.equal(await client.ping(call), undefined)
        await assert.rejects(client.identifyLong(3n, call), { code: Code.InvalidArgument })
        const invalid = await post(session, contentType, frame(Buffer.from('"x"')), describe.replace(/describe$/, 'identify'))
        assert.ok(invalid.status >= 400 || (invalid.grpcStatus && invalid.grpcStatus !== '0'))
        const http = createClient(javaMethods, createJavaTransport({ ...options, contentType: 'application/json' }))
        assert.equal(await http.describe('Bob', 2, call), 'Bob:2')
        await assertJavaConsumer('java-peer', javaPort, 'java-json', '2')
      } finally {
        session.destroy()
        sessionManager.abort()
      }
    })

    if (process.env.DUBBO_TEST_TRIPLE_CODECS !== '1') {
      test('Content-Type P1-only: disabling P2 keeps Wrapper and rejects new media', async () => {
        const { javaPort } = fixture()
        const session = connect(`http://127.0.0.1:${javaPort}`)
        try {
          assert.equal((await post(session, hessian, bytes('wrapperFrame'), describe)).status, 415)
          assert.equal((await post(session, codec.contentType, Buffer.from('CgFB'))).status, 415)
          const wrapper = 'application/triple+wrapper'
          const reply = await post(session, wrapper, bytes('wrapperFrame'), describe)
          checkGrpc(reply, wrapper)
          assert.deepEqual(reply.body, bytes('wrapperReplyFrame'))
        } finally { session.destroy() }
      })
    }
    test('Content-Type: explicit Java Wrapper keeps legacy bytes and checks the contract', async () => {
      const { javaPort, javaMethods, assertJavaConsumer } = fixture()
      const baseUrl = `http://127.0.0.1:${javaPort}`
      const session = connect(baseUrl)
      const sessionManager = new Http2SessionManager(baseUrl)
      const contentType = wire.wrapperContentType
      try {
        const client = createClient(javaMethods, createJavaTransport({ baseUrl, sessionManager, contentType,
          group: wire.group, version: wire.version }))
        assert.equal(await client.describe('Ada', 3, call), 'Ada:3')
        assert.equal(await client.identifyText('x', call), 'string:x')
        assert.equal(await client.identifyLong(9007199254740993n, call), 'long:9007199254740993')
        assert.equal(await client.echoLong(9007199254740993n, call), 9007199254740993n)
        await client.ping(call)
        for (const suffix of ['', '; serialization=hessian2', '; serialization="hessian4"']) {
          const reply = await post(session, contentType + suffix, bytes('wrapperFrame'), describe)
          checkGrpc(reply, contentType)
          assert.deepEqual(reply.body, bytes('wrapperReplyFrame'))
        }
        const alias = data => Buffer.from(data.toString('latin1').replace('hessian4', 'hessian2'), 'latin1')
        const json = 'application/grpc+json'
        await Promise.all(Array.from({ length: 32 }, async (_, i) => {
          const type = [wire.contentType, contentType, json, contentType + '; serialization=hessian4'][i % 4]
          const body = i % 4 === 2 ? frame(Buffer.from('["Ada",3]')) :
            i % 4 === 3 ? alias(bytes('wrapperFrame')) : bytes('wrapperFrame')
          const reply = await post(session, type, body, describe)
          assert.equal(reply.grpcStatus, '0')
          if (i % 4 === 2) assert.equal(JSON.parse(checkGrpc(reply, json)), 'Ada:3')
          else assert.deepEqual(reply.body, i % 4 === 3 ? alias(bytes('wrapperReplyFrame')) : bytes('wrapperReplyFrame'))
        }))
        for (const [type, frame, route] of [
          [contentType + '; serialization=other', bytes('wrapperFrame'), describe],
          [contentType + '; serialization=hessian2; serialization=hessian2', bytes('wrapperFrame'), describe],
          [contentType, Buffer.from(bytes('wrapperFrame').toString('latin1').replace('hessian4', 'invalid4'), 'latin1'), describe],
          [contentType, Buffer.from(bytes('wrapperFrame').toString('latin1').replace('int', 'bad'), 'latin1'), describe],
          [contentType, bytes('wrapperFrame'), path]
        ]) {
          const reply = await post(session, type, frame, route)
          assert.ok(reply.status >= 400 || (reply.grpcStatus && reply.grpcStatus !== '0'),
            `${route} ${type} ${frame.toString('hex')} -> ${reply.status} ${reply.grpcStatus}`)
        }
        assert.equal(await client.describe('after', 2, call), 'after:2')
        await assertJavaConsumer('java-peer', javaPort, contentType, '2')
      } finally {
        session.destroy()
        sessionManager.abort()
      }
    })
  }

  test('Content-Type: Java HTTP client sends bare ProtoJSON and Protobuf to Node', async () => {
    const { assertJavaConsumer, httpPort } = fixture()
    await assertJavaConsumer('http-content-types', httpPort)
  })

  test('Content-Type: Node selects the codec per HTTP/2 stream on a single connection', async () => {
    const { handler, Payload, listen, close } = fixture()
    const server = createServer(handler)
    const session = connect(`http://127.0.0.1:${await listen(server)}`)
    try {
      const expected = new Payload({ text: 'js:OK', count: 7n })
      const [httpJson, httpProto, grpcJson, grpcProto, wrong, wrapper] =
        await Promise.all([
          post(session, 'application/json; charset=utf-8', wire.protoJson),
          post(session, 'application/proto', bytes('proto')),
          post(session, 'application/grpc+json', bytes('jsonFrame')),
          post(session, wire.contentType, bytes('protoFrame')),
          post(session, 'application/grpc+json', bytes('protoFrame')),
          post(session, 'application/triple+wrapper', bytes('wrapperFrame'))
        ])
      assert.equal(httpJson.status, 200)
      assert.equal(httpJson.type, 'application/json')
      assert.deepEqual(JSON.parse(httpJson.body), expected.toJson())
      assert.equal(httpProto.status, 200)
      assert.equal(httpProto.type, 'application/proto')
      assert.deepEqual(httpProto.body, Buffer.from(expected.toBinary()))
      assert.deepEqual(
        JSON.parse(checkGrpc(grpcJson, 'application/grpc+json')),
        expected.toJson()
      )
      assert.deepEqual(checkGrpc(grpcProto, wire.contentType), httpProto.body)
      assert.equal(wrong.grpcStatus, '3')
      assert.equal(wrapper.status, 415)
    } finally {
      session.destroy()
      await close(server)
    }
  })

  test('Content-Type: Node Java interface client emits the legacy Hessian2 Wrapper frame', async () => {
    const { javaMethods, listen, close } = fixture()
    const server = createServer()
    const seen = []
    server.on('stream', (stream, headers) => {
      const chunks = []
      stream.on('data', (chunk) => chunks.push(chunk))
      stream.on('end', () => {
        seen.push({ headers, body: Buffer.concat(chunks) })
        stream.respond(
          { ':status': 200, 'content-type': 'application/grpc' },
          { waitForTrailers: true }
        )
        stream.on('wantTrailers', () =>
          stream.sendTrailers({ 'grpc-status': '0' })
        )
        stream.end(bytes('wrapperReplyFrame'))
      })
    })
    const baseUrl = `http://127.0.0.1:${await listen(server)}`
    const sessionManager = new Http2SessionManager(baseUrl)
    try {
      const client = createClient(javaMethods, createJavaTransport({
        baseUrl,
        sessionManager,
        group: wire.group,
        version: wire.version,

      }))
      // User headers cannot silently change what the transport serializes.
      assert.equal(
        await client.describe('Ada', 3, {
          timeoutMs: 5000,
          headers: { 'content-type': 'application/json' }
        }),
        'Ada:3'
      )
      assert.equal(seen.length, 1)
      assert.equal(seen[0].headers[':path'], describe)
      assert.equal(seen[0].headers['content-type'], wire.contentType)
      assert.deepEqual(seen[0].body, bytes('wrapperFrame'))
    } finally {
      sessionManager.abort()
      await close(server)
    }
  })

  test('Content-Type: Node calls Java IDL and Java interface using identical gRPC headers', async () => {
    const { javaPort, Payload } = fixture()
    const session = connect(`http://127.0.0.1:${javaPort}`)
    try {
      const [plain, wrapped, json] = await Promise.all([
        post(session, wire.contentType, bytes('protoFrame')),
        post(session, wire.contentType, bytes('wrapperFrame'), describe),
        post(session, 'application/json', wire.legacyJson, describe)
      ])
      assert.equal(
        Payload.fromBinary(checkGrpc(plain, 'application/grpc')).text,
        'java:OK'
      )
      checkGrpc(wrapped, 'application/grpc')
      assert.deepEqual(wrapped.body, bytes('wrapperReplyFrame'))
      assert.equal(json.status, 200)
      assert.equal(json.type, 'application/json')
      assert.equal(JSON.parse(json.body), 'Ada:3')
    } finally {
      session.destroy()
    }
  })

  test(
    'Content-Type: Java mappings and mislabeled gRPC JSON stay versioned',
    {
      skip:
        (process.env.DUBBO_TEST_GRPC_JSON === '1' || process.env.DUBBO_TEST_TRIPLE_HTTP === '1' || process.env.DUBBO_TEST_TRIPLE_MEDIA === '1') &&
        'legacy-only provider behavior'
    },
    async () => {
      const { javaPort, Payload, version } = fixture()
      const session = connect(`http://127.0.0.1:${javaPort}`)
      try {
        const json = await post(session, 'application/json', wire.protoJson)
        const proto = await post(session, 'application/proto', bytes('proto'))
        assert.equal(json.status, version === '3.3.0' ? 404 : 200)
        if (json.status === 200)
          assert.deepEqual(JSON.parse(json.body), {
            text: 'java:OK',
            count: '7'
          })
        assert.equal(proto.status, version === '3.3.0' ? 404 : 415)
        const h1Json = await postHttp1(javaPort, 'application/json', wire.protoJson)
        const h1Proto = await postHttp1(javaPort, 'application/proto', bytes('proto'))
        assert.equal(h1Json.status, json.status)
        assert.equal(h1Proto.status, proto.status)
        if (h1Json.status === 200) {
          assert.equal(h1Json.type, 'application/json')
          assert.deepEqual(JSON.parse(h1Json.body), JSON.parse(json.body))
        }
        const unsupported = await post(
          session,
          'application/triple+wrapper',
          bytes('wrapperFrame'),
          describe
        )
        assert.equal(unsupported.status, 415)
        const mislabeled = await post(
          session,
          'application/grpc+json',
          bytes('protoFrame')
        )
        assert.equal(
          Payload.fromBinary(checkGrpc(mislabeled, 'application/grpc')).text,
          'java:OK'
        )
        const invalid = await post(
          session,
          'application/grpc+json',
          bytes('jsonFrame')
        )
        // The 3.3 branch sends gRPC errors in trailers on HTTP 200. The two
        // release fixtures also report HTTP 500 for the same decoding error.
        assert.equal(invalid.grpcStatus, '2')
        assert.equal(invalid.status, ['3.3.0', '3.3.7'].includes(version) ? 500 : 200)
      } finally {
        session.destroy()
      }
    }
  )
}
