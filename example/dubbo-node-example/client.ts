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

import { createDubbo } from '@apachedubbo/dubbo-node'
import type { ReferenceOptions } from '@apachedubbo/dubbo-node'
import { ExampleService } from './gen/example_dubbo.js'
import { discoveryOptions, region, registryAddress, rpcAuth, scope, secondRegistry } from './settings.js'

const app = createDubbo({
  name: 'example-consumer',
  parameters: region ? { region } : undefined,
  ...discoveryOptions(),
  defaults: {
    client: { loadBalance: 'roundRobin', routing: { preferReady: true }, concurrency: { maxPending: 8 } }
  },
  templates: {
    client: { reads: { startup: { mode: 'check', timeoutMs: 5000 }, concurrency: { scope: 'endpoint' } } }
  },
  connection: {
    connectTimeoutMs: 2500,
    tcpKeepAliveMs: 30_000,
    health: { recoveryInitialDelayMs: 500 },
    maxConnectionsPerAddress: 2
  },
  diagnostics: {
    onEvent(event) {
      if (event.type === 'configurator' || event.type === 'affinity' || event.type === 'registrySelection')
        console.log(event)
    }
  }
})
const target = process.env.DUBBO_URL?.split(';')
const directToken = process.env.DUBBO_SERVICE_TOKEN
const cluster = process.env.DUBBO_CLUSTER ?? 'failover'
if (
  cluster !== 'failover' &&
  cluster !== 'available' &&
  cluster !== 'failfast' &&
  cluster !== 'forking' &&
  cluster !== 'broadcast'
) {
  throw new Error('Unsupported DUBBO_CLUSTER')
}
const direct = target || !registryAddress
const reference = {
  ...scope,
  auth: rpcAuth,
  middleware: [
    async ({ headers }, next) => {
      headers.set('x-demo-client', 'node-example')
      await next()
    }
  ],
  diagnostics:
    process.env.DUBBO_SHOW_POLICY === '1'
      ? {
          onSelection: (e) => console.log('Endpoint selection', e),
          onPolicy: (policy) => console.log('Call policy', policy)
        }
      : undefined,
  target: direct
    ? { url: target ?? 'http://127.0.0.1:50051' }
    : {
        providedBy: process.env.DUBBO_PROVIDER_APP,
        strategy: secondRegistry ? 'zoneAware' : 'merge'
      },
  routing:
    !direct && secondRegistry
      ? {
          zone: process.env.DUBBO_REGISTRY_ZONE,
          requireZone: process.env.DUBBO_FORCE_ZONE === '1'
        }
      : undefined,
  headers: direct && directToken ? { token: directToken } : undefined,
  template: 'reads',
  connection: { poolSize: Number(process.env.DUBBO_REFERENCE_CONNECTIONS ?? '0') },
  timeoutMs: 1500,
  methods: {
    say: {
      cluster:
        cluster === 'failover'
          ? { strategy: cluster, retries: 1, backoffMs: 100 }
          : cluster === 'forking'
          ? { strategy: cluster, parallelism: 2 }
          : { strategy: cluster },
      idempotent: true,
      concurrency: { limit: 4 },
      loadBalance:
        process.env.DUBBO_HASH_BY_SENTENCE === 'true'
          ? {
              strategy: 'consistentHash',
              key: (input) => input.sentence,
              missingKey: 'reject'
            }
          : undefined
    }
  }
} satisfies ReferenceOptions<typeof ExampleService>
const ref = app.createReference(ExampleService, reference)
try {
  await app.start()
  await ref.ready({ timeoutMs: 5000 })
  const stop = ref.watch((endpoints) => {
    if (process.env.DUBBO_SHOW_POLICY === '1') console.log('Endpoint count', endpoints.length)
  })
  const endpoints = ref.endpoints()
  console.log(
    'Discovered endpoints',
    endpoints.map(({ url }) => url)
  )
  if (process.env.DUBBO_SHOW_POLICY === '1') {
    for (const { url, service } of endpoints) {
      const { weight, listener, 'Say.timeout': timeout } = service.params
      console.log('Discovered policy', { url, listener, weight, timeout })
    }
  }
  const contentType = process.env.DUBBO_CONTENT_TYPE
  if (
    contentType !== undefined &&
    contentType !== 'application/grpc+proto' &&
    contentType !== 'application/grpc+json' &&
    contentType !== 'application/json' &&
    contentType !== 'application/proto'
  ) {
    throw new Error('Unsupported Triple content type')
  }
  const reply = await ref.client.say(
    { sentence: process.argv[2] ?? 'Hello World' },
    {
      contentType,
      timeoutMs: 1000,
      policy: { waitForReady: true }
    }
  )
  console.log(reply.sentence)
  stop()
} finally {
  await app.close()
}
