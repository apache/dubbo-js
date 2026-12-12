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
import { connect, constants, createServer } from 'node:http2'
import { test } from 'node:test'
import { Http2SessionManager } from '@apachedubbo/dubbo-node'

// Compare native admission against the SDK without RPC-level replay.
// On some Node versions, a peer that replies before seeing the POST's EOF
// can refuse the next stream even after the client observed 'close'.
const rounds = Number(process.env.DUBBO_HTTP2_REUSE_ROUNDS ?? 300)
assert.ok(Number.isSafeInteger(rounds) && rounds > 0)
for (const [mode, early] of [['native', false], ['native', true], ['managed', false], ['managed', true]]) {
  test(mode + ' HTTP/2 stream reuse ' + (early ? 'before' : 'after') + ' request EOF', {
    timeout: 60000
  }, async t => {
    const server = createServer({ settings: { maxConcurrentStreams: 1 } })
    const respond = stream => {
      stream.respond({ ':status': 204 })
      stream.end()
    }
    server.on('stream', (stream, headers) => {
      stream.on('error', () => {})
      stream.resume()
      if (headers[':path'] === '/next') stream.once('end', () => respond(stream))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const url = 'http://127.0.0.1:' + server.address().port
    let refusedStream = 0
    let enhanceYourCalm = 0
    try {
      for (let i = 0; i < rounds; i++) {
        const manager = mode === 'managed' ? new Http2SessionManager(url, { maxPendingRequests: 0 }) : undefined
        const session = manager ? undefined : connect(url)
        const request = path => manager
          ? manager.request('POST', path, {}, {})
          : session.request({ ':method': 'POST', ':path': path })
        try {
          if (session) await once(session, 'remoteSettings')
          const incoming = once(server, 'stream')
          const first = await request('/first')
          const original = first.session
          assert.equal(original.remoteSettings.maxConcurrentStreams, 1)
          first.resume()
          const closed = once(first, 'close')
          const [peer] = await incoming
          const uploaded = once(peer, 'end')
          first.end()
          if (!early) await uploaded
          respond(peer)
          await closed
          const next = await request('/next')
          assert.equal(next.session, original)
          const completed = once(next, 'close')
          next.resume()
          next.end()
          try {
            await completed
            assert.equal(next.rstCode, constants.NGHTTP2_NO_ERROR)
          } catch (error) {
            if (error.code !== 'ERR_HTTP2_STREAM_ERROR') throw error
            if (next.rstCode === constants.NGHTTP2_REFUSED_STREAM) refusedStream++
            else if (next.rstCode === constants.NGHTTP2_ENHANCE_YOUR_CALM) enhanceYourCalm++
            else throw error
          }
          await uploaded
        } finally {
          session?.destroy()
          manager?.abort()
        }
      }
    } finally {
      await new Promise(resolve => server.close(resolve))
    }
    t.diagnostic(JSON.stringify({ node: process.version, mode, early, rounds, refusedStream, enhanceYourCalm }))
    // Native early rejections are diagnostic. The SDK must not lose a request.
    if (!early || mode === 'managed') assert.equal(refusedStream + enhanceYourCalm, 0)
  })
}
