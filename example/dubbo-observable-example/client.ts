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
import { createRpcMetrics } from '@apachedubbo/dubbo-observable'
import { createDubbo } from '@apachedubbo/dubbo-node'
import { PrometheusExporter } from '@opentelemetry/exporter-prometheus'
import { scope } from './dubbo.js'
import { ExampleService } from './gen/example_dubbo.js'

const metricReader = new PrometheusExporter({ port: 9465 })
const consumer = createDubbo({
  name: 'example-observable-consumer',
  observers: [createRpcMetrics({ serviceName: 'example-observable-consumer', metricReader })]
})
const client = consumer.reference(ExampleService, {
  ...scope,
  target: { url: process.env.DUBBO_URL ?? 'http://127.0.0.1:50051' },
  startup: { mode: 'check' }
})

const server = createServer((_request, response) => {
  void client.say({ sentence: 'Hello World' }, { timeoutMs: 1000 }).then(
    (reply) => {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(reply.toJsonString())
    },
    (error: unknown) => {
      response.writeHead(502, { 'Content-Type': 'text/plain' })
      response.end(String(error))
    }
  )
})

try {
  await consumer.start()
  const listening = once(server, 'listening')
  server.listen(8081, '127.0.0.1')
  await listening
  console.log('Consumer HTTP server is listening at http://127.0.0.1:8081')
} catch (error) {
  await consumer.close().finally(() => metricReader.shutdown())
  throw error
}

function stop() {
  server.close(() => {
    void consumer
      .close()
      .finally(() => metricReader.shutdown())
      .catch((error: unknown) => {
        console.error(error)
        process.exitCode = 1
      })
  })
}
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
