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
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { RuntimeFixture } from './runtime-fixture.mjs'
import { createDubbo } from '@apachedubbo/dubbo-node'

// Start with a fresh module cache and independent process-wide OpenTelemetry providers.
// Use IPC so registry credentials and the cache encryption key never appear in argv.
const [{ scenario, buildDirectory, options }] = await once(process, 'message')
process.disconnect()
const { TripleInterop: service } = await import(
  pathToFileURL(join(buildDirectory, 'js', 'interop_dubbo.js')).href
)
if (scenario === 'cache') {
  const { registry, application, identity, cache } = options
  const app = new RuntimeFixture({ application, registry, discovery: { cache } })
  try {
    await app.start()
    const adapter = app.registries.get('main')
    const read = adapter.getMetadata.bind(adapter)
    let reads = 0
    adapter.getMetadata = async (...args) => { reads++; return read(...args) }
    const result = await app.idl(service, { ...identity, waitForReady: true }).unary({})
    assert.equal(result.text, 'cached')
    assert.equal(reads, 0, 'a new process should reuse metadata for a confirmed revision')
  } finally {
    await app.close()
  }
} else {
  assert.equal(scenario, 'telemetry')
  const { createRequire } = await import('node:module')
  const { createManualMetricReader } = await import('./metric-reader.mjs')
  const requireCore = createRequire(createRequire(import.meta.url).resolve('@apachedubbo/dubbo'))
  const requireTelemetry = createRequire(requireCore.resolve('@apachedubbo/dubbo-observable'))
  const { createRpcTelemetry } = requireCore('@apachedubbo/dubbo-observable')
  const { trace, metrics, propagation, context } = requireTelemetry('@opentelemetry/api')
  const { NodeTracerProvider, SimpleSpanProcessor, InMemorySpanExporter } = requireTelemetry('@opentelemetry/sdk-trace-node')
  const { MeterProvider } = requireTelemetry('@opentelemetry/sdk-metrics')
  const spans = new InMemorySpanExporter()
  const tracer = new NodeTracerProvider()
  tracer.addSpanProcessor(new SimpleSpanProcessor(spans))
  tracer.register()
  const reader = createManualMetricReader()
  const meter = new MeterProvider({ readers: [reader] })
  metrics.setGlobalMeterProvider(meter)
  const rpcObservers = [createRpcTelemetry()]
  const active = []
  const provider = createDubbo({
    name: 'otel-provider', observers:rpcObservers,
    listeners: { tri: { host: '127.0.0.1', port: 0 } }
  })
  provider.publish(service, {
    async unary(input) {
      await delay(5)
      active.push(trace.getActiveSpan()?.spanContext())
      return input
    },
    async *serverStream(input) {
      await delay(5)
      active.push(trace.getActiveSpan()?.spanContext())
      yield input
      active.push(trace.getActiveSpan()?.spanContext())
    }
  }, {partial:true})
  const app = createDubbo({ name: 'otel-client', observers:rpcObservers })
  try {
    await Promise.all([provider.start(), app.start()])
    const client = app.reference(service, {
      target:{url:'http://127.0.0.1:' + provider.address().port},
      headers: { authorization: 'sensitive-header' }
    })
    assert.equal((await client.unary({ text: 'sensitive-body' })).text, 'sensitive-body')
    for await (const item of client.serverStream({ text: 'sensitive-stream' })) assert.equal(item.text, 'sensitive-stream')
    await tracer.forceFlush()
    const finished = spans.getFinishedSpans()
    assert.equal(finished.length, 6)
    for (const method of ['Unary', 'ServerStream']) {
      const records = finished.filter(span => span.attributes['rpc.method'] === method)
      assert.equal(records.length, 3)
      const logical = records.find(span => span.attributes['dubbo.scope'] === 'call')
      const execution = records.find(span => span.attributes['dubbo.scope'] === 'execution')
      assert.ok(records.every(span => span.spanContext().traceId === logical.spanContext().traceId))
      assert.equal(execution.parentSpanId, logical.spanContext().spanId)
      assert.ok(active.some(item => item?.spanId === execution.spanContext().spanId))
    }
    assert.equal(active[1].spanId, active[2].spanId)
    const { resourceMetrics } = await reader.collect()
    const points = resourceMetrics.scopeMetrics.flatMap(item => item.metrics)
    const completed = points.find(item => item.descriptor.name === 'dubbo.rpc.completed')
    assert.equal(completed.dataPoints.reduce((n, p) => n + p.value, 0), 6)
    assert.doesNotMatch(JSON.stringify([points, finished.map(span => span.attributes)]),
      /sensitive|authorization|127\.0\.0\.1|traceparent/)
  } finally {
    await Promise.all([app.close(), provider.close(), tracer.shutdown(), meter.shutdown()])
    trace.disable()
    metrics.disable()
    context.disable()
    propagation.disable()
  }
}
