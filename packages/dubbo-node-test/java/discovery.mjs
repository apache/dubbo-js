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
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes, X509Certificate } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { Agent, createServer as createHttpServer, request } from 'node:http'
import {
  constants as http2,
  createServer as createHttp2Server
} from 'node:http2'
import {
  Agent as HttpsAgent,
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
import { Code, DubboError, createPromiseClient } from '@apachedubbo/dubbo'
import { parseTimeout } from '@apachedubbo/dubbo/protocol-grpc'
import {
  createDubbo,
  createTripleTransport,
  defineJavaInterface,
  dubboNodeAdapter,
  javaUnary
} from '@apachedubbo/dubbo-node'
import { createRegistry } from '../../dubbo-node/dist/esm/microservice/registry.js'
import { Discovery } from '../../dubbo-node/dist/esm/microservice/discovery.js'
import { Connections } from '../../dubbo-node/dist/esm/microservice/connections.js'
import { RouteRules } from '../../dubbo-node/dist/esm/microservice/route-rules.js'
import { javaInteropDigest } from '../../dubbo-node/dist/esm/microservice/java-interop.js'
import {
  createMetadata,
  fetchLocalMetadata,
  metadataRevisionKey,
  metadataService,
  metadataStorageKey,
  metadataUrlKey,
  metadataVersion
} from '../../dubbo-node/dist/esm/microservice/metadata.js'
import { buildJavaFixture } from './build-fixture.mjs'
import { createManualMetricReader } from './metric-reader.mjs'
import { sampleRpcLoad } from './load-baseline.mjs'
import { executable } from '../src/helpers/executable.mjs'

const directory = fileURLToPath(new URL('.', import.meta.url))
const fixtureVersion = process.env.DUBBO_JAVA_VERSION ?? '3.3.7'
const runtimeVersion = process.env.DUBBO_JAVA_RUNTIME_VERSION
const version = (runtimeVersion ?? fixtureVersion).replace(
  /-\d{8}\.\d{6}-\d+$/,
  '-SNAPSHOT'
)
const runs = new Set()
const count = 9_007_199_254_740_993n
const host =
  Object.values(networkInterfaces())
    .flat()
    .find((entry) => !entry.internal && entry.family === 'IPv4')?.address ??
  '::1'
let service
let javaClasspath
let buildDirectory
let zooKeeper
let zookeeperAddress = process.env.DUBBO_ZOOKEEPER_ADDRESS
const nacosAddress = process.env.DUBBO_NACOS_ADDRESS
const nacosApiVersion = nacosAddress
  ? new URL(nacosAddress).searchParams.get('nacosApiVersion') ?? 'v1'
  : undefined
const suffix = `${process.pid}-${Date.now().toString(36)}`
const serviceVersion = '2.1.0'
const legacy = defineJavaInterface(
  'org.apache.dubbo.js.interop.LegacyService',
  {
    describe: javaUnary({
      method: 'describe',
      parameterTypes: ['java.lang.String', 'int'],
      returnType: 'java.lang.String'
    })
  }
)

before(
  async () => {
    const fixture = await buildJavaFixture(fixtureVersion, runtimeVersion)
    buildDirectory = fixture.directory
    javaClasspath = fixture.classpath
    service = fixture.TripleInterop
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
  const launchJava = (...args) =>
    spawnJava(args, splitMetadata ? zookeeperAddress : undefined)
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
          application: { name: `js-reader-${suffix}` },
          ...registryOptions(address),
          onError: (error) => errors.push(error)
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
            check: true
          })
          await consumer.start()
          const subscription = consumer.subscribe(service, lookup())
          const updates = []
          const unsubscribe = subscription.watch((value) => updates.push(value))
          const endpoints = await subscription.ready(9000)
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
            endpoint: endpoints[0].url,
            cluster: 'failfast',
            timeoutMs: 5000
          }
          const response = await client.unary({ text: 'discovered', count }, policy)
          assert.equal(response.text, 'java:discovered')
          assert.equal(response.count, count)
          const javaClient = consumer.referenceJava(legacy, {
            ...lookup(),
            encoding: 'http-json'
          })
          assert.equal(await javaClient.describe('Alice', 2, policy), 'Alice:2')
          if (mode === 'remote') {
            const wrapped = consumer.referenceJava(legacy, {
              ...lookup(),
              encoding: 'wrapper'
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
        const provider = createDubbo({
          application: { name, metadataType: mode },
          ...registryOptions(address),
          protocol: { tri: { host, port: 0 } }
        })
        provider.publish(
          service,
          {
            unary: (request) => ({
              text: `js:${request.text}`,
              count: request.count
            })
          },
          { group, version: serviceVersion }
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
          const consumer = launchJava(
            'consumer',
            address,
            `java-reader-${suffix}`,
            'local',
            '0',
            group
          )
          try {
            assert.equal(await consumer.waitFor('DISCOVERY_OK'), version)
            await consumer.finished()
          } finally {
            await consumer.stop()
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
          jsProvider = createDubbo({
            application: { name: jsName, metadataType: 'remote' },
            ...config,
            protocol: { tri: { host, port: 0 } }
          })
          consumer = createDubbo({
            application: { name: `${prefix}-reader` },
            ...config
          })
          jsProvider.publish(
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
            const reference = consumer.reference(service, lookup(name))
            const reply = await reference.unary({ text: 'concurrent', count })
            assert.equal(
              reply.text,
              name === jsName ? 'js:concurrent' : 'java:concurrent'
            )
            assert.equal(reply.count, count)
          })
          const interfaceCalls = javaNames.map(async (name) => {
            const reference = consumer.referenceJava(legacy, {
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
          const remaining = consumer.reference(service, lookup(javaNames[1]))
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
    const app = createDubbo({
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
    const fake = createDubbo({
      application: { name: providerName, metadataType: 'remote' },
      registry: { fixture: { address, pollIntervalMs: 100 } },
      protocol: { tri: { host: '127.0.0.1', port, advertisedPort: blocked } }
    })
    const actual = createDubbo({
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
    fake.publish(service, implementation('unroutable'), {
      group,
      version: serviceVersion,
      weight: 10_000
    })
    actual.publish(service, implementation('restored'), {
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
      const client = app.reference(service, options)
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
    cut.on('session', (session) => session.on('error', () => undefined))
    cut.on('stream', (stream) => {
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
      createDubbo({
        application: { name, metadataType: 'remote' },
        registry: { fixture: { address, pollIntervalMs: 100 } },
        protocol: { tri: { host: '127.0.0.1', ...protocol } }
      })
    const bad = fixture(group, { port: 0, advertisedPort: ports[0] })
    const good = fixture(group, { port: ports[1] })
    const app = createDubbo({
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
    bad.publish(service, {}, names)
    good.publish(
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
      names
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
      const unsafe = app.reference(service, { ...names, retries: 1 })
      await assert.rejects(unsafe.unary({ text: 'once' }, { waitForReady: true }))
      assert.equal(cuts, 1)
      assert.equal(goodCalls, 0)
      await eventually(recovered)
      const safe = app.reference(service, {
        ...names,
        retries: 1,
        idempotent: true
      })
      assert.equal((await safe.unary({ text: 'retry' })).text, 'good:retry')
      assert.equal(cuts, 2)
      assert.equal(goodCalls, 1)
      await eventually(recovered)
      const stream = app.reference(service, {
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
      const committed = app.reference(service, {
        ...names,
        retries: 1,
        idempotent: true
      })
      await assert.rejects(committed.unary({ text: 'headers-received' }))
      assert.equal(cuts, 4)
      assert.equal(goodCalls, 1)
      await eventually(recovered)
      failureMode = 'refuse'
      const refused = app.reference(service, { ...names, idempotent: false })
      assert.equal(
        (await refused.unary({ text: 'not-processed' })).text,
        'good:not-processed'
      )
      assert.equal(cuts, 5)
      assert.equal(goodCalls, 2)
      const direct = app.reference(service, {
        ...names,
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
  const upstream = createPromiseClient(service, createTripleTransport({ baseUrl: backend }), {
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
  const app = createDubbo({
    application: { name: `${name}-consumer` },
    registry,
    configCenter: { registry: 'fixture', group: name, configFile },
    connection: { failureThreshold: 10 }
  })
  const quarantine = createDubbo({
    application: { name: `${name}-quarantine` },
    connection: { recoveryInitialDelayMs: 5000 }
  })
  const advertised = createDubbo({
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
    const client = (urls = [primary, backend], idempotent = true) => app.reference(service, {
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

    const backedOff = app.reference(service, {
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
    assert.ok(app.releaseReference(backedOff))
    await released
    assert.equal(attempted.get('backoff-released'), 1)

    await advertised.start()
    const providerDefaults = advertised.reference(service, {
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
    const restricted = quarantine.reference(service, {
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
  const app = createDubbo({
    application: { name: group + '-client' },
    registry,
    observableOptions: { enable: true, configuration: { metricReader } },
    onEvent: (event) => events.push(event)
  })
  let published
  try {
    peer.listen(0, '127.0.0.1')
    await once(peer, 'listening')
    published = createDubbo({
      application: { name: group, metadataType: 'remote' },
      registry,
      protocol: {
        tri: { host: '127.0.0.1', port: 0, advertisedPort: peer.address().port }
      }
    })
    published.publish(service, {}, identity)
    await published.start()
    const client = app.reference(service, {
      ...identity,
      check: true,
      timeoutMs: 1500,
      idempotent: false,
      retries: 0,
      retryBackoffMs: 10_000
    })
    await app.start()
    const call = (mode) => ({ headers: { 'x-retry-fixture': mode } })
    for (const mode of ['once', 'goaway']) {
      assert.equal((await client.unary({ text: mode }, call(mode))).text, mode)
      assert.equal(attempts.get(mode), 2)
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
    const unroutable = app.reference(service, {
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
    const provider = createDubbo({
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
    const consumer = createDubbo({ application: { name: app + '-client' }, ...options })
    const registry = await createRegistry(registryConfig(address, 100))
    const implementation = {
      unary(input, context) {
        context.responseHeader.set('x-provider-budget', String(context.timeoutMs()))
        return { ...input, text: `js:${input.text}` }
      }
    }
    provider.publish(service, implementation, names('immediate'))
    provider.publish(service, implementation, {
      ...names('later'),
      delayMs: 3000,
      deprecated: true,
      retries: 1,
      parameters: { 'test.service': 'delayed' },
      methods: { unary: { timeoutMs: 2300, retries: 0, weight: 25, parameters: { 'test.method': 'selected' } } }
    })
    provider.publish(service, implementation, { ...names('direct'), register: false })
    provider.publish(service, implementation, { ...names('disabled'), export: false })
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
      const direct = (name) => consumer.reference(service, { ...names(name), url: origin })
      await assert.rejects(direct('later').unary({ text: 'unpublished' }), { code: Code.Unimplemented })
      assert.equal((await direct('direct').unary({ text: 'private' })).text, 'js:private')
      await assert.rejects(direct('disabled').unary({ text: 'disabled' }), { code: Code.Unimplemented })
      const discovered = consumer.reference(service, { ...names('later'), application: app })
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
      assert.equal((await consumer.reference(service, names('immediate')).unary({ text: 'still-active' })).text, 'js:still-active')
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
  const provider = createDubbo({
    application: { name: `dj-cancel-export-${suffix}` },
    protocol: { tri: { host: '127.0.0.1', port: 0 } }
  })
  provider.publish(service, { unary: (input) => input }, { delayMs: 30_000 })
  try {
    await provider.start()
    const origin = `http://127.0.0.1:${provider.address().port}`
    const direct = createPromiseClient(service, createTripleTransport({ baseUrl: origin }))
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
    const provider = createDubbo({
      application: { name, metadataType: 'remote' },
      registry,
      configCenter: { registry: 'fixture', configFile },
      protocol: { tri: { host, port: 0 } }
    })
    const duplicate = createDubbo({
      application: { name: `${name}-duplicate` },
      registry,
      configCenter: { registry: 'fixture', configFile, group: name },
      protocol: { tri: { host, port: 0 } }
    })
    duplicate.publish(service, { unary: (value) => value })
    duplicate.publish(service, { unary: (value) => value }, identity)
    const consumer = createDubbo({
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
    provider.publish(
      service,
      {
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
    provider.publish(
      service,
      { unary: (input) => ({ ...input, text: `explicit:${input.text}` }) },
      { ...explicitIdentity, deprecated: false, retries: 1, methods: { unary: { retries: 3 } } }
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
          `${prefix}.retries=2`,
          `${prefix}.weight=3`,
          `${prefix}.Unary.timeout=1200`,
          `${prefix}.Unary.retries=4`,
          `${prefix}.Unary.retry=false`,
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
      const explicit = consumer.reference(service, explicitIdentity)
      assert.equal((await explicit.unary({ text: 'scope' })).text, 'explicit:scope')
      const [explicitEndpoint] = await consumer.subscribe(service, explicitIdentity).ready(2500)
      assert.equal(explicitEndpoint.service.params.deprecated, 'false')
      assert.equal(explicitEndpoint.service.params.retries, '1')
      assert.equal(explicitEndpoint.service.params['Unary.retries'], '3')
      await assert.rejects(duplicate.start(), /duplicate Triple service/)
      assert.equal(duplicate.address(), undefined)
      const params = endpoint.service.params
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

      const client = consumer.reference(service, identity)
      const first = client.unary({ text: 'hold' }, { timeoutMs: 5000 })
      void first.catch(() => undefined)
      await Promise.race([enteredGate, first])
      await assert.rejects(client.unary({ text: 'excess' }), {
        code: Code.ResourceExhausted
      })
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
    const consumer = createDubbo({
      application: { name: `${name}-consumer` },
      registry: { fixture: { address, pollIntervalMs: 100 } },
      configCenter: { registry: 'fixture', configFile, routes: true },
      observableOptions: { enable: true, configuration: { metricReader } }
    })
    const alternate = createDubbo({
      application: { name: `${name}-alternate`, metadataType: 'remote' },
      registry: { fixture: { address, pollIntervalMs: 100 } },
      protocol: { tri: { host, port: 0 } }
    })
    alternate.publish(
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
    const client = consumer.reference(service, { check: true })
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
      const next = consumer.reference(service, { check: true })
      assert.equal(
        (await next.unary({ text: 'scope' }, { timeoutMs: 3000 })).text,
        'alternate:scope'
      )
      const explicit = consumer.reference(service, identity)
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
      provider = createDubbo({
        application: { name },
        protocol: { tri: { host: '127.0.0.1', port: 0, tls: { key, cert } } }
      })
      provider.publish(
        service,
        { unary: (input) => ({ ...input, text: `js:${input.text}` }) },
        jsIdentity
      )
      await provider.start()
      const jsOrigin = `https://127.0.0.1:${provider.address().port}`
      const jsUrl = `tri://127.0.0.1:${provider.address().port}?ssl-enabled=true`
      consumer = createDubbo({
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
      const client = consumer.reference(service, options)
      const hessian = consumer.referenceJava(legacy, { encoding: 'wrapper' })
      const json = consumer.referenceJava(legacy, { encoding: 'http-json' })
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
      const alias = consumer.reference(
        { ...service, typeName: `${service.typeName}.Alias` },
        { url: javaUrl }
      )
      assert.equal((await alias.unary({ text: 'alias' })).text, 'java:alias')
      const ipv6 = consumer.subscribe(service, { url: 'tri://[::1]' })
      assert.equal(ipv6.current()[0].url, 'http://[::1]:50051')
      ipv6.close()

      const explicit = consumer.reference(service, { ...options, url: jsOrigin })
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
      const next = consumer.reference(service, options)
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
    const decoy = createDubbo({
      application: { name: decoyName, metadataType: 'remote' },
      registry,
      protocol: { tri: { host: '127.0.0.1', port: 0 } }
    })
    decoy.publish(
      service,
      { unary: ({ text }) => ({ text: `decoy:${text}` }) },
      identity
    )
    const reader = (name) =>
      createDubbo({
        application: { name },
        registry,
        configCenter: { registry: 'fixture', configFile }
      })
    const checked = reader(`${group}-checked`)
    const eager = reader(`${group}-eager`)
    const required = checked.reference(service, identity)
    const released = checked.reference(service, identity)
    assert.equal(checked.releaseReference(released), true)
    const lazy = eager.reference(service, { ...identity, check: false })
    const explicit = eager.reference(service, {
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
        const app = createDubbo({
          application: { name: group },
          registry: { fixture: { address } },
          configCenter: { registry: 'fixture', configFile },
          connection: { connectTimeoutMs: 8000 },
          protocol: { tri: { host: '127.0.0.1', port: 0 } }
        })
        try {
          app.publish(service, { unary: (input) => input })
          app.reference(service, {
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
  const peer = createDubbo({
    application: { name: `${name}-busy` },
    protocol: { tri: { host: '127.0.0.1', port: 0 } }
  })
  peer.publish(service, {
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
  const consumer = createDubbo({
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
    const holder = consumer.reference(service, { ...identity, url: urls })
    const routing = { ...identity, url: urls, loadbalance: 'leastactive' }
    const dialing = consumer.reference(service, routing)
    const dispatched = consumer.reference(service, routing)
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
    const sample = consumer.reference(service, responsePolicy)
    await sample.unary({ text: 'slow sample' }, { endpoint: primary })
    await sample.unary({ text: 'fast sample' }, { endpoint: alternate })
    const chooser = consumer.reference(service, responsePolicy)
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
  const providers = ['first', 'second'].map((name) => createDubbo({
    application: { name: `${app}-${name}` },
    protocol: { tri: { host: '127.0.0.1', port: 0 } }
  }))
  let release
  let entered
  const held = new Promise((resolve) => { release = resolve })
  const started = new Promise((resolve) => { entered = resolve })
  for (const [index, provider] of providers.entries()) provider.publish(service, {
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
  const consumer = createDubbo({ application: { name: app }, reference: { headers: { 'x-base': 'base' } } })
  let pending
  try {
    await Promise.all(providers.map((provider) => provider.start()))
    const urls = providers.map((provider) => `http://127.0.0.1:${provider.address().port}`)
    const client = consumer.reference(service, {
      url: [urls[0], urls[1], urls[0]],
      lazy: false,
      sticky: false,
      methods: { Unary: { loadbalance: 'leastactive' }, unary: { headers: { 'x-policy': 'method' } } }
    })
    await consumer.start()
    await eventually(() => consumer.connectionStatus().some(({ state }) => state === 'idle'))
    assert.equal(consumer.subscribe(service, { url: [urls[0], urls[1], urls[0]] }).current().length, 2)
    const raw = createPromiseClient(service, createTripleTransport({ baseUrl: urls[0] }))
    await assert.rejects(raw.unary({ text: 'deadline' }), { code: Code.DeadlineExceeded })
    assert.equal((await client.unary({ text: 'header' }, { endpoint: urls[0], headers: { 'x-policy': 'call' } })).text, '0:call')
    await assert.rejects(client.unary({ text: 'unknown' }, { endpoint: 'http://127.0.0.1:1' }), { code: Code.Unavailable })
    pending = client.unary({ text: 'block' }, { endpoint: urls[0] })
    await started
    await assert.rejects(client.unary({ text: 'saturated' }, { endpoint: urls[0] }), { code: Code.ResourceExhausted })
    assert.equal((await client.unary({ text: 'idle' })).text, '1:method')
    release()
    await pending
    const speed = consumer.reference(service, { url: urls, loadbalance: 'shortestresponse' })
    for (const endpoint of urls) await speed.unary({ text: 'slow' }, { endpoint })
    assert.equal((await speed.unary({ text: 'fast' })).text, '1:fast')
    await client.unary({ text: 'sticky' }, { endpoint: urls[1], sticky: true })
    assert.equal((await client.unary({ text: 'sticky' }, { sticky: true })).text, '1:method')
    const hash = consumer.reference(service, { url: urls, loadbalance: 'consistenthash' })
    const placements = new Set()
    for (let i = 0; i < 24; i++) {
      const options = { hashKey: `tenant-${i}` }
      const first = await hash.unary({ text: 'hashed' }, options)
      const second = await hash.unary({ text: 'hashed' }, options)
      assert.equal(first.text, second.text)
      placements.add(first.text)
    }
    assert.equal(placements.size, 2)
    const unresolved = consumer.reference(service, { application: 'not-present' })
    await assert.rejects(unresolved.unary({ text: 'fail-early' }, { waitForReady: false }), { code: Code.Unavailable })
    const unreachable = `http://127.0.0.1:${await freePort()}`
    const failover = consumer.reference(service, {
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
  const provider = createDubbo({
    application: { name: `${name}-node` },
    protocol: { tri: { host: '127.0.0.1', port: 0 } }
  })
  let entered
  let release
  const started = new Promise((resolve) => { entered = resolve })
  const blocked = new Promise((resolve) => { release = resolve })
  provider.publish(service, {
    async unary(input) {
      if (input.text === 'hold') {
        entered()
        await blocked
      }
      return { ...input, text: `node:${input.text}` }
    }
  }, identity)
  const consumer = createDubbo({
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
    const reference = (options) => consumer.reference(service, { ...direct, ...options })
    const warm = consumer.reference(service, { ...identity, application: name })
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
      excludedEndpoints: [nodeOrigin], methods: { Unary: { excludedEndpoints: [javaOrigin] } }
    })
    await assert.rejects(withExclusions.unary({ text: 'excluded' }), { code: Code.Unavailable })
    await assert.rejects(firstAvailable.unary({ text: 'blocked-pin' }, {
      endpoint: javaOrigin, excludedEndpoints: [javaOrigin], waitForReady: true
    }), { code: Code.Unavailable })

    const prefer = createDubbo({ application: { name: `${name}-prefer` } })
    try {
      await prefer.start()
      const weighted = prefer.reference(service, {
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
  const provider = createDubbo({
    application: { name: `${group}-js`, metadataType: 'remote' },
    registry,
    protocol: { tri: { host: '127.0.0.1', port: 0 } }
  })
  const app = createDubbo({ application: { name: `${group}-client` }, registry })
  provider.publish(service, { unary: (request) => ({ text: `js:${request.text}` }) }, {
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
    const configured = app.reference(service, identity)
    const key = { hashKey: 'tenant' }
    const replies = []
    for (let index = 0; index < 4; index++)
      replies.push((await configured.unary({ text: 'advertised' }, key)).text)
    assert.notEqual(replies[0], replies[1])
    assert.deepEqual(replies.slice(2), replies.slice(0, 2))

    const policy = app.reference(service, { ...identity, methods: { unary: { loadbalance: 'consistenthash' } } })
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
  const app = createDubbo({
    application: { name: `${group}-client` },
    registry
  })
  const jsGroup = `${group}-js`
  const jsProvider = createDubbo({
    application: { name: jsGroup, metadataType: 'remote' },
    registry,
    protocol: { tri: { host, port: 0 } }
  })
  const key = 'lb_adaptive'
  const requested = []
  jsProvider.publish(service, {
    unary(input, context) {
      requested.push(context.requestHeader.get(key))
      return { ...input, text: `js:${input.text}` }
    }
  }, { group: jsGroup, version: serviceVersion })
  jsProvider.publish(service, {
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
    const idl = app.reference(service, identity)
    const hessian = app.referenceJava(legacy, { ...identity, encoding: 'wrapper' })
    const json = app.referenceJava(legacy, { ...identity, encoding: 'http-json' })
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
  const app = createDubbo({ application: { name } })
  const provider = (index) => {
    const server = createDubbo({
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
    server.publish(service, {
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
    const client = app.reference(service, layout)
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

    const local = app.reference(service, layout)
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
  const provider = createDubbo({
    application: { name: app },
    protocol: { tri: { host: '127.0.0.1', port: 0 } }
  })
  const consumer = createDubbo({ application: { name: app + '-client' } })
  let entered
  let release
  const started = new Promise((resolve) => { entered = resolve })
  const held = new Promise((resolve) => { release = resolve })
  const handled = []
  provider.publish(service, {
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
    const client = consumer.reference(service, {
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

test(
  'Java-style consumer actives changes admission for live and queued Triple streams',
  { timeout: 65_000 },
  async () => {
    const address = zookeeperAddress
    const group = `dj-actives-config-${suffix}`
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
    const app = createDubbo({
      application: { name: appName },
      registry,
      configCenter: { registry: 'fixture', configFile }
    })
    const client = app.reference(service, {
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
      const contents = Buffer.from(`${property}.actives=${value}`)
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
        'dubbo.consumer.actives=0'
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
    createDubbo({
      application: { name: group, metadataType: 'remote' },
      registry,
      protocol: { tri: { host: '127.0.0.1', ...protocol } }
    })
  const limited = publish({ port: 0, advertisedPort: ports[0] })
  const standby = publish({ port: ports[1] })
  const app = createDubbo({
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
  limited.publish(service, {}, names)
  standby.publish(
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
    const client = app.reference(service, {
      ...names,
      loadbalance: 'roundrobin'
    })
    stream = client.serverStream({ text: 'first' })[Symbol.asyncIterator]()
    assert.equal((await stream.next()).value.text, 'limited:first')
    const direct = app.reference(service, { ...names, url: limitedUrl })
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

    const ready = app.reference(service, {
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
    const released = app.reference(service, { ...names, url: limitedUrl, waitForReady: true })
    const abandoned = assert.rejects(released.unary({ text: 'released' }), {
      code: Code.FailedPrecondition
    })
    void abandoned.catch(() => undefined)
    await delay(30)
    assert.equal(app.releaseReference(released), true)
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
    app = createDubbo({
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
    const first = app.reference(service, identity)
    const next = app.reference(service, { ...identity, waitForReady: true, maxPendingCalls: 1 })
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
  const app = createDubbo({
    application: { name: `dj-capacity-goaway-${suffix}` },
    connection: { maxConnections: 1, maxConcurrentCallsPerConnection: 2, recoveryInitialDelayMs: 10_000 }
  })
  try {
    peer.listen(0, '127.0.0.1')
    await once(peer, 'listening')
    await app.start()
    const client = app.reference(service, {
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
  const app = createDubbo({
    application: { name: `dj-deadline-${suffix}` },
    connection: { connectTimeoutMs: 2_000 }
  })
  try {
    downstream.listen(0, '127.0.0.1')
    await once(downstream, 'listening')
    await app.start()
    const client = app.reference(service, {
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
    const provider = createDubbo({
      application: { name: group, metadataType: 'remote' },
      registry,
      protocol: { tri: { host: '127.0.0.1', port: 0 } }
    })
    const stopped = new Set()
    provider.publish(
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
    const consumer = createDubbo({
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
    const client = consumer.reference(service, { ...identity, check: true })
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
      const app = createDubbo({
        application: { name: `checked-reference-${scheme}-${suffix}` },
        protocol: { tri: { host: '127.0.0.1', port: 0 } },
        connection: { connectTimeoutMs: 150 }
      })
      app.publish(service, { unary: (request) => request })
      const options = {
        url: `${scheme}://127.0.0.1:${port}`,
        check: true,
        timeoutMs: 1500
      }
      if (scheme === 'https') {
        app.referenceJava(legacy, { ...options, encoding: 'http-json' })
      } else app.reference(service, options)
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
    const app = createDubbo({
      application: { name, metadataType: 'remote' },
      registry,
      protocol: { tri: { host: '127.0.0.1', port: 0, advertisedPort } }
    })
    app.publish(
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
  const standby = createDubbo({
    application: { name: `${name}-standby` },
    protocol: { tri: { host: '127.0.0.1', port: 0 } }
  }).publish(service, { unary: (input) => input })
  const consumer = createDubbo({
    application: { name: `${name}-consumer` },
    registry,
    connection: {
      maxConnections: 1,
      connectTimeoutMs: 220,
      recoveryInitialDelayMs: 60,
      recoveryMaxDelayMs: 240
    }
  })
  const client = consumer.reference(service, { ...options, check: true })
  try {
    downstream.listen(0, '127.0.0.1')
    await once(downstream, 'listening')
    const { port } = downstream.address()
    replacement = provider(port)
    await Promise.all([original.start(), standby.start()])
    const standalone = consumer.reference(service, {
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
    const app = createDubbo({
      application: { name: `checked-capacity-${id}-${suffix}` },
      protocol: { tri: { host: '127.0.0.1', port: 0 } }
    })
    return app.publish(service, {
      unary: (input) => ({ ...input, text: `${id}:${input.text}` })
    })
  })
  const consumer = createDubbo({
    application: { name: `checked-capacity-consumer-${suffix}` },
    connection: { maxConnections: 1 }
  })
  try {
    await Promise.all(providers.map((app) => app.start()))
    const clients = providers.map((app) =>
      consumer.reference(service, {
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
  const app = createDubbo({
    application: { name: `closing-at-start-${suffix}` },
    protocol: { tri: { host: '127.0.0.1', port: 0 } },
    connection: { connectTimeoutMs: 8000 }
  })
  try {
    downstream.listen(0, '127.0.0.1')
    await once(downstream, 'listening')
    app.publish(service, { unary: (request) => request })
    app.reference(service, {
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
    const consumer = createDubbo({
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
    const client = consumer.reference(service, { ...identity, check: true })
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
  const app = createDubbo({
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
    const client = app.reference(service, {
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
    const json = app.referenceJava(legacy, { ...identity, url: jsonUrl, encoding: 'http-json' })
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
    const consumer = createDubbo({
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
      const client = consumer.reference(service, {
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
        .reference(service, { ...identity, url: old.url })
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
      const consumer = createDubbo({
        application: { name: group + '-consumer' },
        ...registry,
        onEvent: (event) => load?.observe('consumer', event)
      })
      const candidate = createDubbo({
        application: { name: jsName, metadataType: 'remote' },
        ...registry,
        protocol: { tri: { host, port: 0, httpJson: false } },
        onEvent: (event) => load?.observe('candidate', event)
      })
      const received = new Set()
      let duplicates = 0
      candidate.publish(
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
        const client = consumer.reference(service, {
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
  const app = createDubbo({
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
  app.publish(service, {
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
    app = createDubbo({
      application: { name: `${name}-consumer` },
      registry: { fixture: { address: zookeeperAddress, pollIntervalMs: 100 } },
      discovery: { requireTls: true },
      connection: { tls: { ca: [] }, recoveryInitialDelayMs: 3000 },
      reference: { tls: sharedTls }
    })
    const trusted = app.reference(service, {
      application: name, ...identity, ...check
    })
    const hessian = app.referenceJava(legacy, { ...identity, ...check, url, encoding: 'wrapper' })
    const json = app.referenceJava(legacy, {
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

    const wrongName = app.reference(service, {
      ...identity, url, tls: { ca, servername: 'wrong.dubbo-test.local' }
    })
    await assert.rejects(wrongName.unary({ text: 'wrong name' }), hasCause('ERR_TLS_CERT_ALTNAME_INVALID'))
    assert.equal(app.status().ready, true)
    assert.equal((await trusted.unary({ text: 'still trusted' })).text, 'java:still trusted')
    const failed = () => app.connectionStatus().filter(({ retryAt, httpVersion }) => retryAt && httpVersion === '2')
    assert.equal(failed().length, 1)
    app.releaseReference(wrongName)
    assert.equal(failed().length, 0)

    const inheritedTls = { servername: hostname }
    const inherited = app.reference(service, { ...identity, url, tls: inheritedTls })
    const jsonInherited = app.referenceJava(legacy, {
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
    mutual = createDubbo({
      application: { name: `${name}-mutual` },
      protocol: { tri: {
        host: '127.0.0.1', port: 0,
        tls: { key, cert, ca: clientCert, requestCert: true, rejectUnauthorized: true }
      } }
    })
    let executions = 0
    mutual.publish(service, { unary(input) { executions++; return input } }, identity)
    await mutual.start()
    const target = { ...identity, url: `https://127.0.0.1:${mutual.address().port}` }
    const withIdentity = app.reference(service, {
      ...target, tls: { ...sharedTls, cert: clientCert, key: clientKey }
    })
    const withoutIdentity = app.reference(service, target)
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
      provider = java(
        'provider',
        zookeeperAddress,
        name,
        'local',
        String(await freePort()),
        name,
        file('provider.pem'),
        file('provider.key')
      )
      await provider.waitFor('DISCOVERY_READY')
      const consumer = createDubbo({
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
      const client = consumer.reference(service, identity)
      const javaClient = consumer.referenceJava(legacy, {
        ...identity,
        encoding: 'http-json'
      })
      await consumer.start()
      assert.equal(
        (await client.unary({ text: 'tls', count })).text,
        'java:tls'
      )
      assert.equal(await javaClient.describe('TLS', 2), 'TLS:2')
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
        const invalid = createDubbo({
          application: { name: name + '-invalid' },
          connection: { tls }
        })
        applications.push(invalid)
        invalid.reference(service, { url: endpoint.url, check: true })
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
      const direct = createDubbo({ application: { name: name + '-direct' } })
      applications.push(direct)
      const directClient = direct.referenceJava(legacy, referenceOptions)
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
      const jsonConsumer = createDubbo({
        application: { name: name + '-json' },
        connection: {
          maxConnections: 1,
          recoveryInitialDelayMs: 80,
          recoveryMaxDelayMs: 320
        }
      })
      applications.push(jsonConsumer)
      const trusted = jsonConsumer.referenceJava(legacy, jsonOptions)
      const handshake = once(jsonServer, 'secureConnection')
      await jsonConsumer.start()
      await handshake
      assert.equal(jsonRequests, 0)
      const untrusted = jsonConsumer.referenceJava(legacy, {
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
      assert.ok(jsonConsumer.releaseReference(untrusted))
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

      const checked = createDubbo({ application: { name: name + '-checked' } })
      applications.push(checked)
      checked.referenceJava(legacy, jsonOptions)
      checked.referenceJava(legacy, untrustedOptions)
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
      const noIdentity = createDubbo({
        application: { name: name + '-no-identity' }
      })
      applications.push(noIdentity)
      noIdentity.referenceJava(legacy, mutualOptions)
      await assert.rejects(
        noIdentity.start(),
        hasCause('ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED')
      )
      const mutual = createDubbo({ application: { name: name + '-mutual' } })
      applications.push(mutual)
      mutual.referenceJava(legacy, {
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
      jsProvider = createDubbo({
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
      const jsConsumer = createDubbo({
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
      jsProvider.publish(service, { unary: (request) => request }, jsIdentity)
      await jsProvider.start()
      assert.equal(jsProvider.address().secure, false)
      const jsClient = jsConsumer.reference(service, jsIdentity)
      await jsConsumer.start()
      const [ingressEndpoint] = await jsConsumer
        .subscribe(service, jsIdentity)
        .ready()
      assert.equal(new URL(ingressEndpoint.url).protocol, 'https:')
      assert.equal(Number(new URL(ingressEndpoint.url).port), ingressPort)
      assert.equal((await jsClient.unary({ text: 'ingress' })).text, 'ingress')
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
    app = createDubbo({
      application: { name: `dj-native-tls-${suffix}` },
      protocol: { tri: {
        host: '127.0.0.1', port: 0, httpJson: false,
        tls: { key, cert, ca: clientCert, requestCert: true, rejectUnauthorized: true, unknownProtocolTimeout: 2000 }
      } },
      shutdownTimeoutMs: 4000,
      onEvent: (event) => events.push(event)
    })
    app.publish(service, {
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
    const client = createPromiseClient(service, transport)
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
    app = createDubbo({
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
    app.publish(service, {
      async *serverStream(input) {
        yield input
        await held
        yield { text: 'finished' }
      }
    })
    app.publish(service, {}, { group: 'secondary', protocol: 'secondary' })
    app.publish(service, {}, { group: 'plain', protocol: 'plain' })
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
    const client = createPromiseClient(service, transport)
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
      const app = createDubbo({
        application: { name: group, metadataType: 'local' },
        registry,
        protocol: { tri: { host: '127.0.0.1', port: 0, tls } }
      })
      apps.push(app)
      app.publish(service, {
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
    const consumer = createDubbo({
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
    const client = consumer.reference(service, identity)
    const [initialEndpoint] = await consumer.subscribe(service, identity).ready(5000)
    const direct = consumer.reference(service, { ...identity, url: initialEndpoint.url })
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
    provider = createDubbo({
      application: { name: `dj-client-pending-${suffix}` },
      protocol: { tri: { host: '127.0.0.1', port: 0, tls: { key, cert } } }
    })
    provider.publish(service, {
      unary(input) {
        handled.push(input.text)
        return input
      }
    })
    blackhole.listen(0, '127.0.0.1')
    await once(blackhole, 'listening')
    let dials = 0
    const events = []
    consumer = createDubbo({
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
    const client = consumer.reference(service, {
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
    consumer = createDubbo({
      application: { name: `dj-json-rotation-${suffix}` },
      connection: { tls: { ca, servername: hostname }, maxConnections: 1 }
    })
    await consumer.start()
    const client = consumer.referenceJava(legacy, {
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
          provider = createDubbo({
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
          provider.publish(service, {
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
          consumer = createDubbo({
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
          const client = consumer.reference(service, identity)
          const json = consumer.referenceJava(legacy, {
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
    const app = createDubbo({
      application: { name: group + '-' + label, metadataType: 'remote' },
      protocol: { tri: { host: '127.0.0.1', port: 0 } },
      registry
    })
    app.publish(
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
  const consumer = createDubbo({
    application: { name: group + '-consumer' },
    registry
  })
  try {
    await Promise.all([stable.start(), canary.start(), consumer.start()])
    const identity = { group, version: serviceVersion }
    const addresses = consumer.subscribe(service, identity)
    await eventually(() => addresses.current().length === 2)
    const client = consumer.reference(service, {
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
      const app = createDubbo({
        application: { name, metadataType: 'remote' },
        protocol: { tri: { host, port: 0 } },
        registry
      })
      app.publish(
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
    const consumer = createDubbo({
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
      const client = consumer.reference(service, { ...identity, check: true })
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
  const consumer = createDubbo({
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
    advertiser = createDubbo({
      application: { name: group + '-old', metadataType: 'remote' },
      registry,
      protocol: { tri: { host: '127.0.0.1', port: 0, advertisedPort: oldPort } }
    }).publish(service, {}, identity)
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
    const client = consumer.reference(service, { ...identity, cluster: 'failfast' })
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
    const released = consumer.reference(service, identity)
    const abandoned = assert.rejects(
      released.unary({ text: 'release-before-send' }, { timeoutMs: 1500 }),
      { code: Code.FailedPrecondition }
    )
    void abandoned.catch(() => undefined)
    await waitForSlots(2)
    await delay(0)
    assert.equal(consumer.releaseReference(released), true)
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
    const wrapper = consumer.referenceJava(legacy, { ...identity, encoding: 'wrapper' })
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
    const peer = createDubbo({
      application: { name: group + '-js', metadataType: 'remote' },
      protocol: { tri: { host: '127.0.0.1', port: 0 } },
      registry
    })
    let jsExecutions = 0
    peer.publish(service, {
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
    const consumer = createDubbo(consumerOptions)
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
      const client = consumer.reference(service, { ...identity, maxPendingCalls: 1 })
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
        const checked = createDubbo({
          ...consumerOptions,
          application: { name: group + '-checked' }
        })
        checked.reference(service, { ...identity, check: true, checkTimeoutMs: 14_000 })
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
    const provider = createDubbo({
      application: { name, metadataType: 'remote' },
      protocol: { tri: { host: '127.0.0.1', port: 0 } },
      registry
    })
    const consumer = createDubbo({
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
    provider.publish(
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
      const unused = consumer.reference(service, {
        check: true,
        url: 'http://127.0.0.1:' + (await freePort())
      })
      assert.equal(consumer.releaseReference(unused), true)
      const first = consumer.reference(service, { ...identity, check: true })
      const shared = consumer.reference(service, identity)
      const javaClient = consumer.referenceJava(legacy, {
        url: 'http://127.0.0.1:' + (await freePort()),
        encoding: 'http-json'
      })
      assert.equal(consumer.releaseReference(javaClient), true)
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
      assert.equal(provider.releaseReference(first), false)
      assert.equal(consumer.releaseReference(first), true)
      assert.equal(consumer.releaseReference(first), false)
      await assert.rejects(
        first.unary({ text: 'new' }),
        (error) => error.code === Code.FailedPrecondition
      )
      assert.equal(consumer.status().subscriptions, 1)
      assert.equal(consumer.status().references.length, 0)
      assert.equal(consumer.status().routingRules, 5)
      assert.equal((await shared.unary({ text: 'shared' })).text, 'shared')
      assert.equal(consumer.releaseReference(shared), true)
      assert.equal(consumer.status().subscriptions, 0)
      assert.equal(consumer.status().routingRules, 0)
      assert.equal(consumer.status().registries.main.instances.current, 0)
      assert.equal(consumer.status().registries.main.mappings.current, 0)
      assert.equal(consumer.connectionStatus()[0].activeCalls, 1)
      finish()
      assert.equal((await call).text, 'admitted')
      assert.deepEqual(consumer.connectionStatus(), [])
      const streaming = consumer.reference(service, identity)
      const stream = streaming
        .serverStream({ text: 'stream start' })
        [Symbol.asyncIterator]()
      assert.equal((await stream.next()).value.text, 'stream start')
      assert.equal(consumer.releaseReference(streaming), true)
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
      const provider = createDubbo({
        application: { name: application },
        protocol: { tri: { host: '127.0.0.1', port: 0 } },
        registry: { [registryId]: registry[registryId] }
      })
      provider.publish(service, { unary: () => ({ text: label }) }, { group })
      return provider
    }
    const first = provide(old, 'left', 'first')
    const other = provide(old, 'right', 'other')
    const next = provide(replacement, 'left', 'replacement')
    const errors = []
    const consumer = createDubbo({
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
      const left = consumer.reference(service, leftOptions)
      const right = consumer.reference(service, rightOptions)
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
      assert.equal(consumer.releaseReference(right), true)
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
    const consumer = createDubbo({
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
      const client = consumer.reference(service, selection)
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
    createDubbo({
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
    downstream.publish(service, { unary: (value) => value })
    await downstream.start()
    const dependency = gateway.reference(service, { url: origin(downstream) })
    gateway.publish(service, {
      async unary(value) {
        entered()
        await gate
        return dependency.unary(value)
      }
    })
    await gateway.start()
    await consumer.start()
    const client = consumer.reference(service, { url: origin(gateway) })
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
  const publisher = createDubbo({
    application: { name },
    registry: scoped,
    protocol: { tri: { host: '127.0.0.1', port: 0 } }
  })
  const reader = createDubbo({
    application: { name: `reader-${suffix}` },
    registry: scoped
  })
  for (const id of Object.keys(scoped)) {
    publisher.publish(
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
    const provider = createDubbo({
      application: { name, metadataType: 'remote' },
      registry,
      protocol: { tri: { host: '127.0.0.1', port: 0 } }
    })
    const reader = createDubbo({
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
    provider.publish(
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
      const client = reader.reference(service, {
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
      const direct = reader.reference(service, { timeoutMs: 1500 })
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
    const app = createDubbo({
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
    const consumer = createDubbo({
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

      consumer = createDubbo({
        application: { name: `${app}-consumer` },
        registry: { main: runtime }
      })
      const client = consumer.reference(service, {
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
    const invalid = createDubbo({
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
    const reader = createDubbo({
      application: { name: `${name}-reader` },
      registry,
      configCenter
    })
    const publisherName = `${name}-js`
    const publisher = createDubbo({
      application: { name: publisherName, metadataType: 'remote' },
      registry,
      configCenter,
      protocol: { tri: { host: '127.0.0.1', port: 0 } }
    })
    const zooKeeperGroup = `${publisherName}-zk`
    const nacosGroup = `${publisherName}-nacos`
    const implementation = { unary: ({ text }) => ({ text: `js:${text}` }) }
    publisher.publish(service, implementation, {
      group: zooKeeperGroup,
      version: serviceVersion
    })
    publisher.publish(service, implementation, {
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
      const client = reader.reference(service, identity)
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
      const publishedClient = reader.reference(service, {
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
      consumer = createDubbo({
        application: { name: `${name}-consumer` },
        registry,
        discovery: { maxStaleMs: 2500 },
        onError: () => {}
      })
      const identity = { group: name, version: serviceVersion }
      const client = consumer.reference(service, { ...identity, check: true })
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
      const direct = createPromiseClient(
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
    const jsProvider = createDubbo({
      application: { name: jsName, metadataType: 'remote' },
      registry,
      protocol: { tri: { host, port: 0, advertisedHost: host } },
      onEvent: (event) => providerEvents.push(event),
      onError: (error) => errors.push(error)
    })
    const jsConsumer = createDubbo({
      application: { name: `${jsName}-consumer` },
      registry,
      discovery: { maxStaleMs: 2500 },
      onEvent: (event) => consumerEvents.push(event),
      onError: (error) => errors.push(error)
    })
    jsProvider.publish(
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
      const client = jsConsumer.reference(service, selection)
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
      const critical = createDubbo({
        application: { name: name + '-required' },
        registry: { main: config }
      })
      applications.push(critical)
      await assert.rejects(critical.start(), /ZooKeeper connection timed out/)
      assert.equal(critical.status().registries.main.connect.state, 'failed')
      const registry = { main: { ...config, check: false } }
      const errors = []
      const provider = createDubbo({
        application: { name, metadataType: 'remote' },
        protocol: { tri: { host: '127.0.0.1', port: 0 } },
        registry,
        onError: (error) => errors.push(error)
      })
      const consumer = createDubbo({
        application: { name: name + '-reader' },
        registry
      })
      applications.push(provider, consumer)
      provider.publish(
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
            .reference(service, reference)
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
    const consumer = createDubbo({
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
        .reference(service, lookup)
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
    const consumer = createDubbo({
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
      const client = consumer.reference(service, { ...lookup, check: true })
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
      app = createDubbo({
        application: { name: jsName, metadataType: 'local' },
        registry: { main: { address, pollIntervalMs: 200 } },
        protocol: { tri: { host, port: 0 } }
      })
      const identity = (group) => ({ group, version: serviceVersion })
      app.publish(
        service,
        { unary: (message) => ({ ...message, text: 'js:' + message.text }) },
        identity(jsName)
      )
      const reference = app.reference(service, {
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
      provider = createDubbo({
        application: { name, metadataType: 'remote' },
        registry,
        protocol: { tri: { host: '127.0.0.1', port: 0 } }
      })
      const errors = []
      consumer = createDubbo({
        application: { name: name + '-client' },
        registry,
        discovery: { maxStaleMs: 600 },
        onError: (error) => errors.push(error)
      })
      provider.publish(service, { unary: (value) => value })
      await provider.start()
      await consumer.start()
      const selection = { application: name }
      const watch = consumer.subscribe(service, selection)
      const client = consumer.reference(service, selection)
      const [original] = await watch.ready()
      await delay(700)
      await eventually(
        () =>
          consumer.status().registries.main.instances.oldestSnapshotAgeMs < 350
      )
      assert.equal(consumer.status().registries.main.instances.current, 1)
      watchConsumer = createDubbo({
        application: { name: name + '-native-watch' },
        registry: { main: { ...registry.main, pollIntervalMs: 60_000 } },
        discovery: { maxStaleMs: 600 }
      })
      watchConsumer.reference(service, { ...selection, check: true })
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

function spawnJava(args, metadataAddress) {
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
      ...(args[0] === 'consumer-tls'
        ? [
            '-Dio.netty.handler.ssl.defaultEndpointVerificationAlgorithm=HTTPS',
            `-Djdk.net.hosts.file=${args[9]}`
          ]
        : []),
      '-cp',
      javaClasspath,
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
