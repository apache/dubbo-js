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
import { once } from 'node:events'
import { createServer } from 'node:http2'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { MethodKind, StringValue } from '@bufbuild/protobuf'
import { createDubbo, dubboNodeAdapter } from '@apachedubbo/dubbo-node'
import { createRpcMetrics } from '@apachedubbo/dubbo-observable'
import { createManualMetricReader } from './java/metric-reader.mjs'

// Optional loopback workload. Both sides run in this process, so CPU and RSS
// include the provider. Keep timings out of correctness gates.
const say = { name: 'Say', I: StringValue, O: StringValue, kind: MethodKind.Unary }
const service = {
  typeName: 'example.Profile',
  methods: {
    say,
    stream: { ...say, name: 'Stream', kind: MethodKind.ServerStreaming }
  }
}
const messages = 256
const handler = dubboNodeAdapter({
  routes(router) {
    router.service(service, {
      say(input) {
        return input
      },
      async *stream(input) {
        for (let index = 0; index < messages; index++) yield { value: input.value + '-' + index }
      }
    })
  }
})
let attempts = 0
const servers = [0, 1].map(() =>
  createServer((req, res) => {
    // Serial retries have a dedicated connection. Break only the first
    // request in each pair, leaving the next session able to complete it.
    if (req.headers['x-profile-retry'] && ++attempts % 2 === 1) {
      req.stream.on('error', () => {})
      req.resume()
      req.stream.session.destroy()
      return
    }
    handler(req, res)
  })
)
const app = createDubbo({ name: 'profile', connection: { health: { failureThreshold: 1000 } } })
const reader = createManualMetricReader()
const lag = monitorEventLoopDelay({ resolution: 10 })
const run = async (label, concurrency, batches, operation, round = 0) => {
  async function sample(count) {
    const durations = []
    await Promise.all(
      Array.from({ length: concurrency }, async (_, worker) => {
        for (let i = 0; i < count; i++) {
          const start = performance.now()
          await operation(worker + '-' + i)
          durations.push(performance.now() - start)
        }
      })
    )
    return durations
  }
  await sample(Math.max(2, Math.floor(batches / 4)))
  global.gc?.()
  const heap = process.memoryUsage().heapUsed
  lag.reset()
  lag.enable()
  const cpu = process.cpuUsage()
  const start = performance.now()
  const samples = await sample(batches)
  const elapsed = performance.now() - start
  const used = process.cpuUsage(cpu)
  lag.disable()
  global.gc?.()
  samples.sort((a, b) => a - b)
  console.log(
    JSON.stringify({
      label,
      round,
      concurrency,
      requests: samples.length,
      requestsPerSecond: Math.round((samples.length * 1000) / elapsed),
      p50Ms: samples[Math.floor(samples.length * 0.5)],
      p99Ms: samples[Math.floor(samples.length * 0.99)],
      cpuMicrosPerRequest: (used.system + used.user) / samples.length,
      eventLoopP99Ms: lag.percentile(99) / 1e6,
      rssBytes: process.memoryUsage().rss,
      heapDeltaBytes: process.memoryUsage().heapUsed - heap
    })
  )
}
try {
  await Promise.all(
    servers.map(async (server) => {
      server.on('session', (session) => session.on('error', () => {}))
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
    })
  )
  await app.start()
  const urls = servers.map((server) => 'http://127.0.0.1:' + server.address().port)
  const target = { url: urls[0] }
  const plain = app.reference(service, { target })
  const unary =
    (client, prefix = '') =>
    async (id) => {
      const value = prefix + id
      assert.equal((await client.say({ value })).value, value)
    }
  let entered = 0,
    finished = 0
  const withMiddleware = app.reference(service, {
    target,
    middleware: [
      async (ctx, next) => {
        entered++
        ctx.onFinish(() => finished++)
        await next()
      }
    ]
  })
  const withMetrics = app.reference(service, {
    target,
    observers: [createRpcMetrics({ metricReader: reader })]
  })
  const balanced = app.reference(service, { target: { url: urls }, loadBalance: 'roundRobin' })
  const unaryCases = Object.entries({ plain, withMiddleware, withMetrics, balanced })
  // Give each client a turn in every position to limit warm-up bias.
  for (let round = 0; round < unaryCases.length; round++) {
    for (const [label, client] of unaryCases.slice(round).concat(unaryCases.slice(0, round))) {
      await run(label, 16, 128, unary(client), round)
    }
  }
  assert.ok(entered > 0)
  assert.equal(finished, entered)
  const { resourceMetrics } = await reader.collect()
  assert.ok(resourceMetrics.scopeMetrics.some((scope) => scope.metrics.length))
  await run('256KiB', 4, 32, unary(plain, 'x'.repeat(256 * 1024)))
  await run('stream256', 4, 8, async (id) => {
    let index = 0
    for await (const item of plain.stream({ value: id })) {
      assert.equal(item.value, id + '-' + index++)
    }
    assert.equal(index, messages)
  })
  const retry = app.reference(service, {
    target,
    connection: { isolated: true },
    methods: {
      say: {
        idempotent: true,
        cluster: { strategy: 'failover', retries: 1, backoffMs: 0 }
      }
    }
  })
  await run('reconnect', 1, 32, async (value) => {
    const before = attempts
    const reply = await retry.say({ value }, { headers: { 'x-profile-retry': '1' } })
    assert.equal(reply.value, value)
    assert.equal(attempts - before, 2)
  })
} finally {
  lag.disable()
  await app.close()
  await reader.shutdown()
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))))
}
