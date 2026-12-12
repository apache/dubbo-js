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

import { Code, DubboError } from '@apachedubbo/dubbo'
import { basicHeader, resolveAuth, RpcFilterChain, runAuth, verifyBasic } from './rpc-filters.js'
import type { RpcFilterContext } from './rpc-filters.js'

describe('RPC security and filters', () => {
  const context = (signal: AbortSignal): RpcFilterContext => ({
    signal, side: 'provider', method: 'Say', service: 'fixture', headers: new Headers()
  })

  it('encodes UTF-8 credentials, preserves colons in passwords and rejects ambiguous input', () => {
    const auth = { username: '用户', password: '口令:secret' }
    const header = basicHeader(auth)!
    expect(header).toBe('Basic ' + Buffer.from('用户:口令:secret', 'utf8').toString('base64'))
    const expected = Buffer.from(header)
    verifyBasic(expected, new Headers({ Authorization: header }))
    for (const authorization of ['', header.slice(0, -1) + '!']) {
      expect(() => verifyBasic(expected, new Headers({ authorization })))
        .toThrowError(DubboError, /authentication failed/)
    }
    for (const invalid of [{ username: 'a:b' }, { username: '' }, { password: '' }, { password: 'a\nb' }])
      expect(() => basicHeader({ ...auth, ...invalid })).toThrowError(DubboError, /invalid RPC Basic credentials/)
  })

  it('requires a registered hook for the active side and redacts hook errors', async () => {
    expect(() => resolveAuth({ authenticator: 'toString' }, {}, 'sign')).toThrowError(DubboError)
    expect(() => resolveAuth({ authenticator: 'app' }, { app: { sign() {} } }, 'authenticate')).toThrowError(DubboError)
    const ctx = context(new AbortController().signal)
    await expectAsync(runAuth(() => { throw new Error('credential') }, ctx)).toBeRejectedWith(
      jasmine.objectContaining({ code: Code.Unauthenticated, rawMessage: 'RPC authentication failed' }))
    await expectAsync(runAuth(() => { throw new DubboError('credential', Code.PermissionDenied) }, ctx)).toBeRejectedWith(
      jasmine.objectContaining({ code: Code.PermissionDenied, rawMessage: 'RPC authentication failed' }))
    await expectAsync(runAuth((() => false) as () => void, ctx)).toBeRejectedWith(
      jasmine.objectContaining({ code: Code.Unauthenticated }))
    const stop = new AbortController()
    const pending = runAuth(() => new Promise<void>(() => {}), context(stop.signal))
    stop.abort()
    await expectAsync(pending).toBeRejectedWith(jasmine.objectContaining({ code: Code.Canceled }))
  })

  it('ends pending provider checks on abort and runs late cleanup only once', async () => {
    const chain = new RpcFilterChain()
    const controller = new AbortController()
    const results: number[] = []
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let started!: () => void
    const waiting = new Promise<void>(resolve => { started = resolve })
    const entering = chain.enter([
      () => code => { results.push(code) },
      async () => {
        started()
        await gate
        return code => { results.push(code) }
      },
      () => fail('a canceled chain must stop')
    ], context(controller.signal))
    await waiting
    controller.abort()
    await expectAsync(entering).toBeRejectedWith(jasmine.objectContaining({ code: Code.Canceled }))
    chain.end(Code.Canceled)
    chain.end(0)
    expect(results).toEqual([Code.Canceled])
    release()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(results).toEqual([Code.Canceled, Code.Canceled])
  })

  it('keeps unwinding when a completion callback fails', async () => {
    const chain = new RpcFilterChain()
    const results: number[] = []
    await chain.enter([
      () => code => { results.push(code) },
      () => () => { throw new Error('broken cleanup') },
      () => async () => { throw new Error('broken async cleanup') }
    ], context(new AbortController().signal))
    chain.end(0)
    chain.end(Code.Internal)
    expect(results).toEqual([0])
  })
})
