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

import { timingSafeEqual } from 'node:crypto'
import { Code, DubboError } from '@apachedubbo/dubbo'
import { checkCallSignal, runWithSignal } from '@apachedubbo/dubbo/protocol'

/** Dubbo Java BasicAuthenticator credentials. Use TLS. Never published as metadata. */
export interface BasicAuth {
  username: string
  password: string
}

export interface RpcFilterContext {
  readonly side: 'consumer' | 'provider'
  readonly service: string
  readonly method: string
  readonly group?: string
  readonly version?: string
  readonly headers: Headers
  readonly signal: AbortSignal
}

/** An application-local extension name. Only callbacks decide the wire representation. */
export type RpcAuth = BasicAuth | { authenticator: string }
export interface RpcAuthContext extends RpcFilterContext {
  /** Chosen origin for signing. Absent on the provider. */
  readonly origin?: string
}
export type RpcAuthHook = (context: RpcAuthContext) => void | Promise<void>
export interface RpcAuthenticator {
  sign?: RpcAuthHook
  authenticate?: RpcAuthHook
}

export function resolveAuth(auth: RpcAuth | undefined, extensions: Readonly<Record<string, RpcAuthenticator>> | undefined,
  action: keyof RpcAuthenticator): { basic?: string; hook?: RpcAuthHook } {
  if (auth && typeof auth === 'object' && 'authenticator' in auth) {
    const name = auth.authenticator
    const extension = typeof name === 'string' && extensions && Object.prototype.hasOwnProperty.call(extensions, name)
      ? extensions[name] : undefined
    if (!extension || typeof extension[action] !== 'function')
      throw new DubboError('RPC authenticator does not implement ' + action, Code.InvalidArgument)
    return { hook: extension[action]!.bind(extension) }
  }
  return { basic: basicHeader(auth) }
}

export async function runAuth(hook: RpcAuthHook, context: RpcAuthContext) {
  try {
    const result = await runWithSignal(context.signal, () => hook(context))
    if (result !== undefined) throw new Error('unexpected authentication result')
  } catch (error) {
    checkCallSignal(context.signal)
    // The hook can carry credentials in its error message. Keep only an authorization status.
    throw new DubboError('RPC authentication failed', error instanceof DubboError && error.code === Code.PermissionDenied
      ? Code.PermissionDenied : Code.Unauthenticated)
  }
}

type Finish = (code: 0 | Code) => void
/** May change headers or reject before dispatch. Completion hooks run in reverse order. */
export type RpcFilter = (context: RpcFilterContext) => void | Finish | Promise<void | Finish>

export function basicHeader(auth?: BasicAuth) {
  if (auth === undefined) return
  if (!auth || typeof auth.username !== 'string' || !auth.username || /[:\r\n]/.test(auth.username) ||
      typeof auth.password !== 'string' || !auth.password || /[\r\n]/.test(auth.password))
    throw new DubboError('invalid RPC Basic credentials', Code.InvalidArgument)
  return 'Basic ' + Buffer.from(auth.username + ':' + auth.password, 'utf8').toString('base64')
}

export function verifyBasic(expected: Buffer, headers: Pick<Headers, 'get'>) {
  const actual = Buffer.from(headers.get('authorization') ?? '')
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
    throw new DubboError('RPC authentication failed', Code.Unauthenticated)
}

function finish(hook: Finish, code: 0 | Code) {
  try {
    const result: unknown = hook(code)
    if (result instanceof Promise) void result.catch(() => undefined)
  } catch { /* A cleanup failure must not change the RPC result. */ }
}

/** A late async filter can clean up but cannot resume a cancelled RPC. */
export class RpcFilterChain {
  private readonly hooks: Finish[] = []
  private ended?: 0 | Code

  async enter(filters: readonly RpcFilter[], context: RpcFilterContext): Promise<void> {
    const { signal } = context
    checkCallSignal(signal)
    try {
      for (const filter of filters) {
        checkCallSignal(signal)
        const accept = (hook: Finish | void) => {
          if (typeof hook === 'function') {
            if (this.ended === undefined) this.hooks.push(hook)
            else finish(hook, this.ended)
          } else if (hook !== undefined)
            throw new DubboError('RPC filter must return a completion callback or void', Code.InvalidArgument)
        }
        await runWithSignal(signal, () => Promise.resolve(filter(context)).then(accept))
      }
      checkCallSignal(signal)
    } catch (error) {
      if (error instanceof DubboError) throw error
      throw new DubboError('RPC filter failed', Code.Internal)
    }
  }

  end(code: 0 | Code): void {
    if (this.ended !== undefined) return
    this.ended = code
    while (this.hooks.length) finish(this.hooks.pop()!, code)
  }
}
