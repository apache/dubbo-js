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

import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { EventEmitter, once } from 'node:events'
import { test } from 'node:test'
import assert from 'node:assert/strict'

// Run against the installed consumer's packages, or against the workspace.
const consumer = process.argv[2]
const require = createRequire(consumer ? join(consumer, 'package.json') : import.meta.url)
const next = consumer ? require : createRequire(new URL('../dubbo-next/package.json', import.meta.url))
const { MethodKind, StringValue } = require('@bufbuild/protobuf')
const { createClient, Code, DubboError } = require('@apachedubbo/dubbo')
const { createHttpTransport } = require('@apachedubbo/dubbo-node')
const service = {
  typeName: 'example.Greeter',
  methods: {
    say: { name: 'Say', kind: MethodKind.Unary, I: StringValue, O: StringValue },
    watch: { name: 'Watch', kind: MethodKind.ServerStreaming, I: StringValue, O: StringValue }
  }
}

async function open(name, routes) {
  let server, close
  if (name === 'Fastify') {
    const app = require('fastify')()
    await app.register(require('@apachedubbo/dubbo-fastify').fastifyDubboPlugin, { routes })
    await app.listen({ port: 0, host: '127.0.0.1' })
    server = app.server
    close = () => app.close()
  } else {
    if (name === 'Next') {
      const route = next('@apachedubbo/dubbo-next').nextJsApiRouter({ routes })
      assert.equal(route.config.api.bodyParser, false)
      // Exercise Next 13's Pages API request/response processing on a real HTTP socket.
      const { apiResolver } = next('next/dist/server/api-utils/node/api-resolver')
      server = createServer((req, res) =>
        apiResolver(
          req,
          res,
          {},
          {
            default: route.handler,
            config: route.config
          },
          {},
          true
        )
      )
    } else {
      const app = require('express')()
      app.use(require('@apachedubbo/dubbo-express').expressDubboMiddleware({ routes }))
      server = createServer(app)
    }
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    close = () =>
      new Promise((resolve) => {
        server.close(resolve)
        server.closeIdleConnections?.()
      })
  }
  const baseUrl = 'http://127.0.0.1:' + server.address().port + (name === 'Next' ? '/api' : '')
  return { server, close, baseUrl }
}

for (const name of ['Express', 'Fastify', 'Next']) {
  test(
    name + ' serves unary, errors and cancellable streams on a caller-owned listener',
    { timeout: 10000 },
    async (t) => {
      let registrations = 0
      const lifecycle = new EventEmitter()
      const { server, close, baseUrl } = await open(name, (router) => {
        registrations++
        router.service(service, {
          say({ value }) {
            if (!value) throw new DubboError('missing value', Code.InvalidArgument)
            return { value }
          },
          async *watch(request, { signal }) {
            try {
              yield request
              if (!signal.aborted)
                await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
            } finally {
              lifecycle.emit('stopped')
            }
          }
        })
      })
      t.after(close)
      const transport = createHttpTransport({ baseUrl, httpVersion: '1.1' })
      t.after(() => transport.close())
      const client = createClient(service, transport)
      assert.equal((await client.say({ value: 'one' }, { contentType: 'application/json' })).value, 'one')
      await assert.rejects(client.say({}), { code: Code.InvalidArgument })
      const stream = client.watch({ value: 'stream' }, { timeoutMs: 3000 })[Symbol.asyncIterator]()
      const row = await stream.next()
      assert.equal(row.done, false)
      assert.equal(row.value.value, 'stream')
      const stopped = once(lifecycle, 'stopped', { signal: AbortSignal.timeout(1000) })
      await Promise.all([stream.return(), stopped])
      assert.equal((await client.say({ value: 'again' })).value, 'again')
      assert.equal(registrations, 1)
      await transport.close()
      assert.equal(server.listening, true)
    }
  )
}
