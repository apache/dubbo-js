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

import { acquireNacosRegistration } from './nacos-registration.js'
import type { RegistrationClient } from './nacos-registration.js'

describe('shared Nacos publications', () => {
  const identity = 'shared-nacos-publications-unit'
  const cluster = 'DEFAULT'
  let publisher: object
  let writes: string[]
  let releaseWrites: (() => void) | undefined
  let cleanup: Array<() => Promise<void>>

  beforeEach(() => {
    publisher = {}
    writes = []
    releaseWrites = undefined
    cleanup = []
  })

  afterEach(async () => {
    releaseWrites?.()
    await Promise.all(cleanup.map((release) => release()))
  })

  function candidate(
    owner: object,
    generation: number,
    data = String(generation),
    scope = publisher
  ): RegistrationClient {
    return {
      owner,
      endpoints: ['http://localhost:8848/nacos'],
      instance: {
        application: 'shared',
        host: '127.0.0.1',
        port: 50051,
        enabled: true,
        healthy: true,
        weight: 1,
        metadata: { revision: data }
      },
      revision: { publisher: scope, generation },
      cluster,
      data,
      credentials: '',
      canCancelRenewal: true,
      retryIntervalMs: 1000,
      async publish(_operation, _ambiguous, instance) {
        writes.push(instance?.metadata.revision ?? data)
      },
      async renew() { return 5000 },
      async withdraw() { writes.push('withdraw') }
    }
  }

  async function acquire(client: RegistrationClient) {
    const result = acquireNacosRegistration(identity, 'shared', client)
    if ('drained' in result) throw new Error('unexpected pending publication')
    cleanup.push(result.release)
    await result.ready
    return result
  }

  it('deduplicates an update and accepts a late alias without rolling back the revision', async () => {
    const first = {}
    const backup = {}
    const primaryLease = await acquire(candidate(first, 1))
    const backupLease = await acquire(candidate(backup, 1))

    const latest = candidate(first, 3)
    const publish = latest.publish
    const waiting = new Promise<void>((resolve) => { releaseWrites = resolve })
    const writing = jasmine.createSpy('write').and.callFake(publish)
    latest.publish = async (...args) => {
      await waiting
      await writing(...args)
    }
    const updated = primaryLease.update(latest)
    const stale = backupLease.update(candidate(backup, 2))
    const same = backupLease.update(candidate(backup, 3))
    releaseWrites?.()
    await Promise.all([updated, stale, same])

    const joining = await acquire(candidate({}, 1))
    await joining.release()
    expect(writes).toEqual(['1', '3'])
    expect(writing).toHaveBeenCalledTimes(1)

    const ahead = await acquire(candidate({}, 4))
    await ahead.release()
    await primaryLease.update(candidate(first, 3))
    expect(writes).toEqual(['1', '3', '4'])
  })

  it('rejects conflicting generations and mutations from a different publication plan', async () => {
    const first = {}
    const primaryLease = await acquire(candidate(first, 1))
    await expectAsync(primaryLease.update(candidate(first, 1, 'different')))
      .toBeRejectedWithError(/same generation/)

    const incompatible = await acquire(candidate({}, 1, '1', {}))
    await expectAsync(primaryLease.update(candidate(first, 2)))
      .toBeRejectedWithError(/shared Nacos registration/)
    expect(writes).toEqual(['1'])
    await incompatible.release()
    await primaryLease.update(candidate(first, 2))
    expect(writes).toEqual(['1', '2'])
  })

  it('retries an ambiguous write on a backup without publishing a stale intermediate revision', async () => {
    const first = {}
    const backup = {}
    const primaryLease = await acquire(candidate(first, 1))
    const backupLease = await acquire(candidate(backup, 1))
    const latest = candidate(first, 3)
    latest.publish = async (_operation, ambiguous) => {
      ambiguous()
      throw new Error('response lost')
    }

    await expectAsync(primaryLease.update(latest)).toBeRejectedWithError('response lost')
    await backupLease.update(candidate(backup, 2))
    expect(writes).toEqual(['1'])
    await backupLease.update(candidate(backup, 3))
    expect(writes).toEqual(['1', '3'])
  })

  it('lets the last owner withdraw only after an admitted update settles', async () => {
    const first = {}
    const primaryLease = await acquire(candidate(first, 1))
    const backupLease = await acquire(candidate({}, 1))
    const latest = candidate(first, 2)
    const publish = latest.publish
    const waiting = new Promise<void>((resolve) => { releaseWrites = resolve })
    let enterWrite!: () => void
    const entered = new Promise<void>((resolve) => { enterWrite = resolve })
    latest.publish = async (...args) => {
      enterWrite()
      await waiting
      await publish(...args)
    }
    const updated = primaryLease.update(latest)
    await entered
    const releasing = Promise.all([primaryLease.release(), backupLease.release()])
    expect(writes).toEqual(['1'])
    releaseWrites?.()
    await Promise.all([updated, releasing])
    expect(writes).toEqual(['1', '2', 'withdraw'])
  })
})
