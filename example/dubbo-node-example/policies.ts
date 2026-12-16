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
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { Code, DubboError } from '@apachedubbo/dubbo'
import { createDubbo } from '@apachedubbo/dubbo-node'
import { ExampleService } from './gen/example_dubbo.js'

// Both applications run on loopback. Supply credentials through an identity provider in production.
const ticket = randomBytes(32).toString('hex')
const expected = Buffer.from(ticket)
const auth = { authenticator: 'demo' }
let ready = false
const provider = createDubbo({
  name: 'policies-provider',
  listeners: { tri: { host: '127.0.0.1', port: 0 } },
  authenticators: {
    demo: {
      authenticate({ headers }) {
        const value = Buffer.from(headers.get('x-demo-ticket') ?? '')
        if (value.length !== expected.length || !timingSafeEqual(value, expected))
          throw new DubboError('invalid ticket', Code.Unauthenticated)
      }
    }
  }
})
const [route] = ['east', 'west'].map((group) =>
  provider.publish(
    ExampleService,
    {
      say({ sentence }) {
        if (sentence === 'deferred' && !ready) throw new DubboError('warming up', Code.Unavailable)
        return { sentence: group + '/' + sentence }
      }
    },
    { group, auth }
  )
)
let finish!: (phase: string) => void
const finished = new Promise<string>((resolve) => {
  finish = resolve
})
const consumer = createDubbo({
  name: 'policies-consumer',
  authenticators: {
    demo: {
      sign({ headers }) {
        headers.set('x-demo-ticket', ticket)
      }
    }
  },
  diagnostics: {
    onSelection({ callId, selection, phase, origin, group }) {
      if (phase === 'dispatch') console.log('Dispatch', callId, selection, group, origin)
    },
    onEvent(e) {
      if (e.type !== 'failback') return
      console.log('Failback', e.job, e.phase, e.attempt)
      if (['succeeded', 'exhausted', 'canceled'].includes(e.phase)) finish(e.phase)
    }
  }
})
try {
  await Promise.all([consumer.start(), provider.start()])
  const url = (group: string) =>
    'tri://127.0.0.1:' + provider.address()!.port + '/' + ExampleService.typeName + '?group=' + group
  const groups = consumer.reference(ExampleService, {
    group: '*',
    target: { url: [url('east'), url('west')] },
    auth,
    idempotent: true,
    methods: {
      say: {
        cluster: {
          strategy: 'mergeable',
          merge: (values) => ({ sentence: values.map((v) => v.sentence).join(', ') })
        }
      }
    }
  })
  const merged = await groups.say({ sentence: 'ready' })
  assert.equal(merged.sentence, 'east/ready, west/ready')
  console.log(merged.sentence)

  await route.reexport({ group: 'north' }, { timeoutMs: 2000 })
  const client = consumer.reference(ExampleService, {
    group: 'north',
    target: { url: url('north') },
    auth,
    idempotent: true,
    methods: {
      say: {
        cluster: {
          strategy: 'failback',
          retries: 2,
          delayMs: 100,
          acknowledge: () => ({ sentence: 'accepted for retry' })
        }
      }
    }
  })
  console.log((await client.say({ sentence: 'deferred' })).sentence)
  ready = true
  const outcome = await Promise.race([finished, delay(5000, 'timeout', { ref: false })])
  assert.equal(outcome, 'succeeded')
} finally {
  await Promise.all([consumer.close(), provider.close()])
}
