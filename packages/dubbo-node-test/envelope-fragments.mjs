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
import { performance } from 'node:perf_hooks'
import { test } from 'node:test'
import {
  createEnvelopeReadableStream,
  encodeEnvelope,
  transformSplitEnvelope
} from '@apachedubbo/dubbo/protocol'

const payload = new Uint8Array(4 * 1024 * 1024)
const chunkSize = 1024
for (let offset = 0; offset < payload.byteLength; offset += chunkSize) {
  payload[offset] = (offset / chunkSize) % 251
}
const bytes = encodeEnvelope(1, payload)

async function* fragments() {
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    yield bytes.subarray(offset, offset + chunkSize)
  }
}

for (const kind of ['async-iterable', 'web-stream']) {
  test(`decodes a fragmented 4 MiB envelope with ${kind}`, async (t) => {
    const input = fragments()
    let read
    if (kind === 'async-iterable') {
      const reader = transformSplitEnvelope(payload.byteLength)(input)[
        Symbol.asyncIterator
      ]()
      read = () => reader.next()
    } else {
      const reader = createEnvelopeReadableStream(
        new ReadableStream({
          async pull(controller) {
            const chunk = await input.next()
            if (chunk.done) controller.close()
            else controller.enqueue(chunk.value)
          }
        })
      ).getReader()
      read = () => reader.read()
    }
    const start = performance.now()
    const result = await read()
    const end = await read()
    const elapsedMs = performance.now() - start
    assert.deepEqual(result.value, { flags: 1, data: payload })
    assert.equal(end.done, true)
    t.diagnostic(JSON.stringify({ chunkSize, elapsedMs }))
  })
}
