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
import type { RpcFilter, RpcFilterContext } from './rpc-filters.js'

type Finish = (code: Code | 0) => void | Promise<void>
export interface MiddlewareContext extends RpcFilterContext {
  /** Includes cancellation and stream completion. */
  onFinish(callback: Finish): void
}
export type Middleware = (context: MiddlewareContext, next: () => Promise<void>) => void | Promise<void>

export function defineMiddleware(middleware: Middleware): Middleware {
  return middleware
}

/** Split the continuation at admission and finish it when the RPC (including a stream) settles. */
export function toFilter(middleware: Middleware): RpcFilter {
  return (context) =>
    new Promise<Finish>((admit, reject) => {
      const cleanup: Finish[] = []
      let ended: Code | 0 | undefined
      let resume: (() => void) | undefined
      const notify = (callback: Finish) => {
        try {
          void Promise.resolve(callback(ended!)).catch(() => undefined)
        } catch {
          /* cleanup is isolated */
        }
      }
      const finish = (code: Code | 0): void => {
        if (ended !== undefined) return
        ended = code
        context.signal.removeEventListener('abort', abort)
        resume?.()
        while (cleanup.length) notify(cleanup.pop()!)
      }
      const fail = (error: unknown) => {
        if (!resume) {
          finish(DubboError.from(error).code)
          reject(error)
        }
      }
      // While waiting for admission the filter chain has no completion hook yet.
      const abort = () => fail(DubboError.from(context.signal.reason, Code.Canceled))
      if (context.signal.aborted) return abort()
      context.signal.addEventListener('abort', abort, { once: true })
      const next = () => {
        if (resume || ended !== undefined || context.signal.aborted)
          throw new DubboError('next() is only valid once during an active call', Code.FailedPrecondition)
        return new Promise<void>((resolve) => {
          context.signal.removeEventListener('abort', abort)
          resume = resolve
          admit(finish)
        })
      }
      void Promise.resolve()
        .then(() =>
          middleware(
            {
              ...context,
              onFinish(callback) {
                if (ended !== undefined) notify(callback)
                else cleanup.push(callback)
              }
            },
            next
          )
        )
        .then(() => {
          if (!resume) fail(new DubboError('middleware did not call next()', Code.FailedPrecondition))
        }, fail)
    })
}
