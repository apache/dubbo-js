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

import assert from 'node:assert/strict'
import { execFileSync, fork, spawn } from 'node:child_process'
import { randomBytes, X509Certificate } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { Agent, createServer as createHttpServer, request } from 'node:http'
import {
  constants as http2,
  connect as connectH2,
  createServer as createHttp2Server
} from 'node:http2'
import {
  Agent as HttpsAgent,
  request as requestHttps,
  createServer as createHttpsServer
} from 'node:https'
import { connect, createServer } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { after, before, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  checkServerIdentity,
  connect as connectTls,
  createServer as createTlsServer
} from 'node:tls'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { Code, DubboError, createClient } from '@apachedubbo/dubbo'
import { parseTimeout } from '@apachedubbo/dubbo/protocol-grpc'
import {
  createDubbo,
  createTripleTransport,
  dubboNodeAdapter,
} from '@apachedubbo/dubbo-node'
import { RuntimeFixture } from './runtime-fixture.mjs'
import { createRpcMetrics } from '@apachedubbo/dubbo-observable'
import { defineJavaInterface, java as types } from '@apachedubbo/dubbo-node/java'
import { zookeeper } from '@apachedubbo/dubbo-node/zookeeper'
import { nacos } from '@apachedubbo/dubbo-node/nacos'
import { createRegistry } from '../../dubbo-node/dist/esm/microservice/registry.js'
import { Discovery } from '../../dubbo-node/dist/esm/microservice/discovery.js'
import { Connections } from '../../dubbo-node/dist/esm/microservice/connections.js'
import { RouteRules } from '../../dubbo-node/dist/esm/microservice/route-rules.js'
import { compareJavaStrings, javaInteropDigest } from '../../dubbo-node/dist/esm/microservice/java-interop.js'
import {
  createMetadata,
  endpointUrl,
  fetchLocalMetadata,
  metadataRevisionKey,
  metadataService,
  metadataStorageKey,
  metadataUrlKey,
  metadataVersion
} from '../../dubbo-node/dist/esm/microservice/metadata.js'
import {
  buildJavaFixture, fixtureVersion, runtimeVersion, dubboVersion as version
} from './build-fixture.mjs'
import { codec, hessian } from './codec.mjs'
import { createManualMetricReader } from './metric-reader.mjs'
import { sampleRpcLoad } from './load-baseline.mjs'
import { executable } from '../src/helpers/executable.mjs'

const directory = fileURLToPath(new URL('.', import.meta.url))
const runs = new Set()
const count = 9_007_199_254_740_993n
const host =
  Object.values(networkInterfaces())
    .flat()
    .find((entry) => !entry.internal && entry.family === 'IPv4')?.address ??
  '::1'
let service
let wireService
let javaClasspath
let buildDirectory
let zooKeeper
let zookeeperAddress = process.env.DUBBO_ZOOKEEPER_ADDRESS
const customMedia = process.env.DUBBO_TEST_TRIPLE_CODECS === '1'
const nacosAddress = process.env.DUBBO_NACOS_ADDRESS
const nacosApiVersion = nacosAddress
  ? new URL(nacosAddress).searchParams.get('nacosApiVersion') ?? 'v1'
  : undefined
const suffix = `${process.pid}-${Date.now().toString(36)}`
const serviceVersion = '2.1.0'
const legacy = defineJavaInterface(
  'org.apache.dubbo.js.interop.LegacyService',
  {
    describe: types.method({args:[types.string(),types.int()],returns:types.string()})

  }
)

before(
  async () => {
    const fixture = await buildJavaFixture(fixtureVersion, runtimeVersion)
    buildDirectory = fixture.directory
    javaClasspath = fixture.classpath
    service = fixture.TripleInterop
    wireService = fixture.WireInterop
    if (!zookeeperAddress) {
      zooKeeper = java('zookeeper')
      zookeeperAddress =
        'zookeeper://' + (await zooKeeper.waitFor('ZOOKEEPER_READY'))
    }
  },
  { timeout: 210_000 }
)

after(async () => {
  await Promise.all([...runs].map((run) => run.stop()))
  if (buildDirectory) await rm(buildDirectory, { recursive: true, force: true })
})

// Black-box JVM discovery uses only the packaged SDK and its registry factories.
function sdkRegistries(address, split) {
  const { username,password,nacosConfigWriter } = registryConfig(address, 200)
  const naming = address.startsWith('nacos:') ? nacos({
    address, pollIntervalMs:200, apiVersion:nacosApiVersion,
    credentials:username ? {username,password} : undefined,
    configWriter:split ? undefined : nacosConfigWriter,
    roles:{metadata:!split}
  }) : zookeeper({address,pollIntervalMs:200})
  if (!split) return {registry:naming}
  return {
    registries:{fixture:naming,metadata:zookeeper({address:zookeeperAddress,register:false,subscribe:false})},
    metadataReport:{registry:'metadata'}
  }
}

function discoveryRegistryOptions(address, metadataAddress) {
  const naming = registryConfig(address, 200)
  if (!metadataAddress) return { registry: { fixture: naming } }
  delete naming.nacosConfigWriter
  return {
    registry: {
      fixture: { ...naming, useAsMetadataCenter: false },
      metadata: {
        address: metadataAddress,
        register: false,
        subscribe: false
      }
    },
    metadataReport: { registry: 'metadata' }
  }
}

if (process.env.DUBBO_TEST_TRIPLE_MEDIA === '1') {
  test('Triple media keeps admitted streams alive across rolling capability withdrawals',
    { timeout: 60000 }, async () => {
    const group = 'dj-stream-' + suffix
    const names = [0, 1, 2].map(i => group + '-' + i)
    const registry = discoveryRegistryOptions(zookeeperAddress)
    const identity = { group, version: serviceVersion }
    const binary = 'application/grpc+proto'
    const json = 'application/grpc+json'
    const both = [binary, json]
    const gates = [], hits = [], streams = [], pending = []
    const providers = names.map((name, i) => new RuntimeFixture({
      application: { name, metadataType: 'remote' }, ...registry,
      protocol: { tri: { host, port: 0 } }
    }).exportRoute(service, {
      async *serverStream(input, ctx) {
        const gate = new Promise(resolve => { gates[i] = resolve })
        hits.push([i, ctx.requestHeader.get('content-type')])
        yield { text: name, count: input.count }
        await gate
        yield { text: name, count: input.count + 1n }
      },
      unary(input, ctx) {
        hits.push([i, ctx.requestHeader.get('content-type')])
        return { text: name }
      }
    }, { ...identity, contentTypes: both }))
    const reader = new RuntimeFixture({ application: { name: group + '-reader' }, ...registry })
    const lookup = { ...identity, providedBy: names }
    try {
      await Promise.all(providers.map(p => p.start()))
      const client = reader.idl(service, { ...lookup, check: true, retries: 0, timeoutMs: 5000 })
      await reader.start()
      const view = reader.subscribe(service, lookup)
      const endpoint = i => view.current().find(e => e.instance.application === names[i])
      const ready = n => view.current().length === n && reader.status().references[0].endpoints === n
      const update = (i, contentTypes) => providers[i].route(service, identity).reexport({ contentTypes }, 20000)
      await eventually(() => ready(3))
      for (const i of [0, 1]) {
        const stream = client.serverStream({ count }, {
          endpoint: endpoint(i).url, contentType: json, timeoutMs: 30000
        })[Symbol.asyncIterator]()
        streams.push(stream)
        const first = await stream.next()
        assert.equal(first.value.text, names[i])
        assert.equal(first.value.count, count)
        const withdrawal = update(i, [binary])
        pending.push(withdrawal)
        await eventually(() => ready(2 - i) && !endpoint(i))
      }
      const unary = () => client.unary({}, { contentType: json })
      assert.equal((await unary()).text, names[2])
      for (const i of [1, 0]) {
        gates[i]()
        const last = await streams[i].next()
        assert.equal(last.value.text, names[i])
        assert.equal(last.value.count, count + 1n)
        assert.equal((await streams[i].next()).done, true)
        await pending[i]
        await eventually(() => endpoint(i)?.service.params['tri.content-types'] === binary)
      }
      await eventually(() => ready(3))
      assert.equal((await unary()).text, names[2])
      assert.deepEqual(hits, [[0, json], [1, json], [2, json], [2, json]])
      for (const i of [0, 1]) {
        await update(i, both)
        await eventually(() => endpoint(i)?.service.params['tri.content-types'].includes(json))
        assert.equal((await client.unary({}, { endpoint: endpoint(i).url, contentType: json })).text, names[i])
      }
      assert.deepEqual(hits.slice(4), [[0, json], [1, json]])
      view.close()
    } finally {
      for (const release of gates) release?.()
      await Promise.allSettled([...pending, ...streams.map(stream => stream.return())])
      await Promise.all([reader.close(), ...providers.map(p => p.close())])
    }
  })

  test('Triple media failback reselects and re-signs after a capability change',
    { timeout: 50000 }, async () => {
    const group = 'dj-defer-' + suffix
    const names = [group + '-first', group + '-second']
    const identity = { group, version: serviceVersion }
    const registry = discoveryRegistryOptions(zookeeperAddress)
    const binary = ['application/grpc+proto']
    const json = 'application/grpc+json'
    const both = [...binary, json]
    const jobs = [], hits = [], trace = []
    let signed = 0
    const providers = names.map((name, i) => new RuntimeFixture({
      application: { name, metadataType: 'remote' }, ...registry,
      protocol: { tri: { host, port: 0 } }
    }).exportRoute(service, {
      unary(input, ctx) {
        hits.push([i, input.text, ctx.requestHeader.get('content-type'), ctx.requestHeader.get('x-ticket')])
        if (!i || input.text === 'withdraw') throw new DubboError('retry later', Code.Unavailable)
        return input
      }
    }, { ...identity, contentTypes: i ? binary : both }))
    const reader = new RuntimeFixture({
      application: { name: group + '-reader' }, ...registry,
      authenticators: { local: { sign(ctx) { ctx.headers.set('x-ticket', String(++signed)) } } },
      onSelection: e => trace.push(e),
      onEvent(e) { if (e.type === 'failback') jobs.push(e.phase) }
    })
    const lookup = { ...identity, providedBy: names }
    try {
      await Promise.all(providers.map(provider => provider.start()))
      await reader.start()
      const view = reader.subscribe(service, lookup)
      const hasJson = index => view.current().find(e =>
        e.instance.application === names[index])?.service.params['tri.content-types']?.includes(json)
      await eventually(() => hasJson(0) === true && hasJson(1) === false, 12000)
      const client = reader.idl(service, {
        ...lookup, cluster: 'failback', retries: 1, idempotent: true, timeoutMs: 5000, waitForReady: true,
        failbackDelayMs: 3000, failbackResult: () => ({ text: 'queued' }), auth: { authenticator: 'local' }
      })
      const input = { text: 'initial' }
      const options = { contentType: json }
      assert.equal((await client.unary(input, options)).text, 'queued')
      assert.deepEqual(hits, [[0, 'initial', json, '1']])
      input.text = 'changed'
      options.contentType = binary[0]
      const update = (index, contentTypes) => providers[index].route(service, identity).reexport({ contentTypes })
      await Promise.all([update(0, binary), update(1, both)])
      await eventually(() => hasJson(0) === false && hasJson(1) === true)
      await eventually(() => jobs.includes('succeeded'), 9000)
      assert.deepEqual(hits, [[0, 'initial', json, '1'], [1, 'initial', json, '2']])
      assert.deepEqual(jobs.splice(0), ['queued', 'retry', 'succeeded'])

      assert.equal((await client.unary({ text: 'withdraw' }, { contentType: json })).text, 'queued')
      await update(1, binary)
      await eventually(() => hasJson(1) === false)
      await eventually(() => jobs.includes('exhausted'), 9000)
      assert.deepEqual(jobs, ['queued', 'retry', 'exhausted'])
      assert.ok(trace.some(e => e.background && e.reason === 'incompatible-content-type'))
      assert.deepEqual(hits.slice(2), [[1, 'withdraw', json, '3']])
      assert.equal(signed, 3)
      view.close()
    } finally {
      await Promise.all([reader.close(), ...providers.map(p => p.close())])
    }
  })

  const byProvider = ([left], [right]) => left - right
  for (const mixed of [false, true]) {
    test('Triple media mergeable checks every routed group across ' + (mixed ? 'ZooKeeper and Nacos' : 'two ZooKeeper roots'),
      { timeout: 65000, skip: mixed && !nacosAddress }, async () => {
      const prefix = 'dj-merge-' + (mixed ? 'mix-' : 'zk-') + suffix
      const names = [prefix + '-a', prefix + '-b']
      const registry = {
        east: { ...registryConfig(zookeeperAddress, 120), zone: 'a', rootPath: '/east-' + prefix },
        west: { ...mixed ? registryConfig(nacosAddress, 150) :
          { ...registryConfig(zookeeperAddress, 120), rootPath: '/west-' + prefix }, zone: 'b' }
      }
      const hits = [], trace = []
      const json = 'application/grpc+json'
      const both = ['application/grpc+proto', json]
      const identities = names.map(group => ({ group, version: serviceVersion }))
      const providers = names.map((name, i) => new RuntimeFixture({
        application: { name, metadataType: 'remote' }, registry: i ? { west: registry.west } : { east: registry.east },
        protocol: { tri: { host, port: 0 } }
      }).exportRoute(service, { unary(input, ctx) {
        hits.push([i, ctx.requestHeader.get('content-type')])
        return { text: i ? 'west' : 'east' }
      } }, { ...identities[i], contentTypes: both }))
      const reader = new RuntimeFixture({ application: { name: prefix + '-reader' }, registry, onSelection: e => trace.push(e) })
      const identity = { group: names.join(','), version: serviceVersion, providedBy: names }
      const options = { ...identity, cluster: 'mergeable', idempotent: true, retries: 0, timeoutMs: 5000 }
      const combine = { contentType: json, merger: values => ({ text: values.map(v => v.text).sort((a, b) => a.localeCompare(b, 'en')).join('+') }) }
      try {
        await Promise.all(providers.map(p => p.start()))
        await reader.start()
        const view = reader.subscribe(service, identity)
        const client = reader.idl(service, options)
        const zoned = reader.idl(service, {
          ...options, registryStrategy: 'zone-aware', registryZone: 'a', registryZoneForce: true
        })
        const ready = () => view.current().length === 2
        await eventually(ready, 18000)
        assert.equal((await client.unary({}, combine)).text, 'east+west')
        assert.deepEqual(hits.splice(0).sort(byProvider), [[0, json], [1, json]])
        const handle = providers[1].route(service, identities[1])
        await handle.reexport({ contentTypes: [both[0]] })
        await eventually(() => ready() && view.current().some(endpoint =>
          endpoint.service.group === names[1] && endpoint.service.params['tri.content-types'] === both[0]), 16000)
        for (const mergeErrors of ['fail', 'skip']) {
          await assert.rejects(client.unary({}, { ...combine, mergeErrors }), { code: Code.FailedPrecondition })
          assert.equal(trace.at(-1).reason, 'incompatible-content-type')
        }
        assert.deepEqual(hits, [])
        assert.equal((await client.unary({}, { contentType: json })).text, 'east')
        assert.equal((await zoned.unary({}, combine)).text, 'east')
        assert.deepEqual(hits.splice(0), [[0, json], [0, json]])
        await handle.reexport({ contentTypes: both })
        await eventually(() => ready() && view.current().every(endpoint =>
          endpoint.service.params['tri.content-types'].includes(json)), 16000)
        assert.equal((await client.unary({}, combine)).text, 'east+west')
        hits.sort(byProvider)
        assert.deepEqual(hits, [[0, json], [1, json]])
        view.close()
      } finally {
        await Promise.all([reader.close(), ...providers.map(p => p.close())])
      }
    })
  }

  test('zookeeper Java consumer checks replicas inside multi-group directories', { timeout: 95000 }, async () => {
    const prefix = 'dj-groups-' + suffix
    const groups = [prefix + '-a', prefix + '-b']
    const contentType = 'application/grpc+json'
    const binary = 'application/grpc+proto'
    const hits = []
    const providers = [0, 1, 2].map(i => new RuntimeFixture({
      application: { name: prefix + '-node-' + i, metadataType: 'remote' },
      ...discoveryRegistryOptions(zookeeperAddress),
      protocol: { tri: { host, port: 0 } }
    }).exportRoute(service, { unary(input, ctx) {
      hits.push([i, ctx.requestHeader.get('content-type')])
      return { text: 'js:' + input.text, count: input.count }
    } }, { group: groups[i === 2 ? 1 : 0], version: serviceVersion,
      contentTypes: i === 1 ? [binary, contentType] : [binary] }))
    const invoke = async (role, expectFailure) => {
      const peer = spawnJava([role, zookeeperAddress, prefix + '-java', 'local', '0', groups.join(',')],
        undefined, { contentType })
      try {
        if (expectFailure) await assert.rejects(peer.waitFor('DISCOVERY_OK'), /No compatible Triple provider/)
        else {
          assert.equal(await peer.waitFor('DISCOVERY_OK'), version)
          await peer.finished()
        }
      } finally { await peer.stop() }
    }
    try {
      for (const provider of providers) await provider.start()
      await invoke('consumer-merge', true)
      assert.deepEqual(hits, [])
      await invoke('consumer', false)
      assert.deepEqual(hits.splice(0), [[1, contentType], [1, contentType]])
      await providers[2].route(service, { group: groups[1], version: serviceVersion })
        .reexport({ contentTypes: [binary, contentType] })
      await invoke('consumer-merge', false)
      hits.sort(byProvider)
      assert.deepEqual(hits, [[1, contentType], [1, contentType], [2, contentType], [2, contentType]])
    } finally { await Promise.all(providers.map(p => p.close())) }
  })

  test('zookeeper Java consumer honors method capabilities before load balancing', { timeout: 65000 }, async () => {
    const group = `dj-reader-${suffix}`
    const build = (label, allowed) => {
      const app = new RuntimeFixture({
        application: { name: group + '-' + label, metadataType: 'remote' },
        ...discoveryRegistryOptions(zookeeperAddress),
        protocol: { tri: { host, port: 0 } }
      })
      const hits = []
      app.exportRoute(service, {
        unary(request, context) {
          hits.push(context.requestHeader.get('content-type'))
          return { text: label + ':' + request.text, count: request.count }
        }
      }, { group, version: serviceVersion, ...allowed })
      return { app, hits }
    }
    const binary = 'application/grpc'
    const contentType = 'application/grpc+json'
    const legacy = build('old')
    const restricted = build('restricted', {
      contentTypes: [binary, contentType],
      methods: { unary: { contentTypes: [binary] } }
    })
    const capable = build('js', { contentTypes: [binary, contentType] })
    const consume = () => spawnJava(
      ['consumer', zookeeperAddress, group + '-java', 'local', '0', group],
      undefined, { contentType }
    )
    try {
      await legacy.app.start()
      await restricted.app.start()
      const rejected = consume()
      try {
        await assert.rejects(rejected.waitFor('DISCOVERY_OK'), /No compatible Triple provider/)
      } finally {
        await rejected.stop()
      }
      await capable.app.start()
      const active = consume()
      try {
        assert.equal(await active.waitFor('DISCOVERY_OK'), version)
        await active.finished()
      } finally {
        await active.stop()
      }
      assert.deepEqual(legacy.hits, [])
      assert.deepEqual(restricted.hits, [])
      assert.deepEqual(capable.hits, [contentType, contentType])
    } finally {
      await Promise.all([legacy.app.close(), restricted.app.close(), capable.app.close()])
    }
  })

  for (const [kind, registryAddress] of [['zookeeper', () => zookeeperAddress], ['nacos', () => nacosAddress]]) {
    test(`${kind} mixed releases filter per instance across withdrawal and reexport`,
      { timeout: 110_000, skip: kind === 'nacos' && !nacosAddress }, async () => {
      const address = registryAddress()
      const group = `dj-mixed-${kind}-${suffix}`
      const names = ['old', 'new', 'js'].map(role => `${group}-${role}`)
      const registry = discoveryRegistryOptions(address)
      const previous = await buildJavaFixture(fixtureVersion, fixtureVersion, process.env.DUBBO_JAVA_BASELINE_SHA256 || null)
      const legacyProvider = spawnJava(
        ['provider', address, names[0], 'remote', String(await freePort()), group],
        undefined, { classpath: previous.classpath }
      )
      const modern = spawnJava(
        ['provider', address, names[1], 'remote', String(await freePort()), group],
        undefined, { media: true }
      )
      const provider = new RuntimeFixture({
        application: { name: names[2], metadataType: 'remote' },
        ...registry, protocol: { tri: { host, port: 0 } }
      })
      const events = []
      const consumer = new RuntimeFixture({
        application: { name: `${group}-reader` }, ...registry,
        codecs: customMedia ? [codec] : [],
        onSelection: event => events.push(event)
      })
      const identity = { group, version: serviceVersion }
      const formats = ['application/grpc', 'application/grpc+json']
      const lookup = { ...identity, providedBy: names, timeoutMs: 5000 }
      let calls = 0
      provider.exportRoute(service, {
        unary(request) {
          calls++
          return { text: 'js:' + request.text, count: request.count }
        }
      }, { ...identity, contentTypes: formats })
      const request = { text: 'mixed', count }
      const json = { contentType: 'application/grpc+json' }
      try {
        assert.equal(await legacyProvider.waitFor('DISCOVERY_READY'), fixtureVersion)
        assert.equal(await modern.waitFor('DISCOVERY_READY'), version)
        await provider.start()
        await consumer.start()
        const view = consumer.subscribe(service, lookup)
        const client = consumer.idl(service, lookup)
        const endpoint = index => view.current().find(item => item.instance.application === names[index])
        await eventually(() => view.current().length === 3, 18_000)
        const old = endpoint(0).url
        const js = endpoint(2).url
        assert.equal(endpoint(0).service.params['tri.content-types'], undefined)
        const revision = endpoint(2).instance.metadata[metadataRevisionKey]
        const mismatch = { code: Code.FailedPrecondition }
        await assert.rejects(client.unary(request, { ...json, endpoint: old }), mismatch)
        assert.equal(events.at(-1).reason, 'incompatible-content-type')
        assert.equal((await client.unary(request, { endpoint: old })).text, 'java:mixed')
        for (const index of [1, 2]) {
          const reply = await client.unary(request, { ...json, endpoint: endpoint(index).url })
          assert.equal(reply.text, (index === 1 ? 'java:' : 'js:') + 'mixed')
        }
        const sticky = consumer.idl(service, {
          ...lookup, sticky: true,
          loadbalance: ({ candidates }) => candidates.find(c => c.application === names[1])?.url ?? candidates[0].url
        })
        assert.equal((await sticky.unary(request, { endpoint: old })).text, 'java:mixed')
        assert.equal((await sticky.unary(request)).text, 'java:mixed')
        assert.equal(events.at(-1).origin, old)
        assert.equal((await sticky.unary(request, json)).text, 'java:mixed')
        assert.equal(events.at(-1).origin, endpoint(1).url)
        assert.equal((await sticky.unary(request)).text, 'java:mixed')
        assert.equal(events.at(-1).origin, endpoint(1).url)
        if (customMedia) {
          const custom = { contentType: codec.contentType }
          await assert.rejects(sticky.unary(request, { ...custom, endpoint: old }), mismatch)
          await assert.rejects(sticky.unary(request, { ...custom, endpoint: js }), mismatch)
          assert.equal((await sticky.unary(request, custom)).text, 'java:mixed')
        }
        await modern.stop()
        await eventually(() => view.current().length === 2, 18_000)
        if (customMedia) await assert.rejects(sticky.unary(request, { contentType: codec.contentType }), mismatch)
        assert.equal((await client.unary(request, json)).text, 'js:mixed')
        for (const cluster of ['broadcast', 'forking']) {
          const reply = await client.unary(request, { ...json, cluster, idempotent: true })
          assert.equal(reply.text, 'js:mixed')
        }
        const handle = provider.route(service, identity)
        await handle.reexport({ contentTypes: ['application/grpc'] })
        await eventually(() => endpoint(2)?.service.params['tri.content-types'] === 'application/grpc+proto', 16_000)
        assert.notEqual(endpoint(2).instance.metadata[metadataRevisionKey], revision)
        await assert.rejects(client.unary(request, { ...json, retries: 3 }), mismatch)
        await assert.rejects(client.unary(request, {
          ...json, idempotent: true, cluster: 'failback', retries: 1
        }), mismatch)
        assert.equal(calls, 4)
        assert.equal((await client.unary(request, { endpoint: old })).text, 'java:mixed')
        assert.equal((await client.unary(request, { endpoint: js })).text, 'js:mixed')
        await handle.reexport({ contentTypes: formats })
        await eventually(() => endpoint(2)?.instance.metadata[metadataRevisionKey] === revision, 16_000)
        assert.equal((await client.unary(request, json)).text, 'js:mixed')
        assert.equal(calls, 6)
        view.close()
      } finally {
        await Promise.all([consumer.close(), provider.close(), legacyProvider.stop(), modern.stop()])
        await rm(previous.directory, { recursive: true, force: true })
      }
    })
  }
}

for (const registryType of ['zookeeper', 'nacos', 'nacos-zookeeper-metadata']) {
  const splitMetadata = registryType === 'nacos-zookeeper-metadata'
  const getAddress = () =>
    registryType === 'zookeeper' ? zookeeperAddress : nacosAddress
  const skip =
    registryType !== 'zookeeper' &&
    !nacosAddress &&
    'set DUBBO_NACOS_ADDRESS to test a running Nacos server'
  const registryOptions = (address, metadataAddress = zookeeperAddress) =>
    discoveryRegistryOptions(
      address,
      splitMetadata ? metadataAddress : undefined
    )
  const media = process.env.DUBBO_TEST_TRIPLE_MEDIA === '1'
  const launchJava = (...args) =>
    spawnJava(args, splitMetadata ? zookeeperAddress : undefined, { media })
  for (const mode of ['remote', 'local']) {
    test(
      `${registryType} ${mode} metadata Java to JS discovery`,
      {
        skip,
        timeout: 65_000
      },
      async () => {
        const name = `dj-java-${registryType}-${mode}-${suffix}`
        const group = name
        const address = getAddress()
        const errors = []
        const provider = launchJava(
          'provider',
          address,
          name,
          mode,
          String(await freePort()),
          group
        )
        const consumer = createDubbo({
          name: `js-reader-${suffix}`,
          codecs: customMedia ? [codec] : [],
          ...sdkRegistries(address,splitMetadata),
          diagnostics:{onError: (error) => errors.push(error)}
        })
        const lookup = () => ({
          group,
          version: serviceVersion,
          timeoutMs: 7000
        })
        try {
          assert.equal(await provider.waitFor('DISCOVERY_READY'), version)
          const client = consumer.reference(service, {
            ...lookup(),
            startup: { mode: "check" }
          })
          await consumer.start()
          const subscription = consumer.subscribe({name:service.typeName,group,version:serviceVersion})
          const updates = []
          const unsubscribe = subscription.watch((value) => updates.push(value))
          const endpoints = await subscription.ready({timeoutMs:9000})
          assert.equal(endpoints.length, 1)
          assert.equal(endpoints[0].instance.application, name)
          assert.equal(
            endpoints[0].instance.metadata['dubbo.metadata.storage-type'],
            mode
          )
          if (mode === 'local' && registryType === 'zookeeper') {
            const instance = endpoints[0].instance
            const revision = instance.metadata[metadataRevisionKey]
            const v1 = await fetchLocalMetadata(
              {
                ...instance,
                metadata: { ...instance.metadata, 'meta-v': '1.0.0' }
              },
              revision,
              5000
            )
            assert.equal(v1.revision, revision)
            assert.ok(
              Object.values(v1.services).some(
                (entry) => entry.name === service.typeName
              )
            )
          }
          const policy = {
            routing:{endpoint:endpoints[0].url},
            policy:{cluster:{strategy:'failfast'}},
            timeoutMs: 5000
          }
          const response = await client.unary({ text: 'discovered', count }, policy)
          assert.equal(response.text, 'java:discovered')
          assert.equal(response.count, count)
          if (media) {
            const params = endpoints[0].service.params
            const extra = customMedia ? [codec.contentType] : []
            assert.equal(params['tri.content-types.h2'], ['application/grpc+json','application/grpc+proto',
              'application/json','application/proto', ...extra].join(','))
            assert.equal(params['tri.content-types.h1'], ['application/json','application/proto', ...extra].join(','))
            for (const contentType of ['application/grpc+json','application/proto','application/json', ...extra]) {
              const reply = await client.unary({ text: contentType, count }, { ...policy, contentType })
              assert.equal(reply.text, 'java:' + contentType)
              assert.equal(reply.count, count)
            }
            const explicit = consumer.reference(legacy, { ...lookup(), contentType: 'application/triple+wrapper' })
            assert.equal(await explicit.describe('Ada', 3, policy), 'Ada:3')
            if (customMedia) {
              const fixed = consumer.reference(legacy, { ...lookup(), contentType: hessian })
              assert.equal(await fixed.describe('fixed', 2, policy), 'fixed:2')
              assert.equal(await explicit.describe('explicit', 3, { ...policy, contentType: hessian }), 'explicit:3')
              const http = consumer.reference({...service,methods:{unary:service.methods.unary}}, { ...lookup(), transport:{httpVersion:'1.1'}, contentType: codec.contentType })
              assert.equal((await http.unary({ text: 'http', count }, policy)).text, 'java:http')
            }
            const javaJson = consumer.reference(legacy, { ...lookup(), contentType: 'application/grpc+json' })
            assert.equal(await javaJson.describe('Bob', 4, policy), 'Bob:4')
            assert.equal(await explicit.describe('Ted', 5, { ...policy, contentType: 'application/grpc+json' }), 'Ted:5')
          }
          const javaClient = consumer.reference(legacy, {
            ...lookup(),
            contentType: 'application/json'
          })
          assert.equal(await javaClient.describe('Alice', 2, policy), 'Alice:2')
          if (mode === 'remote') {
            const wrapped = consumer.reference(legacy, {
              ...lookup(),

            })
            assert.equal(await wrapped.describe('Bob', 3, policy), 'Bob:3')
          }
          await provider.stop()
          await eventually(
            () =>
              subscription.current().length === 0 &&
              updates.at(-1)?.length === 0,
            20_000
          )
          unsubscribe()
          subscription.close()
        } catch (error) {
          throw new Error(
            `${error?.stack ?? String(error)}\n${provider.log()}\n${errors
              .map((item) => item.stack ?? String(item))
              .join('\n')}`,
            { cause: error }
          )
        } finally {
          await Promise.all([provider.stop(), consumer.close()])
        }
      }
    )

    test(
      `${registryType} ${mode} metadata JS to Java discovery`,
      {
        skip,
        timeout: 65_000
      },
      async () => {
        const name = `dj-js-${registryType}-${mode}-${suffix}`
        const group = name
        const address = getAddress()
        const port = media && await freePort()
        const seen = []
        const provider = createDubbo({
          name, metadata: { type: mode },
          ...sdkRegistries(address,splitMetadata),
          codecs: customMedia ? [codec] : [],
          listeners: { tri: { host, port: 0,
            ...(media && { http1: { port, advertisedPort: port } }) } }
        })
        provider.publish(
          service,
          {
            unary(request, context) {
              seen.push(context.requestHeader.get('content-type')?.split(';')[0])
              return { text: `js:${request.text}`, count: request.count }
            }
          },
          { partial:true, group, version: serviceVersion, ...(media && { accept: [
            'application/grpc','application/grpc+json','application/json','application/proto',
            ...(customMedia ? [codec.contentType] : [])] }) }
        )
        try {
          await provider.start()
          const found = provider.address()
          const response = await fetch(
            `http://${host.includes(':') ? `[${host}]` : host}:${
              found.httpJsonPort
            }/${service.typeName}/Unary`,
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'tri-service-group': group,
                'tri-service-version': serviceVersion
              },
              body: JSON.stringify({ text: 'http1', count: String(count) })
            }
          )
          assert.equal(response.status, 200)
          assert.deepEqual(await response.json(), {
            text: 'js:http1',
            count: String(count)
          })
          const formats = media ? [
            ['application/grpc+json', '2'],
            ['application/proto', '2'],
            ['application/json', '1.1'],
            ...(customMedia ? [[codec.contentType, '2'], [codec.contentType, '1.1']] : [])
          ] : [[]]
          for (const [contentType, httpVersion] of formats) {
            seen.length = 0
            const consumer = spawnJava(
              ['consumer', address, `java-reader-${suffix}`, 'local', '0', group],
              splitMetadata ? zookeeperAddress : undefined,
              { contentType, httpVersion }
            )
            try {
              assert.equal(await consumer.waitFor('DISCOVERY_OK'), version)
              await consumer.finished()
              if (media) assert.deepEqual(seen, [contentType, contentType])
            } finally {
              await consumer.stop()
            }
          }
        } finally {
          await provider.close()
        }
      }
    )
  }

  if (splitMetadata) {
    test(
      'nacos-zookeeper-metadata keeps concurrently published Java and JS services discoverable',
      { skip, timeout: 65_000 },
      async () => {
        const address = getAddress()
        const prefix = `dj-split-concurrent-${suffix}`
        const javaNames = [`${prefix}-java-1`, `${prefix}-java-2`]
        const jsName = `${prefix}-js`
        const javaProviders = []
        const metadataServer = java('zookeeper')
        let jsProvider
        let consumer
        const lookup = (group) => ({ group, version: serviceVersion })
        try {
          const metadataAddress =
            'zookeeper://' + (await metadataServer.waitFor('ZOOKEEPER_READY'))
          const config = registryOptions(address, metadataAddress)
          jsProvider = new RuntimeFixture({
            application: { name: jsName, metadataType: 'remote' },
            ...config,
            protocol: { tri: { host, port: 0 } }
          })
          consumer = new RuntimeFixture({
            application: { name: `${prefix}-reader` },
            ...config
          })
          jsProvider.exportRoute(
            service,
            {
              unary: (request) => ({ ...request, text: `js:${request.text}` })
            },
            lookup(jsName)
          )
          for (const name of javaNames) {
            javaProviders.push(
              spawnJava(
                [
                  'provider',
                  address,
                  name,
                  'remote',
                  String(await freePort()),
                  name
                ],
                metadataAddress
              )
            )
          }
          await Promise.all([
            jsProvider.start(),
            ...javaProviders.map(async (provider) => {
              assert.equal(await provider.waitFor('DISCOVERY_READY'), version)
            })
          ])
          await consumer.start()
          const calls = [jsName, ...javaNames].map(async (name) => {
            const reference = consumer.idl(service, lookup(name))
            const reply = await reference.unary({ text: 'concurrent', count })
            assert.equal(
              reply.text,
              name === jsName ? 'js:concurrent' : 'java:concurrent'
            )
            assert.equal(reply.count, count)
          })
          const interfaceCalls = javaNames.map(async (name) => {
            const reference = consumer.java(legacy, {
              ...lookup(name),
              encoding: 'wrapper'
            })
            assert.equal(await reference.describe(name, 2), `${name}:2`)
          })
          await Promise.all([...calls, ...interfaceCalls])

          const withdrawn = consumer.subscribe(service, lookup(javaNames[0]))
          await withdrawn.ready()
          await javaProviders[0].stop()
          await eventually(() => withdrawn.current().length === 0, 20_000)
          const remaining = consumer.idl(service, lookup(javaNames[1]))
          assert.equal(
            (await remaining.unary({ text: 'remaining' })).text,
            'java:remaining'
          )
        } finally {
          try {
            await Promise.all([
              consumer?.close(),
              jsProvider?.close(),
              ...javaProviders.map((provider) => provider.stop())
            ])
          } finally {
            await metadataServer.stop()
          }
        }
      }
    )
  }
}

test(
  'ZooKeeper configuration layers, concurrent mapping and failover to Java with a one-slot pool',
  {
    timeout: 65_000
  },
  async () => {
    const address = zookeeperAddress
    const appName = `dj-config-${suffix}`
    const providerName = `dj-rolling-${suffix}`
    const group = providerName
    const name = service.typeName
    const options = {
      group,
      version: serviceVersion,
      application: providerName
    }
    const errors = []
    const health = []
    const configFile = `dubbo-${suffix}.properties`
    const config = await createRegistry({ address, pollIntervalMs: 100 })
    const app = new RuntimeFixture({
      application: { name: appName },
      registry: { fixture: { address, pollIntervalMs: 100 } },
      configCenter: { registry: 'fixture', configFile },
      connection: {
        maxConnections: 1,
        connectTimeoutMs: 300,
        recoveryInitialDelayMs: 100,
        recoveryMaxDelayMs: 300
      },
      onError: (error) => errors.push(error),
      onEvent: (event) => {
        if (event.type === 'connection') health.push(event)
      }
    })
    const port = await freePort()
    const blocked = await freePort()
    const fake = new RuntimeFixture({
      application: { name: providerName, metadataType: 'remote' },
      registry: { fixture: { address, pollIntervalMs: 100 } },
      protocol: { tri: { host: '127.0.0.1', port, advertisedPort: blocked } }
    })
    const actual = new RuntimeFixture({
      application: { name: providerName, metadataType: 'remote' },
      protocol: { tri: { host: '127.0.0.1', port: blocked } }
    })
    let restoredCalls = 0
    const implementation = (tag) => ({
      unary: async (request) => {
        if (tag === 'restored') restoredCalls++
        if (request.text === 'error')
          throw new DubboError('business rejects', Code.Unavailable)
        if (request.text === 'slow') await delay(250)
        return { text: `${tag}:${request.text}`, count: request.count }
      }
    })
    fake.exportRoute(service, implementation('unroutable'), {
      group,
      version: serviceVersion,
      weight: 10_000
    })
    actual.exportRoute(service, implementation('restored'), {
      group,
      version: serviceVersion
    })
    let javaAlternative
    let subscription
    try {
      await config.start()
      await java(
        'put-zookeeper-config',
        address,
        'dubbo',
        configFile,
        `dubbo.consumer.timeout=2000\ndubbo.consumer.loadbalance=roundrobin`
      ).finished()
      await java(
        'put-zookeeper-config',
        address,
        appName,
        configFile,
        `dubbo.references.${name}.timeout=70`
      ).finished()
      const mapping = `${name}.${suffix}`
      await Promise.all(
        ['a', 'b', 'c', 'd'].map((app) => config.addApplication(mapping, app))
      )
      let apps = []
      const stopMapping = config.watchApplications(
        mapping,
        (items) => {
          apps = items
        },
        (error) => errors.push(error)
      )
      await eventually(() => apps.join(',') === 'a,b,c,d')
      stopMapping()
      await fake.start()
      await app.start()
      subscription = app.subscribe(service, options)
      await subscription.ready(5000)
      const client = app.idl(service, options)
      await assert.rejects(
        client.unary({ text: 'offline' }),
        (error) => error.code === Code.Unavailable
      )
      assert.ok(
        app
          .connectionStatus()
          .some((status) => status.retryAt && status.consecutiveFailures)
      )
      javaAlternative = java(
        'provider',
        address,
        providerName,
        'remote',
        String(await freePort()),
        group
      )
      assert.equal(await javaAlternative.waitFor('DISCOVERY_READY'), version)
      await eventually(() => subscription.current().length === 2)
      assert.equal(
        new Set(
          subscription
            .current()
            .map((data) => data.instance.metadata['dubbo.metadata.revision'])
        ).size,
        2
      )
      const reply = await client.unary(
        { text: 'next', count },
        { timeoutMs: 2000 }
      )
      assert.equal(reply.text, 'java:next')
      assert.equal(reply.count, count)
      assert.equal(
        app.connectionStatus().filter(({ pooled }) => pooled).length,
        1
      )
      assert.ok(
        app
          .connectionStatus()
          .some(({ url, retryAt }) => url.endsWith(`:${blocked}`) && retryAt)
      )
      await actual.start()
      await eventually(() =>
        app
          .connectionStatus()
          .filter((status) => status.url.endsWith(`:${blocked}`))
          .some(
            (status) =>
              !status.retryAt &&
              (status.state === 'open' || status.state === 'idle')
          )
      )
      assert.deepEqual(
        health
          .filter(({ connection }) => connection.url.endsWith(`:${blocked}`))
          .map(({ action }) => action),
        ['quarantined', 'recovered']
      )
      assert.equal(restoredCalls, 0)
      await javaAlternative.stop()
      await eventually(
        () =>
          subscription.current().length === 1 &&
          subscription.current()[0].url.endsWith(`:${blocked}`)
      )
      await assert.rejects(
        client.unary({ text: 'slow' }),
        (error) => error.code === Code.DeadlineExceeded
      )
      await java(
        'put-zookeeper-config',
        address,
        appName,
        configFile,
        `dubbo.references.${name}.timeout = 900\n`
      ).finished()
      await eventually(async () => {
        try {
          return (await client.unary({ text: 'slow' })).text === 'restored:slow'
        } catch (error) {
          if (error.code === Code.DeadlineExceeded) return false
          throw error
        }
      })
      await assert.rejects(
        client.unary({ text: 'error' }),
        (error) => error.code === Code.Unavailable
      )
      assert.ok(app.connectionStatus().every((status) => !status.retryAt))
      assert.equal((await client.unary({ text: 'ok' })).text, 'restored:ok')
    } finally {
      subscription?.close()
      await Promise.all([
        fake.close(),
        actual.close(),
        javaAlternative?.stop(),
        app.close(),
        config.close()
      ])
    }
  }
)

test(
  'transport failure retries only dispatched idempotent unary calls',
  { timeout: 25_000 },
  async () => {
    const address = zookeeperAddress
    const group = `dj-retry-${suffix}`
    const names = {
      application: group,
      group,
      version: serviceVersion,
      loadbalance: 'roundrobin'
    }
    const ports = [await freePort(), await freePort()].sort((a, b) =>
      String(a).localeCompare(String(b))
    )
    let cuts = 0
    let goodCalls = 0
    let failureMode = 'disconnect'
    const cut = createHttp2Server()
    const receivedTokens = []
    cut.on('session', (session) => session.on('error', () => undefined))
    cut.on('stream', (stream, headers) => {
      receivedTokens.push(headers.token)
      cuts++
      stream.on('error', () => undefined)
      const session = stream.session
      const disconnect = () =>
        session.destroy(new Error('test disconnect after dispatch'))
      if (failureMode === 'refuse') {
        stream.resume()
        stream.close(http2.NGHTTP2_REFUSED_STREAM)
      } else if (failureMode === 'headers') {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc+proto' })
        session.ping(disconnect)
      } else disconnect()
    })
    const fixture = (name, protocol) =>
      new RuntimeFixture({
        application: { name, metadataType: 'remote' },
        registry: { fixture: { address, pollIntervalMs: 100 } },
        protocol: { tri: { host: '127.0.0.1', ...protocol } }
      })
    const bad = fixture(group, { port: 0, advertisedPort: ports[0] })
    const good = fixture(group, { port: ports[1] })
    const app = new RuntimeFixture({
      application: { name: `dj-invoker-${suffix}` },
      registry: { fixture: { address, pollIntervalMs: 100 } },
      connection: {
        maxConcurrentCallsPerConnection: 1,
        recoveryInitialDelayMs: 100,
        recoveryMaxDelayMs: 500
      }
    })
    let pause = Promise.resolve()
    let resume = () => undefined
    bad.exportRoute(service, {}, { ...names, token: 'first-instance' })
    good.exportRoute(
      service,
      {
        unary: async (request) => {
          goodCalls++
          await pause
          return { text: `good:${request.text}`, count: request.count }
        },
        async *serverStream(request) {
          goodCalls++
          yield request
        }
      },
      { ...names, token: 'second-instance' }
    )
    const recovered = () =>
      app
        .connectionStatus()
        .some(
          (status) =>
            status.url.endsWith(`:${ports[0]}`) &&
            !status.retryAt &&
            status.state === 'idle'
        )
    try {
      cut.listen(ports[0], '127.0.0.1')
      await once(cut, 'listening')
      await Promise.all([bad.start(), good.start(), app.start()])
      const subscription = app.subscribe(service, names)
      await eventually(() => subscription.current().length === 2)
      assert.ok(subscription.current()[0].url.endsWith(`:${ports[0]}`))
      const unsafe = app.idl(service, { ...names, retries: 1 })
      await assert.rejects(unsafe.unary({ text: 'once' }, { waitForReady: true }))
      assert.equal(cuts, 1)
      assert.equal(goodCalls, 0)
      await eventually(recovered)
      // Pick a key assigned to the failing address and ensure a retry reuses it.
      const { CallStatistics, LoadBalancer } = await import('../../dubbo-node/dist/esm/microservice/load-balance.js')
      const picker = new LoadBalancer(new CallStatistics())
      const endpoints = subscription.current()
      const key = Array.from({ length: 256 }, (_, i) => String(i)).find(value =>
        picker.select('unary', endpoints, 'consistenthash', 'Unary', value) === endpoints[0])
      assert.notEqual(key, undefined)
      let selections = 0
      const safe = app.idl(service, {
        ...names,
        retries: 1,
        idempotent: true,
        activesScope: 'endpoint',
        actives: 1,
        loadbalance: 'consistenthash',
        missingHashKey: 'reject',
        hashKeySelector: () => { selections++; return key }
      })
      assert.equal((await safe.unary({ text: 'retry' })).text, 'good:retry')
      assert.equal(selections, 1)
      assert.equal(cuts, 2)
      assert.equal(goodCalls, 1)
      await eventually(recovered)
      const stream = app.idl(service, {
        ...names,
        retries: 1,
        idempotent: true
      })
      await assert.rejects(async () => {
        for await (const item of stream.serverStream({ text: 'stream' })) {
          assert.fail(`unexpected message ${item.text}`)
        }
      })
      assert.equal(cuts, 3)
      assert.equal(goodCalls, 1)
      await eventually(recovered)
      failureMode = 'headers'
      const committed = app.idl(service, {
        ...names,
        retries: 1,
        idempotent: true
      })
      await assert.rejects(committed.unary({ text: 'headers-received' }))
      assert.equal(cuts, 4)
      assert.equal(goodCalls, 1)
      await eventually(recovered)
      failureMode = 'refuse'
      const refused = app.idl(service, { ...names, idempotent: false })
      assert.equal(
        (await refused.unary({ text: 'not-processed' })).text,
        'good:not-processed'
      )
      assert.equal(cuts, 5)
      assert.deepEqual(receivedTokens, Array(5).fill('first-instance'))
      assert.equal(goodCalls, 2)
      const direct = app.idl(service, {
        ...names,
        headers: { token: 'second-instance' },
        url: `http://127.0.0.1:${ports[1]}`
      })
      pause = new Promise((resolve) => {
        resume = resolve
      })
      const inProgress = direct.unary({ text: 'active' })
      try {
        await eventually(() => goodCalls === 3)
        await assert.rejects(
          direct.unary({ text: 'limit' }),
          (error) => error.code === Code.Unavailable
        )
      } finally {
        resume()
        assert.equal((await inProgress).text, 'good:active')
      }
      subscription.close()
    } finally {
      await Promise.all([app.close(), good.close(), bad.close()])
      await new Promise((resolve) => cut.close(() => resolve()))
    }
  }
)

test('Java-style retry flags and failover respect a Java attempt already executed', { timeout: 55_000 }, async () => {
  const name = `dj-method-retry-${suffix}`
  const identity = { group: name, version: serviceVersion }
  const registry = { fixture: { address: zookeeperAddress, pollIntervalMs: 100 } }
  const configFile = `${name}.properties`
  const prefix = `dubbo.reference.${service.typeName}.unary`
  const port = await freePort()
  const backend = `http://${host.includes(':') ? `[${host}]` : host}:${port}`
  const provider = java('provider', zookeeperAddress, name, 'remote', String(port), name)
  const upstream = createClient(service, createTripleTransport({ baseUrl: backend }), {
    serviceGroup: identity.group,
    serviceVersion: identity.version
  })
  const attempted = new Map()
  const completed = []
  const forward = async (request) => {
    const response = await upstream.unary(request, { timeoutMs: 3000 })
    completed.push(response.text)
    return response
  }
  const handler = dubboNodeAdapter({
    routes(router) {
      router.service(service, { unary: forward }, {
        serviceGroup: identity.group,
        serviceVersion: identity.version
      })
    }
  })
  const upstreamErrors = []
  const peer = createHttp2Server((request, response) => {
    const scenario = request.headers['x-retry-case']
    const count = (attempted.get(scenario) ?? 0) + 1
    attempted.set(scenario, count)
    request.stream.on('error', () => undefined)
    if (count !== 1) {
      handler(request, response)
      return
    }
    const session = request.stream.session
    const disconnect = () => {
      if (scenario === 'quarantined') session.socket.resetAndDestroy()
      else session.destroy()
    }
    request.resume()
    // Lose the connection after the Java service accepted and answered the call.
    void forward({ text: scenario }).then(disconnect, (error) => {
      upstreamErrors.push(error)
      session.destroy()
    })
  })
  peer.on('session', (session) => session.on('error', () => undefined))
  const app = new RuntimeFixture({
    application: { name: `${name}-consumer` },
    registry,
    configCenter: { registry: 'fixture', group: name, configFile },
    connection: { failureThreshold: 10 }
  })
  const quarantine = new RuntimeFixture({
    application: { name: `${name}-quarantine` },
    connection: { recoveryInitialDelayMs: 5000 }
  })
  const advertised = new RuntimeFixture({
    application: { name: `${name}-advertised` },
    connection: { failureThreshold: 10 }
  })
  const write = (group, content) => java(
    'put-zookeeper-config', zookeeperAddress, group, configFile, content
  ).finished()
  try {
    peer.listen(0, '127.0.0.1')
    await once(peer, 'listening')
    const primary = `http://127.0.0.1:${peer.address().port}`
    const client = (urls = [primary, backend], idempotent = true) => app.idl(service, {
      ...identity, url: urls, idempotent, loadbalance: 'roundrobin', timeoutMs: 6000
    })
    const call = (reference, scenario, options) => reference.unary(
      { text: scenario }, { headers: { 'x-retry-case': scenario }, ...options }
    )
    await Promise.all([
      provider.waitFor('DISCOVERY_READY'),
      write(name, `${prefix}.retry=false\ndubbo.consumer.retries=1`),
      write(`${name}-consumer`, `${prefix}.retry=false\n${prefix}.retries=1`)
    ])
    await app.start()
    await assert.rejects(call(client(), 'disabled'), { code: Code.Unavailable })
    assert.equal(attempted.get('disabled'), 1)
    assert.equal((await call(client(), 'override', { retries: 1 })).text, 'java:override')
    assert.equal(attempted.get('override'), 1)

    const sole = client([primary])
    await assert.rejects(call(sole, 'before-reload'), { code: Code.Unavailable })
    assert.equal(attempted.get('before-reload'), 1)
    await write(`${name}-consumer`, `${prefix}.retry=true`)
    await eventually(() => app.properties.get([prefix], 'retry') === 'true')
    assert.equal((await call(sole, 'same-origin')).text, 'java:same-origin')
    assert.equal(attempted.get('same-origin'), 2)
    await assert.rejects(call(client([primary], false), 'non-idempotent'), { code: Code.Unavailable })
    assert.equal(attempted.get('non-idempotent'), 1)

    // A lost response here follows a real successful Java RPC, so only an
    // explicitly replayable call may reach Java a second time.
    const available = call(client([primary]), 'available-no-replay', {
      cluster: 'available', retries: 1
    })
    await assert.rejects(available, { code: Code.Unavailable })
    assert.equal(attempted.get('available-no-replay'), 1)

    const backedOff = app.idl(service, {
      ...identity, url: primary, idempotent: true, retryBackoffMs: 12_000,
      methods: { unary: { retryBackoffMs: 130 } }
    })
    const startedAt = performance.now()
    assert.equal((await call(backedOff, 'backoff')).text, 'java:backoff')
    assert.ok(performance.now() - startedAt >= 95)
    assert.equal(attempted.get('backoff'), 2)

    const abort = new AbortController()
    const canceled = assert.rejects(call(backedOff, 'backoff-canceled', {
      retryBackoffMs: 12_000, signal: abort.signal
    }), { code: Code.Canceled })
    await eventually(() => completed.includes('java:backoff-canceled'))
    await delay(75)
    assert.equal(attempted.get('backoff-canceled'), 1)
    abort.abort()
    await canceled
    await assert.rejects(call(backedOff, 'backoff-deadline', {
      timeoutMs: 450, retryBackoffMs: 12_000
    }), { code: Code.DeadlineExceeded })
    assert.equal(attempted.get('backoff-deadline'), 1)

    const released = assert.rejects(call(backedOff, 'backoff-released', {
      retryBackoffMs: 12_000
    }), { code: Code.FailedPrecondition })
    await eventually(() => completed.includes('java:backoff-released'))
    await delay(75)
    assert.ok(app.release(backedOff))
    await released
    assert.equal(attempted.get('backoff-released'), 1)

    await advertised.start()
    const providerDefaults = advertised.idl(service, {
      ...identity,
      url: `tri://${new URL(primary).host}/${service.typeName}?retries=0&Unary.retries=1`,
      idempotent: true
    })
    assert.equal((await call(providerDefaults, 'advertised-retry')).text, 'java:advertised-retry')
    assert.equal(attempted.get('advertised-retry'), 2)
    await assert.rejects(call(providerDefaults, 'advertised-override', { retries: 0 }), {
      code: Code.Unavailable
    })
    assert.equal(attempted.get('advertised-override'), 1)
    const closed = assert.rejects(call(providerDefaults, 'backoff-closed', {
      retryBackoffMs: 12_000
    }), { code: Code.FailedPrecondition })
    await eventually(() => completed.includes('java:backoff-closed'))
    await delay(75)
    await advertised.close()
    await closed
    assert.equal(attempted.get('backoff-closed'), 1)

    await quarantine.start()
    const restricted = quarantine.idl(service, {
      ...identity, url: primary, idempotent: true, retries: 1
    })
    await assert.rejects(call(restricted, 'quarantined'), { code: Code.Unavailable })
    assert.equal(attempted.get('quarantined'), 1)
    assert.ok(quarantine.connectionStatus().some(({ retryAt }) => retryAt))
    assert.deepEqual(upstreamErrors, [])
    assert.deepEqual(completed, [
      'java:disabled', 'java:override', 'java:before-reload', 'java:same-origin',
      'java:same-origin', 'java:non-idempotent', 'java:available-no-replay',
      'java:backoff', 'java:backoff', 'java:backoff-canceled', 'java:backoff-deadline',
      'java:backoff-released', 'java:advertised-retry', 'java:advertised-retry',
      'java:advertised-override', 'java:backoff-closed', 'java:quarantined'
    ])
  } finally {
    await Promise.all([app.close(), quarantine.close(), advertised.close(), provider.stop()])
    await new Promise((resolve) => peer.close(() => resolve()))
  }
})

test('only unary calls explicitly unprocessed by an HTTP/2 peer are transparently replayed', async () => {
  const group = `dj-refused-${suffix}`
  const identity = { group, version: serviceVersion }
  const registry = {
    fixture: { address: zookeeperAddress, pollIntervalMs: 100 }
  }
  const sessions = new Set()
  const goawaySessions = new Set()
  const attempts = new Map()
  const handled = []
  const deadlines = []
  const handler = dubboNodeAdapter({
    routes(router) {
      router.service(
        service,
        {
          unary(request) {
            handled.push(request.text)
            return request
          }
        },
        { serviceGroup: group, serviceVersion }
      )
    }
  })
  const peer = createHttp2Server((request, response) => {
    const mode = request.headers['x-retry-fixture']
    const stream = request.stream
    const attempt = (attempts.get(mode) ?? 0) + 1
    attempts.set(mode, attempt)
    stream.on('error', () => undefined)
    if (mode === 'goaway') {
      goawaySessions.add(stream.session)
      if (attempt === 1) {
        assert.ok(stream.id > 1)
        stream.resume()
        stream.session.goaway(http2.NGHTTP2_NO_ERROR, stream.id - 2)
        return
      }
    }
    if (mode === 'headers') {
      stream.resume()
      stream.respond({
        ':status': 200,
        'content-type': 'application/grpc+proto'
      })
      stream.session.ping(() => stream.close(http2.NGHTTP2_REFUSED_STREAM))
      return
    }
    if (mode === 'deadline') {
      deadlines.push(parseTimeout(request.headers['grpc-timeout'] ?? null, 300))
      stream.resume()
      if (attempt === 1)
        setTimeout(() => stream.close(http2.NGHTTP2_REFUSED_STREAM), 35)
      return
    }
    if (mode === 'accepted') {
      const session = stream.session
      stream.resume()
      session.goaway(http2.NGHTTP2_NO_ERROR, stream.id)
      setTimeout(() => session.destroy(), 20)
      return
    }
    if (
      mode === 'always' ||
      mode === 'stream' ||
      (mode === 'once' && attempt === 1)
    ) {
      stream.resume()
      stream.close(http2.NGHTTP2_REFUSED_STREAM)
      return
    }
    handler(request, response)
  }).on('session', (session) => {
    sessions.add(session)
    session.once('close', () => sessions.delete(session))
    session.on('error', () => undefined)
  })
  const events = []
  const metricReader = createManualMetricReader()
  const app = new RuntimeFixture({
    application: { name: group + '-client' },
    registry,
    rpcObservers: [createRpcMetrics({ metricReader })],
    onEvent: (event) => events.push(event)
  })
  let published
  try {
    peer.listen(0, '127.0.0.1')
    await once(peer, 'listening')
    published = new RuntimeFixture({
      application: { name: group, metadataType: 'remote' },
      registry,
      protocol: {
        tri: { host: '127.0.0.1', port: 0, advertisedPort: peer.address().port }
      }
    })
    published.exportRoute(service, {}, identity)
    await published.start()
    const client = app.idl(service, {
      ...identity,
      check: true,
      timeoutMs: 1500,
      idempotent: false,
      retries: 0,
      retryBackoffMs: 10_000
    })
    await app.start()
    const call = (mode) => ({ headers: { 'x-retry-fixture': mode } })
    const trace = []
    for (const mode of ['once', 'goaway']) {
      assert.equal((await client.unary({ text: mode }, { ...call(mode), onSelection: e => trace.push(e) })).text, mode)
      assert.equal(attempts.get(mode), 2)
      assert.equal(new Set(trace.map(e => e.callId)).size, 1)
      assert.deepEqual(trace.filter(e => e.phase === 'dispatch').map(e => e.selection), [1, 2])
      assert.ok(trace.some(e => e.phase === 'reselect' && e.reason === 'request-unprocessed'))
      trace.length = 0
    }
    assert.equal(goawaySessions.size, 2)
    await assert.rejects(client.unary({ text: 'always' }, call('always')), {
      code: Code.Unavailable
    })
    assert.equal(attempts.get('always'), 2)
    await assert.rejects(client.unary({ text: 'headers' }, call('headers')))
    assert.equal(attempts.get('headers'), 1)
    const streaming = client.serverStream({ text: 'stream' }, call('stream'))
    await assert.rejects(streaming[Symbol.asyncIterator]().next(), {
      code: Code.Unavailable
    })
    assert.equal(attempts.get('stream'), 1)
    assert.deepEqual(handled, ['once', 'goaway'])
    assert.ok(app.connectionStatus().every((status) => !status.retryAt))
    await assert.rejects(
      client.unary(
        { text: 'deadline' },
        { ...call('deadline'), timeoutMs: 300 }
      ),
      { code: Code.DeadlineExceeded }
    )
    assert.equal(deadlines.length, 2)
    assert.ok(
      deadlines.every(({ timeoutMs, error }) => timeoutMs > 0 && !error)
    )
    assert.ok(deadlines[1].timeoutMs < deadlines[0].timeoutMs)
    await assert.rejects(client.unary({ text: 'accepted' }, call('accepted')))
    assert.equal(attempts.get('accepted'), 1)
    assert.deepEqual(
      events
        .filter((event) => event.type === 'rpc' && event.method === 'unary')
        .map((event) => event.attempts),
      [2, 2, 2, 1, 2, 1]
    )
    const unroutable = app.idl(service, {
      ...identity,
      tag: 'missing-tag',
      forceTag: true
    })
    await assert.rejects(unroutable.unary({ text: 'no-route' }), {
      code: Code.Unavailable
    })
    const unrouted = events
      .filter((event) => event.type === 'rpc' && event.method === 'unary')
      .at(-1)
    assert.equal(unrouted.phase, 'complete')
    assert.equal(unrouted.attempts, 0)
    assert.deepEqual(handled, ['once', 'goaway'])
    const { resourceMetrics, errors } = await metricReader.collect()
    assert.deepEqual(errors, [])
    const metrics = resourceMetrics.scopeMetrics.flatMap(
      (scope) => scope.metrics
    )
    const points = (name) =>
      metrics
        .find((entry) => entry.descriptor.name === name)
        .dataPoints.filter(
          ({ attributes }) => attributes.serviceGroup === group
        )
    const total = (name) =>
      points(name).reduce((sum, point) => sum + point.value, 0)
    assert.equal(total('dubbo_consumer_requests_total'), 8)
    assert.equal(total('dubbo_consumer_requests_succeed_total'), 2)
    assert.equal(total('dubbo_consumer_requests_failed_total'), 6)
    const durations = points('dubbo_consumer_request_duration')
    assert.equal(
      durations.reduce((sum, point) => sum + point.value.count, 0),
      8
    )
    assert.equal(
      durations.find(({ attributes }) => attributes['rpc.status_code'] === 'OK')
        .value.count,
      2
    )
    assert.ok(
      durations.find(
        ({ attributes }) =>
          attributes['rpc.status_code'] === 'DEADLINE_EXCEEDED'
      ).value.sum >= 250
    )
  } finally {
    await Promise.all([app.close(), published?.close()])
    for (const session of sessions) session.destroy()
    if (peer.listening) await new Promise((resolve) => peer.close(resolve))
    await metricReader.shutdown()
  }
})

for (const kind of ['ZooKeeper', 'Nacos', 'Nacos aliases']) {
  const nacos = kind !== 'ZooKeeper'
  test(`${kind} delayed service export preserves the application instance and supports Java discovery`, {
    skip: nacos && !nacosAddress && 'set DUBBO_NACOS_ADDRESS',
    timeout: 45_000
  }, async () => {
    const address = nacos ? nacosAddress : zookeeperAddress
    const options = discoveryRegistryOptions(address)
    const aliases = kind === 'Nacos aliases'
    if (aliases) {
      const alternate = new URL(address)
      const backups = backupAuthorities(alternate)
      const primary = alternate.host
      if (backups.length) {
        alternate.host = backups.shift()
        alternate.searchParams.delete('backup')
        for (const backup of [primary, ...backups])
          alternate.searchParams.append('backup', backup)
      }
      options.registry.mirror = registryConfig(alternate.toString(), 100)
    }
    const app = `dj-export-${kind.toLowerCase().replace(' ', '-')}-${suffix}`
    const names = (name) => ({ group: `${app}-${name}`, version: serviceVersion })
    const writes = []
    const errors = []
    const provider = new RuntimeFixture({
      application: { name: app, metadataType: nacos ? 'remote' : 'local' },
      ...options,
      service: { parameters: { 'test.defaults': 'shared' } },
      protocol: { tri: { host, port: 0 } },
      onEvent(event) {
        if (event.type === 'registryRequest' &&
            ['register', 'deregister', 'reregister', 'renew'].includes(event.operation))
          writes.push(event)
      },
      onError(error) { errors.push(error) }
    })
    const consumer = new RuntimeFixture({ application: { name: app + '-client' }, ...options })
    const registry = await createRegistry(registryConfig(address, 100))
    const implementation = {
      unary(input, context) {
        context.responseHeader.set('x-provider-budget', String(context.timeoutMs()))
        return { ...input, text: `js:${input.text}` }
      }
    }
    provider.exportRoute(service, implementation, names('immediate'))
    provider.exportRoute(service, implementation, {
      ...names('later'),
      delayMs: 3000,
      deprecated: true,
      retries: 1,
      parameters: { 'test.service': 'delayed' },
      methods: { unary: { timeoutMs: 2300, retries: 0, weight: 25, parameters: { 'test.method': 'selected' } } }
    })
    provider.exportRoute(service, implementation, { ...names('direct'), register: false })
    provider.exportRoute(service, implementation, { ...names('disabled'), export: false })
    const observed = []
    let stopWatching
    let javaConsumer
    try {
      await registry.start()
      stopWatching = registry.watchInstances(app, (instances) => observed.push(instances), assert.fail)
      await provider.start()
      await consumer.start()
      const early = consumer.subscribe(service, { ...names('immediate'), application: app })
      const late = consumer.subscribe(service, { ...names('later'), application: app })
      const hidden = consumer.subscribe(service, { ...names('direct'), application: app })
      const excluded = consumer.subscribe(service, { ...names('disabled'), application: app })
      const earlyEndpoint = (await early.ready(2500))[0]
      const origin = earlyEndpoint.url
      assert.equal(late.current().length, 0)
      const direct = (name) => consumer.idl(service, { ...names(name), url: origin })
      await assert.rejects(direct('later').unary({ text: 'unpublished' }), { code: Code.Unimplemented })
      assert.equal((await direct('direct').unary({ text: 'private' })).text, 'js:private')
      await assert.rejects(direct('disabled').unary({ text: 'disabled' }), { code: Code.Unimplemented })
      const discovered = consumer.idl(service, { ...names('later'), application: app })
      const waitingCall = discovered.unary({ text: 'waited-for-discovery' }, {
        waitForReady: true, timeoutMs: 8000
      })
      void waitingCall.catch(() => undefined)
      const lateEndpoint = (await late.ready(8000))[0]
      assert.equal((await waitingCall).text, 'js:waited-for-discovery')
      assert.equal(lateEndpoint.url, origin)
      assert.notEqual(lateEndpoint.instance.metadata[metadataRevisionKey], earlyEndpoint.instance.metadata[metadataRevisionKey])
      assert.equal(lateEndpoint.service.params['test.defaults'], 'shared')
      assert.equal(lateEndpoint.service.params['test.service'], 'delayed')
      assert.equal(lateEndpoint.service.params.deprecated, 'true')
      assert.equal(lateEndpoint.service.params.retries, '1')
      assert.equal(lateEndpoint.service.params['Unary.test.method'], 'selected')
      assert.equal(lateEndpoint.service.params['Unary.timeout'], '2300')
      assert.equal(lateEndpoint.service.params['Unary.retries'], '0')
      assert.equal(lateEndpoint.service.params['Unary.weight'], '25')
      assert.equal((await direct('later').unary({ text: 'ready' })).text, 'js:ready')
      let budget
      const onHeader = (headers) => { budget = Number(headers.get('x-provider-budget')) }
      await discovered.unary({ text: 'advertised-deadline' }, { onHeader })
      assert.ok(budget > 0 && budget <= 2300)
      await discovered.unary({ text: 'explicit-deadline' }, { timeoutMs: 4000, onHeader })
      assert.ok(budget > 2300 && budget <= 4000)
      assert.equal((await consumer.idl(service, names('immediate')).unary({ text: 'still-active' })).text, 'js:still-active')
      assert.equal(hidden.current().length, 0)
      assert.equal(excluded.current().length, 0)
      try {
        await eventually(() => observed.some((instances) =>
          instances.some((instance) => instance.metadata[metadataRevisionKey] ===
            lateEndpoint.instance.metadata[metadataRevisionKey])
        ))
      } catch (cause) {
        const revisions = observed.map((snapshot) =>
          snapshot.map((instance) => instance.metadata[metadataRevisionKey])
        )
        throw new Error(
          `Registry observer did not see revision ${lateEndpoint.instance.metadata[metadataRevisionKey]}: ${JSON.stringify(revisions)} ${JSON.stringify(writes)} ${errors.map(String)}`,
          { cause }
        )
      }
      const firstRegistered = observed.findIndex((instances) => instances.length > 0)
      assert.ok(firstRegistered >= 0)
      assert.ok(observed.slice(firstRegistered).every((instances) =>
        instances.length === 1 && instances[0].port === lateEndpoint.instance.port
      ))
      javaConsumer = java('consumer', address, app + '-java', 'local', '0', names('later').group)
      assert.equal(await javaConsumer.waitFor('DISCOVERY_OK'), version)
      await javaConsumer.finished()
      if (aliases) {
        await eventually(() =>
          Object.values(provider.status().registries).every(
            ({ publish }) => publish.state === 'succeeded'
          )
        )
        const succeeded = (operation) =>
          writes.filter((event) => event.operation === operation && event.outcome === 'ok')
        assert.equal(succeeded('register').length, 2)
        assert.equal(succeeded('deregister').length, 0)
        await provider.close()
        assert.equal(succeeded('deregister').length, 1, JSON.stringify(writes))
        try {
          await eventually(() => observed.at(-1)?.length === 0, 12_000)
        } catch (cause) {
          throw new Error(
            `Nacos instance remained visible after shutdown: ${JSON.stringify(writes)} ${errors.map(String)}`,
            { cause }
          )
        }
      }
    } finally {
      stopWatching?.()
      await Promise.all([javaConsumer?.stop(), consumer.close(), provider.close(), registry.close()])
    }
  })
}

test('closing an application cancels service exports that are still delayed', { timeout: 10_000 }, async () => {
  const provider = new RuntimeFixture({
    application: { name: `dj-cancel-export-${suffix}` },
    protocol: { tri: { host: '127.0.0.1', port: 0 } }
  })
  provider.exportRoute(service, { unary: (input) => input }, { delayMs: 30_000 })
  try {
    await provider.start()
    const origin = `http://127.0.0.1:${provider.address().port}`
    const direct = createClient(service, createTripleTransport({ baseUrl: origin }))
    await assert.rejects(direct.unary({ text: 'not-yet' }), { code: Code.Unimplemented })
  } finally {
    await provider.close()
  }
  assert.equal(provider.status().state, 'closed')
})

test(
  'Java-style provider properties reach Triple metadata and execution',
  { timeout: 70_000 },
  async () => {
    const address = zookeeperAddress
    const name = `dj-provider-properties-${suffix}`
    const configFile = `${name}.properties`
    const identity = { group: name, version: serviceVersion }
    const prefix = `dubbo.service.${service.typeName}`
    const registry = { fixture: { address, pollIntervalMs: 100 } }
    const provider = new RuntimeFixture({
      application: { name, metadataType: 'remote' },
      registry,
      configCenter: { registry: 'fixture', configFile },
      protocol: { tri: { host, port: 0 } }
    })
    const duplicate = new RuntimeFixture({
      application: { name: `${name}-duplicate` },
      registry,
      configCenter: { registry: 'fixture', configFile, group: name },
      protocol: { tri: { host, port: 0 } }
    })
    duplicate.exportRoute(service, { unary: (value) => value })
    duplicate.exportRoute(service, { unary: (value) => value }, identity)
    const consumer = new RuntimeFixture({
      application: { name: `${name}-consumer` },
      registry
    })
    let entered
    let release
    const enteredGate = new Promise((resolve) => {
      entered = resolve
    })
    const held = new Promise((resolve) => {
      release = resolve
    })
    provider.exportRoute(
      service,
      {
        async *serverStream(input) { yield input },
        async unary(input, context) {
          context.responseHeader.set(
            'x-provider-budget',
            String(context.timeoutMs())
          )
          if (input.text === 'hold') {
            entered()
            await held
          }
          return { ...input, text: `js:${input.text}` }
        }
      },
      {
        weight: 17,
        parameters: { owner: 'js' },
        methods: { unary: { parameters: { priority: 'js' } } }
      }
    )
    const explicitIdentity = { group: `${name}-explicit`, version: '9.0.0' }
    provider.exportRoute(
      service,
      { unary: (input) => ({ ...input, text: `explicit:${input.text}` }) },
      { ...explicitIdentity, token: false, deprecated: false, retries: 1, methods: { unary: { retries: 3 } } }
    )
    let javaConsumer
    try {
      await java(
        'put-zookeeper-config',
        address,
        name,
        configFile,
        [
          `${prefix}.group=${identity.group}`,
          `${prefix}.version=${identity.version}`,
          `${prefix}.timeout=3000`,
          `${prefix}.delay=-1`,
          `${prefix}.deprecated=true`,
          `${prefix}.token=property-token`,
          `${prefix}.retries=2`,
          `${prefix}.weight=3`,
          `${prefix}.Unary.timeout=1200`,
          `${prefix}.Unary.retries=4`,
          `${prefix}.Unary.retry=false`,
          `${prefix}.executes-scope=method`,
          `${prefix}.executes=1`,
          `${prefix}.unary.executes=1`,
          `${prefix}.unary.loadbalance=roundrobin`,
          'dubbo.application.parameters.application-label=api',
          'dubbo.provider.parameters.zone=default',
          'dubbo.provider.parameters.pool=general',
          `${prefix}.parameters=[{zone:edge},{owner:config},{callback:https://provider.example:9443}]`,
          `${prefix}.parameters.unused=ignored`,
          `${prefix}.Unary.parameters.shards=one,two`,
          `${prefix}.Unary.parameters.priority=config`
        ].join('\n')
      ).finished()
      await provider.start()
      await consumer.start()
      const [endpoint] = await consumer.subscribe(service, { ...identity, providedBy: name }).ready(2500)
      assert.equal(consumer.status().registries.fixture.mappings.current, 0)
      assert.equal(endpoint.service.group, identity.group)
      assert.equal(endpoint.service.version, identity.version)
      const explicit = consumer.idl(service, explicitIdentity)
      assert.equal((await explicit.unary({ text: 'scope' })).text, 'explicit:scope')
      const [explicitEndpoint] = await consumer.subscribe(service, explicitIdentity).ready(2500)
      assert.equal(explicitEndpoint.service.params.deprecated, 'false')
      assert.equal(explicitEndpoint.service.params.token, undefined)
      assert.equal(explicitEndpoint.service.params.retries, '1')
      assert.equal(explicitEndpoint.service.params['Unary.retries'], '3')
      await assert.rejects(duplicate.start(), /duplicate Triple service/)
      assert.equal(duplicate.address(), undefined)
      const params = endpoint.service.params
      assert.equal(params.token, 'property-token')
      assert.equal(params.timeout, '3000')
      assert.equal(params.deprecated, 'true')
      assert.equal(params.retries, '2')
      assert.equal(params.weight, '17')
      assert.equal(params['Unary.timeout'], '1200')
      assert.equal(params['Unary.retries'], '0')
      assert.equal(params['Unary.executes'], '1')
      assert.equal(params['Unary.loadbalance'], 'roundrobin')
      assert.equal(params['application-label'], 'api')
      assert.equal(params.zone, 'edge')
      assert.equal(params.pool, 'general')
      assert.equal(params.owner, 'js')
      assert.equal(params.callback, 'https://provider.example:9443')
      assert.equal(params.unused, undefined)
      assert.equal(params['Unary.shards'], 'one,two')
      assert.equal(params['Unary.priority'], 'js')
      const httpHost = host.includes(':') ? `[${host}]` : host
      const reply = await fetch(
        `http://${httpHost}:${provider.address().httpJsonPort}/${
          service.typeName
        }/Unary`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            token: 'property-token',
            'tri-service-group': identity.group,
            'tri-service-version': identity.version
          },
          body: JSON.stringify({ text: 'default-timeout' })
        }
      )
      assert.equal(reply.status, 200)
      const budget = Number(reply.headers.get('x-provider-budget'))
      assert.ok(budget > 0 && budget <= 1200)
      assert.equal((await reply.json()).text, 'js:default-timeout')

      const client = consumer.idl(service, identity)
      const first = client.unary({ text: 'hold' }, { timeoutMs: 5000 })
      void first.catch(() => undefined)
      await Promise.race([enteredGate, first])
      await assert.rejects(client.unary({ text: 'excess' }), {
        code: Code.ResourceExhausted
      })
      for await (const reply of client.serverStream({ text: 'independent' }))
        assert.equal(reply.text, 'independent')
      release()
      assert.equal((await first).text, 'js:hold')

      javaConsumer = java(
        'consumer',
        address,
        `${name}-java`,
        'remote',
        '-1',
        name
      )
      assert.equal(await javaConsumer.waitFor('DISCOVERY_OK'), version)
      await javaConsumer.finished()
    } finally {
      release()
      await Promise.all([
        provider.close(),
        duplicate.close(),
        consumer.close(),
        javaConsumer?.stop()
      ])
    }
  }
)

test(
  'Java-style method properties update a live Triple reference',
  { timeout: 55_000 },
  async () => {
    const address = zookeeperAddress
    const name = `dj-reference-properties-${suffix}`
    const configFile = `${name}.properties`
    const identity = { group: name, version: serviceVersion }
    const updated = { group: `${name}-updated`, version: '9.0.0' }
    const prefix = `dubbo.reference.${service.typeName}`
    const provider = java(
      'provider', address, name, 'remote', String(await freePort()), name
    )
    const metricReader = createManualMetricReader()
    const consumer = new RuntimeFixture({
      application: { name: `${name}-consumer` },
      registry: { fixture: { address, pollIntervalMs: 100 } },
      configCenter: { registry: 'fixture', configFile, routes: true },
      rpcObservers: [createRpcMetrics({ metricReader })]
    })
    const alternate = new RuntimeFixture({
      application: { name: `${name}-alternate`, metadataType: 'remote' },
      registry: { fixture: { address, pollIntervalMs: 100 } },
      protocol: { tri: { host, port: 0 } }
    })
    alternate.exportRoute(
      service,
      { unary: (input) => ({ ...input, text: `alternate:${input.text}` }) },
      updated
    )
    const write = (contents) =>
      java(
        'put-zookeeper-config',
        address,
        `${name}-consumer`,
        configFile,
        contents
      ).finished()
    const collect = async (options) => {
      const results = []
      for await (const item of client.serverStream(
        { text: 'stream' },
        options
      )) {
        results.push(item.text)
      }
      return results
    }
    const client = consumer.idl(service, { check: true })
    const serviceKey = `${service.typeName}:${serviceVersion}:${name}`
    const baseParams = 'dubbo.application.parameters=[{route-realm:qa}]'
    try {
      await Promise.all([
        provider.waitFor('DISCOVERY_READY'),
        java(
          'put-zookeeper-config',
          address,
          'dubbo',
          `${serviceKey}.condition-router`,
          [
            'configVersion: v3.0',
            'scope: service',
            'enabled: true',
            'runtime: true',
            'force: true',
            `key: "${serviceKey}"`,
            'conditions:',
            '  - "route-realm!=qa => false"',
            '  - "method=Unary & route-tier!=preview => false"'
          ].join('\n')
        ).finished(),
        write(
          [
            baseParams,
            `${prefix}.group=${identity.group}`,
            `${prefix}.version=${identity.version}`,
            `${prefix}.timeout=5000`,
            `${prefix}.parameters.route-tier=stable`,
            `${prefix}.unary.parameters=[{route-tier:preview}]`,
            `${prefix}.serverStream.timeout=450`,
            `dubbo.references.${service.typeName}.methods.serverStream.timeout=5000`
          ].join('\n')
        )
      ])
      await consumer.start()
      assert.equal((await client.unary({ text: 'warm' })).text, 'java:warm')
      await assert.rejects(
        client.unary(
          { text: 'wrong-tier' },
          { parameters: { 'route-tier': 'stable' } }
        ),
        { code: Code.Unavailable }
      )
      await assert.rejects(collect(), { code: Code.DeadlineExceeded })
      assert.deepEqual(await collect({ timeoutMs: 3000 }), [
        'java:stream',
        'java:stream'
      ])
      await write(
        [
          baseParams,
          `${prefix}.group=${updated.group}`,
          `${prefix}.version=${updated.version}`,
          `${prefix}.timeout=450`,
          `${prefix}.ServerStream.timeout=3000`,
          `${prefix}.Unary.parameters.route-tier=stable`
        ].join('\n')
      )
      await eventually(async () => {
        try {
          return (await collect()).length === 2
        } catch (error) {
          if (error.code === Code.DeadlineExceeded) return false
          throw error
        }
      })
      await assert.rejects(client.unary({ text: 'updated-tier' }), {
        code: Code.Unavailable
      })
      assert.equal(
        (
          await client.unary(
            { text: 'override' },
            {
              parameters: { 'route-tier': 'preview' }
            }
          )
        ).text,
        'java:override'
      )
      const [status] = consumer.status().references
      assert.equal(status.state, 'available')
      assert.equal(status.group, identity.group)
      assert.equal(status.version, identity.version)
      await alternate.start()
      const [endpoint] = await consumer.subscribe(service).ready(5000)
      assert.equal(endpoint.service.group, updated.group)
      assert.equal(endpoint.service.version, updated.version)
      const next = consumer.idl(service, { check: true })
      assert.equal(
        (await next.unary({ text: 'scope' }, { timeoutMs: 3000 })).text,
        'alternate:scope'
      )
      const explicit = consumer.idl(service, identity)
      assert.equal(
        (
          await explicit.unary(
            { text: 'explicit' },
            { parameters: { 'route-tier': 'preview' }, timeoutMs: 3000 }
          )
        ).text,
        'java:explicit'
      )
      const { resourceMetrics, errors } = await metricReader.collect()
      assert.deepEqual(errors, [])
      const successfulCalls = resourceMetrics.scopeMetrics
        .flatMap((scope) => scope.metrics)
        .find(
          ({ descriptor }) =>
            descriptor.name === 'dubbo_consumer_requests_succeed_total'
        )
      const unaryCalls = successfulCalls.dataPoints.filter(
        ({ attributes }) =>
          attributes.service === service.typeName &&
          attributes.method === 'Unary' &&
          [identity, updated].some(({ group, version }) =>
            attributes.serviceGroup === group && attributes.serviceVersion === version
          )
      )
      assert.equal(unaryCalls.length, 2)
      for (const [scope, count] of [[identity, 3], [updated, 1]]) {
        const point = unaryCalls.find(
          ({ attributes }) =>
            attributes.serviceGroup === scope.group &&
            attributes.serviceVersion === scope.version
        )
        assert.equal(point?.value, count)
      }
    } finally {
      await Promise.all([alternate.close(), consumer.close(), provider.stop()])
      await metricReader.shutdown()
    }
  }
)

test(
  'Java-style reference URLs select direct Triple endpoints and retain their subscribed addresses',
  { timeout: 70_000 },
  async () => {
    const address = zookeeperAddress
    const name = `dj-reference-url-${suffix}`
    const configFile = `${name}.properties`
    const group = `${name}-java`
    const hostname = 'dubbo-test.local'
    const temporary = await mkdtemp(join(buildDirectory, 'reference-url-'))
    const prefix = `dubbo.reference.${service.typeName}`
    const port = await freePort()
    const authority = `${host.includes(':') ? `[${host}]` : host}:${port}`
    const targetScope = `group=${group}&version=${serviceVersion}`
    const javaUrl = `tri://${authority}/${service.typeName}?${targetScope}`
    let javaProvider, provider, consumer
    try {
      const { ca, key, issueCertificate } = await createTlsFixture(temporary, hostname)
      const cert = await issueCertificate('direct', `DNS:${hostname}`, 1)
      javaProvider = java('provider', address, group, 'remote', String(port), group)
      const jsIdentity = { group: `${name}-js`, version: '9.0.0' }
      provider = new RuntimeFixture({
        application: { name },
        protocol: { tri: { host: '127.0.0.1', port: 0, tls: { key, cert } } }
      })
      provider.exportRoute(
        service,
        { unary: (input) => ({ ...input, text: `js:${input.text}` }) },
        jsIdentity
      )
      await provider.start()
      const jsOrigin = `https://127.0.0.1:${provider.address().port}`
      const jsUrl = `tri://127.0.0.1:${provider.address().port}?ssl-enabled=true`
      consumer = new RuntimeFixture({
        application: { name: `${name}-consumer` },
        registry: { config: { address, subscribe: false, register: false, pollIntervalMs: 100 } },
        configCenter: { registry: 'config', configFile },
        connection: { tls: { ca, servername: hostname } }
      })
      const write = (url) => java(
        'put-zookeeper-config', address, `${name}-consumer`, configFile,
        [
          `${prefix}.url=${url}`,
          `${prefix}.registry-ids=unavailable`,
          `dubbo.reference.${legacy.name}.url=tri://${authority}/${legacy.name}?${targetScope}`
        ].join('\n')
      ).finished()
      const options = { ...jsIdentity, check: true, tag: 'absent', forceTag: true }
      const client = consumer.idl(service, options)
      const hessian = consumer.java(legacy, { encoding: 'wrapper' })
      const json = consumer.java(legacy, { encoding: 'http-json' })
      await Promise.all([
        write(`${javaUrl} ; ${jsUrl} ; ${jsOrigin};`),
        javaProvider.waitFor('DISCOVERY_READY')
      ])
      await consumer.start()
      const direct = consumer.subscribe(service, jsIdentity)
      assert.deepEqual(direct.current().map(({ url, service }) => [url, service.group, service.version]), [
        [`http://${authority}`, group, serviceVersion],
        [jsOrigin, jsIdentity.group, jsIdentity.version]
      ])
      assert.equal((await client.unary({ text: 'direct' }, { endpoint: javaUrl })).text, 'java:direct')
      assert.equal((await client.unary({ text: 'secure' }, { endpoint: jsOrigin })).text, 'js:secure')
      assert.equal(await hessian.describe('wrapper', 2), 'wrapper:2')
      assert.equal(await json.describe('json', 3), 'json:3')
      const alias = consumer.idl(
        { ...service, typeName: `${service.typeName}.Alias` },
        { url: javaUrl }
      )
      assert.equal((await alias.unary({ text: 'alias' })).text, 'java:alias')
      const ipv6 = consumer.subscribe(service, { url: 'tri://[::1]' })
      assert.equal(ipv6.current()[0].url, 'http://[::1]:50051')
      ipv6.close()

      const explicit = consumer.idl(service, { ...options, url: jsOrigin })
      assert.equal((await explicit.unary({ text: 'override' })).text, 'js:override')
      assert.throws(
        () => consumer.subscribe(service, { url: [javaUrl, javaUrl.replace(targetScope, 'group=other')] }),
        { code: Code.InvalidArgument }
      )
      assert.throws(
        () => consumer.subscribe(service, { url: `dubbo://${authority}` }),
        { code: Code.InvalidArgument }
      )
      await write(jsUrl)
      await eventually(() => {
        const fresh = consumer.subscribe(service, jsIdentity)
        try {
          return fresh.current().map(({ url }) => url).join() === jsOrigin
        } finally {
          fresh.close()
        }
      })
      assert.equal(direct.current().length, 2)
      assert.equal((await client.unary({ text: 'retained' }, { endpoint: javaUrl })).text, 'java:retained')
      const next = consumer.idl(service, options)
      assert.equal((await next.unary({ text: 'updated' })).text, 'js:updated')
      await assert.rejects(next.unary({ text: 'old' }, { endpoint: javaUrl }), { code: Code.Unavailable })
    } finally {
      await Promise.all([consumer?.close(), provider?.close(), javaProvider?.stop()])
      await rm(temporary, { recursive: true, force: true })
    }
  }
)

test(
  'Java-style reference startup selects the configured application and can subscribe without dialing',
  { timeout: 65_000 },
  async () => {
    const address = zookeeperAddress
    const group = `dj-reference-init-${suffix}`
    const javaName = `${group}-java`
    const decoyName = `${group}-decoy`
    const configFile = `${group}.properties`
    const identity = { group, version: serviceVersion }
    const prefix = `dubbo.reference.${service.typeName}`
    const registry = { fixture: { address, pollIntervalMs: 100 } }
    const provider = java(
      'provider',
      address,
      javaName,
      'remote',
      String(await freePort()),
      group
    )
    const decoy = new RuntimeFixture({
      application: { name: decoyName, metadataType: 'remote' },
      registry,
      protocol: { tri: { host: '127.0.0.1', port: 0 } }
    })
    decoy.exportRoute(
      service,
      { unary: ({ text }) => ({ text: `decoy:${text}` }) },
      identity
    )
    const reader = (name) =>
      new RuntimeFixture({
        application: { name },
        registry,
        configCenter: { registry: 'fixture', configFile }
      })
    const checked = reader(`${group}-checked`)
    const eager = reader(`${group}-eager`)
    const required = checked.idl(service, identity)
    const released = checked.idl(service, identity)
    assert.equal(checked.release(released), true)
    const lazy = eager.idl(service, { ...identity, check: false })
    const explicit = eager.idl(service, {
      ...identity,
      check: false,
      init: false,
      application: decoyName
    })
    try {
      const config = java(
        'put-zookeeper-config',
        address,
        'dubbo',
        configFile,
        [
          'dubbo.consumer.check=false',
          'dubbo.consumer.init=false',
          'dubbo.consumer.lazy=true',
          `${prefix}.check=true`,
          `${prefix}.init=true`,
          `${prefix}.provided-by=${javaName}, ${javaName}`
        ].join('\n')
      )
      await Promise.all([
        provider.waitFor('DISCOVERY_READY'),
        decoy.start(),
        config.finished()
      ])
      await Promise.all([checked.start(), eager.start()])
      assert.equal(checked.status().ready, true)
      assert.deepEqual(
        checked
          .status()
          .references.map(({ eligible, state }) => ({ eligible, state })),
        [{ eligible: 1, state: 'available' }]
      )
      assert.equal(checked.status().subscriptions, 1)
      const directory = checked.subscribe(service, identity)
      assert.deepEqual(
        (await directory.ready()).map(({ instance }) => instance.application),
        [javaName]
      )
      directory.close()
      assert.equal((await required.unary({ text: 'check' })).text, 'java:check')
      await eventually(
        () => eager.status().registries.fixture.instances.current === 1
      )
      assert.equal(eager.status().subscriptions, 1)
      assert.deepEqual(eager.status().references, [])
      assert.deepEqual(eager.connectionStatus(), [])
      assert.equal((await lazy.unary({ text: 'first' })).text, 'java:first')
      assert.equal(
        (await explicit.unary({ text: 'override' })).text,
        'decoy:override'
      )
      assert.equal(eager.status().subscriptions, 2)
    } finally {
      await Promise.all([
        checked.close(),
        eager.close(),
        decoy.close(),
        provider.stop()
      ])
    }
  }
)

test(
  'reference startup timeouts bound the handshake independently of the call timeout',
  { timeout: 45_000 },
  async () => {
    const group = `dj-reference-deadline-${suffix}`
    const address = zookeeperAddress
    const configFile = `${group}.properties`
    const peer = createServer((socket) => socket.resume())
    const sockets = new Set()
    peer.on('connection', (socket) => {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
    })
    peer.listen(0, '127.0.0.1')
    await once(peer, 'listening')
    try {
      for (const [moduleTimeout, checkTimeoutMs] of [
        [450, undefined],
        [5000, 500]
      ]) {
        await java(
          'put-zookeeper-config',
          address,
          group,
          configFile,
          `dubbo.consumer.check=true\ndubbo.module.check-reference-timeout=${moduleTimeout}`
        ).finished()
        const app = new RuntimeFixture({
          application: { name: group },
          registry: { fixture: { address } },
          configCenter: { registry: 'fixture', configFile },
          connection: { connectTimeoutMs: 8000 },
          protocol: { tri: { host: '127.0.0.1', port: 0 } }
        })
        try {
          app.exportRoute(service, { unary: (input) => input })
          app.idl(service, {
            url: `http://127.0.0.1:${peer.address().port}`,
            check: checkTimeoutMs === undefined ? true : undefined,
            timeoutMs: checkTimeoutMs === undefined ? 5000 : 10,
            checkTimeoutMs
          })
          const connected = once(peer, 'connection', {
            signal: AbortSignal.timeout(4000)
          })
          const startup = assert.rejects(app.start(), {
            code: Code.DeadlineExceeded
          })
          void startup.catch(() => undefined)
          const [socket] = await connected
          const accepted = performance.now()
          await Promise.all([startup, once(socket, 'close')])
          const elapsed = performance.now() - accepted
          assert.ok(elapsed < 2500, `startup check took ${elapsed}ms`)
          if (checkTimeoutMs !== undefined)
            assert.ok(
              elapsed >= 80,
              `startup used the call timeout (${elapsed}ms)`
            )
          assert.equal(app.status().state, 'closed')
          assert.equal(app.status().subscriptions, 0)
          assert.equal(app.address(), undefined)
        } finally {
          await app.close()
        }
      }
    } finally {
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve) => peer.close(resolve))
    }
  }
)

test('leastactive references share active calls and shortestresponse shares successful latency', { timeout: 45_000 }, async () => {
  const name = `dj-shared-load-${suffix}`
  const consumerName = `${name}-consumer`
  const configFile = `${name}.properties`
  const identity = { group: name, version: serviceVersion, timeoutMs: 5000 }
  const port = await freePort()
  const javaHost = host.includes(':') ? `[${host}]` : host
  const javaProvider = java('provider', zookeeperAddress, name, 'remote', String(port), name)
  let accept, open, enter, complete
  const accepted = new Promise((resolve) => (accept = resolve))
  const handshake = new Promise((resolve) => (open = resolve))
  const entered = new Promise((resolve) => (enter = resolve))
  const held = new Promise((resolve) => (complete = resolve))
  const peer = new RuntimeFixture({
    application: { name: `${name}-busy` },
    protocol: { tri: { host: '127.0.0.1', port: 0 } }
  })
  peer.exportRoute(service, {
    async unary(input) {
      if (input.text === 'held') {
        enter()
        await held
      }
      if (input.text === 'slow sample') await delay(500)
      return { ...input, text: `js:${input.text}` }
    }
  }, identity)
  const sockets = new Set()
  const relay = createServer({ pauseOnConnect: true }, (socket) => {
    sockets.add(socket)
    socket.on('error', () => undefined)
    socket.once('close', () => sockets.delete(socket))
    accept()
    void handshake.then(() => {
      if (socket.destroyed) return
      const upstream = connect(peer.address().port, '127.0.0.1')
      upstream.on('error', () => socket.destroy())
      socket.once('close', () => upstream.destroy())
      upstream.once('close', () => socket.destroy())
      socket.pipe(upstream).pipe(socket)
    })
  })
  const consumer = new RuntimeFixture({
    application: { name: consumerName },
    registry: { fixture: { address: zookeeperAddress, pollIntervalMs: 100 } },
    configCenter: { registry: 'fixture', configFile }
  })
  const writeWindow = (period) => java(
    'put-zookeeper-config', zookeeperAddress, consumerName, configFile,
    `shortestResponseSlidePeriod=${period}`
  ).finished()
  try {
    await Promise.all([
      peer.start(), javaProvider.waitFor('DISCOVERY_READY'), writeWindow(60_000)
    ])
    relay.listen(0, '127.0.0.1')
    await once(relay, 'listening')
    const primary = `http://127.0.0.1:${relay.address().port}`
    const alternate = `http://${javaHost}:${port}`
    const urls = [
      `tri://127.0.0.1:${relay.address().port}?weight=100`,
      `tri://${javaHost}:${port}?weight=0`
    ]
    const holder = consumer.idl(service, { ...identity, url: urls })
    const routing = { ...identity, url: urls, loadbalance: 'leastactive' }
    const dialing = consumer.idl(service, routing)
    const dispatched = consumer.idl(service, routing)
    await consumer.start()
    const call = holder.unary({ text: 'held' }, { endpoint: primary })
    void call.catch(() => undefined)
    await Promise.race([accepted, call])
    assert.equal((await dialing.unary({ text: 'dialing' }, { timeoutMs: 2000 })).text, 'java:dialing')
    open()
    await Promise.race([entered, call])
    assert.equal((await dispatched.unary({ text: 'running' })).text, 'java:running')
    complete()
    assert.equal((await call).text, 'js:held')
    assert.equal((await dispatched.unary({ text: 'idle again' })).text, 'js:idle again')

    const responsePolicy = { ...routing, loadbalance: 'shortestresponse' }
    const sample = consumer.idl(service, responsePolicy)
    await sample.unary({ text: 'slow sample' }, { endpoint: primary })
    await sample.unary({ text: 'fast sample' }, { endpoint: alternate })
    const chooser = consumer.idl(service, responsePolicy)
    assert.equal((await chooser.unary({ text: 'shared latency' })).text, 'java:shared latency')
    await writeWindow(90_000)
    await eventually(() => consumer.properties.get([''], 'shortestResponseSlidePeriod') === '90000')
    assert.equal((await chooser.unary({ text: 'new window' })).text, 'js:new window')
  } finally {
    open()
    complete()
    await consumer.close()
    for (const socket of sockets) socket.destroy()
    if (relay.listening) await new Promise((resolve) => relay.close(resolve))
    await Promise.all([peer.close(), javaProvider.stop()])
  }
})

test('managed call policies combine direct addresses, affinity, active calls, latency and request options', async () => {
  const app = `dj-call-policy-${suffix}`
  const providers = ['first', 'second'].map((name) => new RuntimeFixture({
    application: { name: `${app}-${name}` },
    protocol: { tri: { host: '127.0.0.1', port: 0 } }
  }))
  let release
  let entered
  const held = new Promise((resolve) => { release = resolve })
  const started = new Promise((resolve) => { entered = resolve })
  for (const [index, provider] of providers.entries()) provider.exportRoute(service, {
    async unary(input, context) {
      if (input.text === 'block') {
        entered()
        await held
      }
      if (input.text === 'slow' && index === 0) await delay(70)
      if (input.text === 'deadline') await delay(75, undefined, { signal: context.signal })
      const header = context.requestHeader.get('x-policy')
      return { ...input, text: `${index}:${header ?? input.text}` }
    }
  }, { methods: { unary: { executes: 1, timeoutMs: 35 } } })
  const consumer = new RuntimeFixture({ application: { name: app }, reference: { headers: { 'x-base': 'base' } } })
  let pending
  try {
    await Promise.all(providers.map((provider) => provider.start()))
    const urls = providers.map((provider) => `http://127.0.0.1:${provider.address().port}`)
    const client = consumer.idl(service, {
      url: [urls[0], urls[1], urls[0]],
      lazy: false,
      sticky: false,
      methods: { unary: { loadbalance: 'leastactive', headers: { 'x-policy': 'method' } } }
    })
    await consumer.start()
    await eventually(() => consumer.connectionStatus().some(({ state }) => state === 'idle'))
    assert.equal(consumer.subscribe(service, { url: [urls[0], urls[1], urls[0]] }).current().length, 2)
    const raw = createClient(service, createTripleTransport({ baseUrl: urls[0] }))
    await assert.rejects(raw.unary({ text: 'deadline' }), { code: Code.DeadlineExceeded })
    assert.equal((await client.unary({ text: 'header' }, { endpoint: urls[0], headers: { 'x-policy': 'call' } })).text, '0:call')
    await assert.rejects(client.unary({ text: 'unknown' }, { endpoint: 'http://127.0.0.1:1' }), { code: Code.Unavailable })
    pending = client.unary({ text: 'block' }, { endpoint: urls[0] })
    await started
    await assert.rejects(client.unary({ text: 'saturated' }, { endpoint: urls[0] }), { code: Code.ResourceExhausted })
    assert.equal((await client.unary({ text: 'idle' })).text, '1:method')
    release()
    await pending
    const speed = consumer.idl(service, { url: urls, loadbalance: 'shortestresponse' })
    for (const endpoint of urls) await speed.unary({ text: 'slow' }, { endpoint })
    assert.equal((await speed.unary({ text: 'fast' })).text, '1:fast')
    await client.unary({ text: 'sticky' }, { endpoint: urls[1], sticky: true })
    assert.equal((await client.unary({ text: 'sticky' }, { sticky: true })).text, '1:method')
    const hash = consumer.idl(service, { url: urls, loadbalance: 'consistenthash' })
    const placements = new Set()
    for (let i = 0; i < 24; i++) {
      const options = { hashKey: `tenant-${i}` }
      const first = await hash.unary({ text: 'hashed' }, options)
      const second = await hash.unary({ text: 'hashed' }, options)
      assert.equal(first.text, second.text)
      placements.add(first.text)
    }
    assert.equal(placements.size, 2)
    const unresolved = consumer.idl(service, { application: 'not-present' })
    await assert.rejects(unresolved.unary({ text: 'fail-early' }, { waitForReady: false }), { code: Code.Unavailable })
    const unreachable = `http://127.0.0.1:${await freePort()}`
    const failover = consumer.idl(service, {
      url: [unreachable, urls[1]],
      loadbalance: 'roundrobin'
    })
    await assert.rejects(failover.unary({ text: 'failfast' }, { cluster: 'failfast' }), { code: Code.Unavailable })
    assert.equal((await failover.unary({ text: 'failover' })).text, '1:failover')
  } finally {
    release()
    await pending?.catch(() => undefined)
    await Promise.all([...providers.map((provider) => provider.close()), consumer.close()])
  }
})

test('managed references prefer ready connections and apply address exclusions without bypass by pinning', {
  timeout: 35_000
}, async () => {
  const name = `dj-address-policy-${suffix}`
  const identity = { group: name, version: serviceVersion }
  const javaProvider = java('provider-policy', zookeeperAddress, name, 'remote', '-1', name)
  const provider = new RuntimeFixture({
    application: { name: `${name}-node` },
    protocol: { tri: { host: '127.0.0.1', port: 0 } }
  })
  let entered
  let release
  const started = new Promise((resolve) => { entered = resolve })
  const blocked = new Promise((resolve) => { release = resolve })
  provider.exportRoute(service, {
    async unary(input) {
      if (input.text === 'hold') {
        entered()
        await blocked
      }
      return { ...input, text: `node:${input.text}` }
    }
  }, identity)
  const consumer = new RuntimeFixture({
    application: { name: `${name}-consumer` },
    registry: { fixture: { address: zookeeperAddress, pollIntervalMs: 100 } },
    reference: { providedBy: 'provider-that-does-not-exist' },
    connection: { maxConcurrentCallsPerConnection: 1 }
  })
  let pending
  try {
    await Promise.all([provider.start(), consumer.start(), javaProvider.waitFor('DISCOVERY_READY')])
    const directory = consumer.subscribe(service, { ...identity, providedBy: [name] })
    const [javaEndpoint] = await directory.ready(5000)
    assert.equal(javaEndpoint.service.params.deprecated, 'true')
    assert.equal(javaEndpoint.service.params.retries, '1')
    const javaOrigin = javaEndpoint.url
    const nodeOrigin = `http://127.0.0.1:${provider.address().port}`
    const unavailable = `http://127.0.0.1:${await freePort()}`
    const direct = { ...identity, url: [nodeOrigin, javaOrigin], subscribe: false }
    const reference = (options) => consumer.idl(service, { ...direct, ...options })
    const warm = consumer.idl(service, { ...identity, application: name })
    assert.equal((await warm.unary({ text: 'warm' })).text, 'java:warm')
    assert.throws(() => consumer.subscribe(service, { ...identity, subscribe: false }), {
      code: Code.InvalidArgument
    })
    assert.throws(() => consumer.subscribe(service, { ...identity, excludedEndpoints: ['ws://localhost'] }), {
      code: Code.InvalidArgument
    })
    const excluded = consumer.subscribe(service, { ...direct, excludedEndpoints: [nodeOrigin] })
    assert.deepEqual((await excluded.ready()).map(({ url }) => url), [javaOrigin])
    excluded.close()

    const firstAvailable = reference({ cluster: 'available', url: [unavailable, nodeOrigin, javaOrigin] })
    assert.equal((await firstAvailable.unary({ text: 'ready' })).text, 'java:ready')
    assert.equal((await firstAvailable.unary({ text: 'cold-fallback' }, {
      excludedEndpoints: [javaOrigin]
    })).text, 'node:cold-fallback')
    assert.equal((await firstAvailable.unary({ text: 'ordered' })).text, 'node:ordered')

    pending = firstAvailable.unary({ text: 'hold' }, { endpoint: nodeOrigin })
    void pending.catch(() => undefined)
    await Promise.race([started, pending])
    assert.equal((await firstAvailable.unary({ text: 'capacity' })).text, 'java:capacity')
    release()
    assert.equal((await pending).text, 'node:hold')

    const custom = reference({
      loadbalance: ({ service: name, method, attempt, candidates }) => {
        assert.equal(name, service.typeName)
        assert.equal(method, 'Unary')
        assert.equal(attempt, 1)
        assert.deepEqual(candidates.map(({ url }) => url), [nodeOrigin, javaOrigin])
        assert.ok(candidates.every(({ activeCalls, ready }) => activeCalls === 0 && ready))
        return javaOrigin
      }
    })
    assert.equal((await custom.unary({ text: 'custom' })).text, 'java:custom')
    await assert.rejects(custom.unary({ text: 'bad-selector' }, {
      excludedEndpoints: [javaOrigin], loadbalance: () => javaOrigin
    }), { code: Code.InvalidArgument })

    const withExclusions = reference({
      excludedEndpoints: [nodeOrigin], methods: { unary: { excludedEndpoints: [javaOrigin] } }
    })
    await assert.rejects(withExclusions.unary({ text: 'excluded' }), { code: Code.Unavailable })
    await assert.rejects(firstAvailable.unary({ text: 'blocked-pin' }, {
      endpoint: javaOrigin, excludedEndpoints: [javaOrigin], waitForReady: true
    }), { code: Code.Unavailable })

    const prefer = new RuntimeFixture({ application: { name: `${name}-prefer` } })
    try {
      await prefer.start()
      const weighted = prefer.idl(service, {
        ...direct, loadbalance: 'roundrobin', methods: { unary: { preferReady: true } }
      })
      await weighted.unary({ text: 'prime' }, { endpoint: javaOrigin })
      assert.equal((await weighted.unary({ text: 'preferred' })).text, 'java:preferred')
      assert.equal((await weighted.unary({ text: 'cold-allowed' }, { preferReady: false })).text,
        'node:cold-allowed')
    } finally {
      await prefer.close()
    }
  } finally {
    release()
    await pending?.catch(() => undefined)
    await Promise.all([consumer.close(), provider.close(), javaProvider.stop()])
  }
})

test('Java and JS advertise a default load balancer that consumer policy can override', { timeout: 35_000 }, async () => {
  const group = `dj-advertised-balance-${suffix}`
  const identity = { group, version: serviceVersion }
  const registry = { fixture: { address: zookeeperAddress, pollIntervalMs: 100 } }
  const javaName = `${group}-java`
  const javaProvider = java('provider-roundrobin', zookeeperAddress, javaName, 'remote',
    String(await freePort()), group)
  const provider = new RuntimeFixture({
    application: { name: `${group}-js`, metadataType: 'remote' },
    registry,
    protocol: { tri: { host: '127.0.0.1', port: 0 } }
  })
  const app = new RuntimeFixture({ application: { name: `${group}-client` }, registry })
  provider.exportRoute(service, { unary: (request) => ({ text: `js:${request.text}` }) }, {
    ...identity,
    warmupMs: 0,
    loadbalance: 'consistenthash',
    methods: { unary: { loadbalance: 'roundrobin' } }
  })
  try {
    await Promise.all([javaProvider.waitFor('DISCOVERY_READY'), provider.start(), app.start()])
    const subscription = app.subscribe(service, identity)
    await eventually(() => subscription.current().length === 2)
    const [javaEndpoint, jsEndpoint] = [javaName, `${group}-js`].map((name) =>
      subscription.current().find(({ instance }) => instance.application === name))
    assert.equal(javaEndpoint.service.params.loadbalance, 'roundrobin')
    assert.equal(jsEndpoint.service.params.loadbalance, 'consistenthash')
    assert.equal(jsEndpoint.service.params['Unary.loadbalance'], 'roundrobin')
    const configured = app.idl(service, identity)
    const key = { hashKey: 'tenant' }
    const replies = []
    for (let index = 0; index < 4; index++)
      replies.push((await configured.unary({ text: 'advertised' }, key)).text)
    assert.notEqual(replies[0], replies[1])
    assert.deepEqual(replies.slice(2), replies.slice(0, 2))

    const policy = app.idl(service, { ...identity, methods: { unary: { loadbalance: 'consistenthash' } } })
    const first = await policy.unary({ text: 'override' }, key)
    assert.equal((await policy.unary({ text: 'override' }, key)).text, first.text)
    const request = { ...key, loadbalance: 'roundrobin' }
    const left = await policy.unary({ text: 'override' }, request)
    const right = await policy.unary({ text: 'override' }, request)
    assert.notEqual(left.text, right.text)
  } finally {
    await Promise.all([javaProvider.stop(), provider.close(), app.close()])
  }
})

test('live Java and JS exchange adaptive feedback on Triple', { timeout: 45_000 }, async () => {
  const group = `dj-adaptive-wire-${suffix}`
  const identity = { group, version: serviceVersion }
  const registry = { fixture: { address: zookeeperAddress, pollIntervalMs: 100 } }
  const port = await freePort()
  const provider = java('provider', zookeeperAddress, group, 'remote', String(port), group)
  const app = new RuntimeFixture({
    application: { name: `${group}-client` },
    registry
  })
  const jsGroup = `${group}-js`
  const jsProvider = new RuntimeFixture({
    application: { name: jsGroup, metadataType: 'remote' },
    registry,
    protocol: { tri: { host, port: 0 } }
  })
  const key = 'lb_adaptive'
  const requested = []
  jsProvider.exportRoute(service, {
    unary(input, context) {
      requested.push(context.requestHeader.get(key))
      return { ...input, text: `js:${input.text}` }
    }
  }, { group: jsGroup, version: serviceVersion })
  jsProvider.exportRoute(service, {
    unary(input, context) {
      context.responseTrailer.set(key, `curTime:${Date.now()},load:1000000000000`)
      return { ...input, text: `busy:${input.text}` }
    }
  }, identity)
  let javaConsumer
  try {
    await Promise.all([provider.waitFor('DISCOVERY_READY'), app.start(), jsProvider.start()])
    const directory = app.subscribe(service, identity)
    await eventually(() => directory.current().length === 2)
    const javaEndpoint = directory.current().find(({ instance }) => instance.application === group)
    const jsEndpoint = directory.current().find(({ instance }) => instance.application === jsGroup)
    const idl = app.idl(service, identity)
    const hessian = app.java(legacy, { ...identity, encoding: 'wrapper' })
    const json = app.java(legacy, { ...identity, encoding: 'http-json' })
    for (const [name, call] of [
      ['idl', (options) => idl.unary({ text: 'adaptive' }, { ...options, endpoint: javaEndpoint.url })],
      ['hessian', (options) => hessian.describe('adaptive', 2, options)],
      ['json', (options) => json.describe('adaptive', 2, options)]
    ]) {
      const invoke = async (loadbalance) => {
        let header, trailer
        await call({
          timeoutMs: 8000, loadbalance,
          onHeader: (headers) => { header = headers.get(key) },
          onTrailer: (trailers) => { trailer = trailers.get(key) }
        })
        return { header, trailer }
      }
      assert.deepEqual(await invoke('random'), { header: null, trailer: null }, name)
      const adaptive = await invoke('adaptive')
      assert.equal(adaptive.header, null, name)
      if (name === 'json') assert.equal(adaptive.trailer, null)
      else assert.match(adaptive.trailer, /^curTime:\d+,load:-?[\d.]+(?:[Ee][+-]?\d+)?$/, name)
    }

    const adaptive = { loadbalance: 'adaptive', timeoutMs: 8000 }
    assert.equal((await idl.unary({ text: 'sample' }, { ...adaptive, endpoint: jsEndpoint.url })).text, 'busy:sample')
    for (let index = 0; index < 4; index++)
      assert.equal((await idl.unary({ text: 'compare' }, adaptive)).text, 'java:compare')

    javaConsumer = java('consumer-adaptive-feedback', zookeeperAddress, `${group}-java-client`, 'remote', '0', jsGroup)
    assert.equal(await javaConsumer.waitFor('DISCOVERY_OK'), version)
    await javaConsumer.finished()
    assert.deepEqual(requested, ['mem,load', 'mem,load'])
  } finally {
    await Promise.all([javaConsumer?.stop(), provider.stop(), jsProvider.close(), app.close()])
  }
})

test('adaptive picks from provider feedback, ignores old reports, and uses local load without feedback', { timeout: 25_000 }, async () => {
  const name = `dj-adaptive-pick-${suffix}`
  const ports = []
  const loads = [1500, 1]
  const app = new RuntimeFixture({ application: { name } })
  const provider = (index) => {
    const server = new RuntimeFixture({
      application: { name: `${name}-${index}` },
      protocol: { tri: { host: '127.0.0.1', port: 0 } }
    })
    const reply = async (input, context) => {
      assert.equal(context.requestHeader.get('lb_adaptive'), 'mem,load')
      if (index === 1) await delay(35)
      const load = input.text === 'malformed' ? 'unknown' : loads[index]
      const timestamp = input.text === 'old' ? 1 : Date.now()
      context.responseTrailer.set('lb_adaptive', `curTime:${timestamp},load:${load}`)
      return { text: `${index}:${input.text}` }
    }
    server.exportRoute(service, {
      unary: reply,
      async *serverStream(input, context) {
        yield await reply(input, context)
        if (input.text === 'malformed' && index === 0) await delay(200)
      }
    })
    return server
  }
  const providers = [provider(0), provider(1)]
  try {
    await Promise.all([...providers, app].map((server) => server.start()))
    for (const server of providers) ports.push(`http://127.0.0.1:${server.address().port}`)
    const layout = { url: ports, loadbalance: 'adaptive' }
    const client = app.idl(service, layout)
    // Learn using full streaming completion, then use the same service's samples for unary calls.
    for (const endpoint of ports) {
      for await (const _ of client.serverStream({ text: 'prime' }, { endpoint })) { /* drain */ }
    }
    for (let i = 0; i < 4; i++) assert.equal((await client.unary({ text: 'load' })).text, '1:load')

    loads[0] = 1
    await client.unary({ text: 'old' }, { endpoint: ports[0] })
    assert.equal((await client.unary({ text: 'load' })).text, '1:load')
    loads[1] = 1500
    for (const endpoint of ports) await client.unary({ text: 'new' }, { endpoint })
    for (let i = 0; i < 4; i++) assert.equal((await client.unary({ text: 'shift' })).text, '0:shift')

    const local = app.idl(service, layout)
    for (const endpoint of ports) {
      for await (const _ of local.serverStream({ text: 'malformed' }, { endpoint })) { /* drain */ }
    }
    assert.equal((await local.unary({ text: 'malformed' })).text, '0:malformed')
  } finally {
    await Promise.all([...providers, app].map((server) => server.close()))
  }
})

test('consumer actives bounds the queue and releases canceled and expired reservations', async () => {
  const app = `dj-admission-${suffix}`
  const provider = new RuntimeFixture({
    application: { name: app },
    protocol: { tri: { host: '127.0.0.1', port: 0 } }
  })
  const consumer = new RuntimeFixture({ application: { name: app + '-client' } })
  let entered
  let release
  const started = new Promise((resolve) => { entered = resolve })
  const held = new Promise((resolve) => { release = resolve })
  const handled = []
  provider.exportRoute(service, {
    async unary(input) {
      handled.push(input.text)
      if (input.text === 'hold') {
        entered()
        await held
      }
      return input
    }
  })
  let original
  try {
    await provider.start()
    const client = consumer.idl(service, {
      url: `http://127.0.0.1:${provider.address().port}`,
      methods: { unary: { actives: 1 } },
      maxPendingCalls: 1
    })
    await consumer.start()
    original = client.unary({ text: 'hold' })
    await started
    const controller = new AbortController()
    const canceled = assert.rejects(
      client.unary({ text: 'canceled' }, { signal: controller.signal }),
      { code: Code.Canceled }
    )
    await assert.rejects(client.unary({ text: 'queue-full' }), { code: Code.ResourceExhausted })
    controller.abort()
    await canceled
    await assert.rejects(client.unary({ text: 'expired' }, { timeoutMs: 75 }), { code: Code.DeadlineExceeded })
    const next = client.unary({ text: 'next' })
    release()
    assert.equal((await original).text, 'hold')
    assert.equal((await next).text, 'next')
    assert.deepEqual(handled, ['hold', 'next'])
  } finally {
    release()
    await original?.catch(() => undefined)
    await Promise.all([consumer.close(), provider.close()])
  }
})

for (const scope of ['reference', 'endpoint']) test(
  `Java-style consumer actives changes admission for live and queued Triple streams (${scope})`,
  { timeout: 65_000 },
  async () => {
    const address = zookeeperAddress
    const group = `dj-actives-config-${scope}-${suffix}`
    const appName = `${group}-consumer`
    const configFile = `${group}.properties`
    const prefix = `dubbo.reference.${service.typeName}`
    const path = `/dubbo/config/${appName}/${configFile}`
    const registry = { fixture: { address, pollIntervalMs: 100 } }
    const provider = java(
      'provider-load-baseline',
      address,
      group,
      'remote',
      String(await freePort()),
      group
    )
    const writer = await createRegistry(registry.fixture)
    const app = new RuntimeFixture({
      application: { name: appName },
      registry,
      configCenter: { registry: 'fixture', configFile }
    })
    const client = app.idl(service, {
      group,
      version: serviceVersion,
      check: true,
      maxPendingCalls: 2
    })
    const produced = []
    const releases = new Set()
    const stream = (text, options) => {
      let release
      const held = new Promise((resolve) => {
        release = resolve
      })
      releases.add(release)
      const input = async function* () {
        produced.push(text)
        yield { text }
        await held
      }
      const iterator = client
        .bidiStream(input(), options)
        [Symbol.asyncIterator]()
      const first = iterator.next()
      void first.catch(() => undefined)
      return {
        first,
        async finish() {
          release()
          releases.delete(release)
          assert.equal((await iterator.next()).done, true)
        }
      }
    }
    const update = async (property, value) => {
      const contents = Buffer.from(`${prefix}.actives-scope=${scope}\n${property}.actives=${value}`)
      await new Promise((resolve, reject) =>
        writer.client.setData(path, contents, (error) =>
          error ? reject(error) : resolve()
        )
      )
      await eventually(
        () => app.properties.get([property], 'actives') === value
      )
    }
    try {
      const initial = java(
        'put-zookeeper-config',
        address,
        appName,
        configFile,
        `${prefix}.actives-scope=${scope}\ndubbo.consumer.actives=0`
      )
      await Promise.all([
        provider.waitFor('DISCOVERY_READY'),
        writer.start(),
        initial.finished()
      ])
      await app.start()

      const first = stream('first')
      assert.equal((await first.first).value.text, 'java:first')
      const second = stream('second')
      assert.equal((await second.first).value.text, 'java:second')

      await update(prefix, '1')
      const waiting = stream('waiting', { timeoutMs: 8000 })
      const controller = new AbortController()
      const canceled = stream('canceled', { signal: controller.signal })
      await assert.rejects(stream('overflow').first, {
        code: Code.ResourceExhausted
      })
      controller.abort()
      await assert.rejects(canceled.first, { code: Code.Canceled })
      assert.equal(
        (await client.unary({ text: 'independent' })).text,
        'java:independent'
      )
      assert.deepEqual(produced, ['first', 'second'])
      await first.finish()
      await assert.rejects(stream('expired', { timeoutMs: 150 }).first, {
        code: Code.DeadlineExceeded
      })
      assert.deepEqual(produced, ['first', 'second'])

      const invalidated = stream('invalidated', { timeoutMs: 8000 })
      await update(`${prefix}.BidiStream`, '2')
      assert.equal((await waiting.first).value.text, 'java:waiting')
      assert.deepEqual(produced, ['first', 'second', 'waiting'])
      await update(`${prefix}.BidiStream`, 'invalid')
      await assert.rejects(invalidated.first, { code: Code.InvalidArgument })
      await assert.rejects(stream('invalid-new').first, {
        code: Code.InvalidArgument
      })

      await update(`${prefix}.BidiStream`, '0')
      const reopened = stream('reopened')
      assert.equal((await reopened.first).value.text, 'java:reopened')
      await Promise.all([second.finish(), waiting.finish(), reopened.finish()])
      assert.deepEqual(produced, ['first', 'second', 'waiting', 'reopened'])
      await eventually(() => /^LOAD_EXECUTED reopened$/m.test(provider.log()))
      const executed = [
        ...provider.log().matchAll(/^LOAD_EXECUTED (\S+)$/gm)
      ].map((match) => match[1])
      assert.deepEqual(executed, [
        'first',
        'second',
        'independent',
        'waiting',
        'reopened'
      ])
    } finally {
      for (const release of releases) release()
      await Promise.all([app.close(), writer.close(), provider.stop()])
    }
  }
)

test('a saturated HTTP/2 provider is skipped before dispatch without marking it unhealthy', async () => {
  const group = `dj-capacity-${suffix}`
  const registry = {
    fixture: { address: zookeeperAddress, pollIntervalMs: 100 }
  }
  const names = { application: group, group, version: serviceVersion }
  const ports = [await freePort(), await freePort()].sort((a, b) =>
    String(a).localeCompare(String(b))
  )
  const publish = (protocol) =>
    new RuntimeFixture({
      application: { name: group, metadataType: 'remote' },
      registry,
      protocol: { tri: { host: '127.0.0.1', ...protocol } }
    })
  const limited = publish({ port: 0, advertisedPort: ports[0] })
  const standby = publish({ port: ports[1] })
  const app = new RuntimeFixture({
    application: { name: `dj-capacity-client-${suffix}` },
    registry,
    connection: { recoveryInitialDelayMs: 10_000 }
  })
  let release
  const held = new Promise((resolve) => {
    release = resolve
  })
  let limitedCalls = 0
  let standbyCalls = 0
  const peer = createHttp2Server(
    { settings: { maxConcurrentStreams: 1 } },
    dubboNodeAdapter({
      routes(router) {
        router.service(
          service,
          {
            unary(request) {
              limitedCalls++
              return { text: `limited:${request.text}` }
            },
            async *serverStream(request) {
              yield { text: `limited:${request.text}` }
              await held
            }
          },
          { serviceGroup: group, serviceVersion }
        )
      }
    })
  )
  limited.exportRoute(service, {}, names)
  standby.exportRoute(
    service,
    {
      unary(request) {
        standbyCalls++
        return { text: `standby:${request.text}` }
      }
    },
    names
  )
  const limitedUrl = `http://127.0.0.1:${ports[0]}`
  let peerSession
  peer.on('session', (session) => { peerSession = session })
  let subscription
  let stream
  try {
    peer.listen(ports[0], '127.0.0.1')
    await once(peer, 'listening')
    await Promise.all([limited.start(), standby.start(), app.start()])
    subscription = app.subscribe(service, names)
    await eventually(() => subscription.current().length === 2)
    assert.equal(subscription.current()[0].url, limitedUrl)
    const client = app.idl(service, {
      ...names,
      loadbalance: 'roundrobin'
    })
    stream = client.serverStream({ text: 'first' })[Symbol.asyncIterator]()
    assert.equal((await stream.next()).value.text, 'limited:first')
    const direct = app.idl(service, { ...names, url: limitedUrl })
    await assert.rejects(direct.unary({ text: 'full' }), {
      code: Code.ResourceExhausted
    })
    const routed = await client.unary({ text: 'route' }).catch((cause) => {
      throw new Error('the discovered call did not reach the standby', {
        cause
      })
    })
    assert.equal(routed.text, 'standby:route')
    assert.equal(limitedCalls, 0)
    assert.equal(standbyCalls, 1)
    assert.ok(app.connectionStatus().every((status) => !status.retryAt))

    const ready = app.idl(service, {
      ...names, url: limitedUrl, waitForReady: true, actives: 1, maxPendingCalls: 1
    })
    const abort = new AbortController()
    const canceled = assert.rejects(
      ready.unary({ text: 'canceled' }, { signal: abort.signal }),
      { code: Code.Canceled }
    )
    void canceled.catch(() => undefined)
    await delay(30)
    abort.abort()
    await canceled
    await assert.rejects(ready.unary({ text: 'expired' }, { timeoutMs: 100 }), {
      code: Code.DeadlineExceeded
    })
    const released = app.idl(service, { ...names, url: limitedUrl, waitForReady: true })
    const abandoned = assert.rejects(released.unary({ text: 'released' }), {
      code: Code.FailedPrecondition
    })
    void abandoned.catch(() => undefined)
    await delay(30)
    assert.equal(app.release(released), true)
    await abandoned

    const changeLimit = (maxConcurrentStreams) =>
      new Promise((resolve, reject) => {
        peerSession.settings({ maxConcurrentStreams }, (error) => error ? reject(error) : resolve())
      })
    await changeLimit(0)
    const queued = ready.unary({ text: 'queued' }, { timeoutMs: 750 })
    void queued.catch(() => undefined)
    await delay(50)
    await assert.rejects(ready.unary({ text: 'overflow' }), {
      code: Code.ResourceExhausted
    })
    assert.equal(limitedCalls, 0)

    release()
    assert.equal((await stream.next()).done, true)
    assert.equal(limitedCalls, 0)
    await changeLimit(1)
    assert.equal((await queued).text, 'limited:queued')
    const resumed = await direct.unary({ text: 'done' }).catch((cause) => {
      throw new Error('the saturated endpoint did not reopen a slot at EOF', {
        cause
      })
    })
    assert.equal(resumed.text, 'limited:done')
    assert.equal(limitedCalls, 2)
  } finally {
    release()
    subscription?.close()
    await Promise.all([app.close(), limited.close(), standby.close()])
    if (peer.listening) await new Promise((resolve) => peer.close(resolve))
  }
})

test('canceling a Java handshake reservation wakes a queued RPC on the same endpoint', {
  timeout: 35_000
}, async () => {
  const group = `dj-capacity-handshake-${suffix}`
  const identity = { group, version: serviceVersion }
  const javaPort = await freePort()
  const provider = java(
    'provider-load-baseline', zookeeperAddress, group, 'remote', String(javaPort), group
  )
  const sockets = new Set()
  let forward
  const settings = new Promise((resolve) => { forward = resolve })
  const relay = createServer({ pauseOnConnect: true }, (client) => {
    sockets.add(client)
    client.on('error', () => undefined)
    client.once('close', () => sockets.delete(client))
    void settings.then(() => {
      if (client.destroyed) return
      const upstream = connect(javaPort, '127.0.0.1')
      client.once('close', () => upstream.destroy())
      upstream.once('close', () => client.destroy())
      upstream.on('error', () => client.destroy())
      client.pipe(upstream).pipe(client)
    })
  })
  const events = []
  let app
  try {
    relay.listen(0, '127.0.0.1')
    await Promise.all([once(relay, 'listening'), provider.waitFor('DISCOVERY_READY')])
    app = new RuntimeFixture({
      application: { name: group + '-consumer' },
      registry: { fixture: { address: zookeeperAddress, pollIntervalMs: 100 } },
      connection: {
        maxConnections: 1,
        maxConcurrentCallsPerConnection: 1,
        connectTimeoutMs: 4000,
        recoveryInitialDelayMs: 10_000,
        nodeOptions: {
          createConnection(origin) {
            if (Number(origin.port) === javaPort)
              return connect(relay.address().port, '127.0.0.1')
          }
        }
      },
      onEvent: (event) => events.push(event)
    })
    await app.start()
    const subscription = app.subscribe(service, identity)
    const [endpoint] = await subscription.ready(5000)
    const first = app.idl(service, identity)
    const next = app.idl(service, { ...identity, waitForReady: true, maxPendingCalls: 1 })
    const controller = new AbortController()
    const accepted = once(relay, 'connection')
    const canceled = assert.rejects(
      first.unary({ text: 'canceled' }, { signal: controller.signal }),
      { code: Code.Canceled }
    )
    void canceled.catch(() => undefined)
    await accepted
    assert.equal(app.connectionStatus().find(({ url }) => url === endpoint.url).activeCalls, 1)

    const queued = next.unary({ text: 'queued' }, { timeoutMs: 700 })
    void queued.catch(() => undefined)
    await assert.rejects(next.unary({ text: 'overflow' }), { code: Code.ResourceExhausted })
    controller.abort()
    await canceled
    // The queued call should own the still-pending handshake before SETTINGS arrive.
    await delay(0)
    assert.equal(app.connectionStatus().find(({ url }) => url === endpoint.url).activeCalls, 1)
    forward()
    assert.equal((await queued).text, 'java:queued')
    assert.equal(sockets.size, 1)
    assert.deepEqual(
      events.filter(({ type, phase }) => type === 'rpc' && phase === 'complete')
        .map(({ code, attempts }) => [code, attempts]),
      [[Code.ResourceExhausted, 0], [Code.Canceled, 0], [0, 1]]
    )
    await eventually(() => /^LOAD_EXECUTED queued$/m.test(provider.log()))
    assert.deepEqual(
      Array.from(provider.log().matchAll(/^LOAD_EXECUTED (.*)$/gm), ([, call]) => call),
      ['queued']
    )
  } finally {
    forward()
    await app?.close()
    for (const socket of sockets) socket.destroy()
    if (relay.listening) await new Promise((resolve) => relay.close(resolve))
    await provider.stop()
  }
})

test('normal GOAWAY wakes a capacity waiter before the old HTTP/2 stream finishes', async () => {
  let release
  const held = new Promise((resolve) => { release = resolve })
  const streams = []
  const sessions = new Set()
  const peer = createHttp2Server(
    { settings: { maxConcurrentStreams: 1 } },
    dubboNodeAdapter({
      routes(router) {
        router.service(service, {
          unary: (request) => ({ text: 'replacement:' + request.text }),
          async *serverStream(request) {
            yield { text: 'old:' + request.text }
            await held
            yield { text: 'finished:' + request.text }
          }
        })
      }
    })
  )
  peer.on('session', (session) => sessions.add(session))
  peer.on('stream', (stream) => streams.push(stream))
  const app = new RuntimeFixture({
    application: { name: `dj-capacity-goaway-${suffix}` },
    connection: { maxConnections: 1, maxConcurrentCallsPerConnection: 2, recoveryInitialDelayMs: 10_000 }
  })
  try {
    peer.listen(0, '127.0.0.1')
    await once(peer, 'listening')
    await app.start()
    const client = app.idl(service, {
      url: `http://127.0.0.1:${peer.address().port}`,
      waitForReady: true,
      maxPendingCalls: 1
    })
    const original = client.serverStream({ text: 'stream' }, { timeoutMs: 15_000 })[Symbol.asyncIterator]()
    assert.equal((await original.next()).value.text, 'old:stream')
    const waiting = client.unary({ text: 'queued' }, { timeoutMs: 700 })
    void waiting.catch(() => undefined)
    // Let the lower transport report its stream limit and move the RPC into the application queue.
    await delay(0)
    await assert.rejects(client.unary({ text: 'overflow' }), { code: Code.ResourceExhausted })
    const old = streams[0]
    old.session.goaway(http2.NGHTTP2_NO_ERROR, old.id)
    assert.equal((await waiting).text, 'replacement:queued')
    assert.equal(old.closed, false)
    assert.equal(sessions.size, 2)
    release()
    assert.equal((await original.next()).value.text, 'finished:stream')
    assert.equal((await original.next()).done, true)
  } finally {
    release()
    for (const session of sessions) session.destroy()
    await app.close()
    if (peer.listening) await new Promise((resolve) => peer.close(resolve))
  }
})

test('a native RPC deadline is preserved while an application reference waits for HTTP/2 SETTINGS', async () => {
  const sockets = new Set()
  const downstream = createServer((socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  const app = new RuntimeFixture({
    application: { name: `dj-deadline-${suffix}` },
    connection: { connectTimeoutMs: 2_000 }
  })
  try {
    downstream.listen(0, '127.0.0.1')
    await once(downstream, 'listening')
    await app.start()
    const client = app.idl(service, {
      url: `http://127.0.0.1:${downstream.address().port}`
    })
    const accepted = once(downstream, 'connection')
    const signal = AbortSignal.timeout(200)
    const result = assert.rejects(
      client.unary({ text: 'deadline' }, { signal }),
      {
        code: Code.DeadlineExceeded
      }
    )
    await Promise.all([accepted, result])
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(
      client.unary({ text: 'cancel' }, { signal: controller.signal }),
      {
        code: Code.Canceled
      }
    )
  } finally {
    await app.close()
    for (const socket of sockets) socket.destroy()
    if (downstream.listening)
      await new Promise((resolve) => downstream.close(resolve))
  }
})

test(
  'a discovered stream releases its pooled slot without another read after deadline or cancellation',
  { timeout: 20_000 },
  async () => {
    const group = `dj-stream-completion-${suffix}`
    const identity = { group, version: serviceVersion }
    const registry = {
      fixture: { address: zookeeperAddress, pollIntervalMs: 100 }
    }
    const provider = new RuntimeFixture({
      application: { name: group, metadataType: 'remote' },
      registry,
      protocol: { tri: { host: '127.0.0.1', port: 0 } }
    })
    const stopped = new Set()
    provider.exportRoute(
      service,
      {
        unary: (request) => request,
        async *serverStream(request, context) {
          try {
            yield request
            if (!context.signal.aborted) {
              await new Promise((resolve) =>
                context.signal.addEventListener('abort', resolve, { once: true })
              )
            }
          } finally {
            stopped.add(request.text)
          }
        }
      },
      identity
    )
    const events = []
    let cancelOnHeaders
    let connections = 0
    const consumer = new RuntimeFixture({
      application: { name: group + '-client' },
      registry,
      connection: {
        maxConcurrentCallsPerConnection: 1,
        nodeOptions: {
          createConnection(origin) {
            connections++
            return connect(Number(origin.port), origin.hostname)
          }
        }
      },
      onEvent(event) {
        events.push(event)
        if (
          event.type === 'rpc' &&
          event.phase === 'headers' &&
          event.method === 'serverStream'
        ) {
          cancelOnHeaders?.abort()
        }
      }
    })
    const client = consumer.idl(service, { ...identity, check: true })
    const complete = () =>
      events.filter(
        (event) =>
          event.type === 'rpc' &&
          event.method === 'serverStream' &&
          event.phase === 'complete'
      )
    try {
      await provider.start()
      await consumer.start()
      for (const [index, code] of [
        Code.DeadlineExceeded,
        Code.Canceled
      ].entries()) {
        const controller = new AbortController()
        const stream = client
          .serverStream(
            { text: 'paused' },
            {
              timeoutMs: code === Code.DeadlineExceeded ? 500 : 5000,
              signal: controller.signal
            }
          )
          [Symbol.asyncIterator]()
        assert.equal((await stream.next()).value.text, 'paused')
        assert.equal(consumer.connectionStatus()[0].activeCalls, 1)
        if (code === Code.Canceled) controller.abort()
        await eventually(() => complete().length === index + 1, 1500)
        assert.equal(complete()[index].code, code)
        assert.equal(complete()[index].attempts, 1)
        assert.equal(consumer.connectionStatus()[0].activeCalls, 0)
        assert.equal((await client.unary({ text: 'next' })).text, 'next')
        await assert.rejects(stream.next(), { code })
        assert.equal(complete().length, index + 1)
      }
      cancelOnHeaders = new AbortController()
      const canceled = client
        .serverStream(
          { text: 'cancel-at-headers' },
          {
            signal: cancelOnHeaders.signal
          }
        )
        [Symbol.asyncIterator]()
      await assert.rejects(canceled.next(), { code: Code.Canceled })
      assert.deepEqual(
        complete().map(({ code, attempts }) => [code, attempts]),
        [
          [Code.DeadlineExceeded, 1],
          [Code.Canceled, 1],
          [Code.Canceled, 1]
        ]
      )
      assert.equal(consumer.connectionStatus()[0].activeCalls, 0)
      await eventually(() => stopped.has('cancel-at-headers'), 1500)
      assert.equal((await client.unary({ text: 'still-open' })).text, 'still-open')
      assert.equal(connections, 1)
      assert.ok(consumer.connectionStatus().every((status) => !status.retryAt))
    } finally {
      await Promise.all([consumer.close(), provider.close()])
    }
  }
)

test('checked Triple and HTTPS JSON references require handshakes before binding a provider', async () => {
  const sockets = new Set()
  const downstream = createServer((socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  try {
    downstream.listen(0, '127.0.0.1')
    await once(downstream, 'listening')
    const { port } = downstream.address()
    for (const scheme of ['http', 'https']) {
      const app = new RuntimeFixture({
        application: { name: `checked-reference-${scheme}-${suffix}` },
        protocol: { tri: { host: '127.0.0.1', port: 0 } },
        connection: { connectTimeoutMs: 150 }
      })
      app.exportRoute(service, { unary: (request) => request })
      const options = {
        url: `${scheme}://127.0.0.1:${port}`,
        check: true,
        timeoutMs: 1500
      }
      if (scheme === 'https') {
        app.java(legacy, { ...options, encoding: 'http-json' })
      } else app.idl(service, options)
      try {
        await assert.rejects(
          app.start(),
          (error) =>
            error.code === Code.Unavailable &&
            error.message.includes('no reachable endpoint') &&
            (scheme === 'http' || error.cause?.cause?.code === 'ETIMEDOUT')
        )
        assert.equal(app.address(), undefined)
        assert.equal(app.status().state, 'closed')
      } finally {
        await app.close()
      }
    }
  } finally {
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => downstream.close(resolve))
  }
})

test('checked reference readiness verifies a replacement address without sending a business RPC', async () => {
  const name = `checked-rollover-${suffix}`
  const registry = { main: { address: zookeeperAddress, pollIntervalMs: 100 } }
  const options = { application: name, group: name, version: serviceVersion }
  const sockets = new Set()
  const downstream = createServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => undefined)
    socket.once('close', () => sockets.delete(socket))
    if (!accepting) return
    const upstream = connect(replacement.address().port, '127.0.0.1')
    upstream.on('error', () => socket.destroy())
    socket.once('close', () => upstream.destroy())
    socket.pipe(upstream).pipe(socket)
  })
  let accepting = false
  let replacement
  let businessCalls = 0
  const provider = (advertisedPort) => {
    const app = new RuntimeFixture({
      application: { name, metadataType: 'remote' },
      registry,
      protocol: { tri: { host: '127.0.0.1', port: 0, advertisedPort } }
    })
    app.exportRoute(
      service,
      {
        unary(input) {
          businessCalls++
          return input
        }
      },
      options
    )
    return app
  }
  const original = provider()
  const standby = new RuntimeFixture({
    application: { name: `${name}-standby` },
    protocol: { tri: { host: '127.0.0.1', port: 0 } }
  }).exportRoute(service, { unary: (input) => input })
  const consumer = new RuntimeFixture({
    application: { name: `${name}-consumer` },
    registry,
    connection: {
      maxConnections: 1,
      connectTimeoutMs: 220,
      recoveryInitialDelayMs: 60,
      recoveryMaxDelayMs: 240
    }
  })
  const client = consumer.idl(service, { ...options, check: true })
  try {
    downstream.listen(0, '127.0.0.1')
    await once(downstream, 'listening')
    const { port } = downstream.address()
    replacement = provider(port)
    await Promise.all([original.start(), standby.start()])
    const standalone = consumer.idl(service, {
      url: `http://127.0.0.1:${standby.address().port}`,
      check: true
    })
    await consumer.start()
    assert.equal(consumer.status().ready, true)
    const subscription = consumer.subscribe(service, options)
    await replacement.start()
    await eventually(() => subscription.current().length === 2)
    await original.close()
    await eventually(
      () =>
        subscription.current().length === 1 &&
        subscription.current()[0].url.endsWith(`:${port}`)
    )
    assert.equal(consumer.status().ready, false)
    assert.equal(consumer.status().references[0].state, 'unreachable')
    assert.equal(consumer.status().references[1].state, 'available')
    await eventually(() => sockets.size > 0)
    assert.equal(
      (await standalone.unary({ text: 'foreground' })).text,
      'foreground'
    )
    await eventually(() =>
      consumer
        .connectionStatus()
        .some(
          (connection) =>
            connection.url.endsWith(`:${port}`) &&
            connection.retryAt !== undefined
        )
    )
    assert.equal(consumer.status().ready, false)
    assert.equal(businessCalls, 0)

    accepting = true
    await eventually(() => consumer.status().ready)
    assert.equal(consumer.status().references[0].state, 'available')
    assert.equal(businessCalls, 0)
    assert.equal((await client.unary({ text: 'ready' })).text, 'ready')
    assert.equal(businessCalls, 1)
    assert.equal(consumer.connectionStatus().length, 1)
  } finally {
    await Promise.all([
      original.close(),
      replacement?.close(),
      standby.close(),
      consumer.close()
    ])
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => downstream.close(resolve))
  }
})

test('a checked reference retains verification when its idle connection is evicted', async () => {
  const providers = ['first', 'second'].map((id) => {
    const app = new RuntimeFixture({
      application: { name: `checked-capacity-${id}-${suffix}` },
      protocol: { tri: { host: '127.0.0.1', port: 0 } }
    })
    return app.exportRoute(service, {
      unary: (input) => ({ ...input, text: `${id}:${input.text}` })
    })
  })
  const consumer = new RuntimeFixture({
    application: { name: `checked-capacity-consumer-${suffix}` },
    connection: { maxConnections: 1 }
  })
  try {
    await Promise.all(providers.map((app) => app.start()))
    const clients = providers.map((app) =>
      consumer.idl(service, {
        url: `http://127.0.0.1:${app.address().port}`,
        check: true,
        timeoutMs: 3000
      })
    )
    await consumer.start()
    assert.equal(consumer.connectionStatus().length, 1)
    assert.deepEqual(
      consumer.status().references.map((reference) => reference.state),
      ['available', 'available']
    )
    for (const [index, client] of clients.entries()) {
      const id = ['first', 'second'][index]
      assert.equal(
        (await client.unary({ text: 'reachable' })).text,
        `${id}:reachable`
      )
      assert.equal(consumer.status().ready, true)
      assert.equal(consumer.connectionStatus().length, 1)
    }
  } finally {
    await Promise.all([
      consumer.close(),
      ...providers.map((app) => app.close())
    ])
  }
})

test('closing during the startup handshake releases the connection and keeps the provider unbound', async () => {
  const downstream = createServer()
  let socket
  const app = new RuntimeFixture({
    application: { name: `closing-at-start-${suffix}` },
    protocol: { tri: { host: '127.0.0.1', port: 0 } },
    connection: { connectTimeoutMs: 8000 }
  })
  try {
    downstream.listen(0, '127.0.0.1')
    await once(downstream, 'listening')
    app.exportRoute(service, { unary: (request) => request })
    app.idl(service, {
      url: `http://127.0.0.1:${downstream.address().port}`,
      check: true
    })
    const connected = once(downstream, 'connection', {
      signal: AbortSignal.timeout(4000)
    })
    const startup = assert.rejects(
      app.start(),
      (error) => error.code === Code.Canceled
    )
    void startup.catch(() => undefined)
    ;[socket] = await connected
    socket.resume()
    const disconnected = once(socket, 'close')
    await Promise.all([startup, app.close(), disconnected])
    assert.equal(app.status().state, 'closed')
    assert.equal(app.status().ready, false)
    assert.equal(app.address(), undefined)
  } finally {
    socket?.destroy()
    await app.close()
    await new Promise((resolve) => downstream.close(resolve))
  }
})

test(
  'a paused stream to a discovered Java provider releases capacity when its TCP connection resets',
  { timeout: 35_000 },
  async () => {
    const group = `dj-java-stream-reset-${suffix}`
    const identity = { group, version: serviceVersion }
    const registry = {
      fixture: { address: zookeeperAddress, pollIntervalMs: 100 }
    }
    const javaPort = await freePort()
    const provider = java(
      'provider',
      zookeeperAddress,
      group,
      'remote',
      String(javaPort),
      group
    )
    const sockets = new Set()
    const bridge = createServer((socket) => {
      const upstream = connect(javaPort, '127.0.0.1')
      sockets.add(socket)
      socket.once('close', () => {
        sockets.delete(socket)
        upstream.destroy()
      })
      upstream.once('close', () => socket.destroy())
      socket.once('error', () => upstream.destroy())
      upstream.once('error', () => socket.destroy())
      socket.pipe(upstream).pipe(socket)
    })
    const events = []
    const consumer = new RuntimeFixture({
      application: { name: group + '-client' },
      registry,
      connection: {
        maxConcurrentCallsPerConnection: 1,
        failureThreshold: 1,
        recoveryInitialDelayMs: 500,
        nodeOptions: {
          createConnection(origin) {
            if (Number(origin.port) === javaPort)
              return connect(bridge.address().port, '127.0.0.1')
          }
        }
      },
      onEvent(event) {
        events.push(event)
      }
    })
    const client = consumer.idl(service, { ...identity, check: true })
    const completions = () =>
      events.filter(
        (event) =>
          event.type === 'rpc' &&
          event.method === 'serverStream' &&
          event.phase === 'complete'
      )
    try {
      await provider.waitFor('DISCOVERY_READY')
      bridge.listen(0, '127.0.0.1')
      await once(bridge, 'listening')
      await consumer.start()
      const stream = client
        .serverStream({ text: 'reset', count }, { timeoutMs: 8000 })
        [Symbol.asyncIterator]()
      assert.equal((await stream.next()).value.text, 'java:reset')
      assert.equal(consumer.connectionStatus()[0].activeCalls, 1)
      assert.equal(sockets.size, 1)
      for (const socket of sockets) socket.resetAndDestroy()
      await eventually(() => completions().length === 1, 1500)
      assert.equal(consumer.connectionStatus()[0].activeCalls, 0)
      assert.deepEqual(
        completions().map(({ code, attempts }) => [code, attempts]),
        [[Code.Unavailable, 1]]
      )
      await assert.rejects(stream.next(), { code: Code.Unavailable })
      await eventually(
        () =>
          consumer.connectionStatus().some(({ state }) => state === 'idle') &&
          events.some(
            (event) => event.type === 'connection' && event.action === 'recovered'
          ),
        3000
      )
      assert.deepEqual(
        events
          .filter(({ type }) => type === 'connection')
          .map(({ action }) => action),
        ['quarantined', 'recovered']
      )
      assert.equal(
        (await client.unary({ text: 'recovered' })).text,
        'java:recovered'
      )
      assert.equal(completions().length, 1)
    } finally {
      await consumer.close()
      for (const socket of sockets) socket.destroy()
      await Promise.all([
        provider.stop(),
        bridge.listening && new Promise((resolve) => bridge.close(resolve))
      ])
    }
  }
)

test('waitForReady waits for a discovered Java provider to recover before dispatch', { timeout: 35_000 }, async () => {
  const group = `dj-java-wait-ready-${suffix}`
  const identity = { group, version: serviceVersion }
  const javaPort = await freePort()
  const provider = java('provider', zookeeperAddress, group, 'remote', String(javaPort), group)
  const sockets = new Set()
  let reachable = false
  const proxyConnection = (socket) => {
    if (!reachable) {
      socket.destroy()
      return
    }
    const upstream = connect(javaPort, '127.0.0.1')
    sockets.add(socket)
    socket.once('close', () => {
      sockets.delete(socket)
      upstream.destroy()
    })
    upstream.once('close', () => socket.destroy())
    socket.once('error', () => upstream.destroy())
    upstream.once('error', () => socket.destroy())
    socket.pipe(upstream).pipe(socket)
  }
  const bridge = createServer(proxyConnection)
  const jsonBridge = createServer(proxyConnection)
  const events = []
  const app = new RuntimeFixture({
    application: { name: group + '-client' },
    registry: { fixture: { address: zookeeperAddress, pollIntervalMs: 100 } },
    connection: {
      failureThreshold: 1,
      recoveryInitialDelayMs: 100,
      nodeOptions: {
        createConnection(origin) {
          if (Number(origin.port) === javaPort)
            return connect(bridge.address().port, '127.0.0.1')
        }
      }
    },
    onEvent(event) { events.push(event) }
  })
  try {
    await provider.waitFor('DISCOVERY_READY')
    bridge.listen(0, '127.0.0.1')
    await once(bridge, 'listening')
    await app.start()
    const subscription = app.subscribe(service, identity)
    await subscription.ready(5000)
    const client = app.idl(service, {
      ...identity, methods: { unary: { waitForReady: true } }
    })
    const call = client.unary({ text: 'waited' }, {
      cluster: 'failfast', timeoutMs: 6000
    })
    void call.catch(() => undefined)
    await eventually(() => app.connectionStatus().some(({ retryAt }) => retryAt), 2000)
    await assert.rejects(client.unary({ text: 'skip' }, { waitForReady: false }), {
      code: Code.Unavailable
    })
    const abort = new AbortController()
    const canceled = assert.rejects(
      client.unary({ text: 'abort' }, { waitForReady: true, signal: abort.signal }),
      { code: Code.Canceled }
    )
    void canceled.catch(() => undefined)
    await delay(50)
    abort.abort()
    await canceled
    await assert.rejects(client.unary({ text: 'expired' }, {
      waitForReady: true, timeoutMs: 100
    }), { code: Code.DeadlineExceeded })
    assert.deepEqual(events.filter(({ type, phase }) => type === 'rpc' && phase === 'complete')
      .map(({ code, attempts }) => [code, attempts]), [
      [Code.Unavailable, 0], [Code.Canceled, 0], [Code.DeadlineExceeded, 0]
    ])
    reachable = true
    assert.equal((await call).text, 'java:waited')
    assert.deepEqual(events.filter(({ type, phase, code }) => type === 'rpc' && phase === 'complete' && code === 0)
      .map(({ attempts }) => attempts), [1])

    const jsonPort = await freePort()
    const jsonUrl = `http://127.0.0.1:${jsonPort}`
    const json = app.java(legacy, { ...identity, url: jsonUrl, encoding: 'http-json' })
    const jsonCall = json.describe('json-ready', 7, {
      waitForReady: true, cluster: 'failfast', timeoutMs: 6000
    })
    void jsonCall.catch(() => undefined)
    await eventually(() => app.connectionStatus().some(({ url, retryAt }) => url === jsonUrl && retryAt), 2000)
    jsonBridge.listen(jsonPort, '127.0.0.1')
    await once(jsonBridge, 'listening')
    assert.equal(await jsonCall, 'json-ready:7')
    assert.deepEqual(events.filter(({ type, method }) => type === 'rpc' && method === 'describe')
      .map(({ code, attempts }) => [code, attempts]), [[0, 1]])
  } finally {
    await app.close()
    for (const socket of sockets) socket.destroy()
    await Promise.all([
      provider.stop(),
      bridge.listening && new Promise((resolve) => bridge.close(resolve)),
      jsonBridge.listening && new Promise((resolve) => jsonBridge.close(resolve))
    ])
  }
})

test(
  'Java rolling shutdown withdraws the old endpoint and preserves the admitted stream outcome',
  { timeout: 50_000 },
  async () => {
    const name = `dj-java-drain-${suffix}`
    const registry = {
      main: { address: zookeeperAddress, pollIntervalMs: 100 }
    }
    const events = []
    const consumer = new RuntimeFixture({
      application: { name: name + '-reader' },
      registry,
      onEvent: (event) => events.push(event)
    })
    const ports = [await freePort(), await freePort()]
    const qosPort = version === '3.3.7' ? await freePort() : undefined
    const providers = [
      java(
        qosPort ? 'provider-graceful' : 'provider',
        zookeeperAddress,
        name,
        'remote',
        String(ports[0]),
        name,
        ...(qosPort ? [String(qosPort)] : [])
      ),
      java('provider', zookeeperAddress, name, 'remote', String(ports[1]), name)
    ]
    let messages
    try {
      await Promise.all(
        providers.map((provider) => provider.waitFor('DISCOVERY_READY'))
      )
      const identity = { group: name, version: serviceVersion }
      const client = consumer.idl(service, {
        ...identity,
        check: true,
        timeoutMs: 8000
      })
      await consumer.start()
      assert.equal(consumer.status().ready, true)
      const subscription = consumer.subscribe(service, identity)
      await eventually(() => subscription.current().length === 2)
      const old = subscription
        .current()
        .find((item) => item.service.port === ports[0])
      assert.ok(old)
      messages = consumer
        .idl(service, { ...identity, url: old.url })
        .serverStream({ text: 'draining', count }, { timeoutMs: 12000 })
        [Symbol.asyncIterator]()
      assert.equal((await messages.next()).value.count, count)
      const stopped = qosPort ? undefined : providers[0].stop()
      if (qosPort) {
        const offline = await fetch(
          `http://127.0.0.1:${qosPort}/gracefulShutdown`
        )
        assert.ok(offline.ok, await offline.text())
      }
      let streamCode = 0
      try {
        assert.equal((await messages.next()).value.count, count + 1n)
        assert.equal((await messages.next()).done, true)
      } catch (error) {
        if (qosPort || ![Code.Canceled, Code.Unavailable].includes(error.code))
          throw error
        streamCode = error.code
      }
      await stopped
      await eventually(() => subscription.current().length === 1)
      assert.equal(subscription.current()[0].service.port, ports[1])
      if (qosPort)
        assert.ok(
          events.some(
            (event) =>
              event.type === 'goaway' &&
              event.url === old.url &&
              event.errorCode === 0 &&
              event.lastStreamId >= 1
          )
        )
      assert.equal(
        (await client.unary({ text: 'replacement' })).text,
        'java:replacement'
      )
      assert.ok(
        events.some(
          (event) =>
            event.type === 'rpc' &&
            event.phase === 'complete' &&
            event.method === 'serverStream' &&
            event.code === streamCode
        )
      )
    } finally {
      await messages?.return()
      await Promise.all([
        consumer.close(),
        ...providers.map((provider) => provider.stop())
      ])
    }
  }
)

const loadRate = process.env.DUBBO_INTEROP_LOAD_RPS
const loadWindow = Number(process.env.DUBBO_INTEROP_LOAD_WINDOW_MS ?? 5000)

for (const registryType of ['ZooKeeper', 'Nacos']) {
  test(
    `${registryType} measures canary withdrawal under sustained Triple calls`,
    {
      skip:
        (!loadRate &&
          'set DUBBO_INTEROP_LOAD_RPS to enable the load baseline') ||
        (registryType === 'Nacos' &&
          !nacosAddress &&
          'set DUBBO_NACOS_ADDRESS to test a running Nacos server'),
      timeout:
        60_000 +
        (Number.isSafeInteger(loadWindow) && loadWindow > 0
          ? 3 * loadWindow
          : 0)
    },
    async (t) => {
      const rate = Number(loadRate)
      const maxInFlight = Number(
        process.env.DUBBO_INTEROP_LOAD_MAX_IN_FLIGHT ?? 64
      )
      assert.ok(
        Number.isInteger(rate) && rate >= 1 && rate <= 1000,
        'DUBBO_INTEROP_LOAD_RPS must be an integer from 1 to 1000'
      )
      assert.ok(
        Number.isSafeInteger(loadWindow) && loadWindow > 0,
        'DUBBO_INTEROP_LOAD_WINDOW_MS must be a positive integer'
      )
      assert.ok(
        Number.isSafeInteger(maxInFlight) && maxInFlight > 0,
        'DUBBO_INTEROP_LOAD_MAX_IN_FLIGHT must be a positive integer'
      )
      // Allow two cycles of the 100:10 round robin at very low request rates.
      const sampleTimeout = Math.max(7000, Math.ceil(22_000 / rate))
      const address = registryType === 'Nacos' ? nacosAddress : zookeeperAddress
      const registry = discoveryRegistryOptions(address)
      const group = `load-${registryType.toLowerCase()}-${suffix}`
      const javaName = `${group}-java`
      const jsName = `${group}-js`
      const identity = { group, version: serviceVersion }
      const javaProvider = java(
        'provider-load-baseline',
        address,
        javaName,
        'remote',
        String(await freePort()),
        group
      )
      let load
      let stopWatching
      const consumer = new RuntimeFixture({
        application: { name: group + '-consumer' },
        ...registry,
        onEvent: (event) => load?.observe('consumer', event)
      })
      const candidate = new RuntimeFixture({
        application: { name: jsName, metadataType: 'remote' },
        ...registry,
        protocol: { tri: { host, port: 0, httpJson: false } },
        onEvent: (event) => load?.observe('candidate', event)
      })
      const received = new Set()
      let duplicates = 0
      candidate.exportRoute(
        service,
        {
          unary: (message) => {
            if (received.has(message.text)) duplicates++
            received.add(message.text)
            return { ...message, text: 'js:' + message.text }
          }
        },
        { ...identity, warmupMs: 0, weight: 10 }
      )
      try {
        assert.equal(await javaProvider.waitFor('DISCOVERY_READY'), version)
        const client = consumer.idl(service, {
          ...identity,
          check: true,
          loadbalance: 'roundrobin',
          idempotent: false,
          retries: 0,
          timeoutMs: 2500
        })
        await consumer.start()
        const subscription = consumer.subscribe(service, identity)
        assert.deepEqual(
          (await subscription.ready()).map((item) => item.instance.application),
          [javaName]
        )
        let publicationStarted
        let withdrawalStarted
        let publishedMs
        let withdrawnMs
        stopWatching = subscription.watch((endpoints) => {
          const hasCandidate = endpoints.some(
            (item) => item.instance.application === jsName
          )
          const hasJava = endpoints.some(
            (item) => item.instance.application === javaName
          )
          if (hasCandidate && hasJava && publicationStarted !== undefined)
            publishedMs ??= performance.now() - publicationStarted
          if (!hasCandidate && hasJava && withdrawalStarted !== undefined)
            withdrawnMs ??= performance.now() - withdrawalStarted
        })
        load = sampleRpcLoad({
          rate,
          maxInFlight,
          async call(text) {
            const reply = await client.unary({ text, count })
            assert.equal(reply.count, count)
            if (reply.text === 'java:' + text) return 'java'
            assert.equal(reply.text, 'js:' + text)
            return 'js'
          }
        })

        load.setPhase('baseline')
        await delay(loadWindow, undefined, { signal: t.signal })
        await eventually(
          () => load.served('baseline', 'java') > 0,
          sampleTimeout
        )

        load.setPhase('publication')
        publicationStarted = performance.now()
        await candidate.start()
        await eventually(() => publishedMs !== undefined)
        await eventually(
          () => load.served('publication', 'js') > 0,
          sampleTimeout
        )

        load.setPhase('canary')
        await delay(loadWindow, undefined, { signal: t.signal })
        await eventually(
          () =>
            load.served('canary', 'java') > 0 && load.served('canary', 'js') > 0,
          sampleTimeout
        )

        load.setPhase('withdrawal')
        withdrawalStarted = performance.now()
        await candidate.close()
        const shutdownMs = performance.now() - withdrawalStarted
        await eventually(() => withdrawnMs !== undefined)
        assert.deepEqual(
          subscription.current().map((item) => item.instance.application),
          [javaName]
        )

        load.setPhase('rollback')
        await delay(loadWindow, undefined, { signal: t.signal })
        await eventually(
          () => load.served('rollback', 'java') > 0,
          sampleTimeout
        )
        const report = await load.stop()
        const javaReplies = Object.values(report.phases).reduce(
          (total, phase) => total + phase.replies.java,
          0
        )
        let javaExecutions
        await eventually(() => {
          javaExecutions = Array.from(
            javaProvider.log().matchAll(/^LOAD_EXECUTED ([0-9]+)$/gm),
            (match) => match[1]
          )
          return javaExecutions.length >= javaReplies
        }, 2000)
        const executions = [...received, ...javaExecutions]
        t.diagnostic(
          JSON.stringify({
            registry: registryType,
            java: version,
            rate,
            maxInFlight,
            windowMs: loadWindow,
            publishedMs,
            withdrawnMs,
            shutdownMs,
            duplicateExecutions: duplicates + executions.length - new Set(executions).size,
            ...report
          })
        )
        // Ordinary retries are disabled. The peer can explicitly refuse an
        // unprocessed unary during drain, which permits one transparent replay.
        assert.ok(report.maxAttempts >= 1 && report.maxAttempts <= 2)
        assert.equal(duplicates, 0)
        assert.equal(new Set(executions).size, executions.length)
        assert.ok(report.phases.baseline.replies.java > 0)
        assert.ok(report.phases.canary.replies.java > 0)
        assert.ok(report.phases.canary.replies.js > 0)
        assert.ok(
          report.phases.canary.replies.js < report.phases.canary.replies.java,
          'the canary must receive a minority of the traffic'
        )
        assert.ok(report.phases.rollback.replies.java > 0)
        assert.equal(report.phases.rollback.replies.js, 0)
      } finally {
        stopWatching?.()
        await load?.stop().catch(() => undefined)
        await Promise.all([
          consumer.close(),
          candidate.close(),
          javaProvider.stop()
        ])
      }
    }
  )
}

test('HTTP/1.1 keep-alive requests drain up to the application shutdown deadline', async () => {
  const events = []
  const app = new RuntimeFixture({
    application: { name: 'http1-drain-' + suffix },
    protocol: { tri: { host: '127.0.0.1', port: 0 } },
    shutdownTimeoutMs: 100,
    onEvent: (event) => events.push(event)
  })
  const agent = new Agent({ keepAlive: true, maxSockets: 1 })
  let entered, release
  const admitted = new Promise((resolve) => {
    entered = resolve
  })
  const gate = new Promise((resolve) => {
    release = resolve
  })
  app.exportRoute(service, {
    async unary(value) {
      if (value.text === 'hold') {
        entered()
        await gate
      }
      return value
    }
  })
  const post = (port, text) =>
    new Promise((resolve, reject) => {
      const call = request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          agent,
          path: `/${service.typeName}/Unary`,
          headers: { 'Content-Type': 'application/json' }
        },
        (response) => {
          response.resume()
          response.on('end', () =>
            resolve({ status: response.statusCode, reused: call.reusedSocket })
          )
          response.on('error', reject)
        }
      )
      call.on('error', reject)
      call.end(JSON.stringify({ text }))
    })
  try {
    await app.start()
    const port = app.address().httpJsonPort
    assert.equal((await post(port, 'warm')).status, 200)
    assert.deepEqual(await post(port, 'reuse'), { status: 200, reused: true })
    const hanging = post(port, 'hold')
    void hanging.catch(() => undefined)
    await admitted
    const closing = app.close()
    assert.equal(app.status().ready, false)
    const additional = post(port, 'late')
    void additional.catch(() => undefined)
    await closing
    await assert.rejects(hanging)
    await assert.rejects(additional)
    assert.ok(
      events.some(
        (event) => event.type === 'shutdown' && event.reason === 'deadline'
      )
    )
    assert.equal(app.status().state, 'closed')
  } finally {
    release()
    agent.destroy()
    await app.close()
  }
})

async function createTlsFixture(directory, hostname, withClient = false) {
  const file = (name) => join(directory, name)
  const openssl = (...args) => execFileSync(executable('openssl'), args, { stdio: 'pipe' })
  const selfSigned = (name, commonName) =>
    openssl(
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=' + commonName,
      '-keyout',
      file(name + '.key'),
      '-out',
      file(name + '.pem')
    )
  selfSigned('ca', 'Dubbo interop test root')
  if (withClient) selfSigned('client', 'Dubbo interop Java client')
  openssl(
    'req',
    '-new',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-subj',
    '/CN=' + hostname,
    '-keyout',
    file('provider.key'),
    '-out',
    file('provider.csr')
  )
  const issueCertificate = async (name, altNames, serial) => {
    const extensions = file(name + '.ext')
    const certificate = file(name + '.pem')
    await writeFile(
      extensions,
      `subjectAltName=${altNames}\nextendedKeyUsage=serverAuth\n`
    )
    openssl(
      'x509',
      '-req',
      '-in',
      file('provider.csr'),
      '-days',
      '1',
      '-CA',
      file('ca.pem'),
      '-CAkey',
      file('ca.key'),
      '-set_serial',
      String(serial),
      '-extfile',
      extensions,
      '-out',
      certificate
    )
    return readFile(certificate)
  }
  return {
    file,
    ca: await readFile(file('ca.pem')),
    key: await readFile(file('provider.key')),
    issueCertificate
  }
}

test('managed references isolate TLS profiles on the same Java endpoint', { timeout: 50_000 }, async (t) => {
  const tlsDir = await mkdtemp(join(buildDirectory, 'reference-tls-'))
  const hostname = 'reference.dubbo-test.local'
  const name = `dj-reference-tls-${suffix}`
  const port = await freePort()
  const identity = {
    group: name,
    version: serviceVersion
  }
  let provider
  let app
  let mutual
  const hasCause = (code) => (error) => {
    for (let cause = error; cause instanceof Error; cause = cause.cause) {
      if (cause.code === code) return true
    }
    return false
  }
  try {
    const { file, ca, key, issueCertificate } = await createTlsFixture(tlsDir, hostname, true)
    const cert = await issueCertificate('provider', `DNS:${hostname}`, 1)
    provider = java(
      'provider', zookeeperAddress, name, 'remote', String(port), name,
      file('provider.pem'), file('provider.key')
    )
    const [address, publishedPort] = (await provider.waitFor('DISCOVERY_ENDPOINT')).split(' ')
    const url = `https://${address.includes(':') ? `[${address}]` : address}:${publishedPort}`
    const sharedTls = { ca, servername: hostname }
    const check = { check: true, checkTimeoutMs: 15_000 }
    app = new RuntimeFixture({
      application: { name: `${name}-consumer` },
      registry: { fixture: { address: zookeeperAddress, pollIntervalMs: 100 } },
      discovery: { requireTls: true },
      connection: { tls: { ca: [] }, recoveryInitialDelayMs: 3000 },
      reference: { tls: sharedTls }
    })
    const trusted = app.idl(service, {
      application: name, ...identity, ...check
    })
    const hessian = app.java(legacy, { ...identity, ...check, url, encoding: 'wrapper' })
    const json = app.java(legacy, {
      ...identity, ...check, url, encoding: 'http-json', httpOptions: { agent: false }
    })
    await app.start()
    assert.equal((await trusted.unary({ text: 'protobuf' })).text, 'java:protobuf')
    assert.equal(await hessian.describe('hessian', 1), 'hessian:1')
    assert.equal(await json.describe('json', 2), 'json:2')
    assert.deepEqual(
      app.connectionStatus().filter(({ httpVersion }) => httpVersion === '2').map((entry) => entry.url),
      [url]
    )

    const wrongName = app.idl(service, {
      ...identity, url, tls: { ca, servername: 'wrong.dubbo-test.local' }
    })
    await assert.rejects(wrongName.unary({ text: 'wrong name' }), hasCause('ERR_TLS_CERT_ALTNAME_INVALID'))
    assert.equal(app.status().ready, true)
    assert.equal((await trusted.unary({ text: 'still trusted' })).text, 'java:still trusted')
    const failed = () => app.connectionStatus().filter(({ retryAt, httpVersion }) => retryAt && httpVersion === '2')
    assert.equal(failed().length, 1)
    app.release(wrongName)
    assert.equal(failed().length, 0)

    const inheritedTls = { servername: hostname }
    const inherited = app.idl(service, { ...identity, url, tls: inheritedTls })
    const jsonInherited = app.java(legacy, {
      ...identity, url, encoding: 'http-json', tls: inheritedTls, httpOptions: { agent: false }
    })
    await assert.rejects(inherited.unary({ text: 'no default CA' }), hasCause('UNABLE_TO_VERIFY_LEAF_SIGNATURE'))
    await assert.rejects(jsonInherited.describe('no default CA', 0), hasCause('UNABLE_TO_VERIFY_LEAF_SIGNATURE'))
    app.rotateClientTls({ ca })
    assert.equal((await inherited.unary({ text: 'new default CA' })).text, 'java:new default CA')
    assert.equal(await jsonInherited.describe('new default CA', 1), 'new default CA:1')
    assert.equal(await hessian.describe('reference CA', 3), 'reference CA:3')
    assert.equal(await json.describe('reference CA', 4), 'reference CA:4')

    const clientCert = await readFile(file('client.pem'))
    const clientKey = await readFile(file('client.key'))
    mutual = new RuntimeFixture({
      application: { name: `${name}-mutual` },
      protocol: { tri: {
        host: '127.0.0.1', port: 0,
        tls: { key, cert, ca: clientCert, requestCert: true, rejectUnauthorized: true }
      } }
    })
    let executions = 0
    mutual.exportRoute(service, { unary(input) { executions++; return input } }, identity)
    await mutual.start()
    const target = { ...identity, url: `https://127.0.0.1:${mutual.address().port}` }
    const withIdentity = app.idl(service, {
      ...target, tls: { ...sharedTls, cert: clientCert, key: clientKey }
    })
    const withoutIdentity = app.idl(service, target)
    assert.equal((await withIdentity.unary({ text: 'client identity' })).text, 'client identity')
    await assert.rejects(withoutIdentity.unary({ text: 'no client identity' }), { code: Code.Unavailable })
    assert.equal((await withIdentity.unary({ text: 'client identity again' })).text, 'client identity again')
    assert.equal(executions, 2)
  } catch (error) {
    for (let cause = error; cause instanceof Error; cause = cause.cause) {
      t.diagnostic(`${cause.code ?? cause.name}: ${cause.message}`)
    }
    throw error
  } finally {
    await Promise.all([app?.close(), mutual?.close(), provider?.stop()])
    await rm(tlsDir, { recursive: true, force: true })
  }
})

test(
  'JS verifies discovery, Triple and HTTP JSON over Java TLS and JS TLS ingress',
  {
    timeout: 65_000
  },
  async () => {
    const tlsDir = await mkdtemp(join(buildDirectory, 'discovery-tls-'))
    const applications = []
    const ingressSockets = new Set()
    const jsonSockets = new Set()
    let provider
    let ingress
    let jsonServer
    let jsonAgent
    let mutualServer
    let mutualAgent
    try {
      const { file, ca, key, issueCertificate } = await createTlsFixture(
        tlsDir,
        'dubbo-test.local'
      )
      const altNames = 'DNS:dubbo-test.local,IP:' + host
      const cert = await issueCertificate('provider', altNames, 1)
      const name = `dj-java-tls-${suffix}`
      const media = process.env.DUBBO_TEST_TRIPLE_MEDIA === '1'
      provider = spawnJava([
        'provider',
        zookeeperAddress,
        name,
        'local',
        String(await freePort()),
        name,
        file('provider.pem'),
        file('provider.key')
      ], undefined, { media })
      await provider.waitFor('DISCOVERY_READY')
      const consumer = new RuntimeFixture({
        application: { name: name + '-reader' },
        registry: { main: { address: zookeeperAddress, pollIntervalMs: 150 } },
        connection: { tls: { ca, servername: 'dubbo-test.local' } },
        discovery: { requireTls: true }
      })
      applications.push(consumer)
      const identity = {
        group: name,
        version: serviceVersion,
        timeoutMs: 7000,
        check: true
      }
      const client = consumer.idl(service, identity)
      const javaClient = consumer.java(legacy, {
        ...identity,
        encoding: 'http-json'
      })
      await consumer.start()
      assert.equal(
        (await client.unary({ text: 'tls', count })).text,
        'java:tls'
      )
      assert.equal(await javaClient.describe('TLS', 2), 'TLS:2')
      if (media) {
        const h1 = consumer.idl(service, { ...identity, httpVersion: '1.1', contentType: 'application/json' })
        assert.equal((await h1.unary({ text: 'secure' })).text, 'java:secure')
        const explicit = consumer.java(legacy, { ...identity, contentType: 'application/triple+wrapper' })
        assert.equal(await explicit.describe('secure', 3), 'secure:3')
      }
      const [endpoint] = await consumer.subscribe(service, identity).ready()
      assert.equal(new URL(endpoint.url).protocol, 'https:')
      consumer.rotateClientTls({ ca: [] })
      assert.equal(consumer.status().ready, false)
      await assert.rejects(client.unary({ text: 'revoked' }), { code: Code.Unavailable })
      await assert.rejects(javaClient.describe('revoked', 2), { code: Code.Unavailable })
      consumer.rotateClientTls({ ca })
      assert.equal((await client.unary({ text: 'new TLS' })).text, 'java:new TLS')
      assert.equal(await javaClient.describe('new TLS', 2), 'new TLS:2')
      await eventually(() => consumer.status().ready && consumer.connectionStatus().every(({ retryAt }) => !retryAt))
      const hasCause = (code) => (error) => {
        for (let cause = error; cause instanceof Error; cause = cause.cause) {
          if (cause.code === code) return true
        }
        return false
      }
      for (const [tls, code] of [
        [{ ca, servername: 'other.test' }, 'ERR_TLS_CERT_ALTNAME_INVALID'],
        [{}, 'UNABLE_TO_VERIFY_LEAF_SIGNATURE']
      ]) {
        const invalid = new RuntimeFixture({
          application: { name: name + '-invalid' },
          connection: { tls }
        })
        applications.push(invalid)
        invalid.idl(service, { url: endpoint.url, check: true })
        await assert.rejects(invalid.start(), hasCause(code))
      }

      const referenceOptions = {
        url: endpoint.url,
        group: name,
        version: serviceVersion,
        encoding: 'http-json',
        check: true,
        httpOptions: { ca, servername: 'dubbo-test.local' }
      }
      const direct = new RuntimeFixture({ application: { name: name + '-direct' } })
      applications.push(direct)
      const directClient = direct.java(legacy, referenceOptions)
      await direct.start()
      assert.equal(
        await directClient.describe('reference CA', 3),
        'reference CA:3'
      )
      direct.rotateClientTls({ ca: [] })
      assert.equal(await directClient.describe('reference CA', 4), 'reference CA:4')

      let jsonRequests = 0
      jsonServer = createHttpsServer({ key, cert }, (_request, response) => {
        jsonRequests++
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('"ok"')
      })
      jsonServer.on('secureConnection', (socket) => {
        jsonSockets.add(socket)
        socket.once('close', () => jsonSockets.delete(socket))
      })
      jsonServer.listen(0, '127.0.0.1')
      await once(jsonServer, 'listening')
      jsonAgent = new HttpsAgent({ keepAlive: true, maxCachedSessions: 0 })
      const jsonOptions = {
        ...referenceOptions,
        url: `https://dubbo-test.local:${jsonServer.address().port}`,
        httpOptions: {
          ca,
          agent: jsonAgent,
          family: 4,
          lookup: (_host, _options, callback) => callback(null, '127.0.0.1', 4)
        }
      }
      const untrustedOptions = {
        ...jsonOptions,
        httpOptions: { ...jsonOptions.httpOptions, ca: [] }
      }
      const jsonConsumer = new RuntimeFixture({
        application: { name: name + '-json' },
        connection: {
          maxConnections: 1,
          recoveryInitialDelayMs: 80,
          recoveryMaxDelayMs: 320
        }
      })
      applications.push(jsonConsumer)
      const trusted = jsonConsumer.java(legacy, jsonOptions)
      const handshake = once(jsonServer, 'secureConnection')
      await jsonConsumer.start()
      await handshake
      assert.equal(jsonRequests, 0)
      const untrusted = jsonConsumer.java(legacy, {
        ...untrustedOptions,
        check: false
      })
      await assert.rejects(
        untrusted.describe('bad CA', 1),
        hasCause('UNABLE_TO_VERIFY_LEAF_SIGNATURE')
      )
      assert.ok(jsonConsumer.connectionStatus().some(({ retryAt }) => retryAt))
      assert.equal(jsonConsumer.status().ready, true)
      assert.equal(await trusted.describe('valid CA', 1), 'ok')
      assert.equal(jsonRequests, 1)
      assert.ok(jsonConsumer.release(untrusted))
      assert.ok(
        jsonConsumer.connectionStatus().every(({ retryAt }) => !retryAt)
      )

      const caKey = await readFile(file('ca.key'))
      jsonServer.setSecureContext({ key: caKey, cert: ca })
      for (const socket of jsonSockets) socket.destroy()
      await eventually(() => !Object.keys(jsonAgent.freeSockets).length)
      await assert.rejects(
        trusted.describe('changed identity', 1),
        hasCause('ERR_TLS_CERT_ALTNAME_INVALID')
      )
      assert.equal(jsonConsumer.status().ready, false)
      jsonServer.setSecureContext({ key, cert })
      await eventually(() => jsonConsumer.status().ready)
      assert.equal(jsonRequests, 1)

      const checked = new RuntimeFixture({ application: { name: name + '-checked' } })
      applications.push(checked)
      checked.java(legacy, jsonOptions)
      checked.java(legacy, untrustedOptions)
      await assert.rejects(
        checked.start(),
        hasCause('UNABLE_TO_VERIFY_LEAF_SIGNATURE')
      )
      assert.equal(jsonRequests, 1)

      mutualServer = createHttpsServer(
        {
          key,
          cert,
          ca,
          requestCert: true,
          rejectUnauthorized: true,
          minVersion: 'TLSv1.3'
        },
        () => assert.fail('a TLS probe sent an HTTP request')
      )
      mutualServer.listen(0, '127.0.0.1')
      await once(mutualServer, 'listening')
      let mutualLookups = 0
      mutualAgent = new (class extends HttpsAgent {
        addRequest(request, options) {
          super.addRequest(request, {
            ...options,
            family: 4,
            lookup: (hostname, _options, callback) => {
              assert.equal(hostname, 'dubbo-test.local')
              mutualLookups++
              callback(null, '127.0.0.1', 4)
            }
          })
        }
      })()
      const mutualOptions = {
        ...referenceOptions,
        url: `https://dubbo-test.local:${mutualServer.address().port}`,
        httpOptions: { ...referenceOptions.httpOptions, agent: mutualAgent }
      }
      const noIdentity = new RuntimeFixture({
        application: { name: name + '-no-identity' }
      })
      applications.push(noIdentity)
      noIdentity.java(legacy, mutualOptions)
      await assert.rejects(
        noIdentity.start(),
        hasCause('ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED')
      )
      const mutual = new RuntimeFixture({ application: { name: name + '-mutual' } })
      applications.push(mutual)
      mutual.java(legacy, {
        ...mutualOptions,
        httpOptions: { ...mutualOptions.httpOptions, key: caKey, cert: ca }
      })
      await mutual.start()
      assert.equal(mutual.status().ready, true)
      assert.equal(mutualLookups, 2)

      let jsProvider
      ingress = createTlsServer(
        {
          key,
          cert,
          ALPNProtocols: ['h2']
        },
        (socket) => {
          const upstream = connect(jsProvider.address().port, host)
          socket.on('error', () => upstream.destroy())
          upstream.on('error', () => socket.destroy())
          socket.once('close', () => {
            ingressSockets.delete(socket)
            upstream.destroy()
          })
          ingressSockets.add(socket)
          socket.pipe(upstream).pipe(socket)
        }
      )
      ingress.listen(0, host)
      await once(ingress, 'listening')
      const ingressPort = ingress.address().port
      const jsName = `${name}-ingress`
      const registry = {
        main: { address: zookeeperAddress, pollIntervalMs: 150 }
      }
      jsProvider = new RuntimeFixture({
        application: { name: jsName, metadataType: 'local' },
        registry,
        protocol: {
          tri: {
            host,
            port: 0,
            httpJson: false,
            advertisedPort: ingressPort,
            advertisedTls: true
          }
        }
      })
      const fingerprints = new Set()
      const jsConsumer = new RuntimeFixture({
        application: { name: `${jsName}-reader` },
        registry,
        connection: {
          tls: {
            ca,
            servername: 'dubbo-test.local',
            checkServerIdentity: (hostname, certificate) => {
              const error = checkServerIdentity(hostname, certificate)
              if (!error) fingerprints.add(certificate.fingerprint256)
              return error
            }
          }
        }
      })
      applications.push(jsProvider, jsConsumer)
      const jsIdentity = { ...identity, group: jsName, application: jsName }
      jsProvider.exportRoute(service, { unary: (request) => request }, {
        ...jsIdentity, ...(media && { contentTypes: ['application/grpc', 'application/grpc+json', 'application/json'] })
      })
      await jsProvider.start()
      assert.equal(jsProvider.address().secure, false)
      const jsClient = jsConsumer.idl(service, jsIdentity)
      await jsConsumer.start()
      const [ingressEndpoint] = await jsConsumer
        .subscribe(service, jsIdentity)
        .ready()
      assert.equal(new URL(ingressEndpoint.url).protocol, 'https:')
      assert.equal(Number(new URL(ingressEndpoint.url).port), ingressPort)
      assert.equal((await jsClient.unary({ text: 'ingress' })).text, 'ingress')
      if (media) {
        assert.equal(ingressEndpoint.service.params['tri.content-types.h1'], undefined)
        assert.equal(ingressEndpoint.service.params['tri.http1.port'], undefined)
        const reply = await jsClient.unary({ text: 'ingress' }, { contentType: 'application/grpc+json' })
        assert.equal(reply.text, 'ingress')
      }
      assert.equal(fingerprints.size, 1)

      ingress.setSecureContext({
        key,
        cert: await issueCertificate('rotated', altNames, 2)
      })
      assert.equal(
        (await jsClient.unary({ text: 'existing' })).text,
        'existing'
      )
      assert.equal(fingerprints.size, 1)
      for (const socket of ingressSockets) socket.destroy()
      await eventually(async () => {
        try {
          const response = await jsClient.unary({ text: 'renewed' })
          assert.equal(response.text, 'renewed')
          return fingerprints.size === 2
        } catch (error) {
          if (
            !(error instanceof DubboError) ||
            (error.code !== Code.Unavailable &&
              !(
                error.code === Code.Aborted &&
                error.cause?.code === 'ECONNRESET'
              ))
          )
            throw error
          return false
        }
      })
    } catch (error) {
      throw new Error(
        `${error.stack ?? String(error)}\n${provider?.log() ?? ''}`,
        {
          cause: error
        }
      )
    } finally {
      await Promise.all([
        provider?.stop(),
        ...applications.map((app) => app.close())
      ])
      jsonAgent?.destroy()
      mutualAgent?.destroy()
      if (jsonServer) await new Promise((resolve) => jsonServer.close(resolve))
      if (mutualServer)
        await new Promise((resolve) => mutualServer.close(resolve))
      if (ingress) {
        for (const socket of ingressSockets) socket.destroy()
        await new Promise((resolve) => ingress.close(resolve))
      }
      await rm(tlsDir, { recursive: true, force: true })
    }
  }
)

test('native TLS bounds fragmented prefaces and drains an admitted stream', { timeout: 25_000 }, async () => {
  const directory = await mkdtemp(join(buildDirectory, 'native-tls-preface-'))
  const hostname = 'dubbo-preface.test'
  const prefix = Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n')
  const settings = Buffer.from([0, 0, 0, 4, 0, 0, 0, 0, 0])
  const ack = Buffer.from([0, 0, 0, 4, 1, 0, 0, 0, 0])
  const sockets = new Set()
  const events = []
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let app, stream
  try {
    const { file, ca, key, issueCertificate } = await createTlsFixture(directory, hostname, true)
    const cert = await issueCertificate('native', `DNS:${hostname}`, 1)
    const [clientKey, clientCert] = await Promise.all([readFile(file('client.key')), readFile(file('client.pem'))])
    app = new RuntimeFixture({
      application: { name: `dj-native-tls-${suffix}` },
      protocol: { tri: {
        host: '127.0.0.1', port: 0, httpJson: false,
        tls: { key, cert, ca: clientCert, requestCert: true, rejectUnauthorized: true, unknownProtocolTimeout: 2000 }
      } },
      shutdownTimeoutMs: 4000,
      onEvent: (event) => events.push(event)
    })
    app.exportRoute(service, {
      async *serverStream(input) {
        yield input
        await gate
        yield { text: 'drained' }
      }
    })
    await app.start()
    const { port, httpJsonPort } = app.address()
    assert.equal(httpJsonPort, undefined)
    const open = (authenticated = true) => {
      const socket = connectTls({
        host: '127.0.0.1', port, servername: hostname, ca,
        ...(authenticated && { key: clientKey, cert: clientCert })
      })
      sockets.add(socket)
      socket.on('error', () => undefined)
      socket.once('close', () => sockets.delete(socket))
      return socket
    }
    const connectLegacy = async () => {
      const socket = open()
      await once(socket, 'secureConnect')
      assert.equal(socket.alpnProtocol, false)
      return socket
    }

    const untrusted = open(false)
    untrusted.on('secureConnect', () => untrusted.write(Buffer.concat([prefix, settings])))
    let unauthorizedError
    await new Promise((resolve) => {
      untrusted.on('error', (error) => { unauthorizedError = error })
      untrusted.once('close', resolve)
    })
    assert.match(unauthorizedError?.code, /CERTIFICATE_REQUIRED|HANDSHAKE_FAILURE/)

    const framed = await connectLegacy()
    const received = []
    framed.on('data', (chunk) => received.push(chunk))
    framed.write(prefix.subarray(0, 3))
    await delay(30)
    assert.equal(received.length, 0)
    framed.write(prefix.subarray(3, 17))
    await delay(30)
    assert.equal(received.length, 0)
    framed.write(Buffer.concat([prefix.subarray(17), settings]))
    await eventually(() => Buffer.concat(received).includes(ack), 1500)
    framed.destroy()

    const stalled = await connectLegacy()
    const expired = once(stalled, 'close')
    stalled.write(prefix.subarray(0, 9))
    await expired

    const transport = createTripleTransport({
      baseUrl: `https://127.0.0.1:${port}`,
      nodeOptions: { createConnection: () => open() }
    })
    const client = createClient(service, transport)
    stream = client.serverStream({ text: 'admitted' }, { timeoutMs: 8000 })[Symbol.asyncIterator]()
    assert.equal((await stream.next()).value.text, 'admitted')
    const pending = await connectLegacy()
    pending.write(prefix.subarray(0, 7))
    let closed = false
    pending.once('close', () => { closed = true })
    const closing = app.close()
    await eventually(() => closed, 1000)
    release()
    assert.equal((await stream.next()).value.text, 'drained')
    assert.equal((await stream.next()).done, true)
    await closing
    assert.ok(!events.some(({ type }) => type === 'shutdown'))
  } finally {
    release()
    for (const socket of sockets) socket.destroy()
    await Promise.all([stream?.return(), app?.close()])
    await rm(directory, { recursive: true, force: true })
  }
})

test('native TLS rotation preserves streams and refreshes credentials on new handshakes', { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(join(buildDirectory, 'native-tls-rotation-'))
  const hostname = 'dubbo-rotation.test'
  const sockets = new Set()
  let app, stream
  let release
  const held = new Promise((resolve) => { release = resolve })
  try {
    const firstDir = join(directory, 'first')
    const nextDir = join(directory, 'next')
    await Promise.all([mkdir(firstDir), mkdir(nextDir)])
    const first = await createTlsFixture(firstDir, hostname, true)
    const next = await createTlsFixture(nextDir, hostname, true)
    const [oldCert, newCert, clientKey, clientCert, otherClientKey, otherClientCert] = await Promise.all([
      first.issueCertificate('server', `DNS:${hostname}`, 101),
      next.issueCertificate('server', `DNS:${hostname}`, 102),
      readFile(first.file('client.key')),
      readFile(first.file('client.pem')),
      readFile(next.file('client.key')),
      readFile(next.file('client.pem'))
    ])
    const oldIdentity = { cert: oldCert, key: first.key }
    const newIdentity = { cert: newCert, key: next.key }
    app = new RuntimeFixture({
      application: { name: `dj-tls-rotation-${suffix}` },
      protocol: {
        tri: { host: '127.0.0.1', port: 0, tls: {
          ...oldIdentity, ca: clientCert, requestCert: true,
          rejectUnauthorized: true, minVersion: 'TLSv1.3', ticketKeys: Buffer.alloc(48, 17)
        } },
        secondary: { host: '127.0.0.1', port: 0, tls: oldIdentity },
        plain: { host: '127.0.0.1', port: 0, httpJson: false }
      }
    })
    app.exportRoute(service, {
      async *serverStream(input) {
        yield input
        await held
        yield { text: 'finished' }
      }
    })
    app.exportRoute(service, {}, { group: 'secondary', protocol: 'secondary' })
    app.exportRoute(service, {}, { group: 'plain', protocol: 'plain' })
    assert.throws(() => app.rotateTlsIdentity(newIdentity), { code: Code.FailedPrecondition })
    await app.start()
    assert.equal(app.address('plain').secure, false)
    assert.throws(() => app.rotateTlsIdentity(newIdentity, 'plain'), { code: Code.FailedPrecondition })
    const address = { ...app.address() }
    const dial = (options) => {
      const socket = connectTls({
        host: '127.0.0.1', port: address.port, servername: hostname,
        ca: [first.ca, next.ca], key: clientKey, cert: clientCert, ...options
      })
      sockets.add(socket)
      socket.on('error', () => undefined)
      socket.once('close', () => sockets.delete(socket))
      return socket
    }
    const observe = async (options) => {
      const socket = dial(options)
      const ticket = once(socket, 'session').then(([value]) => value)
      void ticket.catch(() => undefined)
      socket.resume()
      await once(socket, 'secureConnect')
      return { socket, ticket }
    }
    const fingerprint = (cert) => new X509Certificate(cert).fingerprint256
    const expectCertificate = async (cert, options) => {
      const { socket } = await observe(options)
      try {
        assert.equal(socket.isSessionReused(), false)
        assert.equal(socket.getPeerCertificate().fingerprint256, fingerprint(cert))
      } finally {
        socket.destroy()
      }
    }

    const old = await observe()
    const ticket = await old.ticket
    old.socket.destroy()
    const resumed = await observe({ session: ticket })
    assert.equal(resumed.socket.isSessionReused(), true)
    resumed.socket.destroy()

    const transport = createTripleTransport({
      baseUrl: `https://127.0.0.1:${address.port}`,
      nodeOptions: { createConnection: () => dial() }
    })
    const client = createClient(service, transport)
    stream = client.serverStream({ text: 'admitted' }, { timeoutMs: 8000 })[Symbol.asyncIterator]()
    assert.equal((await stream.next()).value.text, 'admitted')

    assert.throws(
      () => app.rotateTlsIdentity({ cert: newCert, key: first.key }),
      { code: Code.InvalidArgument }
    )
    await expectCertificate(oldCert)
    app.rotateTlsIdentity(newIdentity)
    assert.deepEqual(app.address(), address)
    await expectCertificate(newCert, { session: ticket })
    await expectCertificate(oldCert, { port: app.address('secondary').port })
    assert.equal(app.status().ready, true)

    const bundlePath = first.file('server.p12')
    const passphrase = randomBytes(24).toString('hex')
    execFileSync(executable('openssl'), [
      'pkcs12', '-export', '-inkey', first.file('provider.key'), '-in', first.file('server.pem'),
      '-passout', 'stdin', '-out', bundlePath
    ], {
      input: passphrase + '\n'
    })
    const pfx = await readFile(bundlePath)
    assert.throws(() => app.rotateTlsIdentity({ pfx, passphrase: passphrase + '!' }), {
      code: Code.InvalidArgument
    })
    await expectCertificate(newCert)
    app.rotateTlsIdentity({ pfx, passphrase }, 'tri')
    await expectCertificate(oldCert)

    const expectClientRejection = async (identity) => {
      const socket = dial(identity)
      // Node can reject a client certificate by closing without sending an alert.
      const outcome = new Promise((resolve) => {
        socket.once('close', () => resolve('closed'))
        socket.once('data', () => resolve('received HTTP/2 data'))
      })
      socket.once('secureConnect', () => socket.write(Buffer.concat([
        Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n'),
        Buffer.from([0, 0, 0, 4, 0, 0, 0, 0, 0])
      ])))
      assert.equal(await outcome, 'closed')
    }
    await expectClientRejection({ key: otherClientKey, cert: otherClientCert })
    await expectClientRejection({ key: undefined, cert: undefined })
    release()
    assert.equal((await stream.next()).value.text, 'finished')
    assert.equal((await stream.next()).done, true)
    const closing = app.close()
    assert.throws(() => app.rotateTlsIdentity(newIdentity), { code: Code.FailedPrecondition })
    await closing
  } finally {
    release()
    for (const socket of sockets) socket.destroy()
    await Promise.all([stream?.return(), app?.close()])
    await rm(directory, { recursive: true, force: true })
  }
})

test('client TLS rotation drains admitted streams, bounds overlap and refreshes discovery TLS', { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(join(buildDirectory, 'client-tls-rotation-'))
  const name = `dj-client-rotation-${suffix}`
  const hostname = 'dubbo-client-rotation.test'
  const registry = { fixture: { address: zookeeperAddress, pollIntervalMs: 60 } }
  const apps = []
  const streams = []
  const calls = []
  const gates = new Map()
  const hold = (text) => {
    let release
    const ready = new Promise((resolve) => { release = resolve })
    gates.set(text, { ready, release })
    return release
  }
  try {
    const nextDir = join(directory, 'next')
    await mkdir(nextDir)
    const first = await createTlsFixture(directory, hostname)
    const next = await createTlsFixture(nextDir, hostname)
    const [oldCert, newCert] = await Promise.all([
      first.issueCertificate('old', `DNS:${hostname}`, 1),
      next.issueCertificate('new', `DNS:${hostname}`, 2)
    ])
    const createProvider = (group, tls) => {
      const app = new RuntimeFixture({
        application: { name: group, metadataType: 'local' },
        registry,
        protocol: { tri: { host: '127.0.0.1', port: 0, tls } }
      })
      apps.push(app)
      app.exportRoute(service, {
        unary(input) {
          calls.push(input.text)
          return input
        },
        async *serverStream(input) {
          yield input
          await gates.get(input.text)?.ready
          yield { text: 'finished:' + input.text }
        }
      }, { group, version: serviceVersion })
      return app
    }
    const provider = createProvider(name, {
      key: first.key,
      cert: oldCert,
      settings: { maxConcurrentStreams: 1 }
    })
    const late = `${name}-late`
    const newcomer = createProvider(late, { key: next.key, cert: newCert })
    const consumer = new RuntimeFixture({
      application: { name: `${name}-consumer` },
      registry,
      connection: {
        tls: { ca: first.ca, servername: hostname },
        maxConnections: 1,
        maxPendingRequests: 1
      },
      discovery: { requireTls: true }
    })
    apps.push(consumer)
    assert.throws(() => consumer.rotateClientTls({ ca: next.ca }), { code: Code.FailedPrecondition })
    await Promise.all([provider.start(), consumer.start()])
    const identity = { group: name, version: serviceVersion }
    const client = consumer.idl(service, identity)
    const [initialEndpoint] = await consumer.subscribe(service, identity).ready(5000)
    const direct = consumer.idl(service, { ...identity, url: initialEndpoint.url })
    const firstDone = hold('first')
    const old = direct.serverStream({ text: 'first' }, { timeoutMs: 12_000 })[Symbol.asyncIterator]()
    streams.push(old)
    assert.equal((await old.next()).value.text, 'first')
    assert.throws(() => consumer.rotateClientTls({ ca: 'invalid CA' }), { code: Code.InvalidArgument })
    assert.ok(consumer.connectionStatus().every(({ state }) => state !== 'draining'))

    const beforeRotation = direct.unary({ text: 'before-rotation' }, {
      cluster: 'failfast', timeoutMs: 4000
    })
    void beforeRotation.catch(() => undefined)
    await eventually(() => consumer.connectionStatus().some(({ activeCalls }) => activeCalls === 2))
    // The warm connection reaches its stream queue before the next timer runs.
    await delay(0)
    assert.equal(consumer.connectionStatus().find(({ pooled }) => pooled).activeCalls, 2)
    assert.deepEqual(calls, [])
    provider.rotateTlsIdentity({ key: next.key, cert: newCert })
    consumer.rotateClientTls({ ca: next.ca }, { drainTimeoutMs: 8000 })
    assert.equal((await beforeRotation).text, 'before-rotation')
    assert.deepEqual(consumer.connectionStatus()
      .filter(({ state }) => state === 'draining')
      .map(({ activeCalls }) => activeCalls), [1])
    await newcomer.start()
    const discovered = consumer.subscribe(service, { group: late, version: serviceVersion })
    const [endpoint] = await discovered.ready(5000)
    assert.equal(Number(new URL(endpoint.url).port), newcomer.address().port)

    hold('limited')
    const limited = client.serverStream({ text: 'limited' }, { timeoutMs: 9000 })[Symbol.asyncIterator]()
    streams.push(limited)
    assert.equal((await limited.next()).value.text, 'limited')
    assert.equal(consumer.connectionStatus().filter(({ pooled }) => pooled).length, 1)
    consumer.rotateClientTls({}, { drainTimeoutMs: 1200 })
    assert.equal(consumer.connectionStatus().filter(({ state }) => state === 'draining').length, 2)

    const queued = client.unary({ text: 'queued' }, { waitForReady: true, timeoutMs: 5000 })
    void queued.catch(() => undefined)
    await delay(60)
    assert.deepEqual(calls, ['before-rotation'])
    firstDone()
    assert.equal((await old.next()).value.text, 'finished:first')
    assert.equal((await old.next()).done, true)
    assert.equal((await queued).text, 'queued')
    await assert.rejects(limited.next(), { code: Code.Canceled })
    assert.ok(consumer.connectionStatus().every(({ state }) => state !== 'draining'))
    assert.deepEqual(calls, ['before-rotation', 'queued'])
  } finally {
    for (const { release } of gates.values()) release()
    await Promise.allSettled(streams.map((stream) => stream.return()))
    await Promise.all(apps.map((app) => app.close()))
    await rm(directory, { recursive: true, force: true })
  }
})

test('client TLS rotation reroutes pending handshakes within the original RPC budget', { timeout: 20_000 }, async () => {
  const directory = await mkdtemp(join(buildDirectory, 'client-tls-pending-'))
  const hostname = 'dubbo-pending.test'
  const stalledSockets = new Set()
  let stalled
  const started = new Promise((resolve) => { stalled = resolve })
  const blackhole = createServer((socket) => {
    stalledSockets.add(socket)
    socket.on('error', () => undefined)
    socket.on('close', () => stalledSockets.delete(socket))
    socket.resume()
    stalled()
  })
  let provider, consumer
  try {
    const { ca, key, issueCertificate } = await createTlsFixture(directory, hostname)
    const cert = await issueCertificate('pending', `DNS:${hostname}`, 1)
    const handled = []
    provider = new RuntimeFixture({
      application: { name: `dj-client-pending-${suffix}` },
      protocol: { tri: { host: '127.0.0.1', port: 0, tls: { key, cert } } }
    })
    provider.exportRoute(service, {
      unary(input) {
        handled.push(input.text)
        return input
      }
    })
    blackhole.listen(0, '127.0.0.1')
    await once(blackhole, 'listening')
    let dials = 0
    const events = []
    consumer = new RuntimeFixture({
      application: { name: `dj-pending-reader-${suffix}` },
      connection: {
        connectTimeoutMs: 12_000,
        tls: { ca: [], servername: hostname },
        nodeOptions: {
          createConnection(origin, settings) {
            if (++dials === 1) return connect(blackhole.address().port, '127.0.0.1')
            return connectTls({
              ...settings, host: origin.hostname, port: Number(origin.port),
              ALPNProtocols: ['h2']
            })
          }
        }
      },
      onEvent: (event) => events.push(event)
    })
    await Promise.all([provider.start(), consumer.start()])
    const client = consumer.idl(service, {
      url: `https://127.0.0.1:${provider.address().port}`, cluster: 'failfast'
    })
    const pending = client.unary({ text: 'pending handshake' }, { timeoutMs: 5000 })
    void pending.catch(() => undefined)
    await started
    consumer.rotateClientTls({ ca })
    assert.equal((await pending).text, 'pending handshake')
    assert.deepEqual(handled, ['pending handshake'])
    assert.equal(dials, 2)
    assert.deepEqual(events.filter(({ type, phase }) => type === 'rpc' && phase === 'complete')
      .map(({ code, attempts }) => [code, attempts]), [[0, 1]])
    await eventually(() => stalledSockets.size === 0, 1500)
    assert.ok(consumer.connectionStatus().every(({ state }) => state !== 'draining'))
  } finally {
    for (const socket of stalledSockets) socket.destroy()
    await Promise.all([
      consumer?.close(), provider?.close(),
      blackhole.listening && new Promise((resolve) => blackhole.close(resolve))
    ])
    await rm(directory, { recursive: true, force: true })
  }
})

test('client TLS rotation lets an admitted HTTP/1.1 request finish on its old agent', { timeout: 20_000 }, async () => {
  const directory = await mkdtemp(join(buildDirectory, 'client-tls-json-'))
  const hostname = 'dubbo-json-rotation.test'
  const sockets = new Set()
  let server, consumer, release, entered
  const held = new Promise((resolve) => { release = resolve })
  const admitted = new Promise((resolve) => { entered = resolve })
  try {
    const { ca, key, issueCertificate } = await createTlsFixture(directory, hostname)
    const cert = await issueCertificate('json', `DNS:${hostname}`, 1)
    let requests = 0
    let handshakes = 0
    server = createHttpsServer({ key, cert }, async (request, response) => {
      const index = ++requests
      request.resume()
      if (index === 1) {
        entered()
        await held
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(`request ${index}`))
    })
    server.on('secureConnection', (socket) => {
      handshakes++
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    consumer = new RuntimeFixture({
      application: { name: `dj-json-rotation-${suffix}` },
      connection: { tls: { ca, servername: hostname }, maxConnections: 1 }
    })
    await consumer.start()
    const client = consumer.java(legacy, {
      url: `https://127.0.0.1:${server.address().port}`, encoding: 'http-json'
    })
    const pending = client.describe('in flight', 1)
    void pending.catch(() => undefined)
    await admitted
    consumer.rotateClientTls({ ca })
    assert.deepEqual(consumer.connectionStatus().map(({ httpVersion, state }) => [httpVersion, state]), [
      ['1.1', 'draining']
    ])
    assert.equal(await client.describe('new agent', 2), 'request 2')
    assert.equal(handshakes, 2)
    release()
    assert.equal(await pending, 'request 1')
    assert.ok(consumer.connectionStatus().every(({ state }) => state !== 'draining'))
  } finally {
    release()
    await consumer?.close()
    for (const socket of sockets) socket.destroy()
    if (server?.listening) await new Promise((resolve) => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  }
})

const nacosTlsRegistries = [
  { name: 'Nacos v3', id: 'nacos' },
  {
    name: 'Nacos v3 with ZooKeeper metadata',
    id: 'nacos-zookeeper-metadata'
  }
]
const nacosV3TlsSkip =
  nacosApiVersion !== 'v3' &&
  'set DUBBO_NACOS_ADDRESS to a running Nacos HTTP v3 server'
for (const { name: registryName, id } of [
  { name: 'ZooKeeper', id: 'zookeeper' },
  ...nacosTlsRegistries
]) {
  const nacos = id !== 'zookeeper'
  const splitMetadata = id === 'nacos-zookeeper-metadata'
  for (const metadataType of ['remote', 'local']) {
    test(
      `Java verifies the JS ingress hostname after ${registryName} discovery with ${metadataType} metadata`,
      {
        skip:
          (!runtimeVersion &&
            'set DUBBO_JAVA_RUNTIME_VERSION to a build with the TLS peer hostname fix') ||
          (nacos && nacosV3TlsSkip),
        timeout: 75_000
      },
      async () => {
        const tlsDir = await mkdtemp(join(buildDirectory, 'java-ingress-tls-'))
        const hostname = 'dubbo-js-ingress.test'
        const listenHost = '127.0.0.1'
        const consumers = []
        // Use a numeric address for the registry in the JVM's isolated hosts file.
        const embedded =
          (!nacos || splitMetadata) && !zooKeeper
            ? java('zookeeper')
            : undefined
        let provider
        try {
          const { file, key, issueCertificate } = await createTlsFixture(
            tlsDir,
            hostname,
            true
          )
          const zooKeeperAddress = embedded
            ? 'zookeeper://' + (await embedded.waitFor('ZOOKEEPER_READY'))
            : zookeeperAddress
          const registryAddress = nacos ? nacosAddress : zooKeeperAddress
          const metadataAddress = splitMetadata ? zooKeeperAddress : undefined
          const hosts = [`${listenHost} localhost ${hostname}`]
          if (nacos) {
            const javaAddress = new URL(
              process.env.DUBBO_NACOS_JAVA_ADDRESS ?? registryAddress
            )
            const registryHosts = new Set([
              javaAddress.hostname,
              ...backupAuthorities(javaAddress).map(
                (authority) => new URL('nacos://' + authority).hostname
              )
            ])
            for (const host of registryHosts) {
              const name = host.replace(/^\[|\]$/g, '')
              for (const { address } of await lookup(name, { all: true })) {
                if (name !== address) hosts.push(`${address} ${name}`)
              }
            }
          }
          await writeFile(file('hosts'), hosts.join('\n') + '\n')
          const cert = await issueCertificate('matching', 'DNS:' + hostname, 1)
          const wrongSan = await issueCertificate(
            'wrong-san',
            'DNS:other.invalid',
            2
          )
          const name = `js-ingress-${id}-${metadataType}-${suffix}`
          let requests = 0
          let verifiedSni = false
          provider = new RuntimeFixture({
            application: { name, metadataType },
            ...discoveryRegistryOptions(registryAddress, metadataAddress),
            protocol: {
              tri: {
                host: listenHost,
                port: 0,
                httpJson: false,
                advertisedHost: hostname,
                tls: {
                  key, cert,
                  SNICallback(serverName, callback) {
                    if (serverName === hostname) verifiedSni = true
                    callback(null)
                  }
                }
              }
            }
          })
          provider.exportRoute(service, {
            unary(message) {
              requests++
              return { ...message, text: 'js:' + message.text }
            }
          }, { group: name, version: serviceVersion })
          await provider.start()
          const consumer = (label) => {
            const run = spawnJava(
              [
                'consumer-tls',
                registryAddress,
                name + '-' + label,
                metadataType,
                '0',
                name,
                file('ca.pem'),
                file('client.pem'),
                file('client.key'),
                file('hosts')
              ],
              metadataAddress
            )
            consumers.push(run)
            return run
          }

          const good = consumer('match')
          assert.equal(await good.waitFor('DISCOVERY_OK'), version)
          await good.finished()
          assert.equal(requests, 2)
          assert.equal(verifiedSni, true)

          provider.rotateTlsIdentity({ key, cert: wrongSan })
          const bad = consumer('mismatch')
          await eventually(() => {
            const log = bad.log()
            return log.includes('SSLHandshakeException') &&
              log.includes('CertificateException: No subject alternative DNS name matching ' + hostname + ' found')
          }, 36_000)
          await bad.stop()
          assert.equal(requests, 2)
        } catch (error) {
          throw new Error(
            [error.stack, ...consumers.map((run) => run.log())].join('\n'),
            { cause: error }
          )
        } finally {
          await Promise.all(consumers.map((run) => run.stop()))
          try {
            await provider?.close()
          } finally {
            await embedded?.stop()
          }
          await rm(tlsDir, { recursive: true, force: true })
        }
      }
    )
  }
}

for (const { name: registryName, id } of nacosTlsRegistries) {
  const splitMetadata = id === 'nacos-zookeeper-metadata'
  for (const metadataType of ['remote', 'local']) {
    test(
      `JS uses TLS for a Java provider discovered through ${registryName} with ${metadataType} metadata`,
      {
        skip: nacosV3TlsSkip,
        timeout: 65_000
      },
      async () => {
        const tlsDir = await mkdtemp(join(buildDirectory, 'nacos-java-tls-'))
        let provider
        let consumer
        try {
          const hostname = 'dubbo-java-provider.test'
          const { file, ca, issueCertificate } = await createTlsFixture(
            tlsDir,
            hostname
          )
          await issueCertificate(
            'provider',
            'DNS:' + hostname + ',IP:' + host,
            1
          )
          const name = `java-tls-${id}-${metadataType}-${suffix}`
          const port = await freePort()
          const metadataAddress = splitMetadata ? zookeeperAddress : undefined
          provider = spawnJava(
            [
              'provider',
              nacosAddress,
              name,
              metadataType,
              String(port),
              name,
              file('provider.pem'),
              file('provider.key')
            ],
            metadataAddress
          )
          const registryOptions = discoveryRegistryOptions(
            nacosAddress,
            metadataAddress
          )
          delete registryOptions.registry.fixture.nacosConfigWriter
          consumer = new RuntimeFixture({
            application: { name: name + '-reader' },
            ...registryOptions,
            connection: { tls: { ca, servername: hostname } },
            discovery: { requireTls: true }
          })
          const identity = {
            application: name,
            group: name,
            version: serviceVersion,
            timeoutMs: 8000,
            check: true
          }
          const client = consumer.idl(service, identity)
          const json = consumer.java(legacy, {
            ...identity,
            encoding: 'http-json'
          })
          assert.equal(await provider.waitFor('DISCOVERY_READY'), version)
          await consumer.start()
          const [endpoint] = await consumer.subscribe(service, identity).ready()
          assert.equal(endpoint.instance.application, name)
          assert.equal(
            endpoint.instance.metadata[metadataStorageKey],
            metadataType
          )
          assert.equal(new URL(endpoint.url).protocol, 'https:')
          assert.equal(Number(new URL(endpoint.url).port), port)
          const reply = await client.unary({ text: 'registered TLS', count })
          assert.equal(reply.text, 'java:registered TLS')
          assert.equal(reply.count, count)
          assert.equal(
            await json.describe('registered TLS', 2),
            'registered TLS:2'
          )
        } catch (error) {
          throw new Error(
            `${error.stack ?? String(error)}\n${provider?.log() ?? ''}`,
            { cause: error }
          )
        } finally {
          await Promise.all([provider?.stop(), consumer?.close()])
          await rm(tlsDir, { recursive: true, force: true })
        }
      }
    )
  }
}

test('references apply Java tag routing and method-specific call policies', async () => {
  const group = `dj-static-routing-${suffix}`
  const registry = { main: { address: zookeeperAddress, pollIntervalMs: 100 } }
  const provider = (label, weight, tag) => {
    const app = new RuntimeFixture({
      application: { name: group + '-' + label, metadataType: 'remote' },
      protocol: { tri: { host: '127.0.0.1', port: 0 } },
      registry
    })
    app.exportRoute(
      service,
      {
        async unary(request) {
          if (request.text === 'slow') await delay(220)
          return { ...request, text: label }
        }
      },
      { group, version: serviceVersion, warmupMs: 0, weight, tag }
    )
    return app
  }
  const stable = provider('stable', 3)
  const canary = provider('canary', 1, 'gray')
  const consumer = new RuntimeFixture({
    application: { name: group + '-consumer' },
    registry
  })
  try {
    await Promise.all([stable.start(), canary.start(), consumer.start()])
    const identity = { group, version: serviceVersion }
    const addresses = consumer.subscribe(service, identity)
    await eventually(() => addresses.current().length === 2)
    const client = consumer.idl(service, {
      ...identity,
      methods: { unary: { timeoutMs: 100, loadbalance: 'roundrobin' } }
    })
    const call = async (tag, forceTag = false) =>
      (
        await client.unary(
          { text: 'route' },
          {
            headers: { 'dubbo.tag': tag, 'dubbo.force.tag': String(forceTag) }
          }
        )
      ).text
    assert.equal((await client.unary({ text: 'route' })).text, 'stable')
    assert.equal(await call('gray'), 'canary')
    await assert.rejects(client.unary({ text: 'ineligible' }, {
      endpoint: `http://127.0.0.1:${stable.address().port}`,
      tag: 'gray',
      forceTag: true
    }), { code: Code.Unavailable })
    assert.equal(await call('missing'), 'stable')
    await assert.rejects(
      call('missing', true),
      (error) => error.code === Code.Unavailable
    )
    const outcomes = []
    for (let count = 0; count < 8; count++) outcomes.push(await call('*'))
    assert.equal(outcomes.filter((value) => value === 'stable').length, 6)
    assert.equal(outcomes.filter((value) => value === 'canary').length, 2)
    await assert.rejects(
      client.unary({ text: 'slow' }),
      (error) => error.code === Code.DeadlineExceeded
    )
    assert.equal(
      (await client.unary({ text: 'slow' }, { timeoutMs: 1000 })).text,
      'stable'
    )
  } finally {
    await Promise.all([consumer.close(), stable.close(), canary.close()])
  }
})

test(
  'Java and JS consume the same ZooKeeper tag and condition routing rules',
  {
    timeout: 55_000
  },
  async () => {
    const name = `dj-shared-routing-${suffix}`
    const address = zookeeperAddress
    const registry = { main: { address, pollIntervalMs: 100 } }
    const serve = (label) => {
      const app = new RuntimeFixture({
        application: { name, metadataType: 'remote' },
        protocol: { tri: { host, port: 0 } },
        registry
      })
      app.exportRoute(
        service,
        {
          unary: (request) => ({ ...request, text: `${label}:${request.text}` })
        },
        { group: name, version: serviceVersion }
      )
      return app
    }
    const stable = serve('stable')
    const canary = serve('canary')
    const errors = []
    const consumer = new RuntimeFixture({
      application: { name: name + '-js' },
      registry,
      configCenter: { registry: 'main', routes: true },
      onError: (error) => errors.push(error)
    })
    const write = async (dataId, yaml) => {
      await java(
        'put-zookeeper-config',
        address,
        'dubbo',
        dataId,
        yaml
      ).finished()
    }
    const checkJava = async (expected, tag) => {
      const runner = java(
        'consumer-route',
        address,
        name + '-java-' + expected,
        'remote',
        '0',
        name,
        expected,
        tag
      )
      try {
        assert.equal(await runner.waitFor('DISCOVERY_OK'), version)
        await runner.finished()
      } finally {
        await runner.stop()
      }
    }
    try {
      await Promise.all([stable.start(), canary.start()])
      const tagKey = name + '.tag-router'
      const serviceKey = `${service.typeName}:${serviceVersion}:${name}`
      const conditionKey = serviceKey + '.condition-router'
      await write(
        tagKey,
        [
          'configVersion: v3.0',
          'enabled: true',
          'force: true',
          `key: ${name}`,
          'tags:',
          '  - name: gray',
          `    addresses: ["0.0.0.0:${canary.address().port}"]`
        ].join('\n')
      )
      const identity = { group: name, version: serviceVersion }
      const client = consumer.idl(service, { ...identity, check: true })
      await consumer.start()
      const addresses = consumer.subscribe(service, identity)
      await eventually(() => addresses.current().length === 2)
      const call = async (tag) =>
        (
          await client.unary(
            { text: 'rpc' },
            {
              headers: tag ? { 'dubbo.tag': tag } : undefined
            }
          )
        ).text
      assert.equal(await call(), 'stable:rpc')
      assert.equal(consumer.status().references[0].state, 'available')
      assert.equal(await call('gray'), 'canary:rpc')
      await checkJava('canary', 'gray')
      const condition = (port, when = 'method=Unary') =>
        [
          'configVersion: v3.0',
          'scope: service',
          'enabled: true',
          'runtime: true',
          'force: true',
          `key: "${serviceKey}"`,
          'conditions:',
          `  - "${when} => port=${port}"`
        ].join('\n')
      await write(conditionKey, condition(stable.address().port))
      await eventually(async () => {
        try {
          await call('gray')
          return false
        } catch (error) {
          return error.code === Code.Unavailable
        }
      })
      assert.equal(await call('*'), 'stable:rpc')
      await checkJava('stable', '*')
      await write(conditionKey, 'conditions: [')
      await eventually(() =>
        errors.some((error) => error.message.includes(conditionKey))
      )
      assert.equal(await call('*'), 'stable:rpc')
      await write(conditionKey, condition(65536, ''))
      await eventually(
        () => consumer.status().references[0].state === 'routing'
      )
      assert.equal(consumer.status().ready, false)
      assert.equal(consumer.status().references[0].eligible, 0)
      await write(conditionKey, 'enabled: false')
      await eventually(async () => {
        try {
          return (await call('gray')) === 'canary:rpc'
        } catch (error) {
          if (error.code !== Code.Unavailable) throw error
          return false
        }
      })
      assert.equal(consumer.status().ready, true)
      await write(conditionKey, condition(canary.address().port, 'tier=preview'))
      await eventually(async () => {
        const reply = await client.unary({ text: 'parameter' }, {
          tag: '*',
          parameters: { tier: 'preview' }
        })
        return reply.text === 'canary:parameter'
      })
    } finally {
      await Promise.all([consumer.close(), stable.close(), canary.close()])
    }
  }
)

test('RPCs queued for a peer stream reselect before dispatch and leave accepted streams alone', {
  timeout: 50_000
}, async () => {
  const group = `dj-wire-queue-${suffix}`
  const identity = { group, version: serviceVersion }
  const registry = { fixture: { address: zookeeperAddress, pollIntervalMs: 100 } }
  const port = await freePort()
  const provider = java(
    'provider-load-baseline', zookeeperAddress, group + '-java', 'remote', String(port), group
  )
  let release
  const held = new Promise((resolve) => { release = resolve })
  const oldExecutions = []
  const peer = createHttp2Server(
    { settings: { maxConcurrentStreams: 1 } },
    dubboNodeAdapter({
      routes(router) {
        router.service(service, {
          unary(input) {
            oldExecutions.push(input.text)
            return { text: 'old:' + input.text }
          },
          async *serverStream(input) {
            yield { text: 'old:' + input.text }
            await held
            yield { text: 'finished:' + input.text }
          },
          async *bidiStream(input) {
            for await (const message of input) {
              oldExecutions.push(message.text)
              yield { text: 'old:' + message.text }
            }
          }
        }, { serviceGroup: group, serviceVersion })
      }
    })
  )
  const sessions = new Set()
  peer.on('session', (session) => {
    sessions.add(session)
    session.once('close', () => sessions.delete(session))
  })
  const events = []
  const consumer = new RuntimeFixture({
    application: { name: group + '-consumer' },
    registry,
    configCenter: { registry: 'fixture', routes: true },
    connection: { maxPendingRequests: 2 },
    onEvent: (event) => events.push(event)
  })
  const writer = await createRegistry(registry.fixture)
  const serviceKey = `${service.typeName}:${serviceVersion}:${group}`
  const ruleKey = serviceKey + '.condition-router'
  const rule = (targetPort) => [
    'configVersion: v3.0',
    'scope: service',
    'enabled: true',
    'runtime: true',
    'force: false',
    `key: "${serviceKey}"`,
    'conditions:',
    `  - "=> port=${targetPort}"`
  ].join('\n')
  const route = (targetPort) => new Promise((resolve, reject) => {
    writer.client.setData('/dubbo/config/dubbo/' + ruleKey, Buffer.from(rule(targetPort)), (error) =>
      error ? reject(error) : resolve()
    )
  })
  let advertiser
  try {
    peer.listen(0, '127.0.0.1')
    await once(peer, 'listening')
    const oldPort = peer.address().port
    advertiser = new RuntimeFixture({
      application: { name: group + '-old', metadataType: 'remote' },
      registry,
      protocol: { tri: { host: '127.0.0.1', port: 0, advertisedPort: oldPort } }
    }).exportRoute(service, {}, identity)
    await Promise.all([
      advertiser.start(),
      provider.waitFor('DISCOVERY_READY'),
      writer.start(),
      java('put-zookeeper-config', zookeeperAddress, 'dubbo', ruleKey, rule(oldPort)).finished()
    ])
    await consumer.start()
    const directory = consumer.subscribe(service, identity)
    await eventually(() => directory.current().length === 2)
    const oldUrl = `http://127.0.0.1:${oldPort}`
    const client = consumer.idl(service, { ...identity, cluster: 'failfast' })
    const original = client.serverStream({ text: 'incumbent' }, { timeoutMs: 20_000 })[Symbol.asyncIterator]()
    assert.equal((await original.next()).value.text, 'old:incumbent')
    const waitForSlots = (count) => eventually(() => consumer.connectionStatus().some(
      ({ url, activeCalls }) => url === oldUrl && activeCalls === count
    ))
    const queued = client.unary({ text: 'rule-switch' }, { timeoutMs: 2000 })
    void queued.catch(() => undefined)
    let pulled = 0
    const input = {
      async *[Symbol.asyncIterator]() {
        pulled++
        yield { text: 'stream-switch' }
      }
    }
    const stream = client.bidiStream(input, { timeoutMs: 2000 })[Symbol.asyncIterator]()
    const next = stream.next()
    void next.catch(() => undefined)
    await waitForSlots(3)
    assert.equal(pulled, 0)
    await route(port)
    assert.equal((await queued).text, 'java:rule-switch')
    assert.equal((await next).value.text, 'java:stream-switch')
    assert.equal((await stream.next()).done, true)
    assert.equal(pulled, 1)
    assert.equal(directory.current().length, 2)

    await route(oldPort)
    const pinnedJava = directory.current().find(({ instance }) => instance.port === port).url
    await eventually(async () => {
      try {
        await client.unary({ text: 'observe-rule' }, { endpoint: pinnedJava })
        return false
      } catch (error) {
        if (error.code !== Code.Unavailable) throw error
        return true
      }
    })
    const released = consumer.idl(service, identity)
    const abandoned = assert.rejects(
      released.unary({ text: 'release-before-send' }, { timeoutMs: 1500 }),
      { code: Code.FailedPrecondition }
    )
    void abandoned.catch(() => undefined)
    await waitForSlots(2)
    await delay(0)
    assert.equal(consumer.release(released), true)
    await abandoned
    const completion = events.filter(({ type, phase }) => type === 'rpc' && phase === 'complete').at(-1)
    assert.equal(completion.code, Code.FailedPrecondition)
    assert.equal(completion.attempts, 0)

    const withdrawn = client.unary({ text: 'withdrawn' })
    void withdrawn.catch(() => undefined)
    await waitForSlots(2)
    await advertiser.close()
    assert.equal((await withdrawn).text, 'java:withdrawn')
    assert.equal(sessions.size, 1)
    release()
    assert.equal((await original.next()).value.text, 'finished:incumbent')
    assert.equal((await original.next()).done, true)
    const wrapper = consumer.java(legacy, { ...identity, encoding: 'wrapper' })
    assert.equal(await wrapper.describe('wrapper', 7), 'wrapper:7')
    assert.deepEqual(oldExecutions, [])
    await eventually(() => /^LOAD_EXECUTED withdrawn$/m.test(provider.log()))
    const executions = Array.from(
      provider.log().matchAll(/^LOAD_EXECUTED (rule-switch|stream-switch|withdrawn|release-before-send)$/gm),
      ([, text]) => text
    ).sort((left, right) => left.localeCompare(right, 'en'))
    assert.deepEqual(executions, ['rule-switch', 'stream-switch', 'withdrawn'])
    assert.ok(events.filter(({ type, code, phase }) => type === 'rpc' && code === 0 && phase === 'complete')
      .every(({ attempts }) => attempts === 1))
  } finally {
    release()
    await consumer.close()
    for (const session of sessions) session.destroy()
    if (peer.listening) await new Promise((resolve) => peer.close(resolve))
    await Promise.all([advertiser?.close(), writer.close(), provider.stop()])
  }
})

test(
  'pending RPCs follow ZooKeeper route changes and confirmed withdrawals',
  { timeout: 55_000 },
  async (t) => {
    const group = `dj-route-wakeup-${suffix}`
    const identity = { group, version: serviceVersion }
    const registry = { main: { address: zookeeperAddress, pollIntervalMs: 100 } }
    const javaPort = await freePort()
    const provider = java(
      'provider-load-baseline', zookeeperAddress, group + '-java', 'remote', String(javaPort), group
    )
    const peer = new RuntimeFixture({
      application: { name: group + '-js', metadataType: 'remote' },
      protocol: { tri: { host: '127.0.0.1', port: 0 } },
      registry
    })
    let jsExecutions = 0
    peer.exportRoute(service, {
      unary(input) {
        jsExecutions++
        return { ...input, text: 'js:' + input.text }
      }
    }, identity)
    const sockets = new Set()
    let peerPort
    let accept
    const accepted = new Promise((resolve) => (accept = resolve))
    const stalled = createServer({ pauseOnConnect: true }, (socket) => {
      sockets.add(socket)
      socket.on('error', () => undefined)
      socket.once('close', () => sockets.delete(socket))
      accept()
    })
    const events = []
    const consumerOptions = {
      application: { name: group + '-consumer' },
      registry,
      configCenter: { registry: 'main', routes: true },
      connection: {
        connectTimeoutMs: 25_000,
        maxConnections: 1,
        nodeOptions: {
          createConnection(origin) {
            if (Number(origin.port) === peerPort)
              return connect(stalled.address().port, '127.0.0.1')
          }
        }
      },
      onEvent: (event) => events.push(event)
    }
    const consumer = new RuntimeFixture(consumerOptions)
    const writer = await createRegistry(registry.main)
    const serviceKey = `${service.typeName}:${serviceVersion}:${group}`
    const ruleKey = serviceKey + '.condition-router'
    const rule = (port, force = true) => [
      'configVersion: v3.0',
      'scope: service',
      'enabled: true',
      'runtime: true',
      `force: ${force}`,
      `key: "${serviceKey}"`,
      'conditions:',
      `  - "=> port=${port}"`
    ].join('\n')
    const route = (port, force) => new Promise((resolve, reject) => {
      writer.client.setData('/dubbo/config/dubbo/' + ruleKey, Buffer.from(rule(port, force)), (error) =>
        error ? reject(error) : resolve()
      )
    })
    try {
      stalled.listen(0, '127.0.0.1')
      await Promise.all([
        once(stalled, 'listening'),
        peer.start(),
        provider.waitFor('DISCOVERY_READY'),
        writer.start(),
        java('put-zookeeper-config', zookeeperAddress, 'dubbo', ruleKey, rule(javaPort)).finished()
      ])
      peerPort = peer.address().port
      await consumer.start()
      const addresses = consumer.subscribe(service, identity)
      await eventually(() => addresses.current().length === 2)
      const before = addresses.current()
      const javaUrl = before.find(({ instance }) => instance.port === javaPort).url
      const jsUrl = before.find(({ instance }) => instance.port !== javaPort).url
      const client = consumer.idl(service, { ...identity, maxPendingCalls: 1 })
      assert.equal((await client.unary({ text: 'baseline' })).text, 'java:baseline')
      const waitForBlockedRoute = () => eventually(async () => {
        try {
          await client.unary({ text: 'probe' }, { endpoint: javaUrl, waitForReady: false })
          return false
        } catch (error) {
          if (error.code !== Code.Unavailable) throw error
          return true
        }
      })
      const assertSingleDispatch = () => {
        const completions = events.filter(({ type, phase }) => type === 'rpc' && phase === 'complete')
        const { code, attempts } = completions.at(-1)
        assert.deepEqual([code, attempts], [0, 1])
      }
      await t.test('wakes a bounded wait-for-ready queue using the new rule', async () => {
        await route(65536)
        await waitForBlockedRoute()
        const waiting = client.unary({ text: 'queued' }, { waitForReady: true, timeoutMs: 12_000 })
        void waiting.catch(() => undefined)
        await assert.rejects(client.unary({ text: 'queue is full' }, { waitForReady: true }), {
          code: Code.ResourceExhausted
        })
        await route(javaPort)
        assert.equal((await waiting).text, 'java:queued')
        assertSingleDispatch()
        assert.equal(addresses.current(), before)
      })
      await t.test('reroutes a call while its old endpoint withholds HTTP/2 SETTINGS', async () => {
        await route(peerPort)
        await waitForBlockedRoute()
        const dialing = client.unary({ text: 'dialing' }, { cluster: 'failfast', timeoutMs: 12_000 })
        void dialing.catch(() => undefined)
        await Promise.race([accepted, dialing])
        assert.equal(consumer.connectionStatus().find(({ url }) => url === jsUrl).activeCalls, 1)
        await route(javaPort)
        assert.equal((await dialing).text, 'java:dialing')
        assert.deepEqual(consumer.connectionStatus().map(({ url }) => url), [javaUrl])
        assertSingleDispatch()
        assert.equal(addresses.current(), before)
      })
      await t.test('a checked reference can start on an endpoint newly allowed by the rule', async () => {
        await route(peerPort)
        const checked = new RuntimeFixture({
          ...consumerOptions,
          application: { name: group + '-checked' }
        })
        checked.idl(service, { ...identity, check: true, checkTimeoutMs: 14_000 })
        try {
          const starting = checked.start()
          void starting.catch(() => undefined)
          await eventually(() => checked.connectionStatus().some(({ url, state }) =>
            url === jsUrl && state === 'connecting'
          ))
          await route(javaPort)
          await starting
          assert.equal(checked.status().ready, true)
          assert.deepEqual(checked.connectionStatus().map(({ url }) => url), [javaUrl])
        } finally {
          await checked.close()
        }
      })
      await t.test('reroutes a call as soon as the directory confirms provider withdrawal', async () => {
        await route(peerPort, false)
        await waitForBlockedRoute()
        const dialing = client.unary({ text: 'withdrawn' }, { cluster: 'failfast', timeoutMs: 12_000 })
        void dialing.catch(() => undefined)
        await eventually(() => consumer.connectionStatus().some(({ url, activeCalls }) =>
          url === jsUrl && activeCalls === 1
        ))
        await peer.close()
        assert.equal((await dialing).text, 'java:withdrawn')
        await eventually(() => addresses.current().length === 1)
        assert.deepEqual(addresses.current().map(({ url }) => url), [javaUrl])
        assertSingleDispatch()
      })
      await eventually(() => /^LOAD_EXECUTED withdrawn$/m.test(provider.log()))
      const executions = Array.from(
        provider.log().matchAll(/^LOAD_EXECUTED (queued|dialing|withdrawn)$/gm),
        ([, request]) => request
      )
      assert.deepEqual(executions, ['queued', 'dialing', 'withdrawn'])
      assert.equal(jsExecutions, 0)
    } finally {
      await consumer.close()
      for (const socket of sockets) socket.destroy()
      if (stalled.listening) await new Promise((resolve) => stalled.close(resolve))
      await Promise.all([peer.close(), writer.close(), provider.stop()])
    }
  }
)

test(
  'reference release preserves shared discovery and drains work already dispatched',
  { timeout: 15_000 },
  async () => {
    const name = `dj-release-${suffix}`
    const registry = {
      main: { address: zookeeperAddress, group: name, pollIntervalMs: 100 }
    }
    const provider = new RuntimeFixture({
      application: { name, metadataType: 'remote' },
      protocol: { tri: { host: '127.0.0.1', port: 0 } },
      registry
    })
    const consumer = new RuntimeFixture({
      application: { name: name + '-reader' },
      registry,
      configCenter: { registry: 'main', routes: true },
      connection: { maxConnections: 1 }
    })
    const identity = { group: name, version: serviceVersion }
    let enter, finish
    const entered = new Promise((resolve) => {
      enter = resolve
    })
    const gate = new Promise((resolve) => {
      finish = resolve
    })
    let finishStream
    const streamGate = new Promise((resolve) => {
      finishStream = resolve
    })
    provider.exportRoute(
      service,
      {
        async unary(input) {
          if (input.text === 'admitted') {
            enter()
            await gate
          }
          return input
        },
        async *serverStream(input) {
          yield input
          await streamGate
          yield { text: 'stream end' }
        }
      },
      identity
    )
    try {
      const unused = consumer.idl(service, {
        check: true,
        url: 'http://127.0.0.1:' + (await freePort())
      })
      assert.equal(consumer.release(unused), true)
      const first = consumer.idl(service, { ...identity, check: true })
      const shared = consumer.idl(service, identity)
      const javaClient = consumer.java(legacy, {
        url: 'http://127.0.0.1:' + (await freePort()),
        encoding: 'http-json'
      })
      assert.equal(consumer.release(javaClient), true)
      await assert.rejects(
        javaClient.describe('released', 1),
        (error) => error.code === Code.FailedPrecondition
      )
      await provider.start()
      await consumer.start()
      assert.equal((await shared.unary({ text: 'warm' })).text, 'warm')
      assert.equal(consumer.status().subscriptions, 2)
      assert.equal(consumer.status().routingRules, 5)
      assert.equal(consumer.status().registries.main.instances.current, 1)
      assert.equal(consumer.status().registries.main.mappings.current, 1)
      const call = first.unary({ text: 'admitted' })
      void call.catch(() => undefined)
      await entered
      assert.equal(provider.release(first), false)
      assert.equal(consumer.release(first), true)
      assert.equal(consumer.release(first), false)
      await assert.rejects(
        first.unary({ text: 'new' }),
        (error) => error.code === Code.FailedPrecondition
      )
      assert.equal(consumer.status().subscriptions, 1)
      assert.equal(consumer.status().references.length, 0)
      assert.equal(consumer.status().routingRules, 5)
      assert.equal((await shared.unary({ text: 'shared' })).text, 'shared')
      assert.equal(consumer.release(shared), true)
      assert.equal(consumer.status().subscriptions, 0)
      assert.equal(consumer.status().routingRules, 0)
      assert.equal(consumer.status().registries.main.instances.current, 0)
      assert.equal(consumer.status().registries.main.mappings.current, 0)
      assert.equal(consumer.connectionStatus()[0].activeCalls, 1)
      finish()
      assert.equal((await call).text, 'admitted')
      assert.deepEqual(consumer.connectionStatus(), [])
      const streaming = consumer.idl(service, identity)
      const stream = streaming
        .serverStream({ text: 'stream start' })
        [Symbol.asyncIterator]()
      assert.equal((await stream.next()).value.text, 'stream start')
      assert.equal(consumer.release(streaming), true)
      assert.equal(consumer.status().routingRules, 0)
      assert.equal(consumer.connectionStatus()[0].activeCalls, 1)
      finishStream()
      assert.equal((await stream.next()).value.text, 'stream end')
      assert.equal((await stream.next()).done, true)
      assert.deepEqual(consumer.connectionStatus(), [])
    } finally {
      finish()
      finishStream()
      await Promise.all([provider.close(), consumer.close()])
    }
  }
)

function lifecycleEndpoint(application, port) {
  return {
    url: 'http://127.0.0.1:' + port,
    instance: {
      application,
      host: '127.0.0.1',
      port,
      metadata: {},
      enabled: true,
      healthy: true,
      weight: 1
    },
    service: {
      name: service.typeName,
      protocol: 'tri',
      path: service.typeName,
      port,
      params: {}
    }
  }
}

test('provider churn releases old route watches and ignores late replies', async () => {
  const active = new Map()
  const center = {
    watchConfig(_group, key, update) {
      active.set(key, update)
      if (key !== 'old.tag-router') update(undefined)
      return () => active.delete(key)
    }
  }
  const rules = new RouteRules(center, 'dubbo', assert.fail)
  const context = {
    application: 'consumer',
    name: service.typeName,
    host: '127.0.0.1'
  }
  const track = rules.observe(context)
  const shared = rules.observe(context)
  const original = lifecycleEndpoint('old', 39000)
  try {
    track([original])
    shared([original])
    const obsolete = rules.apply(context, [original])
    const late = active.get('old.tag-router')
    track([])
    assert.equal(active.size, 5)
    shared([])
    assert.deepEqual(await obsolete.pending, [])
    assert.equal(active.size, 0)
    track([original])
    late('invalid: [')
    assert.equal(rules.current(context, [original]), undefined)
    active.get('old.tag-router')(undefined)
    assert.deepEqual(await rules.apply(context, [original]).pending, [original])
    for (let index = 0; index < 80; index++) {
      const current = lifecycleEndpoint('rotated-' + index, 39001 + index)
      track([current])
      assert.deepEqual(await rules.apply(context, [current]).pending, [current])
      assert.equal(active.size, 5)
    }
    track([])
    assert.equal(active.size, 0)
  } finally {
    rules.close()
  }
})

test(
  'an obsolete rule load cannot block a replacement found in a different registry view',
  { timeout: 25_000 },
  async () => {
    const group = `dj-rule-view-${suffix}`
    const old = `${group}-old`
    const replacement = `${group}-new`
    const registry = Object.fromEntries(
      ['left', 'right'].map((id) => [
        id,
        {
          address: zookeeperAddress,
          pollIntervalMs: 100,
          rootPath: `/${group}-${id}`
        }
      ])
    )
    const provide = (application, registryId, label) => {
      const provider = new RuntimeFixture({
        application: { name: application },
        protocol: { tri: { host: '127.0.0.1', port: 0 } },
        registry: { [registryId]: registry[registryId] }
      })
      provider.exportRoute(service, { unary: () => ({ text: label }) }, { group })
      return provider
    }
    const first = provide(old, 'left', 'first')
    const other = provide(old, 'right', 'other')
    const next = provide(replacement, 'left', 'replacement')
    const errors = []
    const consumer = new RuntimeFixture({
      application: { name: `${group}-reader` },
      registry,
      configCenter: { registry: 'left', routes: true },
      onError: (error) => errors.push(error)
    })
    const leftOptions = {
      group,
      registryIds: ['left'],
      application: [old, replacement],
      timeoutMs: 8000
    }
    const rightOptions = {
      group,
      registryIds: ['right'],
      application: old,
      timeoutMs: 8000
    }
    try {
      await java(
        'put-zookeeper-config',
        zookeeperAddress,
        'dubbo',
        `${old}.tag-router`,
        'tags: ['
      ).finished()
      await Promise.all([first.start(), other.start(), consumer.start()])
      const view = consumer.subscribe(service, leftOptions)
      const rightView = consumer.subscribe(service, rightOptions)
      await Promise.all([view.ready(), rightView.ready()])
      const left = consumer.idl(service, leftOptions)
      const right = consumer.idl(service, rightOptions)
      const deferred = left.unary({ text: 'awaiting route' })
      const shared = right.unary({ text: 'same malformed rule' })
      void deferred.catch(() => undefined)
      void shared.catch(() => undefined)
      await eventually(() =>
        errors.some((error) => error.message.includes(`${old}.tag-router`))
      )
      await next.start()
      await eventually(() => view.current().length === 2)
      await first.close()
      assert.equal((await deferred).text, 'replacement')
      assert.equal(rightView.current()[0].instance.application, old)
      assert.equal(consumer.status().routingRules, 7)
      assert.equal(consumer.release(right), true)
      await assert.rejects(
        shared,
        (error) => error.code === Code.FailedPrecondition
      )
      assert.equal(consumer.status().routingRules, 5)
    } finally {
      await Promise.all([
        consumer.close(),
        first.close(),
        other.close(),
        next.close()
      ])
    }
  }
)

test('a quarantined address keeps its backoff outside the pool until its last subscriber withdraws it', async () => {
  const pool = new Connections({
    maxConnections: 1,
    failureThreshold: 2,
    recoveryInitialDelayMs: 30_000
  })
  const old = lifecycleEndpoint('old', await freePort())
  const replacement = lifecycleEndpoint('replacement', await freePort())
  try {
    const track = pool.observe()
    const shared = pool.observe()
    track([old])
    shared([old])
    const entry = pool.prepare(old, false)
    await assert.rejects(
      pool.open(entry),
      (error) => error.code === Code.Unavailable
    )
    assert.equal(pool.status()[0].consecutiveFailures, 1)
    assert.equal(pool.status()[0].retryAt, undefined)
    track([replacement])
    assert.ok(pool.prepare(replacement, false))
    assert.equal(pool.status().find(({ url }) => url === old.url).pooled, false)
    await assert.rejects(
      pool.open(pool.prepare(old, false)),
      (error) => error.code === Code.Unavailable
    )
    const retryAt = pool.status()[0].retryAt
    assert.ok(retryAt)
    assert.equal(pool.status()[0].consecutiveFailures, 2)
    assert.ok(pool.prepare(replacement, false))
    assert.equal(pool.prepare(old, false), undefined)
    assert.deepEqual(
      pool
        .status()
        .map(({ url, pooled, retryAt }) => ({ url, pooled, retryAt })),
      [
        { url: replacement.url, pooled: true, retryAt: undefined },
        { url: old.url, pooled: false, retryAt }
      ]
    )
    shared([])
    assert.deepEqual(
      pool.status().map((connection) => connection.url),
      [replacement.url]
    )
    shared([old])
    assert.ok(pool.prepare(old, false))
  } finally {
    pool.close()
  }
})

test('a slow metadata revision does not block a healthy revision or resurrect removed instances', async () => {
  const watchers = new Map()
  const name = 'dubbo.example.TestService'
  let release, requested
  const started = new Promise((resolve) => {
    requested = resolve
  })
  const slow = new Promise((resolve) => {
    release = resolve
  })
  const instance = (application, revision, port) => ({
    application,
    host: '127.0.0.1',
    port,
    enabled: true,
    healthy: true,
    weight: 100,
    metadata: {
      [metadataRevisionKey]: revision,
      'dubbo.metadata.storage-type': 'remote'
    }
  })
  const metadata = (app, revision) =>
    JSON.stringify({
      app,
      revision,
      services: {
        [name]: { name, protocol: 'tri', path: name, port: 0, params: {} }
      }
    })
  const discovery = new Discovery({
    metadataTimeoutMs: 1000,
    retryDelayMs: 100,
    maxStaleMs: 1000,
    onError: () => {}
  })
  let mappingWatches = 0
  let slowReads = 0
  const source = {
    registry: {
      watchInstances(app, update) {
        watchers.set(app, update)
        return () => watchers.delete(app)
      }
    },
    metadata: {
      watchApplications(_service, update) {
        mappingWatches++
        update(['slow', 'ready'])
        return () => mappingWatches--
      },
      async getMetadata(app, revision) {
        if (app !== 'slow') return metadata(app, revision)
        slowReads++
        requested()
        return slow
      }
    }
  }
  const targets = discovery.subscribe([source], { name })
  const other = discovery.subscribe([source], { name })
  try {
    assert.equal(mappingWatches, 1)
    watchers.get('slow')([instance('slow', 'r1', 50001)])
    await started
    assert.equal(slowReads, 1)
    watchers.get('ready')([instance('ready', 'r2', 50002)])
    assert.deepEqual(
      (await targets.ready(200)).map((target) => target.instance.port),
      [50002]
    )
    assert.equal((await other.ready(200))[0].instance.port, 50002)
    other.close()
    assert.equal(mappingWatches, 1)
    watchers.get('ready')([])
    assert.deepEqual(targets.current(), [])
    watchers.get('slow')([])
    release(metadata('slow', 'r1'))
    await delay(0)
    assert.deepEqual(targets.current(), [])
    watchers.get('slow')([instance('slow', 'r1', 50003)])
    assert.deepEqual(
      (await targets.ready(200)).map((target) => target.instance.port),
      [50003]
    )
  } finally {
    release(metadata('slow', 'r1'))
    other.close()
    targets.close()
    discovery.close()
  }
  assert.equal(mappingWatches, 0)
})

test('closing the last reference removes active and queued metadata requests', async () => {
  const { name, watchers, instance, document, source } = metadataFixture()
  const errors = []
  const discovery = new Discovery({
    metadataTimeoutMs: 5000,
    maxConcurrentMetadataRequests: 1,
    retryDelayMs: 100,
    maxStaleMs: 1000,
    onError: (error) => errors.push(error)
  })
  const reads = []
  source.metadata.getMetadata = async (app, revision, signal) => {
    reads.push({ app, signal })
    if (app === 'healthy') return document(app, revision)
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), {
        once: true
      })
    })
  }
  const apps = [
    'abandoned',
    ...Array.from({ length: 12 }, (_, i) => `queued-${i}`)
  ]
  const retired = discovery.subscribe([source], { name }, apps)
  const healthy = discovery.subscribe([source], { name }, ['healthy'])
  try {
    for (const app of apps) watchers.get(app)([instance(app, 'r1')])
    watchers.get('healthy')([instance('healthy', 'r1')])
    assert.deepEqual(
      reads.map(({ app }) => app),
      ['abandoned']
    )
    retired.close()
    assert.equal(reads[0].signal.reason.code, Code.Canceled)
    assert.equal((await healthy.ready(300))[0].instance.application, 'healthy')
    assert.deepEqual(
      reads.map(({ app }) => app),
      ['abandoned', 'healthy']
    )
    assert.deepEqual(errors, [])
  } finally {
    retired.close()
    healthy.close()
    discovery.close()
  }
})

test('shared metadata survives one release and discards replies from removed revisions', async () => {
  const { name, watchers, instance, document, source } = metadataFixture()
  const errors = []
  const discovery = new Discovery({
    metadataTimeoutMs: 5000,
    maxConcurrentMetadataRequests: 1,
    retryDelayMs: 100,
    maxStaleMs: 1000,
    onError: (error) => errors.push(error)
  })
  const requests = []
  source.metadata.getMetadata = (app, revision, signal) =>
    new Promise((resolve) => {
      requests.push({ app, revision, signal, resolve })
    })
  const first = discovery.subscribe([source], { name }, ['provider'])
  const remaining = discovery.subscribe([source], { name }, ['provider'])
  try {
    const publish = (revision) =>
      watchers.get('provider')([instance('provider', revision)])
    publish('shared')
    assert.equal(requests.length, 1)
    first.close()
    assert.equal(requests[0].signal.aborted, false)
    requests[0].resolve(document('provider', 'shared'))
    assert.equal((await remaining.ready(300))[0].service.path, name)

    publish('replacement')
    await eventually(() => requests.length === 2)
    watchers.get('provider')([])
    assert.equal(requests[1].signal.reason.code, Code.Canceled)
    publish('replacement')
    await eventually(() => requests.length === 3)
    requests[1].resolve(document('provider', 'replacement', 'obsolete'))
    await delay(0)
    assert.deepEqual(remaining.current(), [])
    requests[2].resolve(document('provider', 'replacement', 'current'))
    assert.equal((await remaining.ready(300))[0].service.path, 'current')
    assert.deepEqual(errors, [])
  } finally {
    first.close()
    remaining.close()
    discovery.close()
    for (const { app, revision, resolve } of requests)
      resolve(document(app, revision))
  }
})

test('same-revision replacement cancels obsolete Triple metadata reads and refreshes queued targets', async () => {
  const { name, watchers, instance, source } = metadataFixture()
  const app = 'provider'
  const queuedApp = 'queued'
  const revision = 'r1'
  const errors = []
  const cancelled = []
  const reads = []
  const sessions = new Set()
  const recordNetworkError = (error) => {
    if (error.code !== 'ERR_HTTP2_SESSION_ERROR') errors.push(error)
  }
  const oldServer = createHttp2Server()
  oldServer.on('stream', (stream, headers) => {
    reads.push({ target: 'old', app: headers['tri-service-group'] })
    stream.once('close', () => cancelled.push(stream.rstCode))
  })
  const newServer = createHttp2Server(
    dubboNodeAdapter({
      triple: true,
      routes(router) {
        for (const provider of [app, queuedApp]) {
          router.service(
            metadataService,
            {
              getMetadataInfo(request) {
                reads.push({ target: 'new', app: provider })
                return {
                  app: provider,
                  version: request.revision,
                  services: {
                    [name]: { name, protocol: 'tri', path: name }
                  }
                }
              }
            },
            { serviceGroup: provider, serviceVersion: metadataVersion }
          )
        }
      }
    })
  )
  const discovery = new Discovery({
    metadataTimeoutMs: 5000,
    maxConcurrentMetadataRequests: 1,
    retryDelayMs: 100,
    maxStaleMs: 1000,
    onError: (error) => errors.push(error)
  })
  const targets = discovery.subscribe([source], { name }, [app, queuedApp])
  const other = discovery.subscribe([source], { name }, [app])
  try {
    for (const server of [oldServer, newServer]) {
      server.on('session', (session) => {
        sessions.add(session)
        session.on('error', recordNetworkError)
        session.once('close', () => sessions.delete(session))
      })
      server.on('stream', (stream) => stream.on('error', recordNetworkError))
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
    }
    const local = (application, server, port) => ({
      ...instance(application, revision),
      port,
      metadata: {
        [metadataRevisionKey]: revision,
        [metadataUrlKey]: JSON.stringify({
          protocol: 'tri',
          port: server.address().port
        }),
        'meta-v': metadataVersion
      }
    })
    const oldAddress = local(app, oldServer, 50051)
    const newAddress = local(app, newServer, 50052)
    const opened = once(oldServer, 'stream')
    watchers.get(app)([oldAddress])
    await opened

    watchers.get(queuedApp)([local(queuedApp, oldServer, 50151)])
    watchers.get(queuedApp)([local(queuedApp, newServer, 50152)])
    watchers.get(app)([newAddress, { ...oldAddress, port: 50053 }])
    await delay(25)
    assert.deepEqual(cancelled, [])
    assert.deepEqual(reads, [{ target: 'old', app }])

    watchers.get(app)([newAddress])
    assert.equal((await other.ready(1000))[0].instance.port, 50052)
    await eventually(() => targets.current().length === 2, 1000)
    assert.deepEqual(
      targets.current().map((endpoint) => endpoint.instance.port),
      [50052, 50152]
    )
    await eventually(() => cancelled.length === 1, 1000)
    assert.equal(cancelled[0], http2.NGHTTP2_CANCEL)
    assert.deepEqual(reads, [
      { target: 'old', app },
      { target: 'new', app },
      { target: 'new', app: queuedApp }
    ])
    assert.deepEqual(errors, [])
  } finally {
    other.close()
    targets.close()
    discovery.close()
    for (const session of sessions) session.destroy()
    await Promise.all(
      [oldServer, newServer].map(
        (server) => new Promise((resolve) => server.close(resolve))
      )
    )
  }
})

test('same-revision updates keep remote reads across address changes and retry immediately for a new metadata target', async () => {
  const { name, watchers, instance, document, source } = metadataFixture()
  const errors = []
  const reads = []
  source.metadata.getMetadata = async (app, revision, signal) =>
    new Promise((resolve) => reads.push({ app, revision, signal, resolve }))
  const discovery = new Discovery({
    metadataTimeoutMs: 5000,
    retryDelayMs: 5000,
    maxStaleMs: 1000,
    onError: (error) => errors.push(error)
  })
  const app = 'provider'
  const targets = discovery.subscribe([source], { name }, [app])
  try {
    const publish = (provider) => watchers.get(app)([provider])
    const remote = instance(app, 'r1')
    const local = {
      ...instance(app, 'r2'),
      metadata: { [metadataRevisionKey]: 'r2' }
    }
    publish(remote)
    publish({ ...remote, port: 50154 })
    assert.equal(reads.length, 1)
    assert.equal(reads[0].signal.aborted, false)
    reads[0].resolve(document(app, 'r1'))
    assert.equal((await targets.ready(1000))[0].instance.port, 50154)

    publish(local)
    await eventually(() => errors.length === 1, 1000)
    assert.match(
      errors[0].message,
      /does not advertise a Triple metadata service/
    )
    publish({ ...local, port: 50155 })
    await delay(25)
    assert.equal(errors.length, 1)
    publish(instance(app, 'r2'))
    assert.equal(reads.length, 2)
    reads[1].resolve(document(app, 'r2'))
    assert.equal((await targets.ready(1000))[0].instance.port, 50054)
    assert.equal(errors.length, 1)
  } finally {
    targets.close()
    discovery.close()
    for (const { app, revision, resolve } of reads)
      resolve(document(app, revision))
  }
})

test(
  'mixed metadata sources share the revision timeout even when a fallback arrives during a read',
  { timeout: 25_000 },
  async () => {
    const { name, watchers, instance, document, source } = metadataFixture()
    const apps = [
      'mixed',
      'local-arrives',
      'remote-arrives',
      'local-withdrawn',
      'invalid-remote',
      'invalid-local'
    ]
    const revision = 'r1'
    const remoteReads = new Map()
    const localReads = []
    const errors = []
    const sessions = new Set()
    const center = createHttpServer((request, response) => {
      const url = new URL(request.url, 'http://localhost')
      response.setHeader('content-type', 'application/json')
      if (url.pathname === '/nacos/v3/admin/core/state/readiness') {
        response.end(JSON.stringify({ code: 0, data: 'UP' }))
        return
      }
      assert.equal(url.pathname, '/nacos/v3/client/cs/config')
      const app = url.searchParams.get('dataId')
      assert.equal(url.searchParams.get('groupName'), revision)
      const read = { closed: false, response }
      remoteReads.set(app, read)
      response.once('close', () => (read.closed = true))
      if (app === 'remote-arrives' || app === 'invalid-local') {
        response.end(JSON.stringify({ code: 0, data: document(app, revision) }))
      } else if (app === 'invalid-remote') {
        response.end(
          JSON.stringify({
            code: 0,
            data: JSON.stringify({ app, revision, services: { [name]: null } })
          })
        )
      }
    })
    const metadata = createHttp2Server(
      dubboNodeAdapter({
        triple: true,
        routes(router) {
          for (const app of apps) {
            router.service(
              metadataService,
              {
                getMetadataInfo(request, context) {
                  localReads.push(app)
                  if (app === 'remote-arrives') {
                    return new Promise((_, reject) => {
                      const { signal } = context
                      signal.addEventListener(
                        'abort',
                        () => reject(signal.reason),
                        { once: true }
                      )
                    })
                  }
                  return {
                    app,
                    version: request.revision,
                    services: {
                      [name]:
                        app === 'invalid-local'
                          ? {}
                          : { name, protocol: 'tri', path: name }
                    }
                  }
                }
              },
              { serviceGroup: app, serviceVersion: metadataVersion }
            )
          }
        }
      })
    )
    metadata.on('session', (session) => {
      sessions.add(session)
      session.on('error', () => undefined)
      session.once('close', () => sessions.delete(session))
    })
    metadata.on('stream', (stream) => stream.on('error', () => undefined))
    const discovery = new Discovery({
      metadataTimeoutMs: 2400,
      maxConcurrentMetadataRequests: 1,
      retryDelayMs: 5000,
      maxStaleMs: 1000,
      onError: (error) => errors.push(error)
    })
    const subscriptions = []
    let nacos
    try {
      for (const server of [center, metadata]) {
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
      }
      nacos = await createRegistry({
        address: `nacos://127.0.0.1:${
          center.address().port
        }?nacosApiVersion=v3`,
        timeoutMs: 5000
      })
      await nacos.start()
      source.metadata = nacos
      for (const app of apps) {
        const subscription = discovery.subscribe([source], { name }, [app])
        subscriptions.push(subscription)
        const publish = watchers.get(app)
        const remote = instance(app, revision)
        const local = {
          ...remote,
          port: remote.port + 1,
          metadata: {
            [metadataRevisionKey]: revision,
            [metadataStorageKey]: 'local',
            [metadataUrlKey]: JSON.stringify({
              protocol: 'tri',
              port: metadata.address().port
            }),
            'meta-v': metadataVersion
          }
        }
        if (app === 'local-withdrawn') {
          publish([remote, local])
          await eventually(() => remoteReads.has(app), 1000)
          publish([remote])
          await delay(1300)
          const read = remoteReads.get(app)
          assert.equal(read.closed, false)
          read.response.end(
            JSON.stringify({ code: 0, data: document(app, revision) })
          )
        } else if (app === 'remote-arrives') {
          publish([local])
          await eventually(() => localReads.includes(app), 1000)
          publish([local, remote])
        } else if (app === 'local-arrives') {
          publish([remote])
          await eventually(() => remoteReads.has(app), 1000)
          publish([remote, local])
        } else if (app === 'invalid-local') {
          publish([local, remote])
        } else {
          publish([remote, local])
        }
        const endpoints = await subscription.ready(1750)
        assert.deepEqual(
          endpoints.map((endpoint) => endpoint.instance.port).sort(),
          app === 'local-withdrawn' ? [remote.port] : [remote.port, local.port]
        )
        assert.equal(
          localReads.filter((provider) => provider === app).length,
          app === 'local-withdrawn' ? 0 : 1
        )
        await eventually(() => remoteReads.get(app)?.closed, 1000)
        assert.deepEqual(errors, [])
      }
    } finally {
      for (const subscription of subscriptions) subscription.close()
      discovery.close()
      await nacos?.close()
      for (const { response } of remoteReads.values()) response.destroy()
      for (const session of sessions) session.destroy()
      await Promise.all(
        [center, metadata].map(
          (server) => new Promise((resolve) => server.close(resolve))
        )
      )
    }
  }
)

test(
  'same-revision ZooKeeper rollover discovers and calls a healthy Java provider',
  { timeout: 55_000 },
  async () => {
    const name = `dj-java-rollover-${suffix}`
    const address = zookeeperAddress
    const registryOptions = { address, rootPath: `/${name}` }
    const [javaRegistry, rolloverRegistry] = await Promise.all([
      createRegistry({ address }),
      createRegistry(registryOptions)
    ])
    const errors = []
    const consumer = new RuntimeFixture({
      application: { name: `js-rollover-${suffix}` },
      discovery: { metadataTimeoutMs: 12_000 },
      registry: { fixture: registryOptions },
      onError: (error) => errors.push(error)
    })
    const oldServer = createHttp2Server()
    const sessions = new Set()
    const recordNetworkError = (error) => {
      if (error.code !== 'ERR_HTTP2_SESSION_ERROR') errors.push(error)
    }
    oldServer.on('session', (session) => {
      sessions.add(session)
      session.on('error', recordNetworkError)
      session.once('close', () => sessions.delete(session))
    })
    let opened = false
    let cancelled
    oldServer.on('stream', (stream) => {
      opened = true
      stream.on('error', recordNetworkError)
      stream.once('close', () => (cancelled = stream.rstCode))
    })
    const provider = java(
      'provider',
      address,
      name,
      'local',
      String(await freePort()),
      name
    )
    let stopWatching
    try {
      await Promise.all([javaRegistry.start(), rolloverRegistry.start()])
      assert.equal(await provider.waitFor('DISCOVERY_READY'), version)
      let instances = []
      stopWatching = javaRegistry.watchInstances(
        name,
        (value) => (instances = value),
        (error) => errors.push(error)
      )
      await eventually(() => instances.length === 1)
      const [healthy] = instances
      const advertised = JSON.parse(healthy.metadata[metadataUrlKey])
      assert.ok(healthy.metadata[metadataRevisionKey])
      assert.equal(healthy.metadata['meta-v'], metadataVersion)

      oldServer.listen(0, '127.0.0.1')
      await once(oldServer, 'listening')
      const { port } = oldServer.address()
      const unregister = await rolloverRegistry.register({
        ...healthy,
        host: '127.0.0.1',
        port,
        metadata: {
          ...healthy.metadata,
          [metadataUrlKey]: JSON.stringify({
            ...advertised,
            port: String(port)
          })
        }
      })
      const selection = {
        application: name,
        group: name,
        version: serviceVersion
      }
      await consumer.start()
      const watcher = consumer.subscribe(service, selection)
      const client = consumer.idl(service, selection)
      await eventually(() => opened)

      await rolloverRegistry.register(healthy)
      await unregister()
      const [target] = await watcher.ready(2000)
      assert.equal(target.instance.port, healthy.port)
      assert.equal(
        (await client.unary({ text: 'rollover' })).text,
        'java:rollover'
      )
      await eventually(() => cancelled === http2.NGHTTP2_CANCEL, 1000)
      assert.deepEqual(errors, [])
    } finally {
      stopWatching?.()
      for (const session of sessions) session.destroy()
      await Promise.all([
        provider.stop(),
        consumer.close(),
        javaRegistry.close(),
        rolloverRegistry.close(),
        new Promise((resolve) => oldServer.close(resolve))
      ])
    }
  }
)

function metadataFixture() {
  const name = 'dubbo.example.MetadataTest'
  const watchers = new Map()
  return {
    name,
    watchers,
    instance: (application, revision) => ({
      application,
      host: '127.0.0.1',
      port: 50054,
      enabled: true,
      healthy: true,
      weight: 1,
      metadata: {
        [metadataRevisionKey]: revision,
        'dubbo.metadata.storage-type': 'remote'
      }
    }),
    document: (app, revision, path = name) =>
      JSON.stringify({
        app,
        revision,
        services: {
          [name]: { name, protocol: 'tri', path, port: 0, params: {} }
        }
      }),
    source: {
      registry: {
        watchInstances(app, update) {
          watchers.set(app, update)
          return () => watchers.delete(app)
        }
      },
      metadata: {}
    }
  }
}

test('current registry snapshots take precedence over overlapping stale addresses', async () => {
  const { name, instance, document } = metadataFixture()
  const app = 'overlapping-provider'
  const revision = 'r1'
  const buildSource = (weight) => {
    const mapping = {}
    const instances = {}
    const registry = {
      watchApplications(_name, update, error) {
        Object.assign(mapping, { update, error })
        return () => undefined
      },
      watchInstances(_app, update, error) {
        Object.assign(instances, { update, error })
        return () => undefined
      },
      async getMetadata() {
        return document(app, revision)
      }
    }
    return {
      source: { registry, metadata: registry },
      mapping,
      instances,
      publishInstances: () =>
        instances.update([{ ...instance(app, revision), weight }])
    }
  }
  const primary = buildSource(11)
  const mirror = buildSource(22)
  const sources = [primary.source, mirror.source]
  const discovery = new Discovery({
    metadataTimeoutMs: 1000,
    retryDelayMs: 100,
    maxStaleMs: 1000,
    onError: () => {}
  })
  const subscription = discovery.subscribe(sources, { name })
  let late
  const weight = () => subscription.current()[0]?.instance.weight
  const offline = new Error('registry unavailable')
  try {
    for (const entry of [primary, mirror]) {
      entry.mapping.update([app])
      entry.publishInstances()
    }
    await eventually(() => weight() === 22)
    assert.equal(subscription.current().length, 1)

    mirror.mapping.error(offline)
    assert.equal(weight(), 11)
    late = discovery.subscribe(sources, { name })
    await late.ready()
    await delay(0)
    assert.deepEqual(
      late.current().map((endpoint) => endpoint.instance.weight),
      [11]
    )
    mirror.mapping.update([app])
    assert.equal(weight(), 22)

    mirror.instances.error(offline)
    assert.equal(weight(), 11)
    primary.instances.error(offline)
    assert.equal(weight(), 22)
    primary.publishInstances()
    assert.equal(weight(), 11)
    mirror.publishInstances()
    assert.equal(weight(), 22)
  } finally {
    late?.close()
    subscription.close()
    discovery.close()
  }
})

test('accepted inbound RPC can use an outbound reference during application drain', async () => {
  const make = (name) =>
    new RuntimeFixture({
      application: { name },
      protocol: { tri: { host: '127.0.0.1', port: 0, httpJson: false } }
    })
  const downstream = make('drain-downstream')
  const gateway = make('drain-gateway')
  const consumer = make('drain-client')
  const origin = (app) => 'http://127.0.0.1:' + app.address().port
  let entered, release
  const admitted = new Promise((resolve) => {
    entered = resolve
  })
  const gate = new Promise((resolve) => {
    release = resolve
  })
  try {
    downstream.exportRoute(service, { unary: (value) => value })
    await downstream.start()
    const dependency = gateway.idl(service, { url: origin(downstream) })
    gateway.exportRoute(service, {
      async unary(value) {
        entered()
        await gate
        return dependency.unary(value)
      }
    })
    await gateway.start()
    await consumer.start()
    const client = consumer.idl(service, { url: origin(gateway) })
    const response = client.unary({ text: 'admitted' })
    void response.catch(() => undefined)
    await admitted
    const stopped = gateway.close()
    await assert.rejects(
      dependency.unary({ text: 'outside admission' }),
      (error) => error.code === Code.FailedPrecondition
    )
    release()
    assert.equal((await response).text, 'admitted')
    await stopped
  } finally {
    release()
    await Promise.all([consumer.close(), gateway.close(), downstream.close()])
  }
})

test('separate registry selections publish different metadata for the same application', async () => {
  const name = `dj-multi-${suffix}`
  const scoped = {
    left: { address: zookeeperAddress, rootPath: `/services-left-${suffix}` },
    right: { address: zookeeperAddress, rootPath: `/services-right-${suffix}` }
  }
  const publisher = new RuntimeFixture({
    application: { name },
    registry: scoped,
    protocol: { tri: { host: '127.0.0.1', port: 0 } }
  })
  const reader = new RuntimeFixture({
    application: { name: `reader-${suffix}` },
    registry: scoped
  })
  for (const id of Object.keys(scoped)) {
    publisher.exportRoute(
      service,
      { unary: (value) => value },
      {
        group: id,
        version: serviceVersion,
        registryIds: [id]
      }
    )
  }
  try {
    await publisher.start()
    await reader.start()
    const selector = { application: name, version: serviceVersion }
    const left = reader.subscribe(service, {
      ...selector,
      group: '*',
      registryIds: ['left']
    })
    const right = reader.subscribe(service, {
      ...selector,
      group: '*',
      registryIds: ['right']
    })
    const [a, b] = await Promise.all([left.ready(), right.ready()])
    assert.equal(a.length, 1)
    assert.equal(b.length, 1)
    assert.equal(a[0].service.group, 'left')
    assert.equal(b[0].service.group, 'right')
    assert.notEqual(
      a[0].instance.metadata[metadataRevisionKey],
      b[0].instance.metadata[metadataRevisionKey]
    )
    assert.equal(a[0].url, b[0].url)
  } finally {
    await Promise.all([reader.close(), publisher.close()])
  }
})

test(
  'Nacos mapping CAS preserves concurrent JS and Java app registrations',
  {
    skip:
      !nacosAddress && 'set DUBBO_NACOS_ADDRESS to test a running Nacos server',
    timeout: 25_000
  },
  async () => {
    const key = `org.apache.dubbo.js.Mapping-${suffix}`
    const left = await createRegistry(registryConfig(nacosAddress))
    const right = await createRegistry(registryConfig(nacosAddress))
    const other = await Promise.all(
      Array.from({ length: 2 }, () =>
        createRegistry(registryConfig(nacosAddress))
      )
    )
    const publishers = [left, right, ...other]
    try {
      await Promise.all(publishers.map((registry) => registry.start()))
      const fresh = key + '-fresh'
      const appNames = publishers.map((_, index) => `first-${index}`)
      await Promise.all(
        publishers.map((registry, index) =>
          registry.addApplication(fresh, appNames[index])
        )
      )
      assert.equal(await left.getConfig('mapping', fresh), appNames.join(','))
      const read = left.getConfig.bind(left)
      const observed = () =>
        read('mapping', key).catch((error) => {
          if (error.status === 409) return undefined
          throw error
        })
      await left.addApplication(key, 'seed')
      await eventually(async () => (await observed()) === 'seed')

      let arrive
      const bothHaveRead = new Promise((resolve) => {
        arrive = resolve
      })
      let reads = 0
      const race = (registry) => {
        const getConfig = registry.getConfig.bind(registry)
        registry.getConfig = async (group, dataId) => {
          const content = await getConfig(group, dataId)
          assert.equal(content, 'seed')
          registry.getConfig = getConfig
          if (++reads === 2) arrive()
          await bothHaveRead
          return content
        }
      }
      race(left)
      race(right)
      await Promise.all([
        left.addApplication(key, 'js-one'),
        right.addApplication(key, 'js-two')
      ])
      const jsApps = 'js-one,js-two,seed'
      await eventually(async () => (await observed()) === jsApps, 3000)

      left.getConfig = async (group, dataId) => {
        left.getConfig = read
        const content = await read(group, dataId)
        assert.equal(content, jsApps)
        const md5 = javaInteropDigest(content).toString('hex')
        const publisher = java(
          'nacos-mapping-cas',
          nacosAddress,
          key,
          `java-app,${content}`,
          md5
        )
        assert.equal(await publisher.waitFor('NACOS_CAS'), 'true')
        await publisher.finished()
        return content
      }
      await left.addApplication(key, 'js-three')
      await eventually(
        async () =>
          (await observed()) === 'java-app,js-one,js-three,js-two,seed'
      )

      const publish = left.publishConfig.bind(left)
      left.publishConfig = async () => {
        left.publishConfig = publish
        return true
      }
      await left.addApplication(key, 'confirmed')
      assert.equal(
        await observed(),
        'confirmed,java-app,js-one,js-three,js-two,seed'
      )
    } finally {
      await Promise.all(publishers.map((registry) => registry.close()))
    }
  }
)

test(
  'Nacos remote revision is immutable under concurrent publication',
  {
    skip:
      !nacosAddress && 'set DUBBO_NACOS_ADDRESS to test a running Nacos server',
    timeout: 15_000
  },
  async () => {
    const app = `dj-revision-${suffix}`
    const revision = randomBytes(16).toString('hex')
    const registries = await Promise.all(
      [0, 1].map(() => createRegistry(registryConfig(nacosAddress)))
    )
    const first = JSON.stringify({ app, revision, services: {} })
    const second = JSON.stringify({ app, revision, services: { other: {} } })
    try {
      await Promise.all(registries.map((registry) => registry.start()))
      const outcomes = await Promise.allSettled(
        [first, second].map((content, index) =>
          registries[index].putMetadata(app, revision, content)
        )
      )
      assert.deepEqual(new Set(outcomes.map(({ status }) => status)), new Set([
        'fulfilled',
        'rejected'
      ]))
      const denied = outcomes.find(({ status }) => status === 'rejected')
      assert.match(denied.reason.message, /metadata revision conflict/)
      const content = outcomes[0].status === 'fulfilled' ? first : second
      await Promise.all(
        registries.map((registry) =>
          registry.putMetadata(app, revision, content)
        )
      )
      assert.deepEqual(
        await Promise.all(
          registries.map((registry) => registry.getMetadata(app, revision))
        ),
        [content, content]
      )
    } finally {
      await Promise.all(registries.map((registry) => registry.close()))
    }
  }
)

test(
  'Nacos keeps instances separate by group and cluster',
  {
    skip:
      !nacosAddress && 'set DUBBO_NACOS_ADDRESS to test a running Nacos server',
    timeout: 15_000
  },
  async () => {
    const app = `dj-isolation-${suffix}`
    const [left, right, other, all] = await Promise.all(
      [
        { group: 'LEFT', cluster: 'BLUE' },
        { group: 'LEFT', cluster: 'GREEN' },
        { group: 'RIGHT', cluster: 'BLUE' },
        { group: 'LEFT', clusters: ['BLUE', 'GREEN'] }
      ].map((scope) =>
        createRegistry({ ...registryConfig(nacosAddress, 100), ...scope })
      )
    )
    const registries = [left, right, other, all]
    const endpoints = Array.from({ length: registries.length })
    const stops = []
    try {
      await Promise.all(registries.map((registry) => registry.start()))
      for (const [index, registry] of registries.entries()) {
        stops.push(
          registry.watchInstances(
            app,
            (instances) => {
              endpoints[index] = instances
                .map((instance) => instance.port)
                .sort()
            },
            (error) => {
              endpoints[index] = error
            }
          )
        )
      }
      await eventually(() => {
        const failure = endpoints.find((entry) => entry instanceof Error)
        if (failure) throw failure
        return endpoints.every((entry) => Array.isArray(entry))
      })
      for (const [index, registry] of [left, right, other].entries()) {
        await registry.register({
          application: app,
          host: '127.0.0.1',
          port: 54000 + index,
          enabled: true,
          healthy: true,
          weight: 1,
          metadata: {}
        })
      }
      await eventually(
        () =>
          JSON.stringify(endpoints) ===
          '[[54000],[54001],[54002],[54000,54001]]'
      )
    } finally {
      for (const stop of stops) stop()
      await Promise.all(registries.map((registry) => registry.close()))
    }
  }
)

test(
  'Nacos shares registration across clients and restores the latest revision after owner handoff',
  {
    skip:
      !nacosAddress && 'set DUBBO_NACOS_ADDRESS to test a running Nacos server',
    timeout: 28_000
  },
  async () => {
    const name = `dj-shared-registration-${suffix}`
    const instance = {
      application: name,
      host: '127.0.0.1',
      port: 54007,
      enabled: true,
      healthy: true,
      weight: 1,
      metadata: { fixture: 'shared-registration' }
    }
    const alternate = new URL(nacosAddress)
    alternate.searchParams.append('backup', alternate.host)
    alternate.hostname = '127.0.0.1'
    alternate.port = String(await freePort())
    const firstEvents = []
    const remainingEvents = []
    const first = await createRegistry(
      registryConfig(nacosAddress, 100),
      (event) => firstEvents.push(event)
    )
    const remaining = await createRegistry(
      registryConfig(alternate.toString(), 100),
      (event) => remainingEvents.push(event)
    )
    const observer = await createRegistry(registryConfig(nacosAddress, 100))
    const publisher = {}
    const revision = (generation) => ({ publisher, generation })
    let instances = []
    let watchError
    let stop
    try {
      await Promise.all([first.start(), remaining.start(), observer.start()])
      const [releaseFirst, releaseRemaining] = await Promise.all([
        first.register(instance, revision(1)),
        remaining.register(instance, revision(1))
      ])
      stop = observer.watchInstances(
        name,
        (snapshot) => {
          instances = snapshot
        },
        (error) => {
          watchError = error
        }
      )
      await eventually(
        () => instances[0]?.metadata.fixture === 'shared-registration'
      )
      assert.equal(
        [...firstEvents, ...remainingEvents].filter(
          (event) => event.operation === 'register' && event.outcome === 'ok'
        ).length,
        1
      )
      const latest = { ...instance, metadata: { fixture: 'latest-revision' } }
      await Promise.all([
        releaseFirst.update(latest, revision(2)),
        releaseRemaining.update(latest, revision(2))
      ])
      await releaseRemaining.update(instance, revision(1))
      await eventually(() => instances[0]?.metadata.fixture === 'latest-revision')
      assert.equal(
        [...firstEvents, ...remainingEvents].filter(
          (event) => event.operation === 'register' && event.outcome === 'ok'
        ).length,
        2
      )
      await releaseFirst()
      await first.close()
      await eventually(
        () =>
          remainingEvents.some(
            (event) => event.operation === 'renew' && event.outcome === 'ok'
          ),
        10_000
      )
      assert.equal(instances.length, 1)
      assert.equal(instances[0].metadata.fixture, 'latest-revision')
      assert.ok(!firstEvents.some((event) => event.operation === 'deregister'))
      if (nacosApiVersion === 'v3') {
        const configured = new URL(nacosAddress)
        const root = `${configured.searchParams.get('secure') === 'true' ? 'https' : 'http'}://${configured.host}`
        const context = !configured.pathname || configured.pathname === '/'
          ? '/nacos'
          : configured.pathname.replace(/\/$/, '')
        const endpoint = (path) => new URL(context + path, root)
        const registration = endpoint('/v3/client/ns/instance')
        registration.search = new URLSearchParams({
          serviceName: name,
          groupName: configured.searchParams.get('group') ?? 'DEFAULT_GROUP',
          namespaceId: configured.searchParams.get('namespace') ?? 'public',
          clusterName: configured.searchParams.get('cluster') ?? 'DEFAULT',
          ip: instance.host,
          port: String(instance.port),
          ephemeral: 'true'
        })
        const authorized = await nacosFixtureAuth(endpoint, configured)
        const response = await authorized(registration, 'DELETE')
        assert.equal((await response.json()).code, 0)
        await eventually(() => instances.length === 0)
        await eventually(
          () => instances[0]?.metadata.fixture === 'latest-revision',
          10_000
        )
        assert.ok(remainingEvents.some(
          ({ operation, outcome }) => operation === 'reregister' && outcome === 'ok'
        ))
      }
      await releaseRemaining()
      await eventually(() => instances.length === 0)
      assert.equal(watchError, undefined)
      assert.equal(
        remainingEvents.filter(
          (event) => event.operation === 'deregister' && event.outcome === 'ok'
        ).length,
        1
      )
    } finally {
      stop?.()
      await Promise.all([first.close(), remaining.close(), observer.close()])
    }
  }
)

test(
  'Nacos re-registers a withdrawn instance and loads application configuration',
  {
    skip:
      !nacosAddress && 'set DUBBO_NACOS_ADDRESS to test a running Nacos server',
    timeout: 35_000
  },
  async () => {
    const admin = new URL(nacosAddress)
    const root = new URL(
      `${admin.searchParams.get('secure') === 'true' ? 'https' : 'http'}://${
        admin.hostname
      }:${admin.port || '8848'}`
    )
    const context =
      admin.pathname === '/' || !admin.pathname
        ? '/nacos'
        : admin.pathname.replace(/\/$/, '')
    const endpoint = (path) => new URL(context + path, root)
    const namespace =
      admin.searchParams.get('namespace') ??
      (nacosApiVersion === 'v3' ? 'public' : '')
    const name = `dj-nacos-beat-${suffix}`
    const consumer = `dj-nacos-config-${suffix}`
    const group = name
    const configFile = `dubbo-${suffix}.properties`
    const registry = { main: registryConfig(nacosAddress, 100) }
    const provider = new RuntimeFixture({
      application: { name, metadataType: 'remote' },
      registry,
      protocol: { tri: { host: '127.0.0.1', port: 0 } }
    })
    const reader = new RuntimeFixture({
      application: { name: consumer },
      registry,
      configCenter: { registry: 'main', configFile }
    })
    const configUrl = endpoint(
      nacosApiVersion === 'v3'
        ? '/v3/admin/cs/config'
        : nacosApiVersion === 'v2'
        ? '/v2/cs/config'
        : '/v1/cs/configs'
    )
    const query = new URLSearchParams({
      dataId: configFile,
      [nacosApiVersion === 'v3' ? 'groupName' : 'group']: consumer,
      [nacosApiVersion === 'v1' ? 'tenant' : 'namespaceId']: namespace
    })
    const auth = await nacosFixtureAuth(endpoint, admin)
    const writeConfig = async (content) => {
      const update = await auth(
        configUrl,
        'POST',
        new URLSearchParams({ ...Object.fromEntries(query), content })
      )
      assert.equal(
        nacosApiVersion === 'v1'
          ? await update.text()
          : (await update.json()).data,
        nacosApiVersion === 'v1' ? 'true' : true
      )
    }
    let entered
    let release
    const holding = new Promise((resolve) => {
      entered = resolve
    })
    const held = new Promise((resolve) => {
      release = resolve
    })
    provider.exportRoute(
      service,
      {
        async unary(value) {
          if (value.text === 'slow') await delay(250)
          if (value.text === 'hold-admission') {
            entered()
            await held
          }
          return value
        }
      },
      { group, version: serviceVersion }
    )
    try {
      const prefix = `dubbo.reference.${service.typeName}`
      const configuration = [
        'dubbo.consumer.timeout=100',
        `${prefix}.group=${group}`,
        `${prefix}.version=${serviceVersion}`,
        `${prefix}.init=true`,
        `${prefix}.lazy=true`,
        `${prefix}.provided-by=${name}`
      ].join('\n')
      await writeConfig(
        `${configuration}\n${prefix}.unary.parameters.hash.nodes=3`
      )
      const client = reader.idl(service, {
        maxPendingCalls: 1
      })
      await provider.start()
      await reader.start()
      assert.equal(reader.status().subscriptions, 1)
      assert.deepEqual(reader.connectionStatus(), [])
      const watch = reader.subscribe(service)
      const [target] = await watch.ready()
      assert.equal(target.instance.application, name)
      await assert.rejects(
        client.unary({ text: 'slow' }),
        (error) => error.code === Code.DeadlineExceeded
      )
      const affinity = {
        loadbalance: 'consistenthash',
        hashKey: 'session',
        timeoutMs: 1000
      }
      await assert.rejects(client.unary({ text: 'hash' }, affinity), {
        code: Code.InvalidArgument
      })
      const currentConfig = `${configuration}\n${prefix}.unary.parameters=[{hash.nodes:8}]`
      await writeConfig(currentConfig)
      await eventually(async () => {
        try {
          return (
            (await client.unary({ text: 'hash' }, affinity)).text === 'hash'
          )
        } catch (error) {
          if (error.code !== Code.InvalidArgument) throw error
          return false
        }
      })
      const original = client.unary(
        { text: 'hold-admission' },
        { timeoutMs: 8000 }
      )
      void original.catch(() => undefined)
      await Promise.race([holding, original])
      await writeConfig(`${currentConfig}\n${prefix}.unary.actives=1`)
      await eventually(
        () => reader.properties.get([`${prefix}.unary`], 'actives') === '1'
      )
      const waiting = client.unary(
        { text: 'admitted-by-update' },
        { timeoutMs: 8000 }
      )
      void waiting.catch(() => undefined)
      await assert.rejects(client.unary({ text: 'overflow' }), {
        code: Code.ResourceExhausted
      })
      await writeConfig(`${currentConfig}\n${prefix}.unary.actives=2`)
      assert.equal((await waiting).text, 'admitted-by-update')
      release()
      assert.equal((await original).text, 'hold-admission')
      const registration = endpoint(
        nacosApiVersion === 'v3'
          ? '/v3/client/ns/instance'
          : `/${nacosApiVersion}/ns/instance`
      )
      registration.search = new URLSearchParams({
        serviceName: name,
        groupName: admin.searchParams.get('group') ?? 'DEFAULT_GROUP',
        namespaceId: namespace,
        clusterName: admin.searchParams.get('cluster') ?? 'DEFAULT',
        ip: target.instance.host,
        port: String(target.instance.port),
        ephemeral: 'true'
      })
      const withdrawal = await auth(registration, 'DELETE')
      const withdrawn = await withdrawal.text()
      assert.ok(withdrawal.ok, withdrawn)
      if (nacosApiVersion !== 'v1') assert.equal(JSON.parse(withdrawn).code, 0)
      await eventually(() => watch.current().length === 0, 3000)
      await eventually(() => watch.current().length === 1, 15_000)
      assert.equal(
        watch.current()[0].instance.metadata[metadataRevisionKey],
        target.instance.metadata[metadataRevisionKey]
      )
      assert.equal(
        (await client.unary({ text: 'back' }, { timeoutMs: 1000 })).text,
        'back'
      )
      await writeConfig(
        `${currentConfig}\n${prefix}.url=${target.url}\n${prefix}.registry-ids=unavailable`
      )
      await eventually(() => reader.properties.get([prefix], 'url') === target.url)
      const direct = reader.idl(service, { timeoutMs: 1500 })
      assert.equal((await direct.unary({ text: 'nacos-direct' })).text, 'nacos-direct')
      await writeConfig(`${currentConfig}\n${prefix}.url=`)
      await eventually(() => reader.properties.get([prefix], 'url') === '')
      const discovered = reader.subscribe(service)
      assert.equal((await discovered.ready(3500))[0].instance.application, name)
      discovered.close()
    } finally {
      release()
      configUrl.search = query
      await Promise.all([
        provider.close(),
        reader.close(),
        auth(configUrl, 'DELETE')
      ])
    }
  }
)

test(
  'Nacos status distinguishes poll pressure from HTTP failure and snapshot expiration',
  { timeout: 25_000 },
  async () => {
    const events = []
    const responses = new Map()
    const received = []
    const sockets = new Set()
    let failSnapshot = false
    const fixture = createHttpServer((request, response) => {
      const url = new URL(request.url, 'http://localhost')
      if (url.pathname.endsWith('/readiness')) {
        response.end(JSON.stringify({ code: 0, data: 'UP' }))
        return
      }
      const key =
        url.searchParams.get('serviceName') ?? url.searchParams.get('dataId')
      received.push(key)
      if (key?.startsWith('held-')) {
        responses.set(key, response)
        response.once('close', () => responses.delete(key))
        return
      }
      if (key === 'healthy' && failSnapshot) {
        response.writeHead(503).end()
        return
      }
      response.end(
        JSON.stringify({ code: 0, data: key === 'healthy' ? [] : '' })
      )
    })
    fixture.on('connection', (socket) => {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
    })
    fixture.listen(0, '127.0.0.1')
    await once(fixture, 'listening')
    const app = new RuntimeFixture({
      application: { name: `dj-poll-pressure-${suffix}` },
      registry: {
        main: {
          address: `nacos://127.0.0.1:${
            fixture.address().port
          }?nacosApiVersion=v3`,
          pollIntervalMs: 500,
          timeoutMs: 2000
        }
      },
      discovery: { maxStaleMs: 1800 },
      onEvent: (event) => events.push(event)
    })
    const status = () => app.status().registries.main
    try {
      await app.start()
      app.subscribe({ name: 'fixture.Healthy' }, { application: 'healthy' })
      await eventually(() => status().instances.current === 1)
      const blockers = app.subscribe(
        { name: 'fixture.Blocked' },
        {
          application: Array.from({ length: 16 }, (_, index) => `held-${index}`)
        }
      )
      const abandoned = app.subscribe({ name: 'fixture.Abandoned' })
      const queued = app.subscribe({ name: 'fixture.Queued' })
      await eventually(() => responses.size === 16)
      await delay(40)
      assert.equal(status().polls?.limit, 16)
      assert.equal(status().polls.active, 16)
      assert.equal(status().polls.queued, 2)
      assert.ok(status().polls.oldestQueuedMs >= 35)
      assert.equal(status().instances.pending, 16)
      assert.equal(status().instances.current, 1)
      assert.equal(status().mappings.pending, 2)
      assert.equal(
        events.some((event) => event.type === 'registryPoll'),
        false
      )

      abandoned.close()
      assert.equal(status().polls.queued, 1)
      responses.get('held-0').end(JSON.stringify({ code: 0, data: [] }))
      await eventually(() => status().mappings.current === 1)
      const polls = events.filter((event) => event.type === 'registryPoll')
      assert.equal(polls.length, 1)
      assert.equal(polls[0].id, 'main')
      assert.equal(polls[0].operation, 'readConfig')
      assert.ok(polls[0].queueWaitMs >= 35)
      assert.equal(status().polls.queued, 0)
      assert.equal(status().polls.oldestQueuedMs, undefined)
      assert.ok(!received.includes('fixture.Abandoned'))
      assert.equal(
        events.some(
          (event) =>
            event.type === 'registryRequest' &&
            event.operation === 'readConfig' &&
            event.outcome === 'ok'
        ),
        true
      )
      blockers.close()
      queued.close()
      await eventually(() => status().polls.active === 0)

      failSnapshot = true
      await eventually(() => status().instances.stale === 1)
      assert.equal(status().polls.queued, 0)
      assert.ok(status().instances.oldestSnapshotAgeMs >= 500)
      assert.equal(
        events.some(
          (event) =>
            event.type === 'registryRequest' &&
            event.operation === 'list' &&
            event.outcome === 'error'
        ),
        true
      )
      await eventually(() => status().instances.expired === 1, 2500)
    } finally {
      await app.close()
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve) => fixture.close(resolve))
    }
  }
)

test(
  'late Nacos HTTP snapshots and metadata cannot repopulate an expired subscription',
  { timeout: 15_000 },
  async () => {
    const { name, document } = metadataFixture()
    const application = 'snapshot-app'
    const instance = (port, revision) => ({
      ip: '127.0.0.1',
      port,
      metadata: {
        [metadataRevisionKey]: revision,
        [metadataStorageKey]: 'remote'
      }
    })
    const send = (response, data) =>
      response.end(JSON.stringify({ code: 0, data }))
    let phase = 'initial'
    let heldInstances
    let heldMetadata
    let metadataReads = 0
    const sockets = new Set()
    const fixture = createHttpServer((request, response) => {
      const url = new URL(request.url, 'http://localhost')
      if (url.pathname.endsWith('/readiness')) {
        send(response, 'UP')
      } else if (url.pathname.endsWith('/list')) {
        if (phase === 'initial') {
          send(response, [
            instance(50545, 'current'),
            instance(50548, 'pending')
          ])
        } else if (phase === 'recovered') {
          send(response, [instance(50547, 'pending')])
        } else if (!heldInstances) heldInstances = response
        else response.writeHead(503).end()
      } else {
        const revision = url.searchParams.get('groupName')
        if (revision === 'pending') {
          metadataReads++
          if (!heldMetadata) {
            heldMetadata = response
            return
          }
        }
        send(response, document(application, revision))
      }
    })
    fixture.on('connection', (socket) => {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
    })
    fixture.listen(0, '127.0.0.1')
    await once(fixture, 'listening')
    const address = `nacos://127.0.0.1:${
      fixture.address().port
    }?nacosApiVersion=v3`
    const consumer = new RuntimeFixture({
      application: { name: 'expired-nacos-reader' },
      registry: {
        main: {
          address,
          pollIntervalMs: 70,
          timeoutMs: 350
        },
        metadata: {
          address,
          register: false,
          subscribe: false,
          timeoutMs: 3000
        }
      },
      metadataReport: { registry: 'metadata' },
      discovery: { maxStaleMs: 200 }
    })
    try {
      await consumer.start()
      const subscription = consumer.subscribe({ name }, { application })
      const [original] = await subscription.ready()
      assert.equal(original.instance.port, 50545)
      await eventually(() => heldMetadata !== undefined)
      const seen = new Set()
      subscription.watch((endpoints) => {
        for (const { instance } of endpoints) seen.add(instance.port)
      })
      phase = 'interrupted'
      await eventually(
        () => consumer.status().registries.main.instances.expired === 1
      )
      await eventually(() => heldInstances?.destroyed && heldMetadata.destroyed)
      assert.deepEqual(subscription.current(), [])
      send(heldInstances, [instance(50546, 'current')])
      send(heldMetadata, document(application, 'pending', 'obsolete-path'))
      phase = 'recovered'
      await eventually(() => subscription.current()[0]?.instance.port === 50547)
      assert.deepEqual([...seen], [50545, 50547])
      assert.equal(subscription.current()[0].service.path, name)
      assert.equal(metadataReads, 2)
      assert.equal(consumer.status().registries.main.instances.current, 1)
    } finally {
      await consumer.close()
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve) => fixture.close(resolve))
    }
  }
)

test(
  'authenticated Nacos cancels a shared credential refresh and rediscovers a live Java provider',
  {
    skip:
      (!nacosApiVersion ||
        !process.env.DUBBO_NACOS_RUNTIME_USERNAME ||
        new URL(nacosAddress).searchParams.get('secure') === 'true') &&
      'requires authenticated Nacos over HTTP',
    timeout: 50_000
  },
  async () => {
    const primary = new URL(nacosAddress)
    const upstream = new URL(`http://${primary.host}`)
    const loginPath = nacosApiVersion === 'v3' ? '/v3/auth/user/login' : '/v1/auth/users/login'
    const watchPaths = {
      v1: ['/v1/ns/instance/list', '/v1/cs/configs'],
      v2: ['/v2/ns/instance/list', '/v2/cs/config'],
      v3: ['/v3/client/ns/instance/list', '/v3/client/cs/config']
    }[nacosApiVersion]
    const sockets = new Set()
    let requireRefresh = false
    let loginRequests = 0
    let stalledLogin
    const relay = createHttpServer((incoming, outgoing) => {
      const url = new URL(incoming.url, upstream)
      const login = url.pathname.endsWith(loginPath)
      if (login) loginRequests++
      if (requireRefresh && login) {
        incoming.resume()
        stalledLogin = outgoing
        return
      }
      if (requireRefresh && watchPaths.some((path) => url.pathname.endsWith(path))) {
        incoming.resume()
        outgoing.writeHead(401).end()
        return
      }
      const forward = request(url, {
        method: incoming.method,
        headers: { ...incoming.headers, host: upstream.host }
      }, (response) => {
        outgoing.writeHead(response.statusCode, response.headers)
        response.pipe(outgoing)
      })
      forward.on('error', () => outgoing.destroy())
      outgoing.once('close', () => forward.destroy())
      incoming.pipe(forward)
    })
    relay.on('connection', (socket) => {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
    })
    relay.listen(0, '127.0.0.1')
    await once(relay, 'listening')
    const proxied = new URL(primary)
    proxied.host = `127.0.0.1:${relay.address().port}`
    proxied.searchParams.delete('backup')
    const { nacosConfigWriter, ...config } = registryConfig(proxied.href, 150)
    const runtime = { ...config, timeoutMs: 15_000 }
    const observed = []
    const errors = []
    const events = []
    const app = `dj-auth-recovery-${suffix}`
    let registry
    let consumer
    let provider
    try {
      provider = java('provider', nacosAddress, app, 'remote', '-1', app)
      registry = await createRegistry(runtime, (event) => observed.push(event))
      await Promise.all([registry.start(), provider.waitFor('DISCOVERY_READY')])
      assert.equal(loginRequests, 1)

      requireRefresh = true
      const stops = Array.from({ length: 20 }, (_, index) => {
        const onError = (error) => errors.push(error)
        const update = (snapshot) => events.push(snapshot)
        return index % 2
          ? registry.watchConfig('mapping', `${app}-${index}`, update, onError)
          : registry.watchInstances(`${app}-${index}`, update, onError)
      })
      await eventually(() => stalledLogin !== undefined && registry.pollStatus().queued === 4)
      assert.equal(registry.pollStatus().active, 16)
      assert.equal(loginRequests, 2)
      for (const stop of stops.reverse()) stop()

      requireRefresh = false
      let instances = []
      const stop = registry.watchInstances(app, (value) => { instances = value }, (error) => errors.push(error))
      await eventually(() => stalledLogin.destroyed && instances.length > 0, 7000)
      stop()
      await eventually(() => registry.pollStatus().active === 0)
      assert.equal(registry.pollStatus().queued, 0)
      assert.equal(loginRequests, 3)
      assert.deepEqual(events, [])
      assert.deepEqual(errors, [])
      assert.deepEqual(observed.filter(({ operation }) => operation === 'authenticate').map(({ outcome }) => outcome),
        ['ok', 'ok'])

      consumer = new RuntimeFixture({
        application: { name: `${app}-consumer` },
        registry: { main: runtime }
      })
      const client = consumer.idl(service, {
        providedBy: app, group: app, version: serviceVersion, check: true
      })
      await consumer.start()
      const reply = await client.unary({ text: 'after-auth-refresh', count })
      assert.equal(reply.text, 'java:after-auth-refresh')
      assert.equal(reply.count, count)
    } finally {
      try {
        await Promise.all([registry?.close(), consumer?.close(), provider?.stop()])
      } finally {
        for (const socket of sockets) socket.destroy()
        await new Promise((resolve) => relay.close(resolve))
      }
    }
  }
)

test(
  'Nacos v3 runtime credentials can read mapping while a separate writer publishes it',
  {
    skip:
      nacosApiVersion !== 'v3' ||
      !process.env.DUBBO_NACOS_RUNTIME_USERNAME ||
      !process.env.DUBBO_NACOS_WRITER_USERNAME
  },
  async () => {
    const { nacosConfigWriter, ...runtime } = registryConfig(nacosAddress)
    const reader = await createRegistry(runtime)
    const denied = await createRegistry({
      ...runtime,
      nacosConfigWriter: {
        username: runtime.username,
        password: runtime.password
      }
    })
    const publisher = await createRegistry({ ...runtime, nacosConfigWriter })
    const invalid = new RuntimeFixture({
      application: { name: `dj-invalid-nacos-${suffix}` },
      registry: {
        main: { ...runtime, password: `${runtime.password}-invalid` }
      }
    })
    const key = `org.apache.dubbo.js.RestrictedMapping-${suffix}`
    try {
      await assert.rejects(
        invalid.start(),
        /POST \/v3\/auth\/user\/login returned HTTP (401|403|500)/
      )
      assert.equal(invalid.status().ready, false)
      assert.equal(invalid.status().registries.main.connect.state, 'failed')
      await reader.start()
      assert.equal(await reader.getConfig('mapping', key), undefined)
      await assert.rejects(
        reader.addApplication(key, 'provider'),
        /requires nacosConfigWriter/
      )
      await assert.rejects(denied.addApplication(key, 'provider'), /HTTP 403/)
      await publisher.addApplication(key, 'provider')
      await eventually(
        async () => (await reader.getConfig('mapping', key)) === 'provider'
      )
    } finally {
      await Promise.all([
        reader.close(),
        denied.close(),
        publisher.close(),
        invalid.close()
      ])
    }
  }
)

test(
  'Nacos switches to a backup server when the primary cannot connect',
  {
    skip:
      !nacosAddress && 'set DUBBO_NACOS_ADDRESS to test a running Nacos server'
  },
  async () => {
    const backup = new URL(nacosAddress)
    const address = new URL(backup)
    address.hostname = '127.0.0.1'
    address.port = String(await freePort())
    address.searchParams.append('backup', backup.host)
    const registry = await createRegistry(
      registryConfig(address.toString(), 100)
    )
    const app = `dj-nacos-failover-${suffix}`
    let unregister
    let stop
    try {
      await registry.start()
      let instances = []
      stop = registry.watchInstances(
        app,
        (snapshot) => {
          instances = snapshot
        },
        (error) => {
          assert.fail(error)
        }
      )
      unregister = await registry.register({
        application: app,
        host: '127.0.0.1',
        port: 50542,
        enabled: true,
        healthy: true,
        weight: 1,
        metadata: { fixture: 'backup' }
      })
      await eventually(() => instances[0]?.metadata.fixture === 'backup')
      await unregister()
      await eventually(() => instances.length === 0)
    } finally {
      stop?.()
      await unregister?.()
      await registry.close()
    }
  }
)

test(
  'mixed registries use configured precedence for the same live Java endpoint',
  { skip: nacosApiVersion !== 'v3' && 'requires Nacos v3', timeout: 60_000 },
  async () => {
    const name = `dj-registry-precedence-${suffix}`
    const identity = { application: name, group: name, version: serviceVersion }
    const registry = {
      zookeeper: { address: zookeeperAddress, pollIntervalMs: 100 },
      nacos: registryConfig(nacosAddress, 100)
    }
    const configFile = `${name}.properties`
    const configCenter = { registry: 'zookeeper', configFile }
    // Warm the second adapter independently of the first one's module load.
    const mirror = await createRegistry(registry.nacos)
    const provider = java(
      'provider',
      zookeeperAddress,
      name,
      'remote',
      String(await freePort()),
      name
    )
    const reader = new RuntimeFixture({
      application: { name: `${name}-reader` },
      registry,
      configCenter
    })
    const publisherName = `${name}-js`
    const publisher = new RuntimeFixture({
      application: { name: publisherName, metadataType: 'remote' },
      registry,
      configCenter,
      protocol: { tri: { host: '127.0.0.1', port: 0 } }
    })
    const zooKeeperGroup = `${publisherName}-zk`
    const nacosGroup = `${publisherName}-nacos`
    const implementation = { unary: ({ text }) => ({ text: `js:${text}` }) }
    publisher.exportRoute(service, implementation, {
      group: zooKeeperGroup,
      version: serviceVersion
    })
    publisher.exportRoute(service, implementation, {
      group: nacosGroup,
      version: serviceVersion,
      registryIds: ['nacos']
    })
    let registration
    try {
      await Promise.all([provider.waitFor('DISCOVERY_READY'), mirror.start()])
      await reader.start()
      const primary = reader.subscribe(service, {
        ...identity,
        registryIds: ['zookeeper']
      })
      const defaultOrder = reader.subscribe(service, identity)
      const reversed = reader.subscribe(service, {
        ...identity,
        registryIds: ['nacos', 'zookeeper']
      })
      const nacosOnly = reader.subscribe(service, {
        ...identity,
        registryIds: ['nacos']
      })
      const [original] = await primary.ready()
      const metadata = createMetadata(name, [
        {
          ...original.service,
          params: { ...original.service.params, 'test.source': 'nacos' }
        }
      ])
      const instance = {
        ...original.instance,
        weight: original.instance.weight + 20,
        metadata: {
          ...original.instance.metadata,
          [metadataRevisionKey]: metadata.revision,
          [metadataStorageKey]: 'remote'
        }
      }
      await mirror.putMetadata(
        name,
        metadata.revision,
        JSON.stringify(metadata)
      )
      registration = await mirror.register(instance)
      const [copy] = await nacosOnly.ready()
      assert.equal(copy.url, original.url)
      assert.equal(copy.instance.weight, instance.weight)

      const preference = (view) =>
        view
          .current()
          .map(({ url, instance, service }) => [
            url,
            instance.weight,
            service.params['test.source']
          ])
      const preferNacos = [[original.url, instance.weight, 'nacos']]
      const preferZookeeper = [
        [original.url, original.instance.weight, undefined]
      ]
      assert.deepEqual(preference(defaultOrder), preferNacos)
      assert.deepEqual(preference(reversed), preferZookeeper)
      const client = reader.idl(service, identity)
      assert.equal((await client.unary({ text: 'mixed' })).text, 'java:mixed')

      await registration()
      registration = undefined
      await eventually(() => !nacosOnly.current().length)
      assert.deepEqual(preference(defaultOrder), preferZookeeper)
      assert.deepEqual(preference(reversed), preferZookeeper)
      assert.equal(
        (await client.unary({ text: 'withdrawn' })).text,
        'java:withdrawn'
      )

      registration = await mirror.register(instance)
      await nacosOnly.ready()
      assert.deepEqual(preference(defaultOrder), preferNacos)
      assert.deepEqual(preference(reversed), preferZookeeper)
      assert.equal(
        (await client.unary({ text: 'restored' })).text,
        'java:restored'
      )

      const referencePrefix = `dubbo.reference.${service.typeName}`
      await java(
        'put-zookeeper-config',
        zookeeperAddress,
        'dubbo',
        configFile,
        [
          `${referencePrefix}.registry-ids=nacos, zookeeper, nacos`,
          `dubbo.service.${service.typeName}.registry-ids=zookeeper`
        ].join('\n')
      ).finished()
      await eventually(
        () =>
          reader.properties.get([referencePrefix], 'registry-ids') !== undefined
      )
      const configured = reader.subscribe(service, identity)
      const explicit = reader.subscribe(service, {
        ...identity,
        registryIds: ['nacos']
      })
      await Promise.all([configured.ready(), explicit.ready()])
      await eventually(
        () =>
          configured.current()[0]?.service.params['test.source'] === undefined
      )
      assert.deepEqual(preference(configured), preferZookeeper)
      assert.deepEqual(preference(explicit), preferNacos)
      assert.deepEqual(preference(defaultOrder), preferNacos)

      await publisher.start()
      const published = {
        application: publisherName,
        group: '*',
        version: serviceVersion
      }
      const [zooKeeperServices, nacosServices] = await Promise.all([
        reader
          .subscribe(service, { ...published, registryIds: ['zookeeper'] })
          .ready(),
        reader
          .subscribe(service, { ...published, registryIds: ['nacos'] })
          .ready()
      ])
      assert.deepEqual(
        zooKeeperServices.map(({ service }) => service.group),
        [zooKeeperGroup]
      )
      assert.deepEqual(
        nacosServices.map(({ service }) => service.group),
        [nacosGroup]
      )
      const publishedClient = reader.idl(service, {
        ...published,
        group: zooKeeperGroup
      })
      assert.equal(
        (await publishedClient.unary({ text: 'published' })).text,
        'js:published'
      )
    } finally {
      await Promise.all([reader.close(), provider.stop(), publisher.close()])
      try {
        await registration?.()
      } finally {
        await mirror.close()
      }
    }
  }
)

test(
  'Nacos source outages retain, expire and restore addresses for a live Java provider',
  {
    skip:
      (nacosApiVersion !== 'v3' ||
        new URL(nacosAddress).searchParams.get('secure') === 'true') &&
      'requires Nacos v3 over HTTP',
    timeout: 60_000
  },
  async () => {
    const address = new URL(nacosAddress)
    const upstream = new URL(`http://${address.host}`)
    const context = address.pathname.replace(/\/$/, '') || '/nacos'
    const blocked = new Set()
    const sockets = new Set()
    const relay = createHttpServer((incoming, outgoing) => {
      const [, source, ...rest] = incoming.url.split('/')
      if (blocked.has(source)) {
        incoming.resume()
        outgoing.writeHead(503).end()
        return
      }
      const forward = request(
        new URL(`${context}/${rest.join('/')}`, upstream),
        {
          method: incoming.method,
          headers: { ...incoming.headers, host: upstream.host }
        },
        (response) => {
          outgoing.writeHead(response.statusCode, response.headers)
          response.pipe(outgoing)
        }
      )
      forward.on('error', () => outgoing.destroy())
      outgoing.once('close', () => forward.destroy())
      incoming.pipe(forward)
    })
    relay.on('connection', (socket) => {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
    })
    const name = `dj-nacos-stale-${suffix}`
    let provider
    let consumer
    try {
      relay.listen(0, '127.0.0.1')
      await once(relay, 'listening')
      const registry = Object.fromEntries(
        ['primary', 'mirror'].map((source) => {
          const proxied = new URL(address)
          proxied.host = `127.0.0.1:${relay.address().port}`
          proxied.pathname = `/${source}`
          proxied.searchParams.delete('backup')
          return [
            source,
            { ...registryConfig(proxied.href, 120), timeoutMs: 800 }
          ]
        })
      )
      provider = java('provider', address.href, name, 'remote', '-1', name)
      await provider.waitFor('DISCOVERY_READY')
      consumer = new RuntimeFixture({
        application: { name: `${name}-consumer` },
        registry,
        discovery: { maxStaleMs: 2500 },
        onError: () => {}
      })
      const identity = { group: name, version: serviceVersion }
      const client = consumer.idl(service, { ...identity, check: true })
      await consumer.start()
      const view = consumer.subscribe(service, identity)
      const status = () => consumer.status().registries
      const call = async (text) =>
        (await client.unary({ text, count }, { waitForReady: false })).text
      const sourceViews = Object.keys(registry).map((id) =>
        consumer.subscribe(service, { ...identity, registryIds: [id] })
      )
      const [original] = await view.ready()
      for (const endpoints of await Promise.all(sourceViews.map((source) => source.ready())))
        assert.deepEqual(endpoints.map(({ url }) => url), [original.url])
      assert.equal(view.current().length, 1)
      assert.equal(await call('before'), 'java:before')

      blocked.add('mirror')
      await eventually(() => status().mirror.instances.stale > 0)
      assert.ok(status().primary.instances.current > 0)
      assert.deepEqual(
        view.current().map(({ url }) => url),
        [original.url]
      )
      assert.equal(await call('one-source'), 'java:one-source')
      blocked.delete('mirror')
      await eventually(
        () =>
          status().mirror.mappings.current === 1 &&
          status().mirror.instances.current > 0 &&
          status().mirror.instances.stale === 0
      )

      blocked.add('primary').add('mirror')
      await eventually(() =>
        Object.values(status()).every(({ instances }) => instances.stale > 0)
      )
      assert.equal(consumer.status().ready, true)
      assert.equal(await call('in-grace-period'), 'java:in-grace-period')
      await eventually(
        () =>
          !consumer.status().ready &&
          Object.values(status()).every(
            ({ mappings }) => mappings.expired === 1
          )
      )
      assert.deepEqual(view.current(), [])
      await assert.rejects(call('expired'), { code: Code.Unavailable })
      const direct = createClient(
        service,
        createTripleTransport({ baseUrl: original.url }),
        { group: identity.group, version: identity.version }
      )
      assert.equal(
        (await direct.unary({ text: 'still-running', count })).text,
        'java:still-running'
      )

      blocked.delete('primary')
      await eventually(() => consumer.status().ready, 15_000)
      assert.ok(status().primary.instances.current > 0)
      assert.equal(status().mirror.mappings.expired, 1)
      assert.deepEqual(
        view.current().map(({ url }) => url),
        [original.url]
      )
      assert.equal(await call('restored'), 'java:restored')
    } finally {
      await Promise.all([consumer?.close(), provider?.stop()])
      for (const socket of sockets) socket.destroy()
      if (relay.listening) await new Promise((resolve) => relay.close(resolve))
    }
  }
)

test(
  'Nacos cluster transfers live discovery, renewal and withdrawal after losing its primary route',
  {
    skip:
      (nacosApiVersion !== 'v3' ||
        !new URL(nacosAddress).searchParams.has('backup') ||
        new URL(nacosAddress).searchParams.get('secure') === 'true') &&
      'requires an HTTP Nacos v3 cluster with backup servers',
    timeout: 80_000
  },
  async () => {
    const primary = new URL(nacosAddress)
    const upstream = new URL(`http://${primary.host}`)
    const sockets = new Set()
    const providerEvents = []
    const consumerEvents = []
    const errors = []
    let cut = false
    const relay = createHttpServer((incoming, outgoing) => {
      if (cut) {
        incoming.resume()
        return
      }
      const forward = request(
        new URL(incoming.url, upstream),
        {
          method: incoming.method,
          headers: { ...incoming.headers, host: upstream.host }
        },
        (response) => {
          outgoing.writeHead(response.statusCode, response.headers)
          response.pipe(outgoing)
        }
      )
      forward.on('error', () => outgoing.destroy())
      outgoing.once('close', () => forward.destroy())
      incoming.pipe(forward)
    })
    relay.on('connection', (socket) => {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
    })
    relay.listen(0, '127.0.0.1')
    await once(relay, 'listening')
    const proxied = new URL(primary)
    proxied.host = `127.0.0.1:${relay.address().port}`
    const primaryOrigin = `http://${proxied.host}`
    const registry = {
      main: { ...registryConfig(proxied.href, 150), timeoutMs: 2400 }
    }
    const jsName = `dj-ha-js-${suffix}`
    const javaName = `dj-ha-java-${suffix}`
    const jsProvider = new RuntimeFixture({
      application: { name: jsName, metadataType: 'remote' },
      registry,
      protocol: { tri: { host, port: 0, advertisedHost: host } },
      onEvent: (event) => providerEvents.push(event),
      onError: (error) => errors.push(error)
    })
    const jsConsumer = new RuntimeFixture({
      application: { name: `${jsName}-consumer` },
      registry,
      discovery: { maxStaleMs: 2500 },
      onEvent: (event) => consumerEvents.push(event),
      onError: (error) => errors.push(error)
    })
    jsProvider.exportRoute(
      service,
      {
        unary: (input) => ({ ...input, text: `js:${input.text}` })
      },
      { group: jsName, version: serviceVersion }
    )
    const javaProvider = java(
      'provider',
      primary.href,
      javaName,
      'remote',
      '-1',
      javaName
    )
    let javaConsumer
    const peers = []
    const snapshots = new Map()
    const observed = (events, operation, endpoint) =>
      events.filter(
        (event) =>
          event.type === 'registryRequest' &&
          event.operation === operation &&
          event.outcome === 'ok' &&
          endpoint(event.server)
      )
    try {
      await Promise.all([
        javaProvider.waitFor('DISCOVERY_READY'),
        jsProvider.start()
      ])
      const selection = {
        group: javaName,
        version: serviceVersion,
        check: true
      }
      const client = jsConsumer.idl(service, selection)
      await jsConsumer.start()
      assert.equal(
        (await client.unary({ text: 'before', count })).text,
        'java:before'
      )
      assert.ok(
        observed(
          providerEvents,
          'register',
          (server) => server === primaryOrigin
        ).length
      )
      assert.ok(
        observed(consumerEvents, 'list', (server) => server === primaryOrigin)
          .length
      )
      for (const authority of primary.searchParams
        .getAll('backup')
        .flatMap((value) => value.split(','))) {
        const direct = new URL(primary)
        direct.host = authority.trim()
        direct.searchParams.delete('backup')
        const peer = await createRegistry(registryConfig(direct.href, 150))
        peers.push(peer)
        await peer.start()
        const current = new Map()
        snapshots.set(direct.host, current)
        for (const app of [javaName, jsName]) {
          peer.watchInstances(
            app,
            (instances) => {
              current.set(app, {
                count: instances.length,
                available: instances.some(
                  (instance) => instance.enabled && instance.healthy
                )
              })
            },
            (error) => errors.push(error)
          )
        }
      }
      const replicaState = () => JSON.stringify(
        Array.from(snapshots, ([server, values]) => [server, Object.fromEntries(values)])
      )
      try {
        await eventually(() =>
          [...snapshots.values()].every(
            (current) =>
              current.get(javaName)?.available && current.get(jsName)?.available
          )
        )
      } catch (cause) {
        throw new Error(`Backup registration snapshots did not converge: ${replicaState()}`, { cause })
      }
      cut = true
      const backupOrigins = new Set(
        [...snapshots.keys()].map((authority) => `http://${authority}`)
      )
      const throughBackup = (server) => backupOrigins.has(server)
      const stopAt = Date.now() + 16_000
      while (observed(providerEvents, 'renew', throughBackup).length < 2) {
        assert.ok(Date.now() < stopAt, 'two renewals did not reach a backup')
        const status = jsConsumer.status()
        assert.equal(
          status.ready,
          true,
          JSON.stringify({
            references: status.references,
            instances: status.registries.main.instances,
            replicas: Array.from(snapshots, ([server, values]) => [
              server,
              Object.fromEntries(values)
            ]),
            requests: consumerEvents
              .filter((event) => event.type === 'registryRequest')
              .slice(-8)
          })
        )
        assert.equal(
          (await client.unary({ text: 'during', count })).text,
          'java:during'
        )
        await delay(150)
      }
      assert.ok(observed(consumerEvents, 'list', throughBackup).length)
      javaConsumer = java(
        'consumer',
        primary.href,
        `${javaName}-consumer`,
        'local',
        '0',
        jsName
      )
      assert.equal(await javaConsumer.waitFor('DISCOVERY_OK'), version)
      await javaConsumer.finished()
      await jsProvider.close()
      assert.ok(observed(providerEvents, 'deregister', throughBackup).length)
      try {
        await eventually(() =>
          [...snapshots.values()].every(
            (current) => current.get(jsName)?.count === 0
          )
        )
      } catch (cause) {
        throw new Error(`Backup withdrawal snapshots did not converge: ${replicaState()}`, { cause })
      }
      assert.deepEqual(errors, [])
    } finally {
      await Promise.all([
        javaProvider.stop(),
        javaConsumer?.stop(),
        jsProvider.close(),
        jsConsumer.close(),
        ...peers.map((peer) => peer.close())
      ])
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve) => relay.close(resolve))
    }
  }
)

test(
  'ZooKeeper bounds large instance scans and keeps smaller reads available',
  { timeout: 25_000 },
  async () => {
    const fixture = java('zookeeper')
    let registry
    let seed
    const stops = []
    const held = new Set()
    const releaseReads = () => {
      for (const release of held) release()
      held.clear()
    }
    try {
      const address =
        'zookeeper://' + (await fixture.waitFor('ZOOKEEPER_READY'))
      registry = await createRegistry({
        address,
        pollIntervalMs: 60_000,
        timeoutMs: 1200
      })
      seed = await createRegistry({ address })
      await Promise.all([registry.start(), seed.start()])
      const prefix = `zk-scan-${suffix}`
      const bulk = Array.from(
        { length: 6 },
        (_, index) => `${prefix}-bulk-${index}`
      )
      const small = `${prefix}-small`
      const ports = Array.from({ length: 32 }, (_, index) => 51000 + index)
      const record = (application, port) => ({
        application,
        host: '127.0.0.1',
        port,
        enabled: true,
        healthy: true,
        weight: 1,
        metadata: {}
      })
      for (const application of bulk) {
        await seed.register(record(application, ports[0]))
        await Promise.all(
          ports.slice(1).map((port) => seed.register(record(application, port)))
        )
      }
      await seed.register(record(small, 52000))
      await java(
        'put-zookeeper-config',
        address,
        prefix,
        'flags',
        'ready'
      ).finished()

      const errors = []
      const snapshots = new Map()
      const observe = (app) => {
        stops.push(
          registry.watchInstances(
            app,
            (instances) => snapshots.set(app, instances),
            (error) => errors.push(error)
          )
        )
      }
      const { client } = registry
      const getData = client.getData.bind(client)
      const issued = new Map()
      let pending = 0
      let peak = 0
      const blocked = new Set(bulk)
      client.getData = (path, watcher, callback) => {
        const application = path.split('/')[2]
        if (!path.startsWith('/services/') || !blocked.has(application))
          return getData(path, watcher, callback)
        pending++
        peak = Math.max(peak, pending)
        issued.set(application, (issued.get(application) ?? 0) + 1)
        return getData(path, watcher, (...result) => {
          held.add(() => {
            pending--
            callback(...result)
          })
        })
      }

      observe(bulk[0])
      await eventually(() => held.size >= 4)
      assert.equal(issued.get(bulk[0]), 4)
      observe(small)
      await eventually(() => snapshots.has(small), 1000)
      assert.deepEqual(
        snapshots.get(small).map((item) => item.port),
        [52000]
      )
      assert.equal(await registry.getConfig(prefix, 'flags'), 'ready')
      assert.equal(snapshots.has(bulk[0]), false)
      blocked.delete(bulk[0])
      releaseReads()
      await eventually(() => snapshots.has(bulk[0]))
      assert.deepEqual(
        snapshots.get(bulk[0]).map((item) => item.port),
        ports
      )

      for (const app of bulk.slice(1)) observe(app)
      await eventually(() => held.size >= 16)
      assert.equal(peak, 16)
      assert.ok([...issued.values()].every((count) => count <= 4))
      assert.equal(await registry.getConfig(prefix, 'flags'), 'ready')
      assert.equal(snapshots.size, 2)

      for (const stop of stops.splice(0)) stop()
      const before = [...issued]
      snapshots.delete(small)
      observe(small)
      assert.equal(await registry.getConfig(prefix, 'flags'), 'ready')
      await eventually(() => errors.length > 0, 3500)
      assert.equal(snapshots.has(small), false)
      assert.deepEqual(
        errors.splice(0).map((error) => error.message),
        ['ZooKeeper instance read admission timed out']
      )
      stops.pop()()
      observe(small)
      releaseReads()
      await eventually(() => snapshots.has(small), 1000)
      assert.deepEqual([...issued], before)
      assert.deepEqual(errors, [])
    } finally {
      for (const stop of stops) stop()
      releaseReads()
      await Promise.all([registry?.close(), seed?.close()])
      await fixture.stop()
    }
  }
)

test(
  'ZooKeeper drains bulk native watch removals without starving new reads',
  { timeout: 45_000 },
  async () => {
    const fixture = java('zookeeper')
    let registry
    let seed
    let stop
    let stopSmall
    let holdReplies = true
    const held = new Set()
    const releaseReplies = () => {
      for (const release of held) release()
      held.clear()
    }
    try {
      const address =
        'zookeeper://' + (await fixture.waitFor('ZOOKEEPER_READY'))
      registry = await createRegistry({ address, pollIntervalMs: 60_000 })
      seed = await createRegistry({ address })
      await Promise.all([registry.start(), seed.start()])
      const name = `zk-watch-release-${suffix}`
      const parent = `/services/${name}`
      const ports = Array.from({ length: 1024 }, (_, index) => 51100 + index)
      const record = (app, port, metadata = {}) => ({
        application: app,
        host: '127.0.0.1',
        port,
        enabled: true,
        healthy: true,
        weight: 1,
        metadata
      })
      await seed.register(record(name, ports[0]))
      for (let index = 1; index < ports.length; index += 32) {
        await Promise.all(
          ports
            .slice(index, index + 32)
            .map((port) => seed.register(record(name, port)))
        )
      }
      const small = name + '-small'
      await seed.register(record(small, 53000))
      await java(
        'put-zookeeper-config',
        address,
        name,
        'flags',
        'ready'
      ).finished()

      const errors = []
      const snapshots = []
      const observe = () =>
        registry.watchInstances(
          name,
          (instances) => snapshots.push(instances),
          (error) => errors.push(error)
        )
      const { client } = registry
      const session = client.getSessionId()
      stop = observe()
      await eventually(() => snapshots.length === 1)
      assert.equal(snapshots[0].length, ports.length)
      const instancePaths = ports.map((port) => `${parent}/127.0.0.1:${port}`)
      const paths = new Set([parent, ...instancePaths])
      const initial = await zooKeeperWatchPaths(address)
      assert.deepEqual(
        instancePaths.filter((path) => !initial.has(path)),
        []
      )
      assert.ok(client.connectionManager.watcherManager.childWatchers[parent])

      const manager = client.connectionManager
      const queue = manager.queue.bind(manager)
      const dispatched = []
      let pending = 0
      let peak = 0
      manager.queue = (request, callback) => {
        if (request.header.type !== 2) return queue(request, callback)
        const frame = request.toBuffer()
        if (frame.readInt32BE(8) !== 18) return queue(request, callback)
        const path = frame.toString('utf8', 16, 16 + frame.readInt32BE(12))
        if (!paths.has(path)) return queue(request, callback)
        dispatched.push(path)
        pending++
        peak = Math.max(peak, pending)
        return queue(request, (...result) => {
          const release = () => {
            pending--
            callback(...result)
          }
          if (holdReplies) held.add(release)
          else release()
        })
      }

      stop()
      stop = undefined
      await eventually(() => held.size >= 8)
      assert.equal(dispatched.length, 8)
      assert.equal(await registry.getConfig(name, 'flags'), 'ready')
      let smallSnapshot
      stopSmall = registry.watchInstances(
        small,
        (instances) => (smallSnapshot = instances),
        (error) => errors.push(error)
      )
      await eventually(() => smallSnapshot?.length === 1)
      assert.equal(smallSnapshot[0].port, 53000)

      stop = observe()
      await eventually(() => snapshots.length === 2)
      assert.equal(snapshots[1].length, ports.length)
      holdReplies = false
      releaseReplies()
      await seed.register(record(name, ports.at(-1), { updated: 'true' }))
      await eventually(
        () => snapshots.at(-1).at(-1)?.metadata.updated === 'true'
      )
      assert.equal(dispatched.length, 8)
      const restored = await zooKeeperWatchPaths(address)
      assert.deepEqual(
        instancePaths.filter((path) => !restored.has(path)),
        []
      )

      holdReplies = true
      stop()
      stop = undefined
      await eventually(() => held.size === 8)
      const reconnected = once(client, 'connected', {
        signal: AbortSignal.timeout(10_000)
      })
      client.connectionManager.socket.destroy()
      await reconnected
      assert.equal(dispatched.length, 16)
      assert.deepEqual(
        errors.splice(0).map((error) => error.message),
        ['ZooKeeper is disconnected']
      )
      holdReplies = false
      releaseReplies()
      await eventually(async () => {
        if (pending || dispatched.length !== 8 + paths.size) return false
        const remaining = await zooKeeperWatchPaths(address)
        return instancePaths.every((path) => !remaining.has(path))
      })
      assert.equal(dispatched.length, 8 + paths.size)
      assert.equal(peak, 8)
      assert.deepEqual(client.getSessionId(), session)
      assert.deepEqual(errors, [])
    } finally {
      stop?.()
      stopSmall?.()
      holdReplies = false
      releaseReplies()
      await Promise.all([registry?.close(), seed?.close()])
      await fixture.stop()
    }
  }
)

async function zooKeeperWatchPaths(address) {
  const url = new URL(address)
  const connection = connect(Number(url.port), url.hostname)
  connection.setTimeout(3000, () =>
    connection.destroy(new Error('ZooKeeper watch diagnostics timed out'))
  )
  connection.write('wchp')
  let result = ''
  for await (const chunk of connection) result += chunk.toString('utf8')
  assert.doesNotMatch(result, /not executed|not in the whitelist/)
  return new Set(result.split(/\r?\n/))
}

test(
  'ZooKeeper releases native watches without closing the registration session',
  { timeout: 25_000 },
  async () => {
    const server = java('zookeeper')
    let registry
    try {
      const address = new URL(
        'zookeeper://' + (await server.waitFor('ZOOKEEPER_READY'))
      )
      registry = await createRegistry({
        address: address.href,
        pollIntervalMs: 60_000
      })
      await registry.start()
      const application = `native-watches-${suffix}`
      const group = application
      const key = 'router'
      const configPath = `/dubbo/config/${group}/${key}`
      const instancePath = `/services/${application}/127.0.0.1:50542`
      const errors = []
      const client = registry.client
      const session = client.getSessionId()
      const watchManager = client.connectionManager.watcherManager
      const watchCount = (path) =>
        [
          watchManager.dataWatchers,
          watchManager.childWatchers,
          watchManager.existenceWatchers
        ].reduce(
          (sum, watchers) =>
            sum + (watchers[path]?.listenerCount('notification') ?? 0),
          0
        )
      const serverWatches = async (path) =>
        (await zooKeeperWatchPaths(address)).has(path)
      const register = () =>
        registry.register({
          application,
          host: '127.0.0.1',
          port: 50542,
          enabled: true,
          healthy: true,
          weight: 1,
          metadata: { fixture: 'native-watches' }
        })
      const unregister = await register()
      let removed
      const stopInstances = registry.watchInstances(
        application,
        (instances) => {
          removed = instances.length === 0
        },
        (error) => errors.push(error)
      )
      await eventually(async () => await serverWatches(instancePath))
      for (let iteration = 0; iteration < 24; iteration++) {
        let stop
        const initial = await new Promise((resolve, reject) => {
          stop = registry.watchConfig(group, key, resolve, reject)
        })
        assert.equal(initial, undefined)
        assert.equal(watchCount(configPath), 1)
        stop()
        assert.equal(watchCount(configPath), 0)
      }
      const first = []
      const second = []
      const observe = (values) =>
        registry.watchConfig(
          group,
          key,
          (value) => values.push(value),
          (error) => errors.push(error)
        )
      const stopFirst = observe(first)
      const stopSecond = observe(second)
      await eventually(() => first.length === 1 && second.length === 1)
      assert.equal(watchCount(configPath), 1)
      assert.equal(await serverWatches(configPath), true)
      stopFirst()
      assert.equal(watchCount(configPath), 1)
      const writer = java(
        'put-zookeeper-config',
        address.href,
        group,
        key,
        'updated'
      )
      await writer.finished()
      await eventually(() => second.length >= 2)
      assert.deepEqual(first, [undefined])
      assert.deepEqual(second, [undefined, 'updated'])
      stopSecond()
      await eventually(async () => !(await serverWatches(configPath)))
      assert.equal(watchCount(configPath), 0)

      const stopPending = registry.watchConfig(
        group,
        key,
        () => assert.fail('released watch received an update'),
        (error) => errors.push(error)
      )
      await Promise.resolve()
      stopPending()
      await registry.getConfig(group, key)
      await eventually(async () => !(await serverWatches(configPath)))
      assert.equal(watchCount(configPath), 0)

      const afterReconnect = []
      const stopDuringDisconnect = observe(afterReconnect)
      await eventually(() => afterReconnect.length === 1)
      assert.equal(await serverWatches(configPath), true)
      assert.deepEqual(errors, [])
      const reconnected = once(client, 'connected')
      client.once('disconnected', stopDuringDisconnect)
      client.connectionManager.socket.destroy()
      await reconnected
      assert.deepEqual(
        errors.splice(0).map(({ message }) => message),
        ['ZooKeeper is disconnected', 'ZooKeeper is disconnected']
      )
      await eventually(async () => !(await serverWatches(configPath)))
      assert.equal(watchCount(configPath), 0)

      const stat = await new Promise((resolve, reject) => {
        client.exists(instancePath, (error, stat) =>
          error ? reject(error) : resolve(stat)
        )
      })
      assert.deepEqual(stat.ephemeralOwner, session)
      assert.deepEqual(client.getSessionId(), session)
      await unregister()
      await eventually(() => removed)
      await eventually(async () => !(await serverWatches(instancePath)))
      stopInstances()
      await eventually(
        async () => !(await serverWatches(`/services/${application}`))
      )
      assert.deepEqual(errors, [])

      const last = []
      const stopAfterClose = observe(last)
      await eventually(() => last.length === 1)
      assert.equal(await serverWatches(configPath), true)
      await registry.close()
      assert.equal(watchCount(configPath), 0)
      await eventually(async () => !(await serverWatches(configPath)))
      stopAfterClose()
    } finally {
      await registry?.close()
      await server.stop()
    }
  }
)

test(
  'a provider with an optional ZooKeeper registry publishes after reconnect',
  {
    timeout: 25_000
  },
  async () => {
    const server = java('zookeeper')
    const applications = []
    const name = `dj-zk-optional-${suffix}`
    try {
      const address = 'zookeeper://' + (await server.waitFor('ZOOKEEPER_READY'))
      await server.send('stop', 'ZOOKEEPER_STOPPED')
      const config = { address, timeoutMs: 300, pollIntervalMs: 100 }
      const critical = new RuntimeFixture({
        application: { name: name + '-required' },
        registry: { main: config }
      })
      applications.push(critical)
      await assert.rejects(critical.start(), /ZooKeeper connection timed out/)
      assert.equal(critical.status().registries.main.connect.state, 'failed')
      const registry = { main: { ...config, check: false } }
      const errors = []
      const provider = new RuntimeFixture({
        application: { name, metadataType: 'remote' },
        protocol: { tri: { host: '127.0.0.1', port: 0 } },
        registry,
        onError: (error) => errors.push(error)
      })
      const consumer = new RuntimeFixture({
        application: { name: name + '-reader' },
        registry
      })
      applications.push(provider, consumer)
      provider.exportRoute(
        service,
        { unary: (request) => request },
        { group: name }
      )
      await Promise.all([provider.start(), consumer.start()])
      assert.ok(provider.address()?.port)
      const reference = { group: name }
      const subscription = consumer.subscribe(service, reference)
      assert.deepEqual(subscription.current(), [])
      await eventually(() => errors.length > 0)
      assert.equal(provider.status().registries.main.required, false)
      await server.send('restart', 'ZOOKEEPER_RESTARTED')
      await subscription.ready(7000)
      await eventually(
        () => provider.status().registries.main.publish.state === 'succeeded'
      )
      assert.equal(
        (
          await consumer
            .idl(service, reference)
            .unary({ text: 'recovered' })
        ).text,
        'recovered'
      )
      await provider.close()
      await eventually(() => subscription.current().length === 0)
    } finally {
      await Promise.all(applications.map((app) => app.close()))
      await server.stop()
    }
  }
)

test(
  'ZooKeeper discovers and withdraws a Java endpoint alongside malformed records',
  { timeout: 30_000 },
  async () => {
    const application = `dj-zk-malformed-${suffix}`
    const parent = `/services/${application}`
    const port = await freePort()
    const registry = await createRegistry({ address: zookeeperAddress })
    const provider = java(
      'provider',
      zookeeperAddress,
      application,
      'remote',
      String(port),
      application
    )
    const errors = []
    const consumer = new RuntimeFixture({
      application: { name: `${application}-reader` },
      registry: { main: { address: zookeeperAddress, pollIntervalMs: 100 } },
      onError: (error) => errors.push(error)
    })
    const created = []
    const zk = (method, ...args) =>
      new Promise((resolve, reject) => {
        registry.client[method](...args, (error, value) =>
          error ? reject(error) : resolve(value)
        )
      })
    try {
      await registry.start()
      assert.equal(await provider.waitFor('DISCOVERY_READY'), version)
      const [id] = await zk('getChildren', parent)
      const path = `${parent}/${id}`
      const record = JSON.parse((await zk('getData', path)).toString('utf8'))
      record.payload.metadata['dubbo.endpoints'] = '{'
      await zk('setData', path, Buffer.from(JSON.stringify(record)))
      for (const [id, data] of [
        ['malformed-json', '{'],
        ['malformed-shape', 'null']
      ]) {
        const broken = `${parent}/${id}`
        await zk('create', broken, Buffer.from(data))
        created.push(broken)
      }

      await consumer.start()
      const lookup = {
        application,
        group: application,
        version: serviceVersion
      }
      const subscription = consumer.subscribe(service, lookup)
      const [endpoint] = await subscription.ready()
      assert.equal(endpoint.service.port, port)
      const reply = await consumer
        .idl(service, lookup)
        .unary({ text: 'malformed-records' })
      assert.equal(reply.text, 'java:malformed-records')

      await provider.stop()
      await eventually(() => subscription.current().length === 0)
      assert.equal(consumer.status().registries.main.instances.current, 1)
      assert.deepEqual(errors, [])
    } finally {
      await Promise.allSettled(created.map((path) => zk('remove', path)))
      await Promise.all([consumer.close(), provider.stop(), registry.close()])
    }
  }
)

test(
  'ZooKeeper discovers a repaired Java metadata revision without re-registering its instance',
  { timeout: 45_000 },
  async () => {
    const application = `dj-zk-metadata-repair-${suffix}`
    const ports = [await freePort(), await freePort()]
    const registry = await createRegistry({ address: zookeeperAddress })
    const providers = ports.map((port) =>
      java(
        'provider',
        zookeeperAddress,
        application,
        'remote',
        String(port),
        application
      )
    )
    const errors = []
    const consumer = new RuntimeFixture({
      application: { name: `${application}-reader` },
      registry: { main: { address: zookeeperAddress, pollIntervalMs: 100 } },
      discovery: { retryDelayMs: 100 },
      onError: (error) => errors.push(error)
    })
    let instances = []
    let stop
    let restore
    try {
      await registry.start()
      stop = registry.watchInstances(
        application,
        (value) => (instances = value),
        (error) => errors.push(error)
      )
      await Promise.all(
        providers.map((provider) => provider.waitFor('DISCOVERY_READY'))
      )
      await eventually(() => instances.length === 2)
      const [healthy, repairing] = ports.map((port) =>
        instances.find((instance) => instance.port === port)
      )
      const revision = repairing.metadata[metadataRevisionKey]
      assert.ok(revision)
      assert.notEqual(healthy.metadata[metadataRevisionKey], revision)
      const content = await registry.getMetadata(application, revision)
      const metadata = JSON.parse(content)
      const path = `/dubbo/metadata/${application}/${revision}`
      const write = (value) =>
        new Promise((resolve, reject) => {
          registry.client.setData(path, Buffer.from(value), (error) =>
            error ? reject(error) : resolve()
          )
        })
      restore = () => write(content)
      metadata.services.corrupt = null
      await write(JSON.stringify(metadata))

      const lookup = {
        application,
        group: application,
        version: serviceVersion
      }
      const client = consumer.idl(service, { ...lookup, check: true })
      await consumer.start()
      const subscription = consumer.subscribe(service, lookup)
      await eventually(() => errors.length > 0)
      assert.deepEqual(
        (await subscription.ready()).map((endpoint) => endpoint.instance.port),
        [ports[0]]
      )
      assert.equal(
        (await client.unary({ text: 'healthy' })).text,
        'java:healthy'
      )

      await write(JSON.stringify({ ...metadata, services: {} }))
      await eventually(() =>
        errors.some((error) =>
          error.message.includes('metadata has no services')
        )
      )
      assert.deepEqual(
        subscription.current().map((endpoint) => endpoint.instance.port),
        [ports[0]]
      )
      await restore()
      restore = undefined
      await eventually(() => subscription.current().length === 2, 3000)
      assert.equal(
        subscription
          .current()
          .find((endpoint) => endpoint.instance.port === ports[1]).instance
          .metadata[metadataRevisionKey],
        revision
      )
      await providers[0].stop()
      await eventually(() => subscription.current().length === 1)
      assert.equal(
        (await client.unary({ text: 'repaired' })).text,
        'java:repaired'
      )
    } finally {
      stop?.()
      try {
        await restore?.()
      } finally {
        await Promise.all([
          consumer.close(),
          registry.close(),
          ...providers.map((provider) => provider.stop())
        ])
      }
    }
  }
)

test(
  'ZooKeeper drops an in-flight snapshot invalidated by a native instance watch',
  { timeout: 20_000 },
  async () => {
    const registry = await createRegistry({
      address: zookeeperAddress,
      pollIntervalMs: 60_000
    })
    const application = `obsolete-zk-read-${suffix}`
    const parent = `/services/${application}`
    const path = `${parent}/127.0.0.1:50543`
    const snapshots = []
    let stop
    let release
    try {
      await registry.start()
      const unregister = await registry.register({
        application,
        host: '127.0.0.1',
        port: 50543,
        enabled: true,
        healthy: true,
        weight: 1,
        metadata: {}
      })
      const { client } = registry
      const read = client.getData.bind(client)
      let captured
      const pending = new Promise((resolve) => (captured = resolve))
      client.getData = (key, watcher, callback) => {
        if (key !== path || release || !callback)
          return read(key, watcher, callback)
        return read(key, watcher, (...result) => {
          release = () => callback(...result)
          captured()
        })
      }
      stop = registry.watchInstances(
        application,
        (snapshot) => snapshots.push(snapshot),
        (error) => assert.fail(error)
      )
      await pending
      const manager = client.connectionManager.watcherManager
      const invalidated = once(manager.childWatchers[parent], 'notification')
      await unregister()
      await invalidated
      await eventually(() =>
        snapshots.some((snapshot) => snapshot.length === 0)
      )
      release()
      assert.deepEqual(snapshots, [[]])
    } finally {
      stop?.()
      await registry.close()
    }
  }
)

test(
  'ZooKeeper quorum member failure preserves Java and JS discovery and withdrawal',
  { timeout: 75_000 },
  async () => {
    const ensemble = java('zookeeper-ensemble')
    let members
    let app
    let javaProvider
    let javaConsumer
    const survivors = []
    try {
      members = (await ensemble.waitFor('ZOOKEEPER_ENSEMBLE_READY')).split(',')
      assert.equal(members.length, 3)
      const [primary, ...backups] = members
      const address = `zookeeper://${primary}?backup=${backups.join(',')}`
      const javaName = `quorum-java-${suffix}`
      const jsName = `quorum-js-${suffix}`
      javaProvider = java(
        'provider',
        address,
        javaName,
        'remote',
        String(await freePort()),
        javaName
      )
      app = new RuntimeFixture({
        application: { name: jsName, metadataType: 'local' },
        registry: { main: { address, pollIntervalMs: 200 } },
        protocol: { tri: { host, port: 0 } }
      })
      const identity = (group) => ({ group, version: serviceVersion })
      app.exportRoute(
        service,
        { unary: (message) => ({ ...message, text: 'js:' + message.text }) },
        identity(jsName)
      )
      const reference = app.idl(service, {
        ...identity(javaName),
        check: true
      })
      const callJava = async (text) => {
        const response = await reference.unary({ text, count })
        assert.equal(response.text, 'java:' + text)
        assert.equal(response.count, count)
      }

      assert.equal(await javaProvider.waitFor('DISCOVERY_READY'), version)
      await app.start()
      const publishedPort = app.address().port
      javaConsumer = java(
        'consumer-live',
        address,
        `${javaName}-reader`,
        'local',
        '0',
        jsName
      )
      assert.equal(await javaConsumer.waitFor('DISCOVERY_LIVE_READY'), version)
      await callJava('before')
      assert.equal(
        await javaConsumer.send('before', 'DISCOVERY_OK_before'),
        version
      )

      const registry = app.registries.get('main')
      const client = registry.client
      const session = Buffer.from(client.getSessionId())
      const connectedPort = client.connectionManager.socket.remotePort
      const memberPort = (member) =>
        Number(new URL(`zookeeper://${member}`).port)
      const failed = members.find(
        (member) => memberPort(member) === connectedPort
      )
      assert.ok(failed, 'the active registry socket belongs to the ensemble')
      const remaining = members.filter((member) => member !== failed)
      assert.equal(
        await ensemble.send(String(connectedPort), 'ZOOKEEPER_MEMBER_STOPPED'),
        String(connectedPort)
      )
      await eventually(() => {
        const current = registry.client
        const port = current?.connectionManager.socket?.remotePort
        return (
          current?.getState().getName() === 'SYNC_CONNECTED' &&
          remaining.some((member) => memberPort(member) === port)
        )
      }, 15_000)
      assert.equal(registry.client, client)
      assert.deepEqual(client.getSessionId(), session)

      for (const member of remaining) {
        survivors.push(
          await createRegistry({ address: `zookeeper://${member}` })
        )
      }
      await Promise.all(survivors.map((registry) => registry.start()))
      const instancePath = `/services/${jsName}/${host}:${publishedPort}`
      const exists = (registry) =>
        new Promise((resolve, reject) =>
          registry.client.exists(instancePath, (error, stat) =>
            error ? reject(error) : resolve(stat)
          )
        )
      for (const survivor of survivors) {
        const instance = await exists(survivor)
        assert.deepEqual(instance?.ephemeralOwner, session)
      }
      await java(
        'put-zookeeper-config',
        `zookeeper://${remaining[0]}`,
        jsName,
        'quorum',
        'available'
      ).finished()
      await eventually(
        async () => (await registry.getConfig(jsName, 'quorum')) === 'available'
      )
      await callJava('after')
      assert.equal(
        await javaConsumer.send('after', 'DISCOVERY_OK_after'),
        version
      )
      await java(
        'consumer',
        address,
        `${javaName}-late-reader`,
        'local',
        '0',
        jsName
      ).finished()

      await app.close()
      await eventually(async () =>
        (
          await Promise.all(survivors.map(exists))
        ).every((instance) => instance === null)
      )
    } catch (error) {
      throw new Error(
        [
          error.stack ?? String(error),
          javaProvider?.log(),
          javaConsumer?.log(),
          ensemble.log()
        ]
          .filter(Boolean)
          .join('\n'),
        { cause: error }
      )
    } finally {
      await Promise.all([
        app?.close(),
        javaConsumer?.stop(),
        javaProvider?.stop(),
        ...survivors.map((registry) => registry.close())
      ])
      try {
        if (members) {
          assert.equal(
            await ensemble.send('close', 'ZOOKEEPER_ENSEMBLE_CLOSED'),
            'true'
          )
          await ensemble.finished()
        }
      } finally {
        await ensemble.stop()
      }
    }
  }
)

test(
  'ZooKeeper bounds registration replay and preserves withdrawals across reconnects',
  { timeout: 35_000 },
  async () => {
    const fixture = java('zookeeper')
    let registry
    let relay
    let blocked = false
    const sockets = new Set()
    let release
    const gate = new Promise((resolve) => (release = resolve))
    try {
      const server = new URL(
        'zookeeper://' + (await fixture.waitFor('ZOOKEEPER_READY'))
      )
      relay = createServer((socket) => {
        if (blocked) {
          socket.destroy()
          return
        }
        const upstream = connect(Number(server.port), server.hostname)
        sockets.add(socket)
        socket.on('error', () => upstream.destroy())
        socket.once('close', () => {
          sockets.delete(socket)
          upstream.destroy()
        })
        upstream.on('error', () => socket.destroy())
        upstream.once('close', () => socket.destroy())
        socket.pipe(upstream).pipe(socket)
      })
      relay.listen(0, '127.0.0.1')
      await once(relay, 'listening')
      const address = `zookeeper://127.0.0.1:${relay.address().port}`
      registry = await createRegistry({
        address,
        timeoutMs: 2200,
        sessionTimeoutMs: 4000,
        pollIntervalMs: 120
      })
      await registry.start()
      const old = registry.client
      const oldSession = old.getSessionId()
      const name = `zk-replay-${suffix}`
      const parent = `/services/${name}`
      const ports = Array.from({ length: 32 }, (_, index) => 52100 + index)
      const withdrawals = []
      for (const port of ports) {
        withdrawals.push(
          await registry.register({
            application: name,
            host: '127.0.0.1',
            port,
            enabled: true,
            healthy: true,
            weight: 1,
            metadata: {}
          })
        )
      }
      await java(
        'put-zookeeper-config',
        server.href,
        name,
        'flags',
        'ready'
      ).finished()
      const id = (port) => `127.0.0.1:${port}`
      const attempted = []
      let active = 0
      let peak = 0
      let created = false
      const putInstance = registry.putInstance.bind(registry)
      registry.putInstance = async (client, path, ...args) => {
        if (client === old) return putInstance(client, path, ...args)
        attempted.push(path)
        active++
        peak = Math.max(peak, active)
        try {
          if (path === `${parent}/${id(ports[1])}`) {
            await putInstance(client, path, ...args)
            created = true
            await gate
          } else {
            await gate
            await putInstance(client, path, ...args)
          }
        } finally {
          active--
        }
      }
      const children = () =>
        new Promise((resolve, reject) =>
          registry.client.getChildren(parent, (error, values) =>
            error ? reject(error) : resolve(values.sort())
          )
        )

      blocked = true
      for (const socket of sockets) socket.destroy()
      await delay(old.getSessionTimeout() + 1500)
      blocked = false
      await eventually(() => attempted.length >= 4 && created, 10_000)
      const current = registry.client
      assert.notEqual(current, old)
      assert.notDeepEqual(current.getSessionId(), oldSession)
      assert.equal(await registry.getConfig(name, 'flags'), 'ready')
      assert.deepEqual(await children(), [id(ports[1])])

      const stopping = Promise.all([withdrawals[0](), withdrawals[1]()])
      void stopping.catch(() => undefined)
      await withdrawals.at(-1)()
      await registry.getConfig(name, 'flags')
      release()
      await Promise.all([registry.start(), stopping])
      const expected = ports.slice(2, -1).map(id)
      assert.deepEqual(await children(), expected)
      assert.equal(peak, 4)
      assert.equal(attempted.includes(`${parent}/${id(ports.at(-1))}`), false)

      const session = current.getSessionId()
      const reconnected = once(current, 'connected')
      const stopped = new Promise((resolve, reject) => {
        current.once('disconnected', () =>
          withdrawals[2]().then(resolve, reject)
        )
      })
      current.connectionManager.socket.destroy()
      await Promise.all([reconnected, stopped])
      await eventually(async () => !(await children()).includes(id(ports[2])))
      assert.equal(registry.client, current)
      assert.deepEqual(current.getSessionId(), session)
      assert.deepEqual(await children(), expected.slice(1))
    } finally {
      release()
      await registry?.close()
      for (const socket of sockets) socket.destroy()
      if (relay?.listening) await new Promise((resolve) => relay.close(resolve))
      await fixture.stop()
    }
  }
)

test(
  'ZooKeeper outages expire a stale snapshot and discovery recovers on reconnect',
  { timeout: 30_000 },
  async () => {
    const server = java('zookeeper')
    const name = `dj-zk-reconnect-${suffix}`
    let provider
    let consumer
    let watchConsumer
    try {
      const address = 'zookeeper://' + (await server.waitFor('ZOOKEEPER_READY'))
      const registry = {
        main: {
          address,
          timeoutMs: 500,
          sessionTimeoutMs: 4000,
          pollIntervalMs: 150
        }
      }
      provider = new RuntimeFixture({
        application: { name, metadataType: 'remote' },
        registry,
        protocol: { tri: { host: '127.0.0.1', port: 0 } }
      })
      const errors = []
      consumer = new RuntimeFixture({
        application: { name: name + '-client' },
        registry,
        discovery: { maxStaleMs: 600 },
        onError: (error) => errors.push(error)
      })
      provider.exportRoute(service, { unary: (value) => value })
      await provider.start()
      await consumer.start()
      const selection = { application: name }
      const watch = consumer.subscribe(service, selection)
      const client = consumer.idl(service, selection)
      const [original] = await watch.ready()
      await delay(700)
      await eventually(
        () =>
          consumer.status().registries.main.instances.oldestSnapshotAgeMs < 350
      )
      assert.equal(consumer.status().registries.main.instances.current, 1)
      watchConsumer = new RuntimeFixture({
        application: { name: name + '-native-watch' },
        registry: { main: { ...registry.main, pollIntervalMs: 60_000 } },
        discovery: { maxStaleMs: 600 }
      })
      watchConsumer.idl(service, { ...selection, check: true })
      await watchConsumer.start()
      assert.equal(watchConsumer.status().ready, true)
      await server.send('stop', 'ZOOKEEPER_STOPPED')
      await eventually(() => !watchConsumer.status().ready, 2500)
      assert.equal(watchConsumer.status().registries.main.instances.expired, 1)
      await watchConsumer.close()
      await eventually(() => watch.current().length === 0, 5000)
      assert.equal(consumer.status().registries.main.instances.expired, 1)
      assert.ok(errors.length)
      await delay(4200)
      await server.send('restart', 'ZOOKEEPER_RESTARTED')
      await eventually(() => watch.current().length === 1, 12_000)
      assert.equal(consumer.status().registries.main.instances.current, 1)
      assert.equal(watch.current()[0].url, original.url)
      assert.equal((await client.unary({ text: 'back' })).text, 'back')
    } finally {
      await Promise.all([
        provider?.close(),
        consumer?.close(),
        watchConsumer?.close()
      ])
      await server.stop()
    }
  }
)

async function eventually(predicate, timeout = 7000) {
  const end = Date.now() + timeout
  while (!(await predicate())) {
    assert.ok(
      Date.now() < end,
      'condition did not become true before the deadline'
    )
    await delay(50)
  }
}

async function freePort() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

function registryConfig(address, pollIntervalMs) {
  if (!address.startsWith('nacos:')) return { address, pollIntervalMs }
  const username = process.env.DUBBO_NACOS_WRITER_USERNAME
  return {
    address,
    pollIntervalMs,
    username: process.env.DUBBO_NACOS_RUNTIME_USERNAME,
    password: process.env.DUBBO_NACOS_RUNTIME_PASSWORD,
    ...(username && nacosApiVersion === 'v3'
      ? {
          nacosConfigWriter: {
            username,
            password: process.env.DUBBO_NACOS_WRITER_PASSWORD ?? ''
          }
        }
      : {})
  }
}

async function nacosFixtureAuth(endpoint, address) {
  const username =
    process.env.DUBBO_NACOS_ADMIN_USERNAME ||
    decodeURIComponent(address.username)
  const password =
    process.env.DUBBO_NACOS_ADMIN_PASSWORD ||
    decodeURIComponent(address.password)
  let token
  if (username) {
    const login = await fetch(
      endpoint(
        nacosApiVersion === 'v3'
          ? '/v3/auth/user/login'
          : '/v1/auth/users/login'
      ),
      {
        method: 'POST',
        body: new URLSearchParams({ username, password })
      }
    )
    assert.ok(login.ok, 'failed to authenticate the Nacos test fixture')
    token = (await login.json()).accessToken
    assert.ok(token, 'missing test fixture access token')
  }
  return (url, method, body) => {
    url = new URL(url)
    const headers = {}
    if (token && nacosApiVersion === 'v3') headers.accessToken = token
    else if (token) url.searchParams.set('accessToken', token)
    return fetch(url, { method, headers, body })
  }
}

function java(...args) {
  return spawnJava(args)
}

function backupAuthorities(address) {
  return address.searchParams
    .getAll('backup')
    .flatMap((value) => value.split(','))
    .map((authority) => authority.trim())
    .filter(Boolean)
}

function spawnJava(args, metadataAddress, { media, contentType, httpVersion = '2', classpath = javaClasspath } = {}) {
  if (args[1]?.startsWith('nacos:')) {
    const address = new URL(process.env.DUBBO_NACOS_JAVA_ADDRESS ?? args[1])
    const backups = backupAuthorities(address)
    address.searchParams.delete('nacosApiVersion')
    address.searchParams.delete('backup')
    if (backups.length) {
      // Dubbo Java passes the backup value verbatim to the Nacos SDK server list.
      const servers = backups
        .map((authority) => encodeURIComponent(authority))
        .join(',')
        .replaceAll('%3A', ':')
        .replaceAll('%5B', '[')
        .replaceAll('%5D', ']')
      address.search += (address.search ? '&' : '?') + `backup=${servers}`
    }
    args[1] = address.toString()
  }
  const child = spawn(
    executable('java'),
    [
      '-Ddubbo.application.logger=jdk',
      ...(media ? ['-Dinterop.media=true'] : []),
      ...(media && customMedia ? ['-Dinterop.codec=true'] : []),
      ...(contentType ? ['-Dinterop.type=' + contentType, '-Dinterop.version=' + httpVersion] : []),
      ...(args[0] === 'consumer-tls'
        ? [
            '-Dio.netty.handler.ssl.defaultEndpointVerificationAlgorithm=HTTPS',
            `-Djdk.net.hosts.file=${args[9]}`
          ]
        : []),
      '-cp',
      classpath,
      'org.apache.dubbo.js.interop.DiscoveryMain',
      ...args
    ],
    {
      cwd: directory,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, DUBBO_FIXTURE_METADATA_ADDRESS: metadataAddress }
    }
  )
  let output = ''
  let exited = false
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8').on('data', (chunk) => {
      output += chunk
    })
  }
  const exit = new Promise((resolve) => {
    child.once('error', (error) => {
      output += String(error)
    })
    child.once('close', (code) => {
      exited = true
      resolve(code)
    })
  })
  const run = {
    log: () => output,
    async send(command, label) {
      child.stdin.write(command + '\n')
      return this.waitFor(label)
    },
    async waitFor(label) {
      let found
      await eventually(() => {
        found = output.match(new RegExp(`^${label} (.+)$`, 'm'))?.[1]?.trim()
        if (!found && exited) throw new Error(output)
        return !!found
      }, 36_000)
      return found
    },
    async finished() {
      assert.equal(await exit, 0, output)
    },
    async stop() {
      if (exited) return
      child.kill('SIGTERM')
      const timer = setTimeout(() => child.kill('SIGKILL'), 4500).unref()
      await exit
      clearTimeout(timer)
    }
  }
  runs.add(run)
  void exit.then(() => runs.delete(run))
  return run
}

test('consistenthash matches Dubbo Java method parameters, IPv6 and directory changes', async () => {
  const { CallStatistics, LoadBalancer } = await import('../../dubbo-node/dist/esm/microservice/load-balance.js')
  const balance = new LoadBalancer(new CallStatistics())
  const addresses = ['127.0.0.1:50001', '127.0.0.1:50002', '[::1]:50003']
  for (const count of [3, 2]) {
    const targets = addresses.slice(0, count)
    const fixture = java('hash-vectors', ...targets)
    const expected = (await fixture.waitFor('HASH_CHOICES')).split(',').map(Number)
    await fixture.finished()
    const endpoints = targets.map((address) => ({
      url: 'https://' + address, service: { name: 'example.Service', params: {} }
    }))
    balance.update(endpoints)
    assert.equal(expected.length, 32)
    assert.equal(new Set(expected).size, count)
    for (const [i, index] of expected.entries()) {
      const key = '租户-' + i + (i === 0 ? null : 9223372036854775807n)
      assert.equal(balance.select('unary', endpoints, 'consistenthash', 'Unary', key, 64), endpoints[index])
    }
  }
})

test('consistenthash extracts a stable unary key and exposes missing keys without replaying the call', async () => {
  const events = []
  const providers = ['left', 'right'].map((name) => new RuntimeFixture({
    application: { name }, protocol: { tri: { host: '127.0.0.1', port: 0 } }
  }))
  let handled = 0
  const app = new RuntimeFixture({ application: { name: 'hash-client' }, onEvent: event => events.push(event) })
  try {
    await Promise.all(providers.map((p, i) => p.exportRoute(service, {
      unary() { handled++; return { text: String(i) } }
    }).start()))
    await app.start()
    const addresses = providers.map(p => '127.0.0.1:' + p.address().port)
    const fixture = java('hash-vectors', ...addresses)
    const expected = (await fixture.waitFor('HASH_CHOICES')).split(',')
    await fixture.finished()
    const direct = {
      url: addresses.map(a => `tri://${a}/${service.typeName}?Unary.hash.nodes=64&Unary.loadbalance=consistenthash`)
    }
    const raw = app.idl(service, direct)
    await assert.rejects(raw.unary({ text: 'private' }, { missingHashKey: 'reject' }), { code: Code.InvalidArgument })
    assert.equal(handled, 0)
    await raw.unary({ text: 'private' })
    const fallbacks = events.filter(e => e.type === 'hashFallback')
    assert.equal(fallbacks.length, 1)
    assert.equal(fallbacks[0].method, 'Unary')
    assert.ok(!JSON.stringify(fallbacks).includes('private'))
    let selected = 0
    const client = app.idl(service, { ...direct, methods: { unary: {
      hashKeySelector: ([request]) => { selected++; return request.text },
      missingHashKey: 'reject'
    } } })
    for (const [i, target] of expected.entries()) {
      const key = '租户-' + i + (i === 0 ? null : 9223372036854775807n)
      assert.equal((await client.unary({ text: key })).text, target)
      assert.equal((await client.unary({ text: 'ignored' }, { hashKey: key })).text, target)
    }
    assert.equal(selected, expected.length)
    assert.equal(handled, 1 + 2 * expected.length)
  } finally {
    await Promise.all([app.close(), ...providers.map(p => p.close())])
  }
})

test('Java limit filters share a method counter per URL identity and release it on completion', async () => {
  const fixture = java('limit-vectors')
  const counts = (await fixture.waitFor('LIMIT_COUNTS')).split('/').map(line => line.split(',').map(Number))
  await fixture.finished()
  // Two Unary calls, one other method, one other address, two unlimited calls.
  // Plain Java URL identity ignores the group query parameter. JS isolates service identities.
  for (const values of counts) assert.deepEqual(values, [2, 1, 1, 2, 2, 0, 0])
  assert.equal(counts.length, 2)
})

test('method-scoped executes overrides the service default without starving other methods', async () => {
  const provider = new RuntimeFixture({
    application: { name: 'method-limits' },
    compatibility: { javaDefaults: true },
    protocol: { tri: { host: '127.0.0.1', port: 0 } }
  })
  const consumer = new RuntimeFixture({ application: { name: 'method-client' } })
  let release
  const held = new Promise(resolve => { release = resolve })
  const entered = []
  const calls = []
  const implementation = {
    async unary(input) {
      entered.push(input.text)
      if (input.text.startsWith('hold')) await held
      return input
    },
    async *serverStream(input) { yield input }
  }
  for (const scope of ['service', 'method', 'preset']) {
    provider.exportRoute(service, implementation, {
      group: scope, executes: 1, executesScope: scope === 'preset' ? undefined : scope, methods: { unary: { executes: 2 } }
    })
  }
  try {
    await Promise.all([provider.start(), consumer.start()])
    const url = 'http://127.0.0.1:' + provider.address().port
    for (const group of ['service', 'method', 'preset']) {
      const client = consumer.idl(service, { url, group })
      const start = text => {
        const pending = client.unary({ text })
        pending.catch(() => undefined)
        calls.push(pending)
      }
      start('hold-' + group)
      await eventually(() => entered.includes('hold-' + group))
      const read = () => client.serverStream({ text: group })[Symbol.asyncIterator]().next()
      if (group === 'service') {
        await assert.rejects(read(), { code: Code.ResourceExhausted })
      } else {
        assert.equal((await read()).value.text, group)
        start('hold-second-' + group)
        await eventually(() => entered.includes('hold-second-' + group))
      }
      await assert.rejects(client.unary({ text: 'overflow' }), { code: Code.ResourceExhausted })
    }
    release()
    await Promise.all(calls)
    assert.equal((await consumer.idl(service, { url, group: 'method' }).unary({ text: 'again' })).text, 'again')
  } finally {
    release()
    await Promise.allSettled(calls)
    await Promise.all([consumer.close(), provider.close()])
  }
})

test('endpoint-scoped actives shares a method budget across references and isolates addresses', async () => {
  const handled = []
  let release
  const held = new Promise(resolve => { release = resolve })
  const providers = ['a', 'b'].map(name => new RuntimeFixture({
    application: { name }, protocol: { tri: { host: '127.0.0.1', port: 0 } }
  }).exportRoute(service, {
    async unary(input) {
      handled.push(name + input.text)
      if (input.text === 'hold') await held
      return { text: name }
    },
    async *serverStream(input) { yield input }
  }))
  const app = new RuntimeFixture({ application: { name: 'endpoint-client' }, compatibility: { javaDefaults: true } })
  providers[0].exportRoute(service, {
    unary(input) { return { text: 'isolated:' + input.text } }
  }, { group: 'separate' })
  let original
  try {
    await Promise.all([app.start(), ...providers.map(p => p.start())])
    const url = providers.map(p => 'http://127.0.0.1:' + p.address().port)
    const options = { url, activesScope: 'endpoint', actives: 1, maxPendingCalls: 0 }
    const first = app.idl(service, options)
    const second = app.idl(service, { ...options, activesScope: undefined })
    const pin = { endpoint: url[0] }
    original = first.unary({ text: 'hold' }, pin)
    await eventually(() => handled.includes('ahold'))
    await assert.rejects(second.unary({ text: 'blocked' }, pin), { code: Code.ResourceExhausted })
    const isolated = app.idl(service, { ...options, group: 'separate' })
    assert.equal((await isolated.unary({ text: 'ok' }, pin)).text, 'isolated:ok')
    assert.equal((await first.unary({ text: 'other' }, { endpoint: url[1] })).text, 'b')
    for await (const v of first.serverStream({ text: 'different' }, pin)) assert.equal(v.text, 'different')
    const unlimited = app.idl(service, { ...options, methods: { unary: { actives: 0 } } })
    assert.equal((await unlimited.unary({ text: 'unlimited' }, pin)).text, 'a')
    const waiting = app.idl(service, { ...options, maxPendingCalls: 1 })
    await assert.rejects(waiting.unary({ text: 'expire' }, { ...pin, timeoutMs: 80 }), { code: Code.DeadlineExceeded })
    const controller = new AbortController()
    const cancel = assert.rejects(waiting.unary({ text: 'cancel' }, { ...pin, signal: controller.signal }), { code: Code.Canceled })
    await assert.rejects(waiting.unary({ text: 'overflow' }, pin), { code: Code.ResourceExhausted })
    controller.abort()
    await cancel
    const next = waiting.unary({ text: 'next' }, pin)
    release()
    await original
    assert.equal((await next).text, 'a')
    assert.deepEqual(handled, ['ahold', 'bother', 'aunlimited', 'anext'])
  } finally {
    release()
    await original?.catch(() => undefined)
    await Promise.all([app.close(), ...providers.map(p => p.close())])
  }
})

test('service token protects Java IDL and interface providers discovered through ZooKeeper', { timeout: 45000 }, async () => {
  const group = 'dj-token-java-' + suffix
  const identity = { group, version: serviceVersion, providedBy: group }
  const app = new RuntimeFixture({
    application: { name: group + '-client' },
    registry: { fixture: { address: zookeeperAddress } }
  })
  const provider = java('provider-token', zookeeperAddress, group, 'remote', String(await freePort()), group, 'true')
  try {
    await Promise.all([provider.waitFor('DISCOVERY_READY'), app.start()])
    const [target] = await app.subscribe(service, identity).ready(5000)
    assert.match(target.service.params.token ?? '', /^[0-9a-f-]{36}$/i)
    const client = app.idl(service, identity)
    assert.equal((await client.unary({ text: 'ok' })).text, 'java:ok')
    for (const encoding of ['wrapper', 'http-json']) {
      const legacyClient = app.java(legacy, { ...identity, encoding })
      assert.equal(await legacyClient.describe('Alice', 2), 'Alice:2')
    }
    const direct = app.idl(service, { group, version: serviceVersion, url: target.url })
    await assert.rejects(direct.unary({ text: 'missing' }))
    await assert.rejects(direct.unary({ text: 'wrong' }, { headers: { token: 'invalid' } }))
    assert.equal((await direct.unary({ text: 'fixed' }, { headers: { token: target.service.params.token } })).text, 'java:fixed')
    assert.doesNotMatch(provider.log(), /^LOAD_EXECUTED (missing|wrong)$/m)
  } finally {
    await Promise.all([app.close(), provider.stop()])
  }
})

test('service token protects JS providers from unauthenticated Triple, streams and HTTP JSON', { timeout: 45000 }, async () => {
  const group = 'dj-token-js-' + suffix
  const registry = { fixture: { address: zookeeperAddress } }
  const identity = { group, version: serviceVersion }
  const provider = new RuntimeFixture({
    application: { name: group, metadataType: 'remote' }, registry,
    protocol: { tri: { host, port: 0 } }
  })
  const executed = []
  provider.exportRoute(service, {
    unary(input) { executed.push(input.text); return { ...input, text: 'js:' + input.text } },
    async *serverStream(input) { executed.push(input.text); yield input }
  }, { ...identity, token: true })
  const app = new RuntimeFixture({ application: { name: group + '-client' }, registry })
  let consumer
  try {
    await Promise.all([provider.start(), app.start()])
    const [target] = await app.subscribe(service, identity).ready(5000)
    const token = target.service.params.token
    assert.match(token ?? '', /^[0-9a-f-]{36}$/i)
    consumer = java('consumer', zookeeperAddress, group + '-java', 'remote', '-1', group)
    assert.equal(await consumer.waitFor('DISCOVERY_OK'), version)
    await consumer.finished()
    const direct = app.idl(service, { ...identity, url: target.url })
    await assert.rejects(direct.unary({ text: 'missing' }), { code: Code.PermissionDenied })
    await assert.rejects(direct.serverStream({ text: 'wrong' }, { headers: { token: 'bad' } })[Symbol.asyncIterator]().next(),
      { code: Code.PermissionDenied })
    const rpcUrl = new URL('/' + service.typeName + '/Unary', target.url)
    rpcUrl.port = String(provider.address().httpJsonPort)
    const json = async (headers) => fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'tri-service-group': group, 'tri-service-version': serviceVersion, ...headers },
      body: JSON.stringify({ text: 'json' })
    })
    const denied = await json({ token: 'bad' })
    assert.equal(denied.status, 403)
    assert.ok(!(await denied.text()).includes(token))
    assert.equal((await (await json({ token })).json()).text, 'js:json')
    assert.deepEqual(executed, ['first', 'second', 'json'])
  } finally {
    await Promise.all([app.close(), provider.close(), consumer?.stop()])
  }
})

test('service token refreshes on a new revision at the same address', { timeout: 25000 }, async () => {
  const name = 'dj-token-rotate-' + suffix
  const registry = { fixture: { address: zookeeperAddress, pollIntervalMs: 100 } }
  const identity = { group: name, providedBy: name }
  const port = await freePort()
  const executions = []
  const publish = (token) => new RuntimeFixture({
    application: { name, metadataType: 'remote' },
    registry,
    protocol: { tri: { host: '127.0.0.1', port } }
  }).exportRoute(service, {
    unary(input) { executions.push(input.text); return input }
  }, { group: name, token })
  const consumer = new RuntimeFixture({ application: { name: name + '-client' }, registry })
  let provider = publish('prior')
  try {
    await Promise.all([provider.start(), consumer.start()])
    const subscription = consumer.subscribe(service, identity)
    const client = consumer.idl(service, identity)
    const [initial] = await subscription.ready(5000)
    assert.equal((await client.unary({ text: 'before' })).text, 'before')
    await provider.close()
    provider = publish('replacement')
    await provider.start()
    await eventually(() => subscription.current()[0]?.service.params.token === 'replacement')
    const [updated] = subscription.current()
    assert.equal(initial.url, updated.url)
    assert.notEqual(initial.instance.metadata[metadataRevisionKey], updated.instance.metadata[metadataRevisionKey])
    await assert.rejects(client.unary({ text: 'obsolete' }, { headers: { token: 'prior' } }), error =>
      error.code === Code.PermissionDenied && !/prior|replacement/.test(error.message))
    assert.equal((await client.unary({ text: 'after' }, { waitForReady: true })).text, 'after')
    assert.deepEqual(executions, ['before', 'after'])
  } finally {
    await Promise.all([consumer.close(), provider.close()])
  }
})

const wireInterface = 'org.apache.dubbo.js.interop.WireInterop'
for (const context of ['edge', '']) test('Java service paths with distinct IDL and Java packages, context=' + context, { timeout: 60000 }, async () => {
  const group = 'dj-java-path-' + (context || 'root') + '-' + suffix
  const registry = { fixture: { address: zookeeperAddress } }
  const options = { group, version: serviceVersion, providedBy: group }
  const consumer = new RuntimeFixture({ application: { name: group + '-client' }, registry })
  const provider = java('provider-path', zookeeperAddress, group, 'remote', String(await freePort()), group, context)
  try {
    await Promise.all([consumer.start(), provider.waitFor('DISCOVERY_READY')])
    const prefix = context ? context + '/' : ''
    const wirePath = prefix + wireService.typeName
    const legacyPath = prefix + 'billing'
    const idl = { ...options, interfaceName: wireInterface }
    const [native] = await consumer.subscribe(wireService, idl).ready(5000)
    const [pojo] = await consumer.subscribe(legacy, options).ready(5000)
    const exported = provider.log().split(/\r?\n/).filter(line => line.startsWith('EXPORTED_PATH '))
    assert.ok(exported.includes('EXPORTED_PATH ' + wireInterface + ' ' + wirePath))
    assert.ok(exported.includes('EXPORTED_PATH ' + legacy.name + ' ' + legacyPath))
    assert.equal(native.service.name, wireInterface)
    assert.equal(native.service.path, wirePath)
    assert.equal(pojo.service.path, legacyPath)
    const origin = native.url.replace('http:', 'tri:')
    for (const config of [idl, { ...options, url: origin + '/' + wirePath }]) {
      const client = consumer.idl(wireService, config)
      assert.equal((await client.unary({ text: 'proto' })).text, 'wire:proto')
      const messages = []
      for await (const item of client.serverStream({ text: 'stream' })) messages.push(item.text)
      assert.deepEqual(messages, ['wire:stream'])
    }
    for (const encoding of ['wrapper', 'http-json']) {
      const client = consumer.java(legacy, { ...options, encoding })
      assert.equal(await client.describe('discovery', 2), 'discovery:2')
      const path = encoding === 'http-json' ? legacyPath + '/' + legacy.name :
        context ? legacyPath : legacy.name
      const direct = consumer.java(legacy, { ...options, url: origin + '/' + path, encoding })
      assert.equal(await direct.describe('direct', 3), 'direct:3')
    }
    assert.equal(wireService.typeName, 'dubbo.js.wire.WireInterop')
  } finally {
    await Promise.all([consumer.close(), provider.stop()])
  }
})

for (const alias of [true, false]) test('JS service paths with a Java consumer and context alias=' + alias, { timeout: 55000 }, async () => {
  const group = 'dj-js-path-' + alias + '-' + suffix
  const registry = { fixture: { address: zookeeperAddress } }
  const scope = { group, version: serviceVersion, interfaceName: wireInterface }
  const provider = new RuntimeFixture({
    application: { name: group, metadataType: alias ? 'local' : 'remote' },
    registry,
    protocol: { tri: { host, port: 0, contextPath: alias ? '/edge/' : undefined } }
  })
  const handled = []
  const path = wireInterface
  provider.exportRoute(wireService, {
    unary(input, ctx) {
      handled.push([ctx.service.typeName, input.text])
      return { text: 'js:' + input.text }
    },
    async *serverStream(input) { yield input }
  }, { ...scope, token: true, useJavaPackageAsPath: !alias, javaDiscoveryAlias: alias })
  let peer
  const consumer = new RuntimeFixture({ application: { name: group + '-client' }, registry })
  try {
    await Promise.all([provider.start(), consumer.start()])
    const [target] = await consumer.subscribe(wireService, scope).ready(5000)
    assert.equal(target.service.name, wireInterface)
    assert.equal(target.service.params.interface, wireInterface)
    assert.equal(target.service.path, path)
    assert.equal((await consumer.idl(wireService, scope).unary({ text: 'local' })).text, 'js:local')
    assert.equal(wireService.typeName, 'dubbo.js.wire.WireInterop')
    peer = java('consumer-path', zookeeperAddress, group + '-java', 'remote', '-1', group)
    assert.equal(await peer.waitFor('DISCOVERY_OK'), version)
    await peer.finished()
    assert.deepEqual(handled, [[path, 'local'], [path, 'java']])
    const scopedPath = 'edge/' + wireService.typeName
    const scoped = consumer.idl(wireService, { ...scope, path: scopedPath })
    if (alias) {
      assert.equal((await scoped.unary({ text: 'scoped' })).text, 'js:scoped')
      assert.deepEqual(handled.at(-1), [scopedPath, 'scoped'])
      await assert.rejects(scoped.unary({ text: 'denied' }, { headers: { token: 'bad' } }), {
        code: Code.PermissionDenied
      })
      assert.equal(handled.length, 3)
    } else {
      await assert.rejects(scoped.unary({ text: 'unregistered' }), { code: Code.Unimplemented })
      assert.equal(handled.length, 2)
    }
  } finally {
    await Promise.all([consumer.close(), provider.close(), peer?.stop()])
  }
})

test('custom service paths isolate groups and versions on Triple, streams and HTTP JSON', async () => {
  const provider = new RuntimeFixture({
    application: { name: 'path-test' },
    protocol: { tri: { host: '127.0.0.1', port: 0, contextPath: 'edge/v1' } }
  })
  const client = new RuntimeFixture({ application: { name: 'path-client' } })
  const targets = [{ group: 'a', version: '1' }, { group: 'a', version: '2' }, { group: 'b', version: '1' }]
  const calls = []
  for (const scope of targets) {
    const value = scope.group + scope.version
    provider.exportRoute(service, {
      unary() { calls.push(value); return { text: value } },
      async *serverStream() { yield { text: value } }
    }, { ...scope, path: 'orders' })
  }
  try {
    await Promise.all([provider.start(), client.start()])
    const { port, httpJsonPort } = provider.address()
    const url = 'tri://127.0.0.1:' + port + '/edge/v1/orders'
    const json = ({ group, version }, path = 'edge/v1/orders') =>
      fetch('http://127.0.0.1:' + httpJsonPort + '/' + path + '/Unary', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'tri-service-group': group, 'tri-service-version': version },
        body: '{}'
      })
    for (const scope of targets) {
      const expected = scope.group + scope.version
      const proxy = client.idl(service, { ...scope, url })
      assert.equal((await proxy.unary({})).text, expected)
      const results = []
      for await (const item of proxy.serverStream({})) results.push(item.text)
      assert.deepEqual(results, [expected])
      assert.equal((await (await json(scope)).json()).text, expected)
    }
    const wrong = { group: 'b', version: '2' }
    await assert.rejects(client.idl(service, { url, ...wrong }).unary({}), { code: Code.Unimplemented })
    assert.equal((await json(wrong)).status, 404)
    assert.equal((await json(targets[0], service.typeName)).status, 404)
    assert.equal((await json(targets[0], 'orders')).status, 404)
    assert.deepEqual(calls, ['a1', 'a1', 'a2', 'a2', 'b1', 'b1'])
    for (const path of ['a/../b', 'a/%2e%2e/b', 'a//b', 'a/./b', 'a%2fb', 'a/b/', 'a%3fb', 'a\\b']) {
      assert.throws(() => client.subscribe(service, { url: 'tri://127.0.0.1:' + port + '/' + path }),
        { code: Code.InvalidArgument })
    }
  } finally {
    await Promise.all([provider.close(), client.close()])
  }
})

test('service paths reject route collisions and unsafe paths before binding any listener', async () => {
  const make = () => new RuntimeFixture({
    application: { name: 'path-conflict' }, protocol: { tri: { host: '127.0.0.1', port: 0 } }
  })
  for (const path of ['', '//a', '.', 'a/../b', 'a?b', 'a#b', 'a%2Fb', metadataService.typeName]) {
    const app = make().exportRoute(service, {}, { path })
    try {
      await assert.rejects(app.start(), { code: Code.InvalidArgument })
      assert.equal(app.address(), undefined)
    } finally { await app.close() }
  }
  for (const path of ['orders', service.typeName]) {
    const app = make()
      .exportRoute(service, {}, { path: 'orders', javaDiscoveryAlias: true })
      .exportRoute(wireService, {}, { path, delayMs: 400 })
    try {
      await assert.rejects(app.start(), /duplicate Triple path/)
      assert.equal(app.address(), undefined)
    } finally { await app.close() }
  }
})

test('service paths resolve named protocol and service properties for TLS and local metadata', { timeout: 35000 }, async () => {
  const name = 'dj-path-properties-' + suffix
  const registry = { fixture: { address: zookeeperAddress } }
  const configFile = name + '.properties'
  const temporary = await mkdtemp(join(buildDirectory, 'service-path-'))
  const hostname = 'dubbo-path.test'
  const { ca, key, issueCertificate } = await createTlsFixture(temporary, hostname)
  const cert = await issueCertificate('service-path', 'DNS:' + hostname, 1)
  const provider = new RuntimeFixture({
    application: { name, metadataType: 'local' },
    protocol: { internal: { host: '127.0.0.1', port: 0, tls: { key, cert } } },
    registry,
    configCenter: { registry: 'fixture', configFile }
  })
  const identity = { group: name, version: serviceVersion }
  provider.exportRoute(service, { unary: input => input }, { ...identity, token: true })
  provider.exportRoute(wireService, { unary: input => input }, { ...identity, interfaceName: wireInterface })
  const consumer = new RuntimeFixture({
    application: { name: name + '-client' },
    registry,
    connection: { tls: { ca, servername: hostname } }
  })
  try {
    await java('put-zookeeper-config', zookeeperAddress, name, configFile, [
      'dubbo.protocol.contextpath=ignored',
      'dubbo.protocols.internal.contextpath=/mobile/api/',
      'dubbo.service.' + service.typeName + '.path=orders',
      'dubbo.service.' + wireInterface + '.use-java-package-as-path=true'
    ].join('\n')).finished()
    await Promise.all([provider.start(), consumer.start()])
    for (const [descriptor, scope, path] of [
      [service, identity, 'mobile/api/orders'],
      [wireService, { ...identity, interfaceName: wireInterface }, 'mobile/api/' + wireInterface]
    ]) {
      const [target] = await consumer.subscribe(descriptor, scope).ready(5000)
      assert.ok(target.url.startsWith('https://'))
      assert.equal(target.service.path, path)
      const proxy = consumer.idl(descriptor, scope)
      assert.equal((await proxy.unary({ text: 'tls' })).text, 'tls')
      const url = target.url.replace('https:', 'tri:') + '/' + path + '?ssl-enabled=true'
      const token = target.service.params.token
      const direct = consumer.idl(descriptor, { ...scope, url, headers: token ? { token } : {} })
      assert.equal((await direct.unary({ text: 'direct' })).text, 'direct')
    }
  } finally {
    await Promise.all([consumer.close(), provider.close()])
    await rm(temporary, { recursive: true, force: true })
  }
})

test('named provider and consumer templates resolve properties, metadata and per-call overrides', { timeout: 40000 }, async () => {
  const name = 'dj-template-' + suffix
  const registry = { fixture: { address: zookeeperAddress, pollIntervalMs: 75 } }
  const configFile = name + '.properties'
  const configCenter = { registry: 'fixture', configFile }
  const provider = new RuntimeFixture({
    application: { name, metadataType: 'remote', parameters: { region: 'east', tier: 'app' } },
    registry, configCenter,
    protocol: { api: { host: '127.0.0.1', port: 0 } },
    service: { weight: 5, parameters: { tier: 'default' }, methods: { unary: { retries: 3 } } },
    provider: {
      external: {
        protocol: 'api', token: true, weight: 15, parameters: { tier: 'external' },
        methods: { unary: { retries: 1, parameters: { team: 'external' } } }
      }
    }
  })
  const clientName = name + '-client'
  const consumer = new RuntimeFixture({
    application: { name: clientName }, registry, configCenter,
    reference: { headers: { 'x-common': 'base' }, methods: { unary: { headers: { 'x-role': 'default' } } } },
    consumer: {
      reads: {
        providedBy: name, version: serviceVersion, check: true,
        headers: { 'x-reader': 'yes' }, methods: { unary: { headers: { 'x-role': 'reader' } } }
      }
    }
  })
  const seen = []
  provider.exportRoute(service, {
    unary(input, ctx) {
      const headers = ctx.requestHeader
      seen.push(['x-common', 'x-reader', 'x-role'].map(key => headers.get(key)))
      return { text: input.text, count: BigInt(Math.floor(ctx.timeoutMs())) }
    }
  }, {
    provider: 'external', weight: 0, version: serviceVersion,
    methods: { unary: { retries: 0, parameters: { source: 'leaf' } } }
  })
  const config = { consumer: 'reads', methods: { unary: { headers: { 'x-common': 'method' } } } }
  const proxy = consumer.idl(service, config)
  const put = (group, text) => java('put-zookeeper-config', zookeeperAddress, group, configFile, text).finished()
  const settings = [
    'dubbo.consumer.group=wrong',
    'dubbo.consumers.reads.group=' + name,
    'dubbo.consumers.reads.timeout=3400'
  ]
  try {
    await Promise.all([
      put(name, [
        'dubbo.provider.group=wrong',
        'dubbo.providers.external.group=' + name,
        'dubbo.providers.external.parameters.pool=public',
        'dubbo.providers.external.methods.Unary.timeout=4000',
        'dubbo.service.' + service.typeName + '.Unary.timeout=3800'
      ].join('\n')),
      put(clientName, [...settings, 'dubbo.consumers.reads.methods.Unary.timeout=1600'].join('\n'))
    ])
    await provider.start()
    await consumer.start()
    const [target] = await consumer.subscribe(service, config).ready(5000)
    const params = target.service.params
    assert.equal(target.service.group, name)
    assert.equal(params.weight, '0')
    assert.equal(params.region, 'east')
    assert.equal(params.tier, 'external')
    assert.equal(params.pool, 'public')
    assert.equal(params['Unary.timeout'], '3800')
    assert.equal(params['Unary.retries'], '0')
    assert.equal(params['Unary.team'], 'external')
    assert.equal(params['Unary.source'], 'leaf')
    const initial = await proxy.unary({ text: 'first' })
    assert.ok(initial.count > 900n && initial.count <= 1600n)
    const once = await proxy.unary({ text: 'call' }, { headers: { 'x-role': 'call' }, timeoutMs: 750 })
    assert.ok(once.count > 0n && once.count <= 750n)
    assert.deepEqual(seen, [['method', 'yes', 'reader'], ['method', 'yes', 'call']])
    await put(clientName, settings.join('\n'))
    let budget = 0n
    for (let i = 0; i < 60 && budget < 2300n; i++) {
      await delay(50)
      budget = (await proxy.unary({ text: 'removed' })).count
    }
    assert.ok(budget > 2300n && budget <= 3400n)
    assert.deepEqual(seen.at(-1), ['method', 'yes', 'reader'])
    assert.throws(() => consumer.idl(service, { consumer: 'missing' }), { code: Code.InvalidArgument })
  } finally {
    await Promise.all([consumer.close(), provider.close()])
  }
})

test('Java startup publishes both sides before checking mutually dependent references', { timeout: 25000 }, async () => {
  const peers = ['a', 'b'].map(side => {
    const name = 'dj-mutual-' + suffix + '-' + side
    return new RuntimeFixture({
      application: { name },
      compatibility: side === 'a' ? { javaReferenceStartup: true, javaUnaryTimeout: true } : { javaDefaults: true },
      module: { checkReferenceTimeoutMs: 6500 },
      registry: { fixture: { address: zookeeperAddress, pollIntervalMs: 100 } },
      protocol: { tri: { host: '127.0.0.1', port: 0 } }
    }).exportRoute(service, {
      unary(input, ctx) { return { text: side, count: BigInt(Math.floor(ctx.timeoutMs())) } }
    }, { group: name })
  })
  const clients = peers.map((app, i) => {
    const target = 'dj-mutual-' + suffix + '-' + (i ? 'a' : 'b')
    return app.idl(service, { group: target, providedBy: target })
  })
  peers[0].idl(service, { init: false, check: true, url: 'http://127.0.0.1:1' })
  try {
    await Promise.all(peers.map(app => app.start()))
    for (const [i, app] of peers.entries()) {
      const state = app.status()
      assert.equal(state.ready, true)
      assert.equal(state.referencesReady, true)
      assert.equal(state.exportsReady, true)
      assert.equal(state.subscriptions, 1)
      assert.equal(state.references.length, 1)
      assert.equal(state.services[0].registration, 'registered')
      const result = await clients[i].unary({})
      assert.equal(result.text, i ? 'a' : 'b')
      assert.ok(result.count > 1900n && result.count <= 3000n)
      assert.ok((await clients[i].unary({}, { timeoutMs: 1250 })).count <= 1250n)
    }
  } finally {
    await Promise.all(peers.map(app => app.close()))
  }
})

test('Java startup withdraws a bound service if a required dependency never appears', { timeout: 18000 }, async () => {
  const group = 'dj-startup-rollback-' + suffix
  const registry = { fixture: { address: zookeeperAddress, pollIntervalMs: 75 } }
  const app = new RuntimeFixture({
    application: { name: group },
    registry,
    compatibility: { javaReferenceStartup: true },
    module: { checkReferenceTimeoutMs: 1800 },
    protocol: { tri: { host: '127.0.0.1', port: 0 } }
  }).exportRoute(service, { unary: input => input }, { group })
  app.idl(service, { group: 'missing', providedBy: group + '-missing', timeoutMs: 5 })
  const reader = new RuntimeFixture({ application: { name: group + '-reader' }, registry })
  try {
    await reader.start()
    const view = reader.subscribe(service, { group, providedBy: group })
    // The registry returned no addresses. A timed-out handshake has a different code.
    const rejected = assert.rejects(app.start(), error =>
      error.code === Code.Unavailable && error.message.includes('no address available'))
    void rejected.catch(() => undefined)
    await view.ready(1200)
    assert.equal(app.status().state, 'starting')
    assert.equal(app.status().referencesReady, false)
    assert.equal(app.status().ready, false)
    assert.ok(app.address())
    await rejected
    assert.equal(app.status().state, 'closed')
    assert.equal(app.address(), undefined)
    await eventually(() => view.current().length === 0)
  } finally {
    await Promise.all([reader.close(), app.close()])
  }
})

test('manual registration defers only delay=-1 services and never publishes private routes', { timeout: 20000 }, async () => {
  const name = 'dj-manual-' + suffix
  const registry = { fixture: { address: zookeeperAddress, pollIntervalMs: 75 } }
  const configFile = name + '.properties'
  const provider = new RuntimeFixture({
    application: { name, metadataType: 'remote' }, registry,
    configCenter: { registry: 'fixture', configFile },
    protocol: { tri: { host: '127.0.0.1', port: 0 } }
  })
  const consumer = new RuntimeFixture({ application: { name: name + '-observer' }, registry })
  for (const [group, delayMs, register] of [
    ['live', 0, true], ['held', -1, true], ['private', -1, false], ['later', 850, true]
  ]) provider.exportRoute(service, { unary: () => ({ text: group }) }, { group, delayMs, register })
  const states = () => Object.fromEntries(provider.status().services.map(s => [s.group, s]))
  try {
    await java('put-zookeeper-config', zookeeperAddress, name, configFile,
      'dubbo.application.manual-register=true').finished()
    await Promise.all([consumer.start(), provider.start()])
    const view = consumer.subscribe(service, { group: '*', providedBy: name })
    await view.ready(4000)
    assert.ok(states().held.listening && states().held.exported)
    assert.equal(states().held.registration, 'manual')
    assert.equal(states().private.registration, 'private')
    assert.equal(provider.status().exportsReady, false)
    const direct = consumer.idl(service, { group: 'held', url: 'http://127.0.0.1:' + provider.address().port })
    assert.equal((await direct.unary({})).text, 'held')
    const groups = () => view.current().map(endpoint => endpoint.service.group).sort(compareJavaStrings)
    await eventually(() => groups().includes('later'))
    assert.deepEqual(groups(), ['later', 'live'])
    await Promise.all([provider.register(), provider.register()])
    await provider.register()
    await eventually(() => groups().includes('held'))
    assert.deepEqual(groups(), ['held', 'later', 'live'])
    assert.deepEqual(states().held.registeredRegistryIds, ['fixture'])
    assert.equal(provider.status().exportsReady, true)
    assert.equal((await consumer.idl(service, { group: 'held', providedBy: name }).unary({})).text, 'held')
    await provider.close()
    await assert.rejects(provider.register(), { code: Code.FailedPrecondition })
    await eventually(() => groups().length === 0)
  } finally {
    await Promise.all([consumer.close(), provider.close()])
  }
})

test('Java failover defaults only replay eligible unary requests and honor smaller explicit budgets', async () => {
  let received = 0
  const peers = Array.from({ length: 3 }, () => {
    const server = createHttp2Server()
    server.on('session', session => session.on('error', () => undefined))
    server.on('stream', stream => {
      received++
      stream.on('error', () => undefined)
      stream.session.destroy(new Error('test post-dispatch failure'))
    })
    return server
  })
  try {
    await Promise.all(peers.map(server => once(server.listen(0, '127.0.0.1'), 'listening')))
    const url = peers.map(server => 'http://127.0.0.1:' + server.address().port)
    for (const [javaFailoverRetries, idempotent, retries, expected] of [
      [false, true, undefined, 1], [true, false, undefined, 1], [true, true, undefined, 3],
      [true, true, 0, 1], [true, true, 1, 2], [undefined, true, undefined, 3]
    ]) {
      received = 0
      const calls = []
      const app = new RuntimeFixture({
        application: { name: 'retry-defaults' },
        compatibility: { javaDefaults: javaFailoverRetries === undefined, javaFailoverRetries },
        onEvent(event) { if (event.type === 'rpc' && event.phase === 'complete') calls.push(event.attempts) }
      })
      try {
        await app.start()
        const client = app.idl(service, { url, idempotent, retries })
        await assert.rejects(client.unary({ text: 'request' }))
        assert.deepEqual(calls, [expected])
        assert.equal(received, expected)
      } finally { await app.close() }
    }
  } finally {
    await Promise.all(peers.map(peer => new Promise(resolve => peer.close(resolve))))
  }
})

test('manual registration joins a delayed publication and waits for its own revision', { timeout: 20000 }, async () => {
  const name = 'dj-publish-race-' + suffix
  const registry = { fixture: { address: zookeeperAddress, pollIntervalMs: 75 } }
  const provider = new RuntimeFixture({
    application: { name, manualRegister: true, metadataType: 'remote' },
    registry, protocol: { tri: { host: '127.0.0.1', port: 0 } }
  })
  const reader = new RuntimeFixture({ application: { name: name + '-reader' }, registry })
  for (const [group, delayMs] of [['later', 250], ['held', -1]])
    provider.exportRoute(service, { unary: () => ({ text: group }) }, { group, delayMs })
  let release
  const gate = new Promise(resolve => { release = resolve })
  const revisions = []
  try {
    await Promise.all([provider.start(), reader.start()])
    const view = reader.subscribe(service, { group: '*', providedBy: name })
    const adapter = provider.registries.get('fixture')
    const original = adapter.putMetadata.bind(adapter)
    adapter.putMetadata = async (...args) => {
      revisions.push(args[1])
      if (revisions.length === 1) await gate
      await original(...args)
    }
    await eventually(() => revisions.length === 1)
    let finished = false
    const registration = Promise.all([provider.register(), provider.register()]).then(() => { finished = true })
    void registration.catch(() => undefined)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(finished, false, 'the current writer has not even published the earlier revision')
    assert.equal(provider.status().exportsReady, false)
    release()
    await registration
    assert.equal(provider.status().exportsReady, true)
    assert.equal(new Set(revisions).size, 2)
    await eventually(() => view.current().length === 2)
    assert.deepEqual(view.current().map(e => e.service.group).sort(compareJavaStrings), ['held', 'later'])
    assert.ok(view.current().every(e => e.instance.metadata[metadataRevisionKey] === revisions.at(-1)))
  } finally {
    release()
    await Promise.all([provider.close(), reader.close()])
  }
})

test('provider timeout covers endpoint admission before the second call can dispatch', { timeout: 15000 }, async () => {
  const name = 'dj-endpoint-timeout-' + suffix
  const registry = { fixture: { address: zookeeperAddress, pollIntervalMs: 75 } }
  const provider = new RuntimeFixture({
    application: { name }, registry, protocol: { tri: { host: '127.0.0.1', port: 0 } }
  })
  const consumer = new RuntimeFixture({ application: { name: name + '-consumer' }, registry })
  const seen = []
  let release
  const gate = new Promise(resolve => { release = resolve })
  provider.exportRoute(service, {
    async unary(input) {
      seen.push(input.text)
      if (input.text === 'hold') await gate
      return input
    }
  }, { group: name, methods: { unary: { timeoutMs: 175 } } })
  const client = consumer.idl(service, {
    group: name, providedBy: name, actives: 1, activesScope: 'endpoint', maxPendingCalls: 1
  })
  try {
    await provider.start()
    await consumer.start()
    const first = client.unary({ text: 'hold' }, { timeoutMs: 5000 })
    void first.catch(() => undefined)
    await eventually(() => seen.length === 1)
    const second = client.unary({ text: 'queued' }).then(() => 'dispatched', error => error.code)
    assert.equal(await Promise.race([second, delay(1250, 'still waiting', { ref: false })]), Code.DeadlineExceeded)
    release()
    await first
    assert.equal((await client.unary({ text: 'after' })).text, 'after')
    assert.deepEqual(seen, ['hold', 'after'])
  } finally {
    release()
    await Promise.all([consumer.close(), provider.close()])
  }
})

function configuratorDocuments(application, identity, address) {
  const key = identity.group + '/' + identity.name + ':' + identity.version
  const app = {
    configVersion: 'v3.0', scope: 'application', key: application, enabled: true,
    configs: [
      { side: 'consumer', services: [key], parameters: { timeout: 2600, retries: 1 } },
      { side: 'consumer', services: [key + '-other'], parameters: { timeout: 45 } },
      { side: 'provider', parameters: { timeout: 25 } }
    ]
  }
  const scoped = {
    configVersion: 'v3.0', scope: 'service', key, enabled: true,
    configs: [
      { side: 'consumer', applications: [application], parameters: { 'Unary.timeout': 1250, priority: 2 } },
      { side: 'consumer', applications: [application], parameters: { 'Unary.timeout': 900, priority: 1 } },
      { side: 'consumer', applications: ['someone-else'], parameters: { retries: 9 } },
      { side: 'consumer', providerAddresses: [address], parameters: { weight: 0, disabled: true } }
    ]
  }
  return { app, scoped }
}

test('configurator vectors use Java service keys, method scope, side, priority and provider addresses', { timeout: 32000 }, async () => {
  const application = 'dj-rules'
  const identity = { name: service.typeName, version: serviceVersion, group: 'blue' }
  const { app, scoped } = configuratorDocuments(application, identity, '127.0.0.1:50101')
  for (const [port, expected] of [[50101, '1250,2600,1,0,true'], [50102, '1250,2600,1,100,false']]) {
    const target = 'tri://127.0.0.1:' + port + '/' + identity.name +
      '?group=blue&version=' + serviceVersion + '&application=' + application +
      '&side=consumer&weight=100&disabled=false&methods=Unary,Other'
    const sample = java('configurator-vectors', target, JSON.stringify(app), JSON.stringify(scoped))
    await sample.finished()
    assert.equal(await sample.waitFor('CONFIG_KEY'), identity.name + ':' + serviceVersion + ':blue')
    assert.equal(await sample.waitFor('CONFIG_VALUES'), expected)
  }
})

test('configurators update discovery and call budgets without changing an accepted stream', { timeout: 50000 }, async () => {
  const application = 'dj-rules-' + suffix
  const identity = { name: service.typeName, version: serviceVersion, group: application }
  const configGroup = application + '-rules'
  const registry = { main: { address: zookeeperAddress, pollIntervalMs: 100 } }
  const events = []
  const errors = []
  let release
  const gate = new Promise(resolve => { release = resolve })
  const providers = ['blue', 'green'].map(color => {
    const app = new RuntimeFixture({
      application: { name: application + '-' + color, metadataType: 'remote' },
      registry, protocol: { tri: { host: '127.0.0.1', port: 0 } }
    })
    app.exportRoute(service, {
      unary(input, context) { return { text: color, count: BigInt(Math.floor(context.timeoutMs())) } },
      async *serverStream() {
        yield { text: color }
        await gate
        yield { text: 'end-' + color }
      }
    }, { group: application, version: serviceVersion, weight: 100, warmupMs: 0 })
    return app
  })
  const consumer = new RuntimeFixture({
    application: { name: application }, registry,
    configCenter: { registry: 'main', group: configGroup, configurators: true, routes: true },
    onEvent(event) { if (event.type === 'configurator') events.push(event) },
    onError(error) { errors.push(error.message) }
  })
  const reference = {
    group: application, version: serviceVersion, timeoutMs: 4100, check: true,
    providedBy: providers.map((_, i) => application + (i ? '-green' : '-blue'))
  }
  const proxy = consumer.idl(service, reference)
  const appKey = application + '.configurators'
  const serviceKey = [service.typeName, serviceVersion, application].join(':') + '.configurators'
  const put = (key, rule) =>
    java('put-zookeeper-config', zookeeperAddress, configGroup, key, JSON.stringify(rule)).finished()
  const remove = key => java('delete-zookeeper-config', zookeeperAddress, configGroup, key).finished()
  try {
    await Promise.all(providers.map(app => app.start()))
    const [blue, green] = providers.map(app => 'http://127.0.0.1:' + app.address().port)
    const { app, scoped } = configuratorDocuments(application, identity, new URL(blue).host)
    await put(appKey, app)
    await consumer.start()
    const view = consumer.subscribe(service, reference)
    await eventually(() => view.current().length === 2)
    assert.equal(consumer.status().configuratorRules, 2)
    const check = async (min, max, options) => {
      const result = await proxy.unary({}, options)
      assert.ok(Number(result.count) > min && Number(result.count) <= max, 'unexpected budget ' + result.count)
      return result.text
    }
    assert.equal(await check(1800, 2600, { endpoint: blue }), 'blue')
    const stream = proxy.serverStream({}, { endpoint: blue, timeoutMs: 30000 })[Symbol.asyncIterator]()
    assert.equal((await stream.next()).value.text, 'blue')
    await put(serviceKey, scoped)
    await eventually(() => view.current().length === 1 && view.current()[0].url === green)
    assert.equal(view.current()[0].service.params['Unary.timeout'], '1250')
    assert.equal(view.current()[0].service.params.retries, '1')
    assert.equal(await check(650, 1250), 'green')
    assert.equal(await check(0, 500, { timeoutMs: 500 }), 'green')
    await assert.rejects(proxy.unary({}, { endpoint: blue }), { code: Code.Unavailable })
    assert.ok(events.some(event => event.disabled === 1 && event.sources.join() === [appKey, serviceKey].join()))
    const password = randomBytes(24).toString('hex')
    await put(serviceKey, { ...scoped, configVersion: 'invalid', password })
    await eventually(() => errors.some(message => message.includes('invalid Dubbo configurator')))
    assert.equal(errors.some(message => message.includes(password)), false)
    assert.equal(await check(650, 1250), 'green')
    assert.equal(view.current().length, 1)
    release()
    assert.equal((await stream.next()).value.text, 'end-blue')
    assert.equal((await stream.next()).done, true)
    scoped.configs.at(-1).parameters = { weight: 0 }
    await put(serviceKey, scoped)
    await eventually(() => view.current().length === 2)
    assert.equal(view.current().find(e => e.url === blue).service.params.weight, '0')
    for (let i = 0; i < 8; i++) assert.equal(await check(650, 1250), 'green')
    await put(serviceKey, { ...scoped, enabled: false })
    await eventually(() => view.current().every(e => e.service.params.weight === '100'))
    assert.equal(await check(1800, 2600, { endpoint: blue }), 'blue')
    await put(serviceKey, scoped)
    await eventually(() => view.current().some(e => e.service.params.weight === '0'))
    await remove(serviceKey)
    await eventually(() => view.current().every(e => e.service.params.weight === '100'))
    assert.equal(await check(1800, 2600, { endpoint: blue }), 'blue')
    await remove(appKey)
    await eventually(() => view.current().every(e => e.service.params.timeout === undefined))
    await check(3250, 4100)
    view.close()
    assert.equal(consumer.status().configuratorRules, 2)
    consumer.release(proxy)
    assert.equal(consumer.status().configuratorRules, 0)
    assert.equal(consumer.status().routingRules, 0)
    const direct = consumer.idl(service, { ...reference, check: false, url: blue })
    assert.equal((await direct.unary({})).text, 'blue')
    assert.equal(consumer.status().configuratorRules, 0)
  } finally {
    release()
    await Promise.all([consumer.close(), ...providers.map(app => app.close())])
  }
})

test('configurators retain two service policies across config center loss and recover shared watches', {
  timeout: 45000
}, async () => {
  const server = java('zookeeper')
  const name = 'dj-config-reconnect-' + suffix
  const group = name + '-rules'
  const key = name + '.configurators'
  const registry = { main: { address: zookeeperAddress, pollIntervalMs: 100 } }
  const provider = new RuntimeFixture({
    application: { name: name + '-provider' }, registry,
    protocol: { tri: { host: '127.0.0.1', port: 0 } }
  })
  const services = ['east', 'west'].map(region => ({
    interfaceName: name + '.' + region, group: name, version: serviceVersion
  }))
  const errors = []
  let consumer
  try {
    const address = 'zookeeper://' + await server.waitFor('ZOOKEEPER_READY')
    for (const scope of services) provider.exportRoute(service, {
      unary: () => ({ text: scope.interfaceName })
    }, { ...scope, path: scope.interfaceName })
    await provider.start()
    const put = disabled => java('put-zookeeper-config', address, group, key, JSON.stringify({
      configVersion: 'v3.0', key: name, scope: 'application', enabled: true,
      configs: services.map(({ interfaceName }, i) => ({
        side: 'consumer', services: [name + '/' + interfaceName + ':' + serviceVersion],
        parameters: { disabled: i === disabled }
      }))
    })).finished()
    await put(1)
    consumer = new RuntimeFixture({
      application: { name },
      registry: { ...registry, rules: {
        address, timeoutMs: 500, sessionTimeoutMs: 4000, pollIntervalMs: 150, subscribe: false
      } },
      configCenter: { registry: 'rules', group, configurators: true },
      onError: error => errors.push(error)
    })
    await consumer.start()
    const scopes = services.map(scope => ({
      ...scope, registryIds: ['main'], providedBy: name + '-provider'
    }))
    const clients = scopes.map(scope => consumer.idl(service, scope))
    const views = scopes.map(scope => consumer.subscribe(service, scope))
    const verify = async disabled => {
      await eventually(() => views.every((view, i) => view.current().length === Number(i !== disabled)))
      assert.equal(consumer.status().configuratorRules, 3)
      for (const [i, client] of clients.entries()) {
        if (i === disabled) {
          await assert.rejects(client.unary({}, { waitForReady: false }), { code: Code.Unavailable })
        } else assert.equal((await client.unary({}, { waitForReady: true })).text, services[i].interfaceName)
      }
    }
    await verify(1)
    await server.send('stop', 'ZOOKEEPER_STOPPED')
    await eventually(() => errors.length > 0)
    await delay(4200)
    await verify(1)
    await server.send('restart', 'ZOOKEEPER_RESTARTED')
    await put(0)
    await verify(0)
    await java('delete-zookeeper-config', address, group, key).finished()
    await verify(-1)
    for (const view of views) view.close()
    for (const client of clients) consumer.release(client)
    assert.equal(consumer.status().configuratorRules, 0)
    assert.equal(consumer.status().subscriptions, 0)
  } finally {
    await Promise.all([provider.close(), consumer?.close()])
    await server.stop()
  }
})

test('Java affinity vectors pin the inclusive ratio and zero-match behavior', {
  timeout: 18000,
  skip: version === '3.3.0' && 'Dubbo Java 3.3.0 does not ship AffinityServiceStateRouter'
}, async () => {
  const sample = java('affinity-vectors')
  await sample.finished()
  assert.equal(await sample.waitFor('AFFINITY_SIZES'), '2,2,4,0,4,4')
})

test('service affinity respects disabled addresses and forced tags during live rule replacement', { timeout: 40000 }, async () => {
  const group = 'dj-affinity-' + suffix
  const registry = { main: { address: zookeeperAddress, pollIntervalMs: 75 } }
  const names = ['east', 'west', 'private'].map(part => group + '-' + part)
  const providers = names.map((name, i) => {
    const app = new RuntimeFixture({
      application: { name }, registry, protocol: { tri: { host: '127.0.0.1', port: 0 } }
    })
    app.exportRoute(service, { unary() { return { text: name } } }, {
      group, tag: i === 2 ? 'other' : 'team', parameters: { region: i === 1 ? 'west' : 'east' }
    })
    return app
  })
  const events = []
  const consumer = new RuntimeFixture({
    application: { name: group + '-client' }, registry,
    configCenter: { registry: 'main', group, configurators: true, affinity: true, routes: true },
    onEvent(event) { if (event.type === 'affinity') events.push(event) }
  })
  const reference = {
    group, providedBy: names, tag: 'team', forceTag: true,
    parameters: { region: 'east' }, check: true
  }
  const client = consumer.idl(service, reference)
  const key = group + '/' + service.typeName
  const document = service.typeName + '::' + group
  const put = (name, rule) => java('put-zookeeper-config', zookeeperAddress, group,
    document + '.' + name, JSON.stringify(rule)).finished()
  const affinity = ratio => put('affinity-router', {
    configVersion: 'v3.1', scope: 'service', key, runtime: true, enabled: true,
    affinityAware: { key: 'region', ratio }
  })
  try {
    await Promise.all(providers.map(app => app.start()))
    await affinity(50)
    await consumer.start()
    const view = consumer.subscribe(service, reference)
    await eventually(() => view.current().length === 3 && consumer.status().references[0].eligible === 1)
    const result = await client.unary({})
    assert.equal(result.text, names[0])
    assert.deepEqual([events.at(-1).matched, events.at(-1).candidates, events.at(-1).fallback], [1, 2, false])
    assert.equal((await client.unary({}, { parameters: { region: 'west' } })).text, names[1])
    await put('configurators', {
      configVersion: 'v3.0', scope: 'service', key, configs: [{
        side: 'consumer', providerAddresses: ['127.0.0.1:' + providers[0].address().port],
        parameters: { disabled: true }
      }]
    })
    await eventually(() => view.current().length === 2 && consumer.status().references[0].eligible === 1)
    assert.equal((await client.unary({})).text, names[1])
    assert.equal(events.at(-1).fallback, true)
    assert.equal(events.at(-1).candidates, 1)
    await affinity(0)
    await eventually(() => consumer.status().references[0].state === 'routing')
    await assert.rejects(client.unary({}), { code: Code.Unavailable })
    await java('delete-zookeeper-config', zookeeperAddress, group, document + '.affinity-router').finished()
    await eventually(() => consumer.status().references[0].eligible === 1)
    assert.equal((await client.unary({})).text, names[1])
    await assert.rejects(client.unary({}, { endpoint: 'http://127.0.0.1:' + providers[2].address().port }),
      { code: Code.Unavailable })
    view.close()
    consumer.release(client)
    assert.equal(consumer.status().routingRules, 0)
    assert.equal(consumer.status().configuratorRules, 0)
  } finally {
    await Promise.all([consumer.close(), ...providers.map(app => app.close())])
  }
})

test('Java registry vectors resolve preferred before forced zone, availability and weight', { timeout: 20000 }, async () => {
  const sample = java('registry-vectors')
  await sample.finished()
  assert.equal(await sample.waitFor('REGISTRY_CHOICES'), 'east,west,east,unavailable,west,west')
})

test('zone-aware references choose a registry before balancing and recover on re-publication', { timeout: 35000 }, async () => {
  const group = 'dj-zones-' + suffix
  const names = ['east', 'west', 'shared'].map(part => group + '-' + part)
  const registry = {
    east: { address: zookeeperAddress, rootPath: '/east-' + suffix, zone: 'a', weight: 0, pollIntervalMs: 80 },
    west: { address: zookeeperAddress, rootPath: '/west-' + suffix, zone: 'b', weight: 100, pollIntervalMs: 80 }
  }
  const provider = (where, text) => {
    const app = new RuntimeFixture({
      application: { name: names[where] }, registry, protocol: { tri: { host: '127.0.0.1', port: 0 } }
    })
    return app.exportRoute(service, { unary: () => ({ text }) }, {
      group, version: serviceVersion, token: true,
      registryIds: where === 2 ? ['east', 'west'] : [where === 0 ? 'east' : 'west']
    })
  }
  let east = provider(0, 'east')
  const west = provider(1, 'west')
  const shared = provider(2, 'shared')
  const events = []
  const app = new RuntimeFixture({
    application: { name: group + '-consumer' }, registry,
    onEvent(event) { if (event.type === 'registrySelection') events.push(event) }
  })
  const priority = new RuntimeFixture({
    application: { name: group + '-priority' },
    registry: { ...registry, east: { ...registry.east, preferred: true } }
  })
  const identity = { group, version: serviceVersion }
  const reference = { ...identity, providedBy: names.slice(0, 2), registryStrategy: 'zone-aware' }
  const client = app.idl(service, { ...reference, check: true, registryZone: 'a', registryZoneForce: true })
  const preferred = priority.idl(service, { ...reference, registryZone: 'b', registryZoneForce: true })
  const options = { ...reference, registryZone: 'missing', registryZoneForce: false }
  const weighted = app.idl(service, options)
  const response = async (proxy, opts) => (await proxy.unary({}, opts)).text
  try {
    await Promise.all([east.start(), west.start(), shared.start()])
    await Promise.all([app.start(), priority.start()])
    const view = app.subscribe(service, reference)
    const both = app.subscribe(service, { ...reference, providedBy: names })
    const merged = app.subscribe(service, { ...identity, providedBy: names })
    await eventually(() => view.current().length === 2 && both.current().length === 4 &&
      merged.current().length === 3 && app.status().references[0].eligible === 1)
    const overlap = both.current().filter(e => e.instance.application === names[2])
    assert.equal(overlap[0].url, overlap[1].url)
    assert.deepEqual(overlap.map(e => e.registryId).sort(compareJavaStrings), ['east', 'west'])
    assert.ok(merged.current().every(e => e.registryId === undefined))
    assert.equal(await response(client), 'east')
    assert.equal(events.at(-1).reason, 'zone')
    assert.equal(await response(client, { registryZone: 'b' }), 'west')
    assert.equal(await response(weighted), 'west')
    assert.equal(events.at(-1).reason, 'weight')
    const onlyShared = app.idl(service, { ...reference, providedBy: names[2] })
    for (const [registryZone, id] of [['a', 'east'], ['b', 'west']]) {
      assert.equal(await response(onlyShared, { registryZone, registryZoneForce: true }), 'shared')
      assert.equal(events.at(-1).id, id)
    }
    await assert.rejects(client.unary({}, { registryZone: 'absent' }), { code: Code.Unavailable })
    await assert.rejects(client.unary({}, {
      endpoint: 'http://127.0.0.1:' + west.address().port
    }), { code: Code.Unavailable })
    await eventually(async () => await response(preferred) === 'east')
    await east.close()
    await eventually(() => view.current().length === 1 && app.status().references[0].state === 'routing')
    await assert.rejects(client.unary({}), { code: Code.Unavailable })
    assert.equal(await response(client, { registryZoneForce: false }), 'west')
    await eventually(async () => await response(preferred) === 'west')
    const pending = client.unary({}, { waitForReady: true, timeoutMs: 6000 })
    void pending.catch(() => undefined)
    east = provider(0, 'restored')
    await east.start()
    assert.equal((await pending).text, 'restored')
    await eventually(() => app.status().ready)
    await eventually(async () => await response(preferred) === 'restored')
    assert.ok(events.every(event => !JSON.stringify(event).includes('token')))
    for (const sub of [view, both, merged]) sub.close()
    for (const proxy of [client, weighted, onlyShared]) app.release(proxy)
    assert.equal(app.status().subscriptions, 0)
  } finally {
    await Promise.all([app.close(), priority.close(), east.close(), west.close(), shared.close()])
  }
})

test('Nacos empty protection requires confirmation and cannot reinstate withdrawn providers', { timeout: 20000 }, async () => {
  const { name, document } = metadataFixture()
  const application = 'empty-list'
  const row = { ip: '127.0.0.1', port: 50539,
    metadata: { [metadataRevisionKey]: 'r1', [metadataStorageKey]: 'remote' } }
  const waiting = []
  const fixture = createHttpServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    if (path.endsWith('/list')) waiting.push(res)
    else res.end(JSON.stringify({ code: 0, data: path.endsWith('/readiness') ? 'UP' : document(application, 'r1') }))
  })
  fixture.listen(0, '127.0.0.1')
  await once(fixture, 'listening')
  const address = 'nacos://127.0.0.1:' + fixture.address().port + '?nacosApiVersion=v3'
  const registry = { main: { address, emptyProtectionMs: 800, pollIntervalMs: 40, timeoutMs: 3000 } }
  const app = new RuntimeFixture({ application: { name: 'empty-consumer' }, registry, discovery: { maxStaleMs: 4000 } })
  const status = () => app.status().registries.main.instances
  const reply = async (data, code = 0) => {
    await eventually(() => waiting.length)
    const res = waiting.shift()
    if (code === 503) res.writeHead(503).end()
    else res.end(JSON.stringify({ code, data }))
  }
  try {
    await app.start()
    const view = app.subscribe({ name }, { application, registryStrategy: 'zone-aware' })
    const online = async () => {
      await reply([row])
      await eventually(() => view.current().length === 1 && view.current()[0].registryStale === false)
    }
    const protect = async () => {
      await reply([])
      await eventually(() => status().stale === 1)
      assert.equal(view.current()[0]?.registryStale, true)
    }
    await reply([])
    await eventually(() => status().current === 1)
    assert.equal(view.current().length, 0)
    await online()
    await protect()
    const late = app.subscribe({ name }, { application, registryStrategy: 'zone-aware' })
    assert.equal((await late.ready())[0].registryStale, true)
    await online()
    assert.equal(late.current()[0].registryStale, false)
    late.close()
    await protect()
    await reply([])
    await eventually(() => !view.current().length && status().current === 1)
    await online()
    await protect()
    await reply(null, 503)
    await eventually(() => status().expired === 1)
    assert.equal(view.current().length, 0)
    for (const [data, code] of [
      [[{ ...row, enabled: false }]], [[{ ...row, healthy: false }]], [[{ ip: 'invalid' }]], [null, 21002]
    ]) {
      await online()
      await reply(data, code)
      await eventually(() => !view.current().length && status().current === 1, 550)
      await reply([])
      await eventually(() => waiting.length)
      assert.equal(view.current().length, 0)
    }
    await online()
    await protect()
    view.close()
    assert.equal(status().stale, 0)
    for (const emptyProtectionMs of [-1, 0.5, 2147483648])
      await assert.rejects(createRegistry({ address, emptyProtectionMs }), /emptyProtectionMs/)
    await assert.rejects(createRegistry({ address: zookeeperAddress, emptyProtectionMs: 100 }), /only to Nacos/)
  } finally {
    await app.close()
    fixture.closeAllConnections()
    await new Promise(resolve => fixture.close(resolve))
  }
})

test('aborting a directory waiter detaches it without canceling shared discovery', async () => {
  const { name, source, watchers, instance, document } = metadataFixture()
  const application = 'abort-address-wait'
  source.metadata.getMetadata = async () => document(application, 'r1')
  const discovery = new Discovery({ metadataTimeoutMs: 1000, retryDelayMs: 100, maxStaleMs: 5000, onError: assert.fail })
  const view = discovery.subscribe([source], { name }, [application])
  try {
    const accepted = view.ready()
    const cancel = new AbortController()
    const pending = view.ready(60000, cancel.signal)
    cancel.abort()
    await assert.rejects(pending, { code: Code.Canceled })
    await assert.rejects(view.ready(60000, cancel.signal), { code: Code.Canceled })
    assert.equal(view.waiting.size, 1)
    assert.equal(view.listeners.size, 1)
    watchers.get(application)([instance(application, 'r1')])
    assert.equal((await accepted)[0].instance.application, application)
    assert.equal(view.waiting.size, 0)
    assert.equal(view.listeners.size, 0)
    await assert.rejects(view.ready(60000, cancel.signal), { code: Code.Canceled })
  } finally {
    view.close()
    discovery.close()
  }
})

test('reference refresh switches identities atomically and ignores callbacks from retired registries', { timeout: 45000 }, async () => {
  const name = 'dj-rebind-' + suffix
  const configFile = name + '.properties'
  const a = name + '-a', b = name + '-b'
  const registry = Object.fromEntries(['left', 'right'].map(id => [id, {
    address: zookeeperAddress, rootPath: '/' + name + '-' + id, pollIntervalMs: 80
  }]))
  let end
  const gate = new Promise(resolve => { end = resolve })
  const calls = []
  const provider = (application, group, version, id) => {
    const app = new RuntimeFixture({
      application: { name: application }, registry, protocol: { tri: { host: '127.0.0.1', port: 0 } }
    })
    return app.exportRoute(service, {
      unary() { calls.push(application); return { text: application } },
      async *serverStream() {
        yield { text: group }
        await gate
        yield { text: 'finished-' + group }
      }
    }, { group, version, registryIds: [id], token: true })
  }
  const first = provider(a, 'blue', '1', 'left')
  const second = provider(b, 'green', '2', 'right')
  const events = [], errors = []
  const consumer = new RuntimeFixture({
    application: { name }, registry,
    configCenter: { registry: 'left', group: name + '-rules', configFile, configurators: true, routes: true },
    onEvent(e) { if (e.type === 'subscription') events.push(e.outcome) },
    onError(e) { errors.push(e.message) }
  })
  const prefix = 'dubbo.reference.' + service.typeName + '.'
  const put = (application, id, group, version) => java(
    'put-zookeeper-config', zookeeperAddress, name, configFile,
    ['provided-by=' + application, 'registry-ids=' + id, 'group=' + group,
      'version=' + version, 'registry-strategy=zone-aware'].map(line => prefix + line).join('\n')
  ).finished()
  const options = { check: true, refreshSubscription: true, timeoutMs: 6000 }
  const proxy = consumer.idl(service, options)
  try {
    await Promise.all([first.start(), second.start(), put(a, 'left', 'blue', '1')])
    await consumer.start()
    const view = consumer.subscribe(service, options)
    const updates = []
    const stop = view.watch(endpoints => updates.push(endpoints.map(e => e.registryId)))
    assert.equal((await view.ready())[0].instance.application, a)
    assert.equal((await proxy.unary({})).text, a)
    const stream = proxy.serverStream({}, { timeoutMs: 35000 })[Symbol.asyncIterator]()
    assert.equal((await stream.next()).value.text, 'blue')
    const oldRegistry = consumer.registries.get('left')
    const retired = consumer.discovery.instances.get(oldRegistry).get(a)
    const oldCallbacks = [...retired.subscribers]
    const previous = retired.value
    const queued = proxy.unary({}, { tag: 'never', forceTag: true, waitForReady: true, timeoutMs: 15000 })
    void queued.catch(() => undefined)
    await delay(60)
    await put(b, 'right', 'green', '2')
    await assert.rejects(queued, { code: Code.Aborted })
    await eventually(() => view.current()[0]?.registryId === 'right' && consumer.status().ready)
    assert.equal(consumer.status().references[0].group, 'green')
    assert.equal(consumer.status().references[0].version, '2')
    assert.equal(consumer.status().registries.left.instances.current, 0)
    assert.equal(consumer.status().configuratorRules, 2)
    const cutoff = updates.length
    for (const old of oldCallbacks) old(previous, false)
    assert.equal(updates.length, cutoff)
    assert.equal((await proxy.unary({})).text, b)
    end()
    assert.equal((await stream.next()).value.text, 'finished-blue')
    assert.equal((await stream.next()).done, true)
    await put(b, 'unknown', 'green', '2')
    await eventually(() => events.filter(x => x === 'retained').length === 2)
    assert.equal((await proxy.unary({})).text, b)
    await put(a, 'unknown', 'blue', '1')
    await eventually(() => events.filter(x => x === 'blocked').length === 2)
    assert.deepEqual(view.current(), [])
    assert.equal(consumer.status().ready, false)
    assert.equal(consumer.status().configuratorRules, 0)
    await assert.rejects(proxy.unary({}, { waitForReady: false }), { code: Code.Unavailable })
    const recovered = view.ready(6000)
    await put(a, 'left', 'blue', '1')
    assert.equal((await recovered)[0].registryId, 'left')
    assert.equal((await proxy.unary({})).text, a)
    assert.deepEqual(calls, [a, b, b, a])
    assert.ok(errors.some(error => error.includes('unknown Dubbo registry')))
    assert.equal(consumer.status().subscriptions, 2)
    stop()
    view.close()
    consumer.release(proxy)
    assert.equal(consumer.status().subscriptions, 0)
    assert.equal(consumer.status().configuratorRules, 0)
    for (const entry of Object.values(consumer.status().registries)) assert.equal(entry.instances.current, 0)
  } finally {
    end()
    await Promise.all([consumer.close(), first.close(), second.close()])
  }
})

test('directory changes honor explicit configuration and roll back partially opened watches', async () => {
  const name = 'dj-partial-' + suffix
  const registry = { left: { address: zookeeperAddress }, right: { address: zookeeperAddress } }
  const consumer = new RuntimeFixture({ application: { name }, registry })
  const prefix = 'dubbo.reference.' + service.typeName + '.'
  const update = (group, ids) => consumer.properties.update('application', [
    prefix + 'registry-ids=' + ids, prefix + 'group=' + group, prefix + 'provided-by=target'
  ].join('\n'))
  try {
    await consumer.start()
    update('blue', 'left')
    const dynamic = consumer.subscribe(service, { refreshSubscription: true })
    const original = consumer.subscribe(service)
    const explicit = consumer.subscribe(service, {
      group: 'blue', registryIds: ['left'], providedBy: 'target', refreshSubscription: true
    })
    const ids = () => Object.fromEntries([...consumer.discovery.instances].map(([registry, watches]) =>
      [registry === consumer.registries.get('left') ? 'left' : 'right', watches.get('target').subscribers.size]))
    assert.deepEqual(ids(), { left: 3 })
    const right = consumer.registries.get('right')
    const watch = right.watchInstances
    right.watchInstances = () => { throw new Error('simulated setup failure') }
    update('blue', 'left,right')
    assert.deepEqual(ids(), { left: 3 })
    right.watchInstances = watch
    update('green', 'right')
    assert.deepEqual(ids(), { left: 2, right: 1 })
    update('blue', 'left')
    assert.deepEqual(ids(), { left: 3 })
    for (const sub of [dynamic, original, explicit]) sub.close()
    update('green', 'right')
    assert.deepEqual(ids(), {})
    assert.equal(consumer.status().subscriptions, 0)
  } finally {
    await consumer.close()
  }
})

test('metadata reporting isolates failed mappings, naming retries and bounded manual recovery', { timeout: 22000 }, async () => {
  const name = 'dj-report-' + suffix
  const address = zookeeperAddress
  const registry = {
    main: { address, rootPath: '/' + name, pollIntervalMs: 80 },
    metadata: { address, register: false, subscribe: false }
  }
  const metadataReport = { registry: 'metadata', retryTimes: 1, retryPeriodMs: 30 }
  const provider = new RuntimeFixture({
    application: { name, metadataType: 'remote', manualRegister: true },
    protocol: { tri: { host: '127.0.0.1', port: 0 } }, registry, metadataReport
  })
  const reader = new RuntimeFixture({ application: { name: name + '-reader' }, registry, metadataReport })
  const identity = { group: name, version: serviceVersion }
  provider.exportRoute(service, { unary: () => ({ text: 'recovered' }) }, { ...identity, delayMs: -1 })
  try {
    await Promise.all([provider.start(), reader.start()])
    const view = reader.subscribe(service, { ...identity, providedBy: name })
    const naming = provider.registries.get('main')
    const metadata = provider.registries.get('metadata')
    const operations = []
    const status = () => provider.status().registries.main
    const put = metadata.putMetadata.bind(metadata)
    const add = metadata.addApplication.bind(metadata)
    const register = naming.register.bind(naming)
    metadata.putMetadata = async (...args) => { operations.push('metadata'); await put(...args) }
    let failures = 2
    metadata.addApplication = async (...args) => {
      operations.push('mapping')
      if (failures-- > 0) throw new Error('mapping failed')
      await add(...args)
    }
    let namingFailure = true
    naming.register = async (...args) => {
      operations.push('registration')
      if (namingFailure) {
        namingFailure = false
        throw new Error('naming failed')
      }
      return register(...args)
    }
    await assert.rejects(provider.register(), /metadata report retries exhausted/)
    assert.deepEqual(operations, ['metadata', 'mapping', 'mapping'])
    assert.equal(status().report.stage, 'mapping')
    assert.equal(status().report.attempt, 2)
    assert.equal(status().report.state, 'failed')
    assert.equal(provider.status().exportsReady, false)
    await assert.rejects(provider.register(), /naming failed/)
    assert.equal(status().report.state, 'succeeded')
    assert.equal(status().publish.state, 'failed')
    assert.equal(view.current().length, 0)
    await Promise.all([provider.register(), provider.register()])
    assert.equal((await view.ready()).length, 1)
    assert.equal(operations.filter(stage => stage === 'registration').length, 2)
    assert.equal(status().publish.state, 'succeeded')
    assert.equal(provider.status().exportsReady, true)
    assert.equal((await reader.idl(service, identity).unary({})).text, 'recovered')
  } finally {
    await Promise.all([reader.close(), provider.close()])
  }
})

test('periodic metadata reporting repairs deleted records without replacing the instance', { timeout: 22000 }, async () => {
  const name = 'dj-cycle-' + suffix
  const registry = { main: { address: zookeeperAddress, rootPath: '/' + name, pollIntervalMs: 70 } }
  const provider = new RuntimeFixture({
    application: { name, metadataType: 'remote', manualRegister: true },
    protocol: { tri: { host: '127.0.0.1', port: 0 } }, registry,
    metadataReport: { check: false, retryTimes: 0, cycleReportMs: 250 }, onError() {}
  })
  const reader = new RuntimeFixture({ application: { name: name + '-reader' }, registry })
  const identity = { group: name, version: serviceVersion, interfaceName: name + '.Unique' }
  provider.exportRoute(service, { unary: () => ({ text: 'cycle' }) }, { ...identity, delayMs: -1 })
  try {
    await Promise.all([provider.start(), reader.start()])
    const adapter = provider.registries.get('main')
    const put = adapter.putMetadata.bind(adapter)
    const register = adapter.register.bind(adapter)
    let writes = 0, registrations = 0, updates = 0
    let allow = false
    const status = () => provider.status().registries.main
    adapter.putMetadata = async (...args) => {
      writes++
      if (!allow) throw new Error('simulated report outage')
      await put(...args)
    }
    adapter.register = async (...args) => {
      registrations++
      const registered = await register(...args)
      const update = registered.update.bind(registered)
      registered.update = async (...args) => { updates++; await update(...args) }
      return registered
    }
    await provider.register()
    await eventually(() => status().report?.state === 'failed')
    assert.equal(status().report.stage, 'metadata')
    assert.equal(status().report.attempt, 1)
    assert.equal(registrations, 0)
    assert.equal(provider.status().exportsReady, false)
    allow = true
    const view = reader.subscribe(service, identity)
    const [endpoint] = await view.ready()
    const revision = endpoint.instance.metadata[metadataRevisionKey]
    const remove = path => new Promise((resolve, reject) => adapter.client.remove(
      path, -1, error => error ? reject(error) : resolve()
    ))
    allow = false
    await eventually(() => status().report?.state === 'failed')
    await remove(adapter.mappingPath(identity.interfaceName))
    await remove(adapter.metadataPath(name, revision))
    await eventually(() => !view.current().length)
    assert.equal(await adapter.getMetadata(name, revision), undefined)
    allow = true
    await eventually(async () => !!await adapter.getMetadata(name, revision))
    assert.equal((await view.ready())[0].instance.metadata[metadataRevisionKey], revision)
    assert.equal((await reader.idl(service, identity).unary({})).text, 'cycle')
    assert.equal(registrations, 1)
    assert.equal(updates, 0)
    assert.ok(writes >= 4)
    await provider.close()
    const stopped = writes
    await delay(360)
    assert.equal(writes, stopped)
  } finally {
    await Promise.all([provider.close(), reader.close()])
  }
})

test('closing during a metadata report retry cancels publication and releases the joiner', { timeout: 16000 }, async () => {
  const name = 'dj-abort-report-' + suffix
  const provider = new RuntimeFixture({
    application: { name, metadataType: 'remote', manualRegister: true },
    protocol: { tri: { host: '127.0.0.1', port: 0 } },
    registry: { main: { address: zookeeperAddress } },
    metadataReport: { retryTimes: 3, retryPeriodMs: 30000 }
  })
  provider.exportRoute(service, { unary: input => input }, { delayMs: -1 })
  try {
    await provider.start()
    const adapter = provider.registries.get('main')
    let writes = 0, registrations = 0
    adapter.putMetadata = async () => { writes++; throw new Error('offline') }
    adapter.register = async () => { registrations++; throw new Error('unexpected registration') }
    const joined = [provider.register(), provider.register()].map(p => p.then(() => 'ok', e => e.code))
    await eventually(() => writes === 1)
    await provider.close()
    assert.deepEqual(await Promise.all(joined), [Code.Canceled, Code.Canceled])
    assert.equal(registrations, 0)
    assert.equal(writes, 1)
    for (const metadataReport of [{ check: 'no' }, { retryTimes: -1 }, { retryPeriodMs: 0 }, { cycleReportMs: 1.2 }])
      assert.throws(() => new RuntimeFixture({ application: { name }, metadataReport }), { code: Code.InvalidArgument })
  } finally {
    await provider.close()
  }
})

async function isolatedConsumer(scenario, options) {
  const child = fork(new URL('./isolated-consumer.mjs', import.meta.url), {
    execArgv: [], serialization: 'advanced', timeout: 12000
  })
  const exit = once(child, 'exit')
  child.send({ scenario, buildDirectory, options })
  const [status, signal] = await exit
  assert.equal(status, 0, scenario + ' consumer exited with ' + (signal ?? status))
}

test('encrypted discovery cache warms mappings without authorizing stale providers after restart', { timeout: 30000 }, async () => {
  const name = 'dj-cache-' + suffix
  const identity = { interfaceName: name + '.Service', group: name, version: serviceVersion }
  const directory = await mkdtemp(join(buildDirectory, 'discovery-cache-'))
  const cache = { directory, key: randomBytes(32), maxAgeMs: 120000 }
  const token = 'sensitive-' + randomBytes(15).toString('hex')
  const registry = { main: { address: zookeeperAddress, rootPath: '/' + name, pollIntervalMs: 70 } }
  const provider = new RuntimeFixture({
    application: { name, metadataType: 'remote' }, registry,
    protocol: { tri: { host: '127.0.0.1', port: 0 } }
  })
  provider.exportRoute(service, { unary: () => ({ text: 'cached' }) }, { ...identity, token })
  const errors = []
  const apps = []
  const reader = async (overrides = {}, options = cache, consumer = name + '-consumer') => {
    const app = new RuntimeFixture({
      application: { name: consumer },
      registry: { main: { ...registry.main, ...overrides } },
      discovery: { cache: options }, onError(error) { errors.push(error.message) }
    })
    apps.push(app)
    await app.start()
    const adapter = app.registries.get('main')
    let reads = 0
    const original = adapter.getMetadata.bind(adapter)
    adapter.getMetadata = async (...args) => { reads++; return original(...args) }
    return { app, adapter, reads: () => reads }
  }
  try {
    await provider.start()
    const initial = await reader()
    const [first] = await initial.app.subscribe(service, identity).ready()
    assert.equal(first.service.params.token, token)
    assert.equal(initial.reads(), 1)
    await initial.app.close()
    const files = await readdir(directory)
    assert.equal(files.length, 1)
    assert.match(files[0], /^[a-f0-9]{64}\.cache$/)
    const file = join(directory, files[0])
    const data = await readFile(file)
    for (const secret of [name, token, zookeeperAddress, cache.key]) assert.equal(data.includes(secret), false)
    await isolatedConsumer('cache', { registry, application: { name: name + '-consumer' }, identity, cache })
    const warm = await reader()
    let confirm
    warm.adapter.watchApplications = (_key, update) => { confirm = update; return () => {} }
    const view = warm.app.subscribe(service, identity)
    await eventually(() => warm.app.status().registries.main.instances.current === 1)
    assert.equal(view.current().length, 0, 'a mapping from disk cannot authorize calls')
    confirm([])
    assert.equal(warm.app.status().registries.main.instances.current, 0)
    assert.equal(view.current().length, 0)
    confirm([name])
    const [confirmed] = await view.ready()
    assert.equal(confirmed.service.params.token, token)
    assert.equal(warm.reads(), 0)
    assert.equal((await warm.app.idl(service, identity).unary({})).text, 'cached')
    await warm.app.close()
    for (const args of [
      [{ namespace: 'other' }], [{ password: 'rotated' }], [{ username: 'other' }],
      [{}, cache, name + '-different-consumer'], [{}, { ...cache, key: randomBytes(32) }],
      [{}, { ...cache, maxAgeMs: 1 }]
    ]) {
      await delay(5)
      const cold = await reader(...args)
      await cold.app.subscribe(service, identity).ready()
      assert.equal(cold.reads(), 1)
      await cold.app.close()
    }
    data[data.length - 1] ^= 1
    await writeFile(file, data)
    const broken = await reader()
    await broken.app.subscribe(service, identity).ready()
    assert.equal(broken.reads(), 1)
    assert.ok(errors.some(message => message.includes('unreadable Dubbo discovery cache')))
    assert.ok(errors.every(message => !message.includes(token)))
    await broken.app.close()
    await provider.close()
    const offline = await reader()
    const empty = offline.app.subscribe(service, identity)
    await eventually(() => offline.app.status().registries.main.instances.current === 1)
    assert.equal(empty.current().length, 0)
    assert.equal(offline.reads(), 0)
    assert.throws(() => new RuntimeFixture({
      application: { name }, discovery: { cache: { ...cache, key: randomBytes(31) } }
    }), { code: Code.InvalidArgument })
  } finally {
    await Promise.all([provider, ...apps].map(app => app.close()))
    await rm(directory, { recursive: true, force: true })
  }
})

for (const secure of [false, true]) {
  test('managed Triple wire limits and HTTP settings over ' + (secure ? 'TLS' : 'plaintext'), { timeout: 30000 }, async () => {
    const directory = await mkdtemp(join(buildDirectory, 'wire-limits-'))
    const hostname = 'limits.dubbo-test.local'
    const { key, ca, issueCertificate } = secure ? await createTlsFixture(directory, hostname) : {}
    const tls = secure ? { key, cert: await issueCertificate('server', 'DNS:' + hostname, 1) } : undefined
    const connection = secure ? { ca, servername: hostname } : {}
    const triple = {
      maxBodySize: 64, maxResponseBodySize: 64, maxMessageSize: 62,
      maxDecompressedMessageSize: 48, maxHeaderSize: 1024, maxHeaderListSize: 1024,
      maxConcurrentStreams: 4, headerTableSize: 1024, initialWindowSize: 65536,
      connectionInitialWindowSize: 200000, maxFrameSize: 32768
    }
    const provider = new RuntimeFixture({
      application: { name: 'wire-limits' },
      protocol: { tri: { host: '127.0.0.1', port: 0, accepts: 6, triple, tls } }
    })
    const calls = []
    provider.exportRoute(service, {
      unary(input) {
        calls.push(input.text)
        return { text: input.text === 'huge' ? 'y'.repeat(61) : 'ok' }
      },
      async *serverStream(input) {
        yield { text: 'a'.repeat(25) }
        yield { text: 'b'.repeat(Number(input.count)) }
      }
    })
    let session
    try {
      await provider.start()
      const { port, httpJsonPort } = provider.address()
      const url = (secure ? 'https' : 'http') + '://127.0.0.1:' + port
      session = connectH2(url, connection)
      const [settings] = await once(session, 'remoteSettings')
      for (const k of ['maxConcurrentStreams', 'headerTableSize', 'initialWindowSize', 'maxFrameSize', 'maxHeaderListSize'])
        assert.equal(settings[k], triple[k], k)
      await eventually(() => session.state.remoteWindowSize === 200000)
      for (const { server } of provider.listeners) assert.equal(server.maxConnections, 6)
      const post = (data, extra = {}, split = false) => new Promise((resolve, reject) => {
        const req = (secure ? requestHttps : request)({
          host: '127.0.0.1', port: httpJsonPort, ...connection, method: 'POST',
          path: '/' + service.typeName + '/Unary', agent: false,
          headers: { 'content-type': 'application/json', ...extra }
        }, res => {
          const chunks = []
          res.on('data', c => chunks.push(c))
          res.on('error', reject)
          res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }))
        })
        req.on('error', reject)
        if (split) {
          req.write(data.subarray(0, 20))
          setImmediate(() => req.end(data.subarray(20)))
        } else req.end(data)
      })
      const json = size => Buffer.from(JSON.stringify({ text: 'x'.repeat(size - 11) }))
      for (const size of [61, 62, 63]) {
        const res = await post(json(size), {}, true)
        assert.equal(res.status, size <= 62 ? 200 : 429, res.body.toString())
      }
      for (const size of [47, 48, 49]) {
        const res = await post(gzipSync(json(size)), { 'content-encoding': 'gzip' })
        assert.equal(res.status, size <= 48 ? 200 : 429, res.body.toString())
      }
      assert.equal((await post(json(13), { 'x-overflow': 'a'.repeat(1800) })).status, 431)
      assert.equal(calls.length, 4)
      const frame = (text, count = 0n, compress = false) => {
        const bytes = Buffer.from(new service.methods.unary.I({ text, count }).toBinary())
        const data = compress ? gzipSync(bytes) : bytes
        const prefix = Buffer.alloc(5)
        prefix[0] = compress ? 1 : 0
        prefix.writeUInt32BE(data.length, 1)
        return Buffer.concat([prefix, data])
      }
      const send = async (data, method = 'Unary', headers = {}) => {
        const stream = session.request({
          ':method': 'POST', ':path': '/' + service.typeName + '/' + method,
          'content-type': 'application/grpc+proto', te: 'trailers', ...headers
        })
        let status, httpStatus
        stream.on('response', h => { httpStatus = h[':status']; status = h['grpc-status'] })
        stream.on('trailers', h => { status = h['grpc-status'] })
        stream.write(data.subarray(0, 3))
        await new Promise(resolve => setImmediate(resolve))
        stream.end(data.subarray(3))
        const chunks = []
        for await (const c of stream) chunks.push(c)
        return { status: Number(status), httpStatus, data: Buffer.concat(chunks) }
      }
      // nghttp2 may reject the header block before the Node request handler runs.
      await send(frame('denied'), 'Unary', { 'x-large': 'x'.repeat(1024) }).then(
        res => assert.equal(res.httpStatus, 431),
        error => {
          assert.equal(error.code, 'ERR_HTTP2_STREAM_ERROR')
          assert.match(error.message, /NGHTTP2_ENHANCE_YOUR_CALM/)
        }
      )
      assert.equal(calls.length, 4)
      for (const size of [63, 64, 65]) {
        const data = frame('y'.repeat(size - 7))
        assert.equal(data.length, size)
        assert.equal((await send(data)).status, size <= 64 ? 0 : Code.ResourceExhausted)
        const web = await post(data, { 'content-type': 'application/grpc-web+proto' }, true)
        assert.match(web.body.toString(), size <= 64 ? /grpc-status: ?0/i : /grpc-status: ?8/i)
      }
      for (const size of [47, 48, 49]) {
        const res = await send(frame('z'.repeat(size - 2), 0n, true), 'Unary', { 'grpc-encoding': 'gzip' })
        assert.equal(res.status, size <= 48 ? 0 : Code.ResourceExhausted)
      }
      assert.equal(calls.length, 10)
      for (const count of [24n, 25n, 26n]) {
        const res = await send(frame('', count), 'ServerStream')
        assert.equal(res.status, count <= 25n ? 0 : Code.ResourceExhausted)
        assert.equal(res.data.length, count <= 25n ? 39 + Number(count) : 32)
      }
      assert.equal((await send(frame('huge'))).status, Code.ResourceExhausted)
      assert.equal((await send(frame('after'))).status, 0)
      const peers = []
      try {
        for (let i = 1; i < 6; i++) {
          const peer = connectH2(url, connection)
          peers.push(peer)
          await once(peer, 'remoteSettings')
        }
        const extra = connect({ host: '127.0.0.1', port })
        extra.on('error', () => {})
        await new Promise(resolve => extra.once('close', resolve))
        assert.equal((await send(frame('retained'))).status, 0)
      } finally {
        for (const peer of peers) peer.destroy()
      }
    } finally {
      session?.destroy()
      await provider.close()
      await rm(directory, { recursive: true, force: true })
    }
  })
}

test('managed Triple rejects invalid transport limits before listening', async () => {
  for (const triple of [{ maxBodySize: -1 }, { maxFrameSize: 16383 }, { maxFrameSize: 16777216 },
    { maxMessageSize: 0 }, { connectionInitialWindowSize: 65534 }, { maxConcurrentStreams: 2.5 }]) {
    const app = new RuntimeFixture({
      application: { name: 'invalid-protocol' }, protocol: { tri: { host: '127.0.0.1', port: 0, triple } }
    })
    try {
      app.exportRoute(service, { unary: input => input })
      await assert.rejects(app.start(), { code: Code.InvalidArgument })
      assert.equal(app.address(), undefined)
    } finally {
      await app.close()
    }
  }
})

test('managed Triple expands a shared pool before queueing and isolates a released reference', { timeout: 20000 }, async () => {
  const finish = new Map()
  const calls = []
  const provider = new RuntimeFixture({
    application: { name: 'session-provider' },
    protocol: { tri: { host: '127.0.0.1', port: 0, triple: { maxConcurrentStreams: 1 } } }
  })
  provider.exportRoute(service, {
    unary({ text }) {
      calls.push(text)
      return { text }
    },
    async *serverStream({ text }) {
      const held = new Promise(resolve => finish.set(text, resolve))
      yield { text }
      await held
      yield { text: 'done' }
    }
  })
  const app = new RuntimeFixture({
    application: { name: 'session-consumer' },
    connection: {
      maxConnectionsPerAddress: 2, maxConnections: 3, maxPendingRequests: 1,
      recoveryInitialDelayMs: 10000
    }
  })
  try {
    await provider.start()
    const url = 'http://127.0.0.1:' + provider.address().port
    const client = app.idl(service, { url, check: true })
    const shared = app.idl(service, { url, connections: 0 })
    const isolated = app.idl(service, { url, connections: 2 })
    const status = () => app.connectionStatus().filter(s => s.pooled)
    const hold = async (ref, text) => {
      const it = ref.serverStream({ text }, { timeoutMs: 15000 })[Symbol.asyncIterator]()
      assert.equal((await it.next()).value.text, text)
      return async () => {
        finish.get(text)()
        assert.equal((await it.next()).value.text, 'done')
        assert.equal((await it.next()).done, true)
      }
    }
    await app.start()
    assert.equal(status().length, 1)
    assert.equal((await shared.unary({ text: 'reuse' })).text, 'reuse')
    assert.equal(status().length, 1)
    const first = await hold(client, 'first')
    assert.equal((await shared.unary({ text: 'second' }, { timeoutMs: 1500 })).text, 'second')
    const second = await hold(shared, 'other')
    assert.deepEqual(status().map(s => s.sessionIndex).sort((a, b) => a - b), [0, 1])
    const abort = new AbortController()
    const canceled = assert.rejects(shared.unary({ text: 'cancel' }, { signal: abort.signal }), { code: Code.Canceled })
    await eventually(() => status().some(s => s.activeCalls === 2))
    abort.abort()
    await canceled
    const third = await hold(isolated, 'private')
    assert.equal(status().length, 3)
    assert.equal(status().filter(s => s.isolated).length, 1)
    assert.equal(app.release(isolated), true)
    assert.equal(status().length, 3)
    await third()
    await eventually(() => status().length === 2)
    assert.ok(app.connectionStatus().every(s => !s.retryAt))
    await second()
    assert.equal((await client.unary({ text: 'still-live' })).text, 'still-live')
    assert.equal(app.release(shared), true)
    assert.equal(status().length, 2)
    await first()
    assert.equal(app.release(client), true)
    await eventually(() => !app.connectionStatus().length)
    assert.deepEqual(calls, ['reuse', 'second', 'still-live'])
  } finally {
    for (const done of finish.values()) done()
    await Promise.all([app.close(), provider.close()])
  }
})

test('private Triple sessions obey the global pool cap and wake when another reference drains', { timeout: 15000 }, async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const provider = new RuntimeFixture({
    application: { name: 'pool-cap' }, protocol: { tri: { host: '127.0.0.1', port: 0 } }
  })
  provider.exportRoute(service, {
    unary: input => ({ text: input.text }),
    async *serverStream() {
      yield { text: 'held' }
      await gate
    }
  })
  const app = new RuntimeFixture({
    application: { name: 'pool-cap-consumer' },
    connection: { maxConnections: 1, maxConnectionsPerAddress: 8, recoveryInitialDelayMs: 10000 }
  })
  try {
    await provider.start()
    await app.start()
    const url = 'http://127.0.0.1:' + provider.address().port
    const first = app.idl(service, { url })
    const second = app.idl(service, { url, isolateConnections: true, waitForReady: true })
    const stream = first.serverStream({})[Symbol.asyncIterator]()
    assert.equal((await stream.next()).value.text, 'held')
    await assert.rejects(second.unary({}, { timeoutMs: 90 }), { code: Code.DeadlineExceeded })
    const pending = second.unary({ text: 'next' }, { timeoutMs: 1200 })
    await delay(25)
    assert.equal(app.connectionStatus().length, 1)
    assert.ok(!app.connectionStatus()[0].isolated)
    release()
    assert.ok((await stream.next()).done)
    assert.equal((await pending).text, 'next')
    assert.equal(app.connectionStatus().length, 1)
    assert.ok(app.connectionStatus()[0].isolated)
    assert.equal((await first.unary({ text: 'back' })).text, 'back')
    assert.ok(!app.connectionStatus()[0].isolated)
    assert.throws(() => app.idl(service, { url, connections: -1 }), { code: Code.InvalidArgument })
  } finally {
    release()
    await Promise.all([app.close(), provider.close()])
  }
})

for (const kind of ['ZooKeeper', 'Nacos']) {
  test(kind + ' service lifecycle drains one group, preserves its peer and restores Java discovery', {
    skip: kind === 'Nacos' && !nacosAddress && 'set DUBBO_NACOS_ADDRESS',
    timeout: 45000
  }, async () => {
    const name = 'dj-single-' + kind.toLowerCase() + '-' + suffix
    const address = kind === 'Nacos' ? nacosAddress : zookeeperAddress
    const metadataType = kind === 'Nacos' ? 'remote' : 'local'
    const options = discoveryRegistryOptions(address)
    const identity = { group: name, version: serviceVersion }
    const other = { ...identity, group: name + '-other' }
    const provider = new RuntimeFixture({
      application: { name, metadataType, manualRegister: true },
      ...options, protocol: { tri: { host, port: 0 } }
    })
    const reader = new RuntimeFixture({ application: { name: name + '-reader' }, ...options })
    let release
    const gate = new Promise(resolve => { release = resolve })
    let peer
    provider.exportRoute(service, {
      unary: input => ({ ...input, text: 'js:' + input.text }),
      async *serverStream() {
        yield { text: 'running' }
        await gate
        yield { text: 'finished' }
      }
    }, { ...identity, delayMs: -1 }).exportRoute(service, { unary: () => ({ text: 'other' }) }, other)
    try {
      await Promise.all([reader.start(), provider.start()])
      const a = provider.route(service, identity)
      const b = provider.route(service, other)
      const state = () => provider.status().services.find(s => s.group === name)
      const watch = info => reader.subscribe(service, { ...info, providedBy: name })
      const discovered = watch(identity)
      const sibling = watch(other)
      const [{ url }] = await sibling.ready(5000)
      const client = reader.idl(service, { ...identity, url })
      const live = reader.idl(service, { ...other, providedBy: name })
      assert.equal(state().registration, 'manual')
      assert.equal(discovered.current().length, 0)
      await a.register()
      const [original] = await discovered.ready(6000)
      const revision = original.instance.metadata[metadataRevisionKey]
      await a.unregister()
      await eventually(() => discovered.current().length === 0)
      assert.equal(state().registration, 'withdrawn')
      assert.equal((await client.unary({ text: 'direct' })).text, 'js:direct')
      await provider.register()
      assert.equal(state().registration, 'withdrawn')
      if (metadataType === 'local')
        await assert.rejects(fetchLocalMetadata(original.instance, revision, 2000), { code: Code.NotFound })
      await a.register()
      await discovered.ready(6000)
      const stream = client.serverStream({}, { timeoutMs: 16000 })[Symbol.asyncIterator]()
      assert.equal((await stream.next()).value.text, 'running')
      const drained = a.drain(12000)
      void drained.catch(() => {})
      await eventually(() => state().phase === 'draining' && discovered.current().length === 0)
        .catch(cause => {
          const { phase, registration, pendingRegistryIds, activeCalls } = state()
          const revisions = discovered.current().map(e => e.instance.metadata[metadataRevisionKey])
          const details = { phase, registration, pendingRegistryIds, activeCalls, revisions }
          throw new Error('service drain did not propagate ' + JSON.stringify(details), { cause })
        })
      assert.equal(state().activeCalls, 1)
      await assert.rejects(client.unary({ text: 'blocked' }), { code: Code.Unavailable })
      assert.equal((await live.unary({})).text, 'other')
      release()
      assert.equal((await stream.next()).value.text, 'finished')
      assert.equal((await stream.next()).done, true)
      await drained
      assert.equal(state().phase, 'drained')
      assert.equal(state().activeCalls, 0)
      await a.unexport()
      assert.equal(state().exported, false)
      await assert.rejects(client.unary({}), { code: Code.Unimplemented })
      assert.equal((await live.unary({})).text, 'other')
      await b.unexport()
      await eventually(() => sibling.current().length === 0)
      assert.equal(provider.address().port, original.instance.port)
      await a.restore()
      await discovered.ready(6000)
      assert.equal((await client.unary({ text: 'back' })).text, 'js:back')
      peer = java('consumer', address, name + '-java', metadataType, '0', name)
      assert.equal(await peer.waitFor('DISCOVERY_OK'), version)
      await peer.finished()
      await b.restore()
      await sibling.ready(6000)
      assert.ok(provider.status().exportsReady)
    } finally {
      release()
      await Promise.all([peer?.stop(), reader.close(), provider.close()])
    }
  })
}

test('service lifecycle cancels a delayed export while its last metadata write is in flight', {
  timeout: 18000
}, async () => {
  const name = 'dj-cancel-publication-' + suffix
  const registry = { fixture: { address: zookeeperAddress, pollIntervalMs: 70 } }
  const provider = new RuntimeFixture({
    application: { name, metadataType: 'remote' }, registry,
    protocol: { tri: { host: '127.0.0.1', port: 0 } }
  }).exportRoute(service, { unary: () => ({ text: 'restored' }) }, { group: name, delayMs: 250 })
  const consumer = new RuntimeFixture({ application: { name: name + '-consumer' }, registry })
  let release
  const gate = new Promise(resolve => { release = resolve })
  try {
    await consumer.start()
    await provider.start()
    const route = provider.route(service, { group: name })
    const adapter = provider.registries.get('fixture')
    const put = adapter.putMetadata.bind(adapter)
    const register = adapter.register.bind(adapter)
    let writes = 0, registrations = 0
    adapter.putMetadata = async (...args) => {
      if (++writes === 1) await gate
      return put(...args)
    }
    adapter.register = (...args) => { registrations++; return register(...args) }
    const scope = { group: name, providedBy: name }
    const view = consumer.subscribe(service, scope)
    await eventually(() => writes === 1)
    const withdrawal = route.unexport()
    void withdrawal.catch(() => {})
    await eventually(() => provider.status().services[0].phase === 'draining')
    release()
    await withdrawal
    assert.equal(registrations, 0, 'a superseded revision must never register an instance')
    assert.equal(provider.status().services[0].phase, 'unexported')
    assert.equal(view.current().length, 0)
    await route.restore()
    await view.ready(5000)
    assert.equal(registrations, 1)
    assert.equal((await consumer.idl(service, scope).unary({})).text, 'restored')
    await route.unexport()
    await eventually(() => view.current().length === 0)
  } finally {
    release()
    await Promise.all([consumer.close(), provider.close()])
  }
})

test('service lifecycle rolls back a failed registry update and a timed-out drain', { timeout: 18000 }, async () => {
  const name = 'dj-rollback-' + suffix
  const registry = { main: { address: zookeeperAddress, pollIntervalMs: 60 } }
  let release
  const gate = new Promise(resolve => { release = resolve })
  const provider = new RuntimeFixture({
    application: { name, metadataType: 'remote' }, registry,
    protocol: { tri: { host: '127.0.0.1', port: 0 } }
  }).exportRoute(service, {
    unary: () => ({ text: 'original' }),
    async *serverStream() { yield { text: 'first' }; await gate }
  }).exportRoute(service, { unary: () => ({}) }, { group: 'other' })
  const reader = new RuntimeFixture({ application: { name: name + '-reader' }, registry })
  try {
    await Promise.all([provider.start(), reader.start()])
    const view = reader.subscribe(service, { providedBy: name })
    const [first] = await view.ready(3500)
    const a = provider.route(service)
    const client = reader.idl(service, { url: first.url })
    const [lease] = provider.registrations
    const update = lease.update
    let fail = true
    lease.update = async (...args) => {
      await update(...args)
      if (fail) {
        fail = false
        throw new Error('lost update acknowledgement')
      }
    }
    await assert.rejects(a.unexport(), /lost update acknowledgement/)
    assert.equal(provider.status().services[0].phase, 'serving')
    assert.equal((await client.unary({})).text, 'original')
    const stream = client.serverStream({})[Symbol.asyncIterator]()
    await stream.next()
    await assert.rejects(a.drain(75), { code: Code.DeadlineExceeded })
    assert.equal(provider.status().services[0].phase, 'serving')
    assert.equal((await client.unary({})).text, 'original')
    release()
    await stream.next()
    await eventually(() => view.current()[0]?.instance.metadata[metadataRevisionKey] ===
      first.instance.metadata[metadataRevisionKey])
    await Promise.all([a.unexport(), a.restore()])
    assert.ok(provider.status().exportsReady)
    await provider.close()
    await assert.rejects(a.restore(), { code: Code.FailedPrecondition })
  } finally {
    release()
    await Promise.all([reader.close(), provider.close()])
  }
})

test('service lifecycle scopes identical Triple services to distinct registries or direct ports', { timeout: 18000 }, async () => {
  const name = 'dj-ports-' + suffix
  const registry = {
    east: { address: zookeeperAddress, rootPath: '/a-' + suffix, pollIntervalMs: 60 },
    west: { address: zookeeperAddress, rootPath: '/b-' + suffix, pollIntervalMs: 60 }
  }
  const protocol = Object.fromEntries(['one', 'two', 'private'].map(key =>
    [key, { host: '127.0.0.1', port: 0 }]))
  const config = { application: { name }, registry, protocol }
  const provider = new RuntimeFixture(config)
  const conflict = new RuntimeFixture(config)
  const reader = new RuntimeFixture({ application: { name: name + '-reader' }, registry })
  const publish = (app, protocol, id) => app.exportRoute(service, {
    unary: () => ({ text: protocol })
  }, { protocol, ...(id ? { registryIds: [id] } : { register: false }) })
  publish(conflict, 'one', 'east')
  publish(conflict, 'two', 'east')
  publish(provider, 'one', 'east')
  publish(provider, 'two', 'west')
  publish(provider, 'private')
  try {
    await assert.rejects(conflict.start(), /duplicate Triple service.*east/)
    assert.equal(conflict.address('one'), undefined)
    await Promise.all([provider.start(), reader.start()])
    assert.throws(() => provider.route(service), { code: Code.InvalidArgument })
    const direct = reader.idl(service, { url: 'http://127.0.0.1:' + provider.address('private').port })
    const ref = id => reader.idl(service, { registryIds: [id], providedBy: name })
    const east = ref('east'), west = ref('west')
    assert.equal((await east.unary({})).text, 'one')
    assert.equal((await west.unary({})).text, 'two')
    assert.equal((await direct.unary({})).text, 'private')
    const first = provider.route(service, { protocol: 'one' })
    await first.unexport()
    assert.equal((await west.unary({})).text, 'two')
    await first.restore()
    assert.equal((await east.unary({}, { waitForReady: true })).text, 'one')
    await assert.rejects(provider.route(service, { protocol: 'private' }).register(),
      { code: Code.FailedPrecondition })
  } finally {
    await Promise.all([provider.close(), reader.close(), conflict.close()])
  }
})

test('RPC observers pair retries, handler executions and streams without exposing request data', { timeout: 18000 }, async () => {
  const { accessLog } = await import('@apachedubbo/dubbo-node')
  const starts = [], ends = [], logs = []
  const rpcObservers = [
    op => {
      starts.push(op)
      return result => ends.push(result)
    },
    accessLog(entry => logs.push(entry)),
    accessLog(async () => { throw new Error('offline exporter') }),
    () => { throw new Error('observer start failed') },
    () => ({ run(task) { task(); task(); throw new Error('observer context failed') },
      end() { throw new Error('observer end failed') } })
  ]
  let executed = 0, release
  const gate = new Promise(resolve => { release = resolve })
  const provider = (name, disconnect) => {
    const app = new RuntimeFixture({
      application: { name }, rpcObservers, protocol: { tri: { host: '127.0.0.1', port: 0 } }
    })
    return app.exportRoute(service, {
      async unary(input) {
        executed++
        if (disconnect) {
          for (const session of app.listeners[0].sessions) session.destroy()
          await delay(10)
        }
        if (input.text === 'error') throw new DubboError('secret-exception', Code.InvalidArgument)
        return { text: 'ok' }
      },
      async *serverStream(input, ctx) {
        yield { text: 'started' }
        if (input.text === 'cancel') {
          if (!ctx.signal.aborted) await once(ctx.signal, 'abort')
          return
        }
        await gate
        yield { text: 'done' }
      }
    })
  }
  const first = provider('rpc-cut', true), second = provider('rpc-good', false)
  const client = new RuntimeFixture({ application: { name: 'rpc-observer' }, rpcObservers })
  try {
    await Promise.all([first.start(), second.start(), client.start()])
    const urls = [first, second].map(app => 'http://127.0.0.1:' + app.address().port)
    const ref = client.idl(service, {
      url: urls, idempotent: true, retries: 1, actives: 1, maxPendingCalls: 2,
      headers: { authorization: 'secret-credential' },
      loadbalance: ({ candidates }) => candidates.find(c => c.url === urls[0])?.url ?? urls[1]
    })
    const counts = entries => ['call', 'attempt', 'execution'].map(scope =>
      entries.filter(op => op.scope === scope).length)
    const filterCalls = []
    const reply = await ref.unary({ text: 'secret-request' }, {
      filters: [() => {
        filterCalls.push('start')
        return code => { filterCalls.push(code) }
      }]
    })
    assert.equal(reply.text, 'ok')
    assert.deepEqual(filterCalls, ['start', 0])
    await eventually(() => ends.length === 5)
    assert.deepEqual(counts(ends), [1, 2, 2])
    assert.deepEqual(counts(starts), [1, 2, 2])
    assert.equal(executed, 2)
    assert.deepEqual(ends.filter(op => op.scope === 'attempt').map(op => op.attempt), [1, 2])
    await assert.rejects(ref.unary({ text: 'error' }, { endpoint: urls[1] }), { code: Code.InvalidArgument })
    assert.equal(ends.at(-1).code, Code.InvalidArgument)
    const stream = ref.serverStream({}, { endpoint: urls[1] })[Symbol.asyncIterator]()
    assert.equal((await stream.next()).value.text, 'started')
    const cancel = new AbortController()
    const rejected = assert.rejects(ref.unary({}, { signal: cancel.signal }), { code: Code.Canceled })
    cancel.abort()
    await rejected
    assert.deepEqual(counts(ends), [3, 3, 3])
    assert.deepEqual(counts(starts), [4, 4, 4])
    release()
    assert.equal((await stream.next()).value.text, 'done')
    assert.ok((await stream.next()).done)
    await eventually(() => ends.length === 12)
    const stop = new AbortController()
    const canceled = ref.serverStream({ text: 'cancel' }, {
      endpoint: urls[1], signal: stop.signal
    })[Symbol.asyncIterator]()
    assert.equal((await canceled.next()).value.text, 'started')
    const interrupted = assert.rejects(canceled.next(), { code: Code.Canceled })
    stop.abort()
    await interrupted
    await eventually(() => ends.length === 15)
    assert.deepEqual(counts(ends), [5, 5, 5])
    assert.deepEqual(ends.slice(-3).map(entry => entry.code), Array(3).fill(Code.Canceled))
    assert.deepEqual(counts(ends), counts(starts))
    assert.deepEqual(logs, ends)
    assert.ok(logs.every(log => log.durationMs >= 0))
    assert.doesNotMatch(JSON.stringify([logs, starts]), /secret|authorization|127\.0\.0\.1/)
  } finally {
    release()
    await Promise.all([client.close(), first.close(), second.close()])
  }
})

test('unary policies validate, isolate cached replies and report fallback and deprecation', { timeout: 15000 }, async () => {
  const name = 'rpc-policy-' + suffix
  const registry = { fixture: { address: zookeeperAddress, pollIntervalMs: 80 } }
  const events = [], observations = []
  let calls = 0, partition = 'one', fallbacks = 0
  const provider = new RuntimeFixture({
    application: { name }, registry, protocol: { tri: { host: '127.0.0.1', port: 0 } }
  })
  const consumer = new RuntimeFixture({
    application: { name: name + '-client' }, registry, onEvent: event => events.push(event),
    rpcObservers: [op => { observations.push(op) }]
  })
  const group = name
  const impl = {
    unary(input, ctx) {
      calls++
      if (input.text === 'offline') throw new DubboError('offline', Code.Unavailable)
      if (input.text === 'forbidden') throw new DubboError('denied', Code.PermissionDenied)
      return { text: ctx.requestHeader.get('authorization') + '-' + calls }
    }
  }
  provider.exportRoute(service, impl, { group, token: true, methods: {
    unary: { deprecated: true, validate([input]) { if (input.text === 'server') throw new Error('invalid') } }
  } })
  try {
    await Promise.all([provider.start(), consumer.start()])
    const client = consumer.idl(service, {
      group, providedBy: name, methods: { unary: {
        idempotent: true, cache: { ttlMs: 400, maxEntries: 2, partition: () => partition },
        validate: ([input]) => { if (input.text === 'client') throw new TypeError() },
        fallback: (error) => { fallbacks++; return { text: 'cached-alternative-' + error.code } }
      } }
    })
    const invoke = (text = 'value', token = 'tenant-A') =>
      client.unary({ text }, { headers: { authorization: token } })
    await assert.rejects(invoke('client'), { code: Code.InvalidArgument })
    assert.equal(observations.filter(o => o.scope === 'attempt').length, 0)
    await assert.rejects(invoke('server'), { code: Code.InvalidArgument })
    assert.equal(calls, 0)
    const first = await invoke()
    assert.equal(first.text, 'tenant-A-1')
    first.text = 'mutated'
    assert.equal((await invoke()).text, 'tenant-A-1')
    assert.equal((await invoke('value', 'tenant-B')).text, 'tenant-B-2')
    partition = 'two'
    assert.equal((await invoke()).text, 'tenant-A-3')
    partition = 'one'
    assert.equal((await invoke()).text, 'tenant-A-4')
    await delay(425)
    assert.equal((await invoke()).text, 'tenant-A-5')
    await assert.rejects(invoke('forbidden'), { code: Code.PermissionDenied })
    assert.equal(fallbacks, 0)
    for (let i = 0; i < 2; i++)
      assert.equal((await invoke('offline')).text, 'cached-alternative-' + Code.Unavailable)
    assert.equal(fallbacks, 2)
    const failed = consumer.idl(service, {
      group, providedBy: name, idempotent: true,
      fallback() { throw new DubboError('no alternative', Code.FailedPrecondition) }
    })
    await assert.rejects(failed.unary({ text: 'offline' }), { code: Code.FailedPrecondition })
    assert.equal(events.filter(e => e.type === 'rpc' && e.phase === 'complete').at(-1).code,
      Code.FailedPrecondition)
    assert.equal(events.filter(e => e.type === 'deprecated').length, 2)
    assert.equal(events.filter(e => e.type === 'cacheHit').length, 1)
    assert.deepEqual(events.filter(e => e.type === 'fallback').map(e => e.code), [Code.Unavailable, Code.Unavailable])
    assert.doesNotMatch(JSON.stringify(events), /tenant-A|tenant-B/)
  } finally {
    await Promise.all([consumer.close(), provider.close()])
  }
})

test('RPC telemetry propagates W3C context across async handlers and records bounded metrics', { timeout: 15000 }, async () => {
  await isolatedConsumer('telemetry')
})

test('protocol registration and external properties isolate direct listeners and publish only selected parameters', {
  timeout: 22000
}, async () => {
  const name = 'dj-protocol-register-' + suffix
  const registry = { main: { address: zookeeperAddress, pollIntervalMs: 100 } }
  const binding = { host: '127.0.0.1', port: 0 }
  const provider = new RuntimeFixture({
    application: { name, parameters: { region: 'east' } }, registry,
    protocol: {
      tri: { ...binding, register: false, parameters: { scope: 'internal' } },
      api: { ...binding, parameters: { owner: 'listener', tier: 'listener' } }
    },
    configCenter: {
      externalConfig: { 'dubbo.protocol.register': 'true', 'dubbo.protocols.api.parameters.lane': 'canary' },
      appExternalConfig: { 'dubbo.protocols.api.register': 'false' }
    }
  })
  const reader = new RuntimeFixture({ application: { name: name + '-client' }, registry })
  const add = (group, protocol, register) => provider.exportRoute(service, { unary: () => ({ text: group }) },
    { protocol, group, register, parameters: { tier: 'service' } })
  add('private', 'tri')
  add('hidden', 'api')
  add('visible', 'api', true)
  try {
    await Promise.all([reader.start(), provider.start()])
    assert.deepEqual(provider.propertySource(['dubbo.protocols.api', 'dubbo.protocol'], 'register'),
      { source: 'appExternalConfig', key: 'dubbo.protocols.api.register' })
    const view = reader.subscribe(service, { group: '*', providedBy: name })
    const found = await view.ready(6000)
    assert.deepEqual(found.map(item => item.service.group), ['visible'])
    const { service: info, instance } = found[0]
    assert.equal(info.params.owner, 'listener')
    assert.equal(info.params.region, 'east')
    assert.equal(info.params.lane, 'canary')
    assert.equal(info.params.tier, 'service')
    assert.equal(info.params.scope, undefined)
    assert.equal(instance.port, provider.address('api').port)
    assert.deepEqual(JSON.parse(instance.metadata['dubbo.endpoints']), [{ protocol: 'tri', port: instance.port }])
    const meta = await fetchLocalMetadata(instance, instance.metadata[metadataRevisionKey], 2000)
    assert.deepEqual(Object.values(meta.services).map(x => x.group), ['visible'])
    for (const [group, protocol] of [['private', 'tri'], ['hidden', 'api']]) {
      await assert.rejects(provider.route(service, { group }).register(), { code: Code.FailedPrecondition })
      const url = 'http://127.0.0.1:' + provider.address(protocol).port
      assert.equal((await reader.idl(service, { group, url }).unary({})).text, group)
    }
  } finally {
    await Promise.all([reader.close(), provider.close()])
  }
})

test('provider configurators match Java and republish live policy without reopening withdrawn services', {
  timeout: 55000
}, async () => {
  const name = 'dj-provider-rules-' + suffix
  const identity = { group: name, version: serviceVersion }
  const group = name + '-rules'
  const registry = { main: { address: zookeeperAddress, pollIntervalMs: 100 } }
  const errors = []
  const provider = new RuntimeFixture({
    application: { name }, registry, configCenter: { registry: 'main', group, providerConfigurators: true },
    protocol: { tri: { host: '127.0.0.1', port: 0, httpJson: { port: 0 } } },
    onError: err => errors.push(err.message)
  })
  const reader = new RuntimeFixture({ application: { name: name + '-reader' }, registry })
  const appKey = name + '.configurators'
  const scopedKey = [service.typeName, identity.version, name].join(':') + '.configurators'
  const put = (key, value) => java('put-zookeeper-config', zookeeperAddress, group, key, JSON.stringify(value)).finished()
  const remove = key => java('delete-zookeeper-config', zookeeperAddress, group, key).finished()
  const app = {
    configVersion: 'v2.7', scope: 'application', key: name, enabled: true, configs: [
      { side: 'provider', parameters: { timeout: 4100, retries: 1, weight: 45 } },
      { side: 'consumer', parameters: { timeout: 20, weight: 999 } }
    ]
  }
  const scoped = {
    configVersion: 'v3.0', scope: 'service', key: name + '/' + service.typeName + ':' + identity.version,
    enabled: true, configs: [
      { side: 'provider', applications: [name], parameters: { 'Unary.timeout': 1200, weight: 0 } },
      { side: 'provider', applications: ['other'], parameters: { weight: 900 } }
    ]
  }
  let release
  const held = new Promise(resolve => { release = resolve })
  provider.exportRoute(service, {
    unary(input, ctx) {
      ctx.responseHeader.set('x-provider-budget', String(ctx.timeoutMs()))
      return input
    },
    async *serverStream() {
      yield { text: 'before' }
      await held
      yield { text: 'after' }
    }
  }, { ...identity, timeoutMs: 6500, weight: 100, retries: 2, methods: { unary: { timeoutMs: 5300 } } })
  const budget = async () => {
    const response = await fetch('http://127.0.0.1:' + provider.address().httpJsonPort + '/' + service.typeName + '/Unary', {
      method: 'POST', body: '{}', headers: {
        'content-type': 'application/json', 'tri-service-group': name, 'tri-service-version': identity.version
      }
    })
    await response.text()
    assert.equal(response.status, 200)
    return Number(response.headers.get('x-provider-budget'))
  }
  try {
    const target = 'tri://127.0.0.1:50101/' + service.typeName + '?group=' + name +
      '&version=' + identity.version + '&application=' + name +
      '&side=provider&weight=100&disabled=false&methods=Unary,Other&Unary.timeout=5300'
    const sample = java('configurator-vectors', target, JSON.stringify(app), JSON.stringify(scoped))
    await sample.finished()
    assert.equal(await sample.waitFor('CONFIG_VALUES'), '1200,4100,1,0,false')
    await Promise.all([put(appKey, app), put(scopedKey, scoped)])
    await Promise.all([reader.start(), provider.start()])
    const ref = { ...identity, providedBy: name }
    const view = reader.subscribe(service, ref)
    const [initial] = await view.ready(6000)
    assert.equal(provider.status().configuratorRules, 2)
    const params = () => view.current()[0]?.service.params
    const revision = () => view.current()[0]?.instance.metadata[metadataRevisionKey]
    assert.deepEqual([params()['Unary.timeout'], params().timeout, params().retries, params().weight],
      ['1200', '4100', '1', '0'])
    assert.ok(Math.abs(await budget() - 1200) < 500)
    const route = provider.route(service, identity)
    const direct = reader.idl(service, { ...identity, url: initial.url })
    const stream = direct.serverStream({}, { timeoutMs: 30000 })[Symbol.asyncIterator]()
    assert.equal((await stream.next()).value.text, 'before')
    const before = revision()
    await put(scopedKey, { ...scoped, configs: [
      { side: 'provider', parameters: { 'Unary.timeout': 2200, weight: 32 } },
      { side: 'provider', providerAddresses: ['127.0.0.1:1'], parameters: { weight: 80 } }
    ] })
    await eventually(() => params()?.weight === '32')
    assert.notEqual(revision(), before)
    assert.equal(params()['Unary.timeout'], '2200')
    assert.ok(Math.abs(await budget() - 2200) < 500)
    release()
    assert.equal((await stream.next()).value.text, 'after')
    assert.equal((await stream.next()).done, true)
    const valid = revision()
    await put(scopedKey, { ...scoped, configs: [{ side: 'provider', parameters: { token: 'never-log-this', weight: 1 } }] })
    await eventually(() => errors.some(msg => msg.includes('invalid Dubbo configurator')))
    assert.ok(!errors.join().includes('never-log-this'))
    assert.equal(revision(), valid)
    assert.ok(Math.abs(await budget() - 2200) < 500)
    await route.unregister()
    await eventually(() => !view.current().length)
    await remove(scopedKey)
    await eventually(async () => Math.abs(await budget() - 5300) < 500)
    assert.equal(provider.status().services[0].registration, 'withdrawn')
    assert.equal(view.current().length, 0)
    await route.register()
    await eventually(() => params()?.weight === '45')
    assert.equal(params()['Unary.timeout'], '5300')
    await remove(appKey)
    await eventually(() => params()?.weight === '100')
    assert.equal(params().timeout, '6500')
    assert.equal(params().retries, '2')
    await provider.close()
    assert.equal(provider.status().configuratorRules, 0)
  } finally {
    release()
    await Promise.all([reader.close(), provider.close()])
  }
})

test('scoped RPC observers wrap only their own method and unwind in reverse order', { timeout: 12000 }, async () => {
  const log = []
  const layer = label => ({
    rpcObservers: [op => {
      const key = [op.scope, op.method, label].join('/')
      log.push('+' + key)
      return outcome => log.push('-' + key + '/' + outcome.code)
    }]
  })
  const provider = new RuntimeFixture({
    application: { name: 'observer-provider' }, protocol: { tri: { host: '127.0.0.1', port: 0 } },
    ...layer('provider-app'), provider: { api: layer('api') }
  }).exportRoute(service, {
    unary: input => input,
    async *serverStream(input) { yield input }
  }, { provider: 'api', ...layer('service'), methods: { unary: layer('handler') } })
  const reader = new RuntimeFixture({
    application: { name: 'observer-consumer' }, ...layer('app'), consumer: { reads: layer('reads') }
  })
  try {
    await Promise.all([reader.start(), provider.start()])
    const url = 'http://127.0.0.1:' + provider.address().port
    const client = reader.idl(service, {
      url, consumer: 'reads', ...layer('reference'), methods: { unary: layer('method') }
    })
    const layers = { execution: ['provider-app', 'api', 'service', 'handler'],
      call: ['app', 'reads', 'reference', 'method'], attempt: ['app', 'reads', 'reference', 'method'] }
    const verify = method => {
      for (const [scope, labels] of Object.entries(layers)) {
        const active = method === 'Unary' ? labels : labels.slice(0, -1)
        const names = active.map(label => [scope, method, label].join('/'))
        assert.deepEqual(log.filter(line => line.slice(1).startsWith(scope + '/')), [
          ...names.map(key => '+' + key), ...names.reverse().map(key => '-' + key + '/0')
        ])
      }
      log.length = 0
    }
    assert.equal((await client.unary({ text: 'first' })).text, 'first')
    verify('Unary')
    for await (const item of client.serverStream({ text: 'stream' })) assert.equal(item.text, 'stream')
    verify('ServerStream')
    assert.equal((await client.unary({ text: 'again' })).text, 'again')
    verify('Unary')
  } finally {
    await Promise.all([reader.close(), provider.close()])
  }
})

test('provider configurators fail safely at startup and refresh remote metadata during unexport', {
  timeout: 30000
}, async () => {
  const name = 'dj-provider-remote-' + suffix
  const group = name + '-rules'
  const registry = { main: { address: zookeeperAddress, pollIntervalMs: 100 } }
  const key = name + '.configurators'
  const errors = []
  const write = parameters => java('put-zookeeper-config', zookeeperAddress, group, key, JSON.stringify({
    configVersion: 'v3.0', scope: 'application', key: name, enabled: true,
    configs: [{ side: 'provider', parameters }]
  })).finished()
  const make = check => new RuntimeFixture({
    application: { name, metadataType: 'remote' }, registry,
    configCenter: { registry: 'main', group, providerConfigurators: true, check },
    protocol: { tri: { host: '127.0.0.1', port: 0 } }, onError: error => errors.push(error.message)
  }).exportRoute(service, { unary: value => value }, { group: 'a', weight: 31 })
    .exportRoute(service, { unary: value => value }, { group: 'b', weight: 32 })
  const required = make(true)
  const optional = make(false)
  const client = new RuntimeFixture({ application: { name: name + '-reader' }, registry })
  try {
    await write({ weight: 45, token: 'sensitive-value' })
    await assert.rejects(required.start(), error => error.message.includes('invalid Dubbo configurator') &&
      !error.message.includes('sensitive-value'))
    assert.equal(required.address(), undefined)
    await Promise.all([optional.start(), client.start()])
    assert.equal(optional.status().configuratorRules, 3)
    const view = client.subscribe(service, { providedBy: name, group: '*' })
    const values = () => view.current().map(x => x.service.group + ':' + x.service.params.weight).sort(compareJavaStrings).join(',')
    await eventually(() => values() === 'a:31,b:32')
    assert.ok(errors.length && !errors.join().includes('sensitive-value'))
    const updates = []
    const stop = view.watch(() => updates.push(values()))
    await write({ weight: 50 })
    await eventually(() => values() === 'a:50,b:50')
    assert.ok(!updates.includes('a:31,b:50') && !updates.includes('a:50,b:32'))
    const route = optional.route(service, { group: 'a' })
    await route.unexport()
    await eventually(() => values() === 'b:50')
    await write({ weight: 70 })
    await eventually(() => values() === 'b:70')
    assert.equal(optional.status().services.find(s => s.group === 'a').phase, 'unexported')
    await route.restore()
    await eventually(() => values() === 'a:70,b:70')
    stop()
  } finally {
    await Promise.all([required.close(), optional.close(), client.close()])
  }
})

test('Nacos 3.2 rapid revision changes converge across eight concurrent publishers', {
  skip: nacosApiVersion !== 'v3' && 'requires Nacos HTTP v3',
  timeout: 75000
}, async () => {
  // Alternate between two real metadata revisions. Do not wait for a fixed
  // replication interval before publishing the next state.
  const jobs = await Promise.allSettled(Array.from({ length: 8 }, async (_, index) => {
    const name = 'dj-revision-' + suffix + '-' + index
    const identity = { group: name, version: serviceVersion }
    const provider = new RuntimeFixture({
      application: { name, metadataType: 'remote', manualRegister: true },
      registry: { main: registryConfig(nacosAddress, 200) },
      protocol: { tri: { host, port: 0 } }
    })
    provider.exportRoute(service, { unary: input => input }, { ...identity, delayMs: -1 })
      .exportRoute(service, { unary: input => input }, { ...identity, group: name + '-stable' })
    const { nacosConfigWriter, ...runtime } = registryConfig(nacosAddress, 200)
    const reader = new RuntimeFixture({ application: { name: name + '-reader' }, registry: { main: runtime } })
    try {
      await Promise.all([reader.start(), provider.start()])
      const view = reader.subscribe(service, { ...identity, providedBy: name })
      const sibling = reader.subscribe(service, { ...identity, group: name + '-stable', providedBy: name })
      const [initial] = await sibling.ready(6000)
      const handle = provider.route(service, identity)
      for (let i = 0; i < 3; i++) {
        await handle.register()
        const [visible] = await view.ready(6000)
        assert.notEqual(visible.instance.metadata[metadataRevisionKey], initial.instance.metadata[metadataRevisionKey])
        await handle.unregister()
        await eventually(() => view.current().length === 0 &&
          sibling.current()[0]?.instance.metadata[metadataRevisionKey] === initial.instance.metadata[metadataRevisionKey])
      }
    } finally {
      await Promise.all([reader.close(), provider.close()])
    }
  }))
  const failures = jobs.filter(job => job.status === 'rejected').map(job => job.reason)
  if (failures.length) throw new AggregateError(failures, 'Nacos publication did not converge: ' + failures.map(e => (e.code ?? e.name) + ' ' + e.stack?.split('\n').slice(1, 3).join(' ')).join(', '), { cause: failures[0] })
})

test('Nacos 3.2 provider governance survives Config loss, updates remote revisions and respects withdrawal', {
  skip: (nacosApiVersion !== 'v3' || new URL(nacosAddress).searchParams.get('secure') === 'true') &&
    'requires a Nacos 3.x HTTP fixture with configuration write access',
  timeout: 75000
}, async () => {
  const admin = new URL(nacosAddress)
  const upstream = new URL(endpointUrl(admin.hostname, Number(admin.port || 8848), false))
  const endpoint = path => new URL((admin.pathname.replace(/\/$/, '') || '/nacos') + path, upstream)
  const auth = await nacosFixtureAuth(endpoint, admin)
  const name = 'dj-live-provider-' + suffix
  const group = name + '-rules'
  const appKey = name + '.configurators'
  const scoped = [service.typeName, serviceVersion, name].join(':') + '.configurators'
  const change = async (dataId, parameters) => {
    const url = endpoint('/v3/admin/cs/config')
    const query = new URLSearchParams({
      namespaceId: admin.searchParams.get('namespace') ?? 'public', groupName: group, dataId
    })
    if (parameters) query.set('content', JSON.stringify({
      configVersion: 'v3.0', enabled: true, scope: dataId === appKey ? 'application' : 'service',
      key: dataId === appKey ? name : name + '/' + service.typeName + ':' + serviceVersion,
      configs: [{ side: 'provider', parameters }]
    }))
    else url.search = query
    const result = parameters ? await auth(url, 'POST', query) : await auth(url, 'DELETE')
    assert.equal(result.status, 200)
    assert.equal((await result.json()).data, true)
  }
  // Interrupt reads and writes independently while Naming and heartbeats keep running.
  let offline = false
  let failures = 0
  let blockWrites = false
  let writeFailures = 0
  const relay = createHttpServer((incoming, outgoing) => {
    const url = new URL(incoming.url, upstream)
    if (blockWrites && incoming.method === 'POST' && url.pathname.endsWith('/v3/admin/cs/config')) {
      writeFailures++
      incoming.resume()
      outgoing.writeHead(503).end()
      return
    }
    if (offline && url.pathname.endsWith('/v3/client/cs/config') &&
        url.searchParams.get('dataId')?.endsWith('.configurators')) {
      failures++
      incoming.resume()
      outgoing.writeHead(503).end()
      return
    }
    const forward = request(url, { method: incoming.method, headers: { ...incoming.headers, host: upstream.host } },
      response => { outgoing.writeHead(response.statusCode, response.headers); response.pipe(outgoing) })
    forward.on('error', () => outgoing.destroy())
    outgoing.once('close', () => forward.destroy())
    incoming.pipe(forward)
  })
  relay.listen(0, '127.0.0.1')
  await once(relay, 'listening')
  const proxied = new URL(admin)
  proxied.host = '127.0.0.1:' + relay.address().port
  proxied.searchParams.delete('backup')
  const errors = []
  const provider = new RuntimeFixture({
    application: { name, metadataType: 'remote' },
    registry: { main: registryConfig(proxied.href, 120), secondary: { address: zookeeperAddress } },
    configCenter: { registry: 'main', group, providerConfigurators: true },
    protocol: { tri: { host, port: 0 } }, onError: e => errors.push(e.message)
  })
  const identity = { group: name, version: serviceVersion }
  provider.exportRoute(service, { unary: value => ({ ...value, text: 'js:' + value.text }) },
    { ...identity, weight: 90, timeoutMs: 5000 })
  const { nacosConfigWriter, ...runtime } = registryConfig(nacosAddress, 120)
  const reader = new RuntimeFixture({ application: { name: name + '-reader' }, registry: { main: runtime } })
  // Read each registry independently so deduplication cannot hide a stale revision.
  const secondary = new RuntimeFixture({
    application: { name: name + '-zk-reader' }, registry: { secondary: { address: zookeeperAddress } }
  })
  let peer
  try {
    await change(appKey, { weight: 65 })
    await Promise.all([provider.start(), reader.start(), secondary.start()])
    const ref = { ...identity, providedBy: name }
    const view = reader.subscribe(service, ref)
    const mirror = secondary.subscribe(service, ref)
    const secondaryWeight = () => mirror.current()[0]?.service.params.weight
    const client = reader.idl(service, ref)
    const params = () => view.current()[0]?.service.params
    await eventually(() => params()?.weight === '65', 12000)
    const original = view.current()[0].instance.metadata[metadataRevisionKey]
    await change(scoped, { weight: 32, 'Unary.timeout': 1900 })
    await eventually(() => params()?.weight === '32', 12000)
    assert.notEqual(original, view.current()[0].instance.metadata[metadataRevisionKey])
    assert.equal(params()['Unary.timeout'], '1900')
    offline = true
    await eventually(() => failures >= 2 && errors.length > 0)
    await change(scoped, { weight: 44 })
    const count = failures
    await eventually(() => failures >= count + 2)
    assert.equal(params().weight, '32')
    assert.equal((await client.unary({ text: 'during-outage' })).text, 'js:during-outage')
    offline = false
    await eventually(() => params()?.weight === '44', 12000)
    assert.equal(params()['Unary.timeout'], undefined)
    // Fail publication independently of the configuration watch, then supersede the failed revision.
    const states = []
    const stop = view.watch(() => states.push(params()?.weight))
    blockWrites = true
    await change(scoped, { weight: 17 })
    await eventually(() => writeFailures > 0 && secondaryWeight() === '17')
    assert.equal((await secondary.idl(service, ref).unary({ text: 'secondary' })).text, 'js:secondary')
    assert.equal(provider.status().exportsReady, false)
    assert.deepEqual(provider.status().services[0].pendingRegistryIds, ['main'])
    assert.equal(params().weight, '44')
    await change(scoped, { weight: 23 })
    await eventually(() => provider.status().services[0].providerOverrides.weight === '23' &&
      secondaryWeight() === '23')
    assert.equal(params().weight, '44')
    blockWrites = false
    await eventually(() => params()?.weight === '23' && provider.status().exportsReady, 15000)
    assert.deepEqual(provider.status().services[0].pendingRegistryIds, [])
    assert.equal(view.current()[0].instance.metadata[metadataRevisionKey],
      mirror.current()[0].instance.metadata[metadataRevisionKey])
    assert.ok(!states.includes('17'))
    stop()
    const before = errors.length
    await change(scoped, { weight: 1, token: 'private-fixture-value' })
    await eventually(() => errors.slice(before).some(message => message.includes('invalid Dubbo configurator')))
    assert.ok(!errors.join().includes('private-fixture-value'))
    assert.equal(params().weight, '23')
    const handle = provider.route(service, identity)
    await handle.unregister()
    await eventually(() => view.current().length === 0 && mirror.current().length === 0, 12000)
    await change(scoped, { weight: 28 })
    await eventually(() => provider.status().services[0].providerOverrides.weight === '28')
    assert.equal(provider.status().services[0].registration, 'withdrawn')
    assert.equal(view.current().length, 0)
    await handle.register()
    await eventually(() => params()?.weight === '28', 12000)
    await change(scoped)
    await eventually(() => params()?.weight === '65', 12000)
    await change(appKey)
    await eventually(() => params()?.weight === '90' && secondaryWeight() === '90', 12000)
    peer = java('consumer', nacosAddress, name + '-java', 'remote', '0', name)
    assert.equal(await peer.waitFor('DISCOVERY_OK'), version)
    await peer.finished()
    const moved = { ...ref, group: name + '-next' }
    const next = reader.subscribe(service, moved)
    const nextMirror = secondary.subscribe(service, moved)
    await change(scoped, { weight: 33 })
    await eventually(() => params()?.weight === '33', 12000)
    await handle.reexport({ group: moved.group, path: 'interop/reexport', javaDiscoveryAlias: true })
    await eventually(() => !view.current().length && !mirror.current().length &&
      next.current()[0]?.service.params.weight === '90' && nextMirror.current()[0]?.service.params.weight === '90', 12000)
    assert.equal(next.current()[0].instance.metadata[metadataRevisionKey],
      nextMirror.current()[0].instance.metadata[metadataRevisionKey])
    peer = java('consumer', nacosAddress, name + '-java-next', 'remote', '0', moved.group)
    assert.equal(await peer.waitFor('DISCOVERY_OK'), version)
    await peer.finished()
    next.close(); nextMirror.close()
  } finally {
    offline = false
    blockWrites = false
    await Promise.allSettled([peer?.stop(), reader.close(), secondary.close(), provider.close(), change(scoped), change(appKey)])
    relay.closeAllConnections()
    relay.close()
  }
})

test('RPC Basic authentication works in both directions with Java Triple and rejects invalid credentials', {
  timeout: 48000
}, async () => {
  const auth = { username: 'fixture-user', password: 'fixture-pass' }
  const name = 'dj-basic-' + suffix
  const identity = { group: name, version: serviceVersion }
  const registry = { main: { address: zookeeperAddress, pollIntervalMs: 100 } }
  const provider = new RuntimeFixture({
    application: { name }, registry, protocol: { tri: { host, port: 0, httpJson: { port: 0 } } },
    provider: { secured: { auth } }
  })
  let accepted = 0
  provider.exportRoute(service, {
    unary(value) { accepted++; return { ...value, text: 'js:' + value.text } },
    async *serverStream(value) { accepted++; yield value }
  }, { ...identity, provider: 'secured' })
  const both = { ...identity, group: name + '-both' }
  let filtered = 0
  provider.exportRoute(service, { unary: value => value }, {
    ...both, auth, token: 'fixture-token', filters: [() => { filtered++ }]
  })
  const reader = new RuntimeFixture({ application: { name: name + '-reader' }, registry, consumer: { signed: { auth } } })
  let peer, server
  try {
    await Promise.all([reader.start(), provider.start()])
    const ref = { ...identity, providedBy: name }
    const [found] = await reader.subscribe(service, ref).ready(5000)
    assert.doesNotMatch(JSON.stringify(found.service), /fixture-user|fixture-pass|authorization/i)
    const unsigned = reader.idl(service, ref)
    const signed = reader.idl(service, { ...ref, consumer: 'signed' })
    await assert.rejects(unsigned.unary({}), { code: Code.Unauthenticated })
    await assert.rejects(signed.unary({}, { headers: { authorization: 'Basic invalid' } }), { code: Code.Unauthenticated })
    await assert.rejects(unsigned.serverStream({})[Symbol.asyncIterator]().next(), { code: Code.Unauthenticated })
    const url = new URL('/' + service.typeName + '/Unary', found.url)
    url.port = String(provider.address().httpJsonPort)
    const secured = reader.idl(service, { ...both, auth, url: found.url })
    await assert.rejects(secured.unary({}), { code: Code.PermissionDenied })
    await assert.rejects(secured.unary({}, { headers: { token: 'fixture-token', authorization: 'Basic invalid' } }),
      { code: Code.Unauthenticated })
    assert.equal(filtered, 0)
    await secured.unary({}, { headers: { token: 'fixture-token' } })
    assert.equal(filtered, 1)
    assert.throws(() => reader.idl(service, { ...ref, auth: { ...auth, username: 'invalid:user' } }),
      e => e.code === Code.InvalidArgument && !e.message.includes(auth.password))
    const json = async headers => {
      const response = await fetch(url, { method: 'POST', body: '{}',
        headers: { ...headers, 'content-type': 'application/json', 'tri-service-version': serviceVersion, 'tri-service-group': name } })
      await response.text()
      return response.status
    }
    assert.equal(await json({}), 401)
    assert.equal(accepted, 0)
    assert.equal(await json({ authorization: 'Basic ' + Buffer.from('fixture-user:fixture-pass').toString('base64') }), 200)
    assert.equal((await signed.unary({ text: 'ok' })).text, 'js:ok')
    peer = java('consumer-basic', zookeeperAddress, name + '-consumer', 'local', '0', name)
    assert.equal(await peer.waitFor('DISCOVERY_OK'), version)
    await peer.finished()
    assert.equal(accepted, 4)
    const target = name + '-java'
    server = java('provider-basic', zookeeperAddress, target, 'local', '-1', target)
    assert.equal(await server.waitFor('DISCOVERY_READY'), version)
    const remote = { group: target, version: serviceVersion, providedBy: target }
    const client = reader.idl(service, { ...remote, auth })
    assert.equal((await client.unary({ text: 'js' })).text, 'java:js')
    await assert.rejects(reader.idl(service, remote).unary({ text: 'unsigned' }))
    for (const encoding of ['wrapper', 'http-json']) {
      const wrapped = reader.java(legacy, { ...remote, auth, encoding })
      assert.match(await wrapped.describe('auth', 1), /auth/)
      await assert.rejects(reader.java(legacy, { ...remote, encoding }).describe('unsigned', 1))
    }
  } finally {
    await Promise.all([server?.stop(), peer?.stop(), provider.close(), reader.close()])
  }
})

test('RPC filters gate provider execution and unwind across streams, rejection, cancellation and retries', async () => {
  const log = []
  const layer = label => async ({ headers, side }) => {
    log.push('+' + label)
    if (side === 'consumer') headers.set('x-chain', (headers.get('x-chain') ?? '') + label)
    else if (headers.get('x-chain') !== 'abcd') throw new DubboError('missing scope', Code.PermissionDenied)
    return code => log.push('-' + label + ':' + code)
  }
  let release
  const held = new Promise(resolve => { release = resolve })
  let calls = 0
  const provider = new RuntimeFixture({
    application: { name: 'filter-provider' }, protocol: { tri: { host: '127.0.0.1', port: 0 } },
    service: { filters: [layer('e')] }, provider: { api: { filters: [layer('f')] } }
  }).exportRoute(service, {
    unary(input) { calls++; return input },
    async *serverStream(input) { calls++; yield input; yield input }
  }, { provider: 'api', filters: [layer('g')], executes: 1, methods: {
    unary: { filters: [layer('h'), ctx => {
      if (ctx.headers.get('x-deny')) throw new DubboError('not allowed', Code.PermissionDenied)
    }] }
  } })
  const reader = new RuntimeFixture({
    application: { name: 'filter-client' },
    reference: { filters: [layer('a')] }, consumer: { read: { filters: [layer('b')] } }
  })
  try {
    await Promise.all([provider.start(), reader.start()])
    const url = 'http://127.0.0.1:' + provider.address().port
    const client = reader.idl(service, { url, consumer: 'read', filters: [layer('c')],
      methods: { unary: { filters: [layer('d')] } } })
    const verify = (labels, code) => {
      assert.deepEqual(log.splice(0), [
        ...[...labels].map(x => '+' + x), ...[...labels].reverse().map(x => '-' + x + ':' + code)
      ])
    }
    await client.unary({})
    verify('abcdefgh', 0)
    await assert.rejects(client.unary({}, { headers: { 'x-deny': 'yes' }, retries: 2, idempotent: true }),
      { code: Code.PermissionDenied })
    verify('abcdefgh', Code.PermissionDenied)
    assert.equal(calls, 1)
    const stream = client.serverStream({ text: 'ok' }, { filters: [layer('d')] })
    for await (const value of stream) assert.equal(value.text, 'ok')
    verify('abcdefg', 0)
    await assert.rejects(client.unary({}, { filters: [() => { throw new Error('must-redact') }] }),
      e => e.code === Code.Internal && !e.message.includes('must-redact'))
    verify('abcd', Code.Internal)
    await assert.rejects(client.unary({}, {
      timeoutMs: 100, filters: [async () => { await held; return code => log.push('late:' + code) }]
    }), { code: Code.DeadlineExceeded })
    verify('abcd', Code.DeadlineExceeded)
    release()
    await eventually(() => log.length > 0)
    assert.deepEqual(log.splice(0), ['late:' + Code.DeadlineExceeded])
    assert.equal(calls, 2)
    await client.unary({})
    verify('abcdefgh', 0)
  } finally {
    release()
    await Promise.all([provider.close(), reader.close()])
  }
})

test('forking and broadcast use distinct eligible origins, share a deadline and never replay unsafe RPCs', {
  timeout: 20000
}, async () => {
  const entered = []
  const events = []
  let canceled = 0
  const providers = ['a', 'b', 'c'].map(label => new RuntimeFixture({
    application: { name: 'multi-' + label }, protocol: { tri: { host: '127.0.0.1', port: 0 } }
  }).exportRoute(service, {
    async unary(input, ctx) {
      entered.push(label)
      if (input.text === 'race' && label === 'a') {
        await once(ctx.signal, 'abort')
        canceled++
      }
      if (input.text === 'race' && label === 'b') await eventually(() => entered.includes('a'))
      if (input.text === 'slow') await delay(145)
      if (input.text === 'peer-abort' && label === 'a') throw new DubboError('conflict', Code.Aborted)
      if (input.text === 'all-fail' || (input.text === 'fail-a' && label === 'a'))
        throw new DubboError('denied', Code.PermissionDenied)
      return { text: label }
    },
    async *serverStream(input) { entered.push(label); yield input }
  }))
  const reader = new RuntimeFixture({
    application: { name: 'multi-client' },
    onEvent(event) { if (event.type === 'rpc' && event.phase === 'complete') events.push(event) }
  })
  try {
    await Promise.all([reader.start(), ...providers.map(p => p.start())])
    const url = providers.map(p => 'http://127.0.0.1:' + p.address().port)
    const client = reader.idl(service, {
      url, idempotent: true, cluster: 'forking', forks: 2, retries: 5,
      actives: 1, activesScope: 'endpoint', loadbalance: list => list.candidates[0].url
    })
    const result = await client.unary({ text: 'race' })
    assert.equal(result.text, 'b')
    await eventually(() => canceled === 1)
    assert.deepEqual(entered.splice(0).sort(compareJavaStrings), ['a', 'b'])
    assert.equal(events.length, 1)
    assert.equal(events[0].attempts, 2)
    assert.equal((await client.unary({ text: 'fail-a' })).text, 'b')
    assert.deepEqual(entered.splice(0).sort(compareJavaStrings), ['a', 'b'])
    const selections = []
    await assert.rejects(client.unary({ text: 'all-fail' }, {
      loadbalance: ({ candidates, attempt }) => {
        selections.push([attempt, candidates.length])
        return candidates.at(-1).url
      }
    }), { code: Code.PermissionDenied })
    assert.deepEqual(selections, [[1, 3], [2, 2]])
    assert.deepEqual(entered.splice(0).sort(compareJavaStrings), ['b', 'c'])
    await assert.rejects(client.unary({ text: 'all-fail' }, { forks: 0 }), { code: Code.PermissionDenied })
    assert.deepEqual(entered.splice(0).sort(compareJavaStrings), ['a', 'b', 'c'])
    assert.equal((await client.unary({}, { forks: 1, excludedEndpoints: [url[0]] })).text, 'b')
    assert.deepEqual(entered.splice(0), ['b'])
    const all = { cluster: 'broadcast' }
    assert.equal((await client.unary({}, all)).text, 'c')
    assert.deepEqual(entered.splice(0), ['a', 'b', 'c'])
    await assert.rejects(client.unary({ text: 'fail-a' }, all), { code: Code.PermissionDenied })
    assert.deepEqual(entered.splice(0), ['a', 'b', 'c'])
    await assert.rejects(client.unary({ text: 'peer-abort' }, all), { code: Code.Aborted })
    assert.deepEqual(entered.splice(0), ['a', 'b', 'c'])
    await assert.rejects(client.unary({ text: 'all-fail' }, { ...all, broadcastFailPercent: 67 }),
      { code: Code.PermissionDenied })
    assert.deepEqual(entered.splice(0), ['a', 'b'])
    await assert.rejects(client.unary({ text: 'fail-a' }, { ...all, broadcastFailPercent: 0 }), { code: Code.PermissionDenied })
    assert.deepEqual(entered.splice(0), ['a'])
    for (const cluster of ['broadcast', 'forking']) {
      await assert.rejects(client.unary({}, { cluster, idempotent: false }), { code: Code.InvalidArgument })
      await assert.rejects(client.serverStream({}, { cluster })[Symbol.asyncIterator]().next(), { code: Code.InvalidArgument })
    }
    await assert.rejects(client.unary({}, { forks: -1 }), { code: Code.InvalidArgument })
    await assert.rejects(client.unary({}, { ...all, broadcastFailPercent: 101 }), { code: Code.InvalidArgument })
    assert.equal(entered.length, 0)
    await assert.rejects(client.unary({ text: 'slow' }, { ...all, timeoutMs: 205 }), { code: Code.DeadlineExceeded })
    assert.deepEqual(entered.splice(0), ['a', 'b'])
    const abort = new AbortController()
    const pending = client.unary({ text: 'slow' }, { forks: 0, signal: abort.signal })
    const done = assert.rejects(pending, { code: Code.Canceled })
    await eventually(() => entered.length === 3)
    abort.abort()
    await done
    assert.equal((await client.unary({}, { endpoint: url[0] })).text, 'a')
  } finally {
    await Promise.all([reader.close(), ...providers.map(p => p.close())])
  }
})

test('call policy diagnostics explain typed defaults, property overrides, provider values, deadlines and per-call choices', {
  timeout: 18000
}, async () => {
  const { createDeadlineSignal } = await import('@apachedubbo/dubbo/protocol')
  const name = 'dj-policy-' + suffix
  const registry = { main: { address: zookeeperAddress, pollIntervalMs: 100 } }
  const group = name + '-rules'
  const prefix = 'dubbo.reference.' + service.typeName + '.Unary'
  const provider = new RuntimeFixture({
    application: { name }, registry, protocol: { tri: { host: '127.0.0.1', port: 0 } }
  }).exportRoute(service, { unary: value => value }, {
    group: name, methods: { unary: { timeoutMs: 2400, retries: 3, loadbalance: 'roundrobin' } }
  })
  const reports = []
  const reader = new RuntimeFixture({
    application: { name: name + '-reader' }, registry,
    onPolicy: report => { reports.push(report) },
    configCenter: {
      registry: 'main', group, configurators: true,
      externalConfig: { 'dubbo.consumer.retry-backoff': '25' },
      appExternalConfig: { [prefix + '.retry']: 'false' }
    },
    reference: { cluster: 'failfast' },
    consumer: { reads: { idempotent: true, methods: { unary: { timeoutMs: 2800 } } } }
  })
  const ref = { group: name, providedBy: name, headers: { authorization: 'private-header' },
    parameters: { token: 'private-parameter' } }
  const scoped = service.typeName + '::' + name + '.configurators'
  try {
    await Promise.all([provider.start(), reader.start()])
    const client = reader.idl(service, ref)
    await client.unary({})
    const policy = reports.shift()
    assert.deepEqual(policy.timeoutMs, { value: 2400, source: 'provider', key: 'Unary.timeout' })
    assert.deepEqual(policy.retries, { value: 0, source: 'appExternalConfig', key: prefix + '.retry' })
    assert.equal(policy.cluster.source, 'referenceDefault')
    assert.equal(policy.retryBackoffMs.source, 'externalConfig')
    assert.equal(policy.loadbalance.source, 'provider')
    assert.ok(!JSON.stringify(policy).includes('private-'))
    const named = reader.idl(service, { ...ref, consumer: 'reads', timeoutMs: 4000, retries: 1 })
    await named.unary({})
    const template = reports.shift()
    assert.equal(template.timeoutMs.source, 'consumerMethod')
    assert.equal(template.timeoutMs.value, 2800)
    assert.equal(template.retries.source, 'reference')
    assert.equal(template.idempotent.source, 'consumer')
    assert.equal(template.ordinaryRetriesEnabled, false)
    const local = reader.idl(service, { ...ref, consumer: 'reads',
      methods: { unary: { timeoutMs: 3300, loadbalance: 'random' } } })
    await local.unary({})
    assert.equal(reports.shift().timeoutMs.source, 'method')
    await java('put-zookeeper-config', zookeeperAddress, group, scoped, JSON.stringify({
      configVersion: 'v3.0', scope: 'service', key: name + '/' + service.typeName, enabled: true,
      configs: [{ side: 'consumer', parameters: { 'Unary.timeout': 1800, retries: 1 } }]
    })).finished()
    await eventually(async () => {
      await local.unary({})
      return reports.at(-1)?.timeoutMs.source === 'configurator'
    })
    const configured = reports.pop()
    assert.deepEqual(configured.timeoutMs, { source: 'configurator', key: 'Unary.timeout', document: scoped, value: 1800 })
    assert.equal(configured.retries.source, 'configurator')
    reports.length = 0
    let single
    await local.unary({}, { timeoutMs: 670, retries: 0, cluster: 'forking', forks: 1, headers: { cookie: 'private-cookie' },
      onPolicy: policy => { single = policy; throw new Error('ignore reporter failure') } })
    assert.equal(reports.length, 0)
    assert.equal(single.forks.source, 'call')
    assert.equal(single.timeoutMs.source, 'call')
    assert.equal(single.timeoutMs.value, 670)
    assert.equal(single.retries.source, 'call')
    assert.equal(single.ordinaryRetriesEnabled, false)
    assert.ok(!JSON.stringify(single).includes('private-'))
    const deadline = createDeadlineSignal(1000)
    try {
      await local.unary({}, { signal: deadline.signal })
      const capped = reports.shift()
      assert.equal(capped.timeoutMs.source, 'deadline')
      assert.ok(capped.timeoutMs.value > 0 && capped.timeoutMs.value <= 1000)
    } finally { deadline.cleanup() }
    const missing = reader.idl(service, { group: name + '-missing', providedBy: name, waitForReady: false })
    await assert.rejects(missing.unary({}), { code: Code.Unavailable })
    assert.equal(reports.shift().selected, false)
  } finally { await Promise.all([reader.close(), provider.close()]) }
})

test('named RPC authenticators interoperate with a real Java Authenticator SPI in both directions', { timeout: 50000 }, async () => {
  const name = 'dj-auth-ext-' + suffix
  const ticket = 'interop-fixture-ticket'
  const key = 'x-dubbo-test-ticket'
  const registry = { main: { address: zookeeperAddress, pollIntervalMs: 100 } }
  const signed = [], jobs = [], auth = { authenticator: 'ticket' }
  const authenticators = { ticket: {
    async sign(ctx) { signed.push([ctx.origin, ctx.group]); ctx.headers.set(key, ticket) },
    async authenticate(ctx) {
      if (ctx.headers.get(key) !== ticket) throw new Error('private credential detail')
    }
  } }
  let served = 0, peer, server
  const app = new RuntimeFixture({ application: { name }, registry, authenticators,
    protocol: { tri: { host, port: 0, httpJson: { port: 0 } } }
  }).exportRoute(service, { unary(input) { served++; return { ...input, text: 'js:' + input.text } },
    async *serverStream(input) { served++; yield input }
  }, { group: name, version: serviceVersion, auth })
  const reader = new RuntimeFixture({ application: { name: name + '-reader' }, registry, authenticators,
    onEvent(e) { if (e.type === 'failback') jobs.push(e) } })
  try {
    await Promise.all([reader.start(), app.start()])
    const ref = { providedBy: name, group: name, version: serviceVersion }
    const [first] = await reader.subscribe(service, ref).ready(5000)
    assert.doesNotMatch(JSON.stringify(first.service), /interop-fixture-ticket|x-dubbo-test-ticket/)
    const unsigned = reader.idl(service, ref)
    assert.throws(() => reader.idl(service, { ...ref, auth: { authenticator: 'missing' } }), { code: Code.InvalidArgument })
    await assert.rejects(unsigned.serverStream({})[Symbol.asyncIterator]().next(),
      e => e.code === Code.Unauthenticated && !e.message.includes('private credential'))
    assert.equal(served, 0)
    const json = await fetch(first.url.replace(/:\d+$/, ':' + app.address().httpJsonPort) + '/' + service.typeName + '/Unary', {
      method: 'POST', headers: { 'content-type': 'application/json', [key]: ticket,
        'tri-service-version': serviceVersion, 'tri-service-group': name }, body: '{"text":"browser"}'
    })
    assert.equal(json.status, 200)
    assert.equal((await json.json()).text, 'js:browser')
    peer = java('consumer-custom', zookeeperAddress, name + '-consumer', 'local', '0', name)
    assert.equal(await peer.waitFor('DISCOVERY_OK'), version)
    await peer.finished()
    const target = name + '-java'
    const remote = { group: target, providedBy: target, version: serviceVersion }
    const deferred = reader.java(legacy, { ...remote, auth, encoding: 'wrapper',
      idempotent: true, waitForReady: false, cluster: 'failback', retries: 10, failbackDelayMs: 1300 })
    await assert.rejects(deferred.describe('invalid ack', 1), { code: Code.InvalidArgument })
    assert.equal(await deferred.describe('replay on JVM', 1, { failbackResult: () => 'pending' }), 'pending')
    assert.equal(jobs.at(-1)?.phase, 'queued')
    server = java('provider-custom', zookeeperAddress, target, 'local', String(await freePort()), target)
    assert.equal(await server.waitFor('DISCOVERY_READY'), version)
    await eventually(() => jobs.some(e => e.phase === 'succeeded'), 14500)
    assert.equal((await reader.idl(service, { ...remote, auth }).unary({ text: 'hello' })).text, 'java:hello')
    await assert.rejects(reader.idl(service, remote).unary({}))
    for (const encoding of ['wrapper', 'http-json']) {
      assert.match(await reader.java(legacy, { ...remote, encoding, auth }).describe('signed', 1), /signed/)
      await assert.rejects(reader.java(legacy, { ...remote, encoding }).describe('unsigned', 1))
    }
    assert.equal(signed.length, 4)
    assert.ok(signed.every(([origin, group]) => /^https?:\/\//.test(origin) && group === target))

    const trace = []
    const merged = reader.idl(service, { providedBy: [name, target], group: name + ',' + target,
      version: serviceVersion, cluster: 'mergeable', auth, idempotent: true,
      merger: values => ({ text: values.map(v => v.text).sort(compareJavaStrings).join('|') }), onSelection: e => trace.push(e) })
    const all = reader.subscribe(service, { providedBy: [name, target], group: '*', version: serviceVersion })
    await eventually(() => new Set(all.current().map(e => e.service.group)).size === 2)
    // Warm up the independent reference directory before requiring both groups.
    await eventually(async () => (await merged.unary({ text: 'both' })).text === 'java:both|js:both')
    assert.ok(trace.filter(e => e.phase === 'dispatch').some(e => e.group === target))
    assert.doesNotMatch(JSON.stringify(trace), /interop-fixture-ticket|x-dubbo-test-ticket/)
    all.close()
    const renamed = name + '-new'
    await app.route(service, ref).reexport({ group: renamed, path: 'interop/renamed', javaDiscoveryAlias: true })
    peer = java('consumer-custom', zookeeperAddress, name + '-new-consumer', 'local', '0', renamed)
    assert.equal(await peer.waitFor('DISCOVERY_OK'), version)
    await peer.finished()
  } finally { await Promise.all([server?.stop(), peer?.stop(), reader.close(), app.close()]) }
})

test('mergeable selects one replica per group and reports physical selections', { timeout: 12000 }, async () => {
  const calls = [], trace = [], signed = []
  const make = name => new RuntimeFixture({ application: { name }, protocol: { tri: { host: '127.0.0.1', port: 0 } } })
  const impl = (group, label) => ({ unary(input) {
    calls.push(label)
    if (input.text === 'all' || input.text === 'partial' && group === 'red') throw new DubboError('offline', Code.Unavailable)
    if (input.text === 'forbidden' && group === 'red') throw new DubboError('denied', Code.PermissionDenied)
    return { text: label }
  } })
  const a = make('merge-shared').exportRoute(service, impl('blue', 'b1'), { group: 'blue' })
    .exportRoute(service, impl('red', 'r1'), { group: 'red' })
  const b = make('merge-replica').exportRoute(service, impl('blue', 'b2'), { group: 'blue' })
  const reader = new RuntimeFixture({ application: { name: 'merge-client' }, authenticators: {
    local: { sign(ctx) { signed.push(ctx.group); ctx.headers.set('x-fixture-ticket', 'demo-ticket') } }
  } })
  try {
    await Promise.all([reader.start(), a.start(), b.start()])
    const direct = (app, group) => 'tri://127.0.0.1:' + app.address().port + '/' + service.typeName + '?group=' + group
    const options = { url: [direct(a, 'blue'), direct(b, 'blue'), direct(a, 'red')], group: '*',
      idempotent: true, cluster: 'mergeable', auth: { authenticator: 'local' },
      loadbalance: ({ candidates }) => candidates[0].url,
      onSelection(evt) { trace.push(evt); throw new Error('diagnostics cannot fail the call') } }
    const client = reader.idl(service, options)
    assert.equal((await client.unary({})).text, 'b1')
    assert.deepEqual(calls.splice(0), ['b1']); trace.length = 0; signed.length = 0
    const merger = values => ({ text: values.map(v => v.text).join('+') })
    const policies = []
    assert.equal((await client.unary({}, { merger, onPolicy: policy => policies.push(policy) })).text, 'b1+r1')
    assert.deepEqual(policies[0].merger, { source: 'call', key: 'merger', value: 'custom' })
    assert.deepEqual(calls.splice(0).sort(compareJavaStrings), ['b1', 'r1'])
    assert.deepEqual(signed.sort(compareJavaStrings), ['blue', 'red'])
    for (const phase of ['selected', 'dispatch', 'response']) {
      const events = trace.filter(e => e.phase === phase)
      assert.deepEqual(events.map(e => e.selection).sort((a, b) => a - b), [1, 2])
      assert.deepEqual(events.map(e => e.group).sort(compareJavaStrings), ['blue', 'red'])
      assert.equal(new Set(events.map(e => e.origin)).size, 1)
      assert.ok(events.every(e => e.directorySize === 3 && e.routed === 3 && e.eligible === 3))
    }
    assert.doesNotMatch(JSON.stringify(trace), /x-fixture-ticket|demo-ticket|\?group=/)
    assert.equal((await client.unary({ text: 'partial' }, { merger, mergeErrors: 'skip' })).text, 'b1')
    await assert.rejects(client.unary({ text: 'partial' }, { merger }), { code: Code.Unavailable })
    await assert.rejects(client.unary({ text: 'all' }, { merger, mergeErrors: 'skip' }), { code: Code.Unavailable })
    await assert.rejects(client.unary({ text: 'forbidden' }, { merger, mergeErrors: 'skip' }), { code: Code.PermissionDenied })
    await assert.rejects(client.unary({}, { merger, idempotent: false }), { code: Code.InvalidArgument })
  } finally { await Promise.all([a.close(), b.close(), reader.close()]) }
})

test('failback bounds, snapshots, retries and cancels deferred unary RPCs', { timeout: 15000 }, async () => {
  const jobs = [], trace = [], received = []
  let status = Code.Unavailable
  const app = new RuntimeFixture({ application: { name: 'defer-provider' }, protocol: { tri: { host: '127.0.0.1', port: 0 } } })
    .exportRoute(service, { unary(input, ctx) {
      received.push([input.text, ctx.requestHeader.get('x-original')])
      if (status) throw new DubboError('provider refusal', status)
      return input
    } })
  const reader = new RuntimeFixture({ application: { name: 'defer-client' },
    onEvent(e) { if (e.type === 'failback') jobs.push(e) }, onSelection: e => trace.push(e) })
  try {
    await Promise.all([reader.start(), app.start()])
    const ref = { url: 'http://127.0.0.1:' + app.address().port, idempotent: true, cluster: 'failback',
      failbackTasks: 1, failbackDelayMs: 200, retries: 2, failbackResult: () => ({ text: 'queued' }) }
    const client = reader.idl(service, ref)
    const input = { text: 'first' }, headers = { 'x-original': 'before' }
    const policies = []
    assert.equal((await client.unary(input, { headers, onPolicy: policy => policies.push(policy) })).text, 'queued')
    assert.deepEqual(policies[0].failbackTasks, { source: 'reference', key: 'failbackTasks', value: 1 })
    assert.equal(policies[0].failbackDelayMs.value, 200)
    input.text = 'changed'; headers['x-original'] = 'after'
    let acknowledgements = 0
    await assert.rejects(client.unary({ text: 'full' }, { failbackResult() { acknowledgements++; return {} } }),
      { code: Code.ResourceExhausted })
    assert.equal(acknowledgements, 0)
    status = 0
    await eventually(() => jobs.some(e => e.phase === 'succeeded'))
    assert.deepEqual(received, [['first', 'before'], ['full', null], ['first', 'before']])
    assert.deepEqual(jobs.map(e => [e.phase, e.attempt]), [['queued', 0], ['retry', 1], ['succeeded', 1]])
    assert.equal(new Set(jobs.map(e => e.job)).size, 1)
    assert.ok(trace.some(e => e.background && e.phase === 'dispatch' && e.job === jobs[0].job))
    assert.ok(trace.some(e => !e.background && e.callId === jobs[0].callId))
    assert.equal((await client.unary({ text: 'live' })).text, 'live')
    jobs.length = 0; status = Code.PermissionDenied
    await assert.rejects(client.unary({}), { code: Code.PermissionDenied })
    status = Code.Unavailable
    await assert.rejects(client.unary({}, { retries: 0 }), /provider refusal/)
    await assert.rejects(client.unary({}, { idempotent: false }), { code: Code.InvalidArgument })
    await assert.rejects(client.serverStream({})[Symbol.asyncIterator]().next(), { code: Code.InvalidArgument })
    assert.equal(jobs.length, 0)
    await client.unary({}, { failbackDelayMs: 20 })
    await eventually(() => jobs.some(e => e.phase === 'exhausted'))
    assert.deepEqual(jobs.map(e => e.phase), ['queued', 'retry', 'retry', 'exhausted'])
    jobs.length = 0
    const cancel = new AbortController()
    await client.unary({}, { signal: cancel.signal }); cancel.abort()
    await eventually(() => jobs.at(-1)?.phase === 'canceled')
    jobs.length = 0
    await client.unary({}); reader.release(client)
    await eventually(() => jobs.at(-1)?.phase === 'canceled')
    assert.equal(jobs.length, 2)
    jobs.length = 0
    const last = reader.idl(service, ref)
    await last.unary({})
    await reader.close()
    assert.deepEqual(jobs.map(e => e.phase), ['queued', 'canceled'])
  } finally { await Promise.all([reader.close(), app.close()]) }
})

test('service reexport drains, changes identity and policy, preserves visibility, and rolls back failed publication', { timeout: 22000 }, async () => {
  const name = 'dj-reexport-' + suffix
  const registry = { main: { address: zookeeperAddress, pollIntervalMs: 60 } }
  let unblock, entered = false
  const gate = new Promise(resolve => { unblock = resolve })
  const auth = { username: 'fixture', password: 'local-only' }
  const app = new RuntimeFixture({ application: { name, metadataType: 'remote' }, registry, protocol: { tri: { host, port: 0 } } })
    .exportRoute(service, { async unary(input) {
      if (input.text === 'hold') { entered = true; await gate }
      return input
    } }, { group: 'v1', weight: 5 })
    .exportRoute(service, { unary: () => ({ text: 'sibling' }) }, { group: 'sibling' })
  const reader = new RuntimeFixture({ application: { name: name + '-reader' }, registry })
  try {
    await Promise.all([app.start(), reader.start()])
    const view = reader.subscribe(service, { group: '*', providedBy: name })
    const endpoint = group => view.current().find(e => e.service.group === group)
    await eventually(() => endpoint('v1') && endpoint('sibling'))
    const origin = endpoint('v1').url
    const client = (group, extra = {}) => reader.idl(service, { url: origin, group, ...extra })
    const old = client('v1'), sibling = client('sibling'), handle = app.route(service, { group: 'v1' })
    await assert.rejects(handle.reexport({ group: 'sibling' }), { code: Code.AlreadyExists })
    await assert.rejects(handle.reexport({ protocol: 'other' }), { code: Code.InvalidArgument })
    const pending = old.unary({ text: 'hold' }, { timeoutMs: 8000 })
    await eventually(() => entered)
    await assert.rejects(handle.reexport({ group: 'discarded' }, 60), { code: Code.DeadlineExceeded })
    assert.equal((await old.unary({ text: 'ok' })).text, 'ok')
    const update = handle.reexport({ group: 'v2', path: 'example/renamed', weight: 77, auth })
    await eventually(() => !endpoint('v1') && !endpoint('v2'))
    assert.equal((await sibling.unary({})).text, 'sibling')
    unblock()
    assert.equal((await pending).text, 'hold'); await update
    await eventually(() => endpoint('v2')?.service.params.weight === '77')
    assert.equal(endpoint('v2').service.path, 'example/renamed')
    assert.equal(endpoint('v2').url, origin)
    assert.equal(handle, app.route(service, { group: 'v2' }))
    await assert.rejects(old.unary({}))
    const fresh = extra => reader.idl(service, { providedBy: name, group: 'v2', ...extra })
    await assert.rejects(fresh({}).unary({}), { code: Code.Unauthenticated })
    const signed = fresh({ auth })
    assert.equal((await signed.unary({ text: 'new' })).text, 'new')
    const [lease] = app.registrations, original = lease.update
    let count = 0
    lease.update = async (...args) => { await original(...args); if (++count === 2) throw new Error('replacement ack lost') }
    await assert.rejects(handle.reexport({ path: 'example/failed' }), /replacement ack lost/)
    lease.update = original
    await eventually(() => endpoint('v2')?.service.path === 'example/renamed')
    assert.equal((await signed.unary({ text: 'restored' })).text, 'restored')
    await handle.unregister()
    await eventually(() => !endpoint('v2'))
    await handle.reexport({ weight: 10 })
    assert.equal(endpoint('v2'), undefined)
    await handle.register()
    await eventually(() => endpoint('v2')?.service.params.weight === '10')
    await handle.unexport()
    await handle.reexport({ group: 'final' })
    assert.equal(app.status().services.find(s => s.group === 'final').phase, 'unexported')
    await handle.restore()
    await eventually(() => endpoint('final') && !endpoint('v2'))
    assert.equal((await sibling.unary({})).text, 'sibling')
    view.close()
  } finally { unblock(); await Promise.all([reader.close(), app.close()]) }
})

test('refreshExport follows service properties, retains the route on invalid input and respects typed identity', { timeout: 30000 }, async () => {
  const name = 'dj-export-rules-' + suffix, file = name + '.properties'
  const registry = { main: { address: zookeeperAddress, pollIntervalMs: 60 } }
  const prefix = 'dubbo.service.' + service.typeName + '.'
  const put = (group, path) => java('put-zookeeper-config', zookeeperAddress, name, file,
    [prefix + 'group=' + group, prefix + 'path=' + path, prefix + 'version=remote'].join('\n')).finished()
  const errors = []
  const app = new RuntimeFixture({ application: { name, metadataType: 'remote' }, registry,
    configCenter: { registry: 'main', configFile: file }, onError: e => errors.push(e),
    protocol: { tri: { host, port: 0 } }
  }).exportRoute(service, { unary: input => input }, { refreshExport: true, version: 'fixed', token: true })
  const reader = new RuntimeFixture({ application: { name: name + '-reader' }, registry })
  try {
    await put('blue', 'rpc/blue')
    await Promise.all([app.start(), reader.start()])
    const view = reader.subscribe(service, { providedBy: name, group: '*', version: '*' })
    const [first] = await view.ready(5000)
    assert.equal(first.service.path, 'rpc/blue')
    const handle = app.route(service, { group: 'blue', version: 'fixed' })
    await put('green', 'rpc/green')
    await eventually(() => view.current().length === 1 && view.current()[0].service.path === 'rpc/green')
    const current = view.current()[0]
    assert.equal(current.service.group, 'green')
    assert.equal(current.service.version, 'fixed')
    assert.equal(current.service.params.token, first.service.params.token)
    assert.equal(handle, app.route(service, { group: 'green', version: 'fixed' }))
    const client = reader.idl(service, { group: 'green', version: 'fixed', providedBy: name })
    assert.equal((await client.unary({ text: 'after' })).text, 'after')
    await put('bad', '../invalid')
    await eventually(() => errors.length > 0)
    assert.equal((await client.unary({ text: 'retained' })).text, 'retained')
    await java('delete-zookeeper-config', zookeeperAddress, name, file).finished()
    await eventually(() => view.current().length === 1 && !view.current()[0].service.group)
    assert.equal(view.current()[0].service.path, service.typeName)
    view.close()
  } finally { await Promise.all([reader.close(), app.close()]) }
})

test('mergeable combines Java List and Map replies from two live service groups', { timeout: 42000 }, async () => {
  const name = 'dj-group-java-' + suffix, groups = [name + '-a', name + '-b']
  const registry = zookeeper({address:zookeeperAddress,pollIntervalMs:70})
  const collections = defineJavaInterface(legacy.name, {
    echoList: types.method({args:[types.custom('java.util.List')],returns:types.custom('java.util.List')}),
    echoMap: types.method({args:[types.custom('java.util.Map')],returns:types.custom('java.util.Map')})
  })
  const app = createDubbo({name,registry}), peers = []
  try {
    await app.start()
    for (const group of groups) {
      const peer = java('provider', zookeeperAddress, group, 'local', String(await freePort()), group)
      peers.push(peer)
      assert.equal(await peer.waitFor('DISCOVERY_READY'), version)
    }
    const identity = { group: groups.join(','), version: serviceVersion, providedBy: groups }
    const view = app.subscribe({name:legacy.name,group:identity.group,version:identity.version},{providedBy:groups})
    await eventually(() => view.current().length === 2)
    for (const encoding of ['wrapper', 'http-json']) {
      const trace = []
      const client = app.reference(collections, {
        group:groups,version:serviceVersion,target:{providedBy:groups},
        contentType:encoding === 'wrapper' ? undefined : 'application/json', idempotent:true,
        diagnostics:{onSelection: e => trace.push(e)},
        methods:{
          echoList:{cluster:{strategy:'mergeable',merge:'default'}},
          echoMap:{cluster:{strategy:'mergeable',merge:'map'}}
        }
      })
      await eventually(async () => (await client.echoList(['one', 'two'])).length === 4)
      trace.length = 0
      assert.deepEqual(await client.echoList(['one', 'two']), ['one', 'two', 'one', 'two'])
      assert.deepEqual(await client.echoList(['single'], { policy:{cluster:{strategy:'mergeable',merge:false}}, diagnostics:{onSelection() {}} }), ['single'])
      assert.deepEqual(Object.entries(await client.echoMap({ order: 'ok' })), [['order', 'ok']])
      for (const method of ['echoList', 'echoMap']) {
        assert.deepEqual(trace.filter(e => e.method === method && e.phase === 'dispatch').map(e => e.group).sort(compareJavaStrings), groups)
      }
    }
    view.close()
  } finally { await Promise.all([app.close(), ...peers.map(p => p.stop())]) }
})
