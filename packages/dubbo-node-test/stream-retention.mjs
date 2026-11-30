/*
 * Licensed to the Apache Software Foundation (ASF) under one or more
 * contributor license agreements. See the NOTICE file distributed with
 * this work for additional information regarding copyright ownership.
 * The ASF licenses this file to You under the Apache License, Version 2.0
 * (the "License"); you may not use this file except in compliance with
 * the License. You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http2'
import { createServer as createTcpServer } from 'node:net'
import { test } from 'node:test'
import { Empty, MethodKind } from '@bufbuild/protobuf'
import { Code } from '@apachedubbo/dubbo'
import { createDubbo, Http2SessionManager } from '@apachedubbo/dubbo-node'
import { createNodeHttpClient } from '../dubbo-node/dist/esm/node-universal-client.js'

test(
  'an open HTTP/2 response releases settled reads',
  { timeout: 60_000 },
  async (t) => {
    const server = createServer()
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const authority = 'http://127.0.0.1:' + server.address().port
    const sessionManager = new Http2SessionManager(authority)
    let peer
    try {
      const client = createNodeHttpClient({
        httpVersion: '2',
        sessionProvider: () => sessionManager
      })
      const opened = once(server, 'stream', { signal: t.signal })
      const response = client({
        url: authority,
        method: 'POST',
        header: new Headers(),
        signal: t.signal
      })
      peer = (await opened)[0]
      peer.respond({ ':status': 200 })
      const body = (await response).body[Symbol.asyncIterator]()
      const byte = Buffer.from([83])

      function heapMiB(chunks) {
        globalThis.gc()
        const heap = process.memoryUsage().heapUsed / 1024 ** 2
        t.diagnostic(JSON.stringify({ chunks, heapMiB: heap }))
        return heap
      }

      const baseline = heapMiB(0)
      let activeHeap = baseline
      for (let chunks = 1; chunks <= 150_000; chunks++) {
        // Sending one byte per read exercises every wait without buffering backlog.
        peer.write(byte)
        const result = await body.next()
        assert.deepEqual(result.value, byte)
        if (chunks % 50_000 === 0) activeHeap = heapMiB(chunks)
      }
      assert.ok(
        activeHeap - baseline < 16,
        `the open response retained ${(activeHeap - baseline).toFixed(1)} MiB`
      )
      peer.end()
      assert.equal((await body.next()).done, true)
      assert.equal((await body.next()).done, true)
      await new Promise(setImmediate)
      heapMiB('closed')
    } finally {
      peer?.destroy()
      sessionManager.abort()
      server.close()
    }
  }
)

test('a stalled managed HTTP/2 handshake releases the signals of canceled calls', {
  timeout: 20_000
}, async (t) => {
  const sockets = new Set()
  const peer = createTcpServer((socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.resume()
  })
  const app = createDubbo({
    application: { name: 'handshake-retention' },
    connection: { connectTimeoutMs: 30_000 }
  })
  const holding = new AbortController()
  let pending
  try {
    peer.listen(0, '127.0.0.1')
    await once(peer, 'listening', { signal: t.signal })
    await app.start()
    const probe = app.reference({
      typeName: 'retention.Probe',
      methods: { ping: { name: 'Ping', I: Empty, O: Empty, kind: MethodKind.Unary } }
    }, { url: `http://127.0.0.1:${peer.address().port}` })
    const accepted = once(peer, 'connection', { signal: t.signal })
    pending = probe.ping({}, { signal: holding.signal, timeoutMs: 18_000 })
      .catch((error) => error)
    await accepted

    async function cancelCall() {
      const controller = new AbortController()
      const weakSignal = new WeakRef(controller.signal)
      const result = assert.rejects(probe.ping({}, { signal: controller.signal }), {
        code: Code.Canceled
      })
      await new Promise(setImmediate)
      assert.equal(app.connectionStatus()[0].activeCalls, 2)
      controller.abort()
      await result
      return weakSignal
    }

    const signals = []
    for (let i = 0; i < 64; i++) signals.push(await cancelCall())
    let retained
    for (let i = 0; i < 10; i++) {
      await new Promise(setImmediate)
      globalThis.gc()
      retained = signals.filter((signal) => signal.deref() !== undefined).length
      if (retained === 0) break
    }
    t.diagnostic(`pending handshake retained ${retained} of ${signals.length} canceled signals`)
    assert.ok(retained <= 1)
    assert.equal(app.connectionStatus()[0].state, 'connecting')
    assert.equal(app.connectionStatus()[0].activeCalls, 1)
    assert.equal(sockets.size, 1)
  } finally {
    holding.abort()
    await pending
    await app.close()
    for (const socket of sockets) socket.destroy()
    if (peer.listening) await new Promise((resolve) => peer.close(resolve))
  }
})
