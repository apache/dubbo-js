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

import type { Code } from '@apachedubbo/dubbo'

/** Observers receive fixed RPC identity fields, never the payload or all request headers. */
export interface RpcOperation {
  readonly scope: 'call' | 'attempt' | 'execution'
  readonly service: string
  readonly method: string
  readonly protocol?: string
  readonly serviceGroup?: string
  readonly serviceVersion?: string
  readonly attempt?: number
}

export interface RpcOutcome extends RpcOperation {
  readonly code: 0 | Code
  readonly durationMs: number
}

export interface TraceHeaders {
  traceparent?: string
  tracestate?: string
}

export interface RpcSpan {
  end(outcome: RpcOutcome): void
  /** Run a handler or start an attempt inside the active trace context. */
  run?<T>(task: () => T): T
  readonly trace?: TraceHeaders
}

export type RpcObserver = (
  operation: RpcOperation,
  incoming?: Readonly<TraceHeaders>
) => RpcSpan | ((outcome: RpcOutcome) => void) | void

export function accessLog(write: (entry: RpcOutcome) => void): RpcObserver {
  return () => write
}

/** Pair starts and ends even for calls cancelled in admission and streams ending after headers. */
export function observeRpc(
  observers: readonly RpcObserver[] | undefined,
  operation: RpcOperation,
  headers?: Pick<Headers, 'get'>
) {
  if (!observers?.length) return
  const start = performance.now()
  const spans: RpcSpan[] = []
  const incoming = headers && Object.freeze({
    traceparent: headers.get('traceparent') ?? undefined,
    tracestate: headers.get('tracestate') ?? undefined
  })
  let trace: TraceHeaders | undefined
  Object.freeze(operation)
  for (const observer of observers) {
    try {
      const result = observer(operation, incoming)
      if (!result) continue
      const span = typeof result === 'function' ? { end: result } : result
      spans.push(span)
      trace ??= span.trace
    } catch {
      // Diagnostics must never turn a successful RPC into a failure.
    }
  }
  let ended = false
  return {
    run<T>(task: () => T): T {
      let index = 0
      const next = (): T => {
        while (index < spans.length) {
          const span = spans[index++]
          if (!span.run) continue
          // Instrumentation may fail before or after entering the context. The
          // business function must still run exactly once and own its result.
          let called = false
          let result: T
          let failure: { error: unknown } | undefined
          const once = () => {
            if (!called) {
              called = true
              try { result = next() } catch (error) { failure = { error } }
            }
            if (failure) throw failure.error
            return result
          }
          try { span.run(once) } catch { /* Preserve the business outcome below. */ }
          return once()
        }
        return task()
      }
      return next()
    },
    inject(target: Pick<Headers, 'set'>) {
      try {
        if (trace?.traceparent) target.set('traceparent', trace.traceparent)
        if (trace?.tracestate) target.set('tracestate', trace.tracestate)
      } catch { /* Ignore invalid telemetry headers. */ }
    },
    end(code: 0 | Code) {
      if (ended) return
      ended = true
      const outcome = Object.freeze({ ...operation, durationMs: performance.now() - start, code })
      for (let i = spans.length - 1; i >= 0; i--) {
        try {
          // TypeScript permits async callbacks where the return type is void.
          // An exporter rejection must not become an unhandled rejection.
          const completion: unknown = spans[i].end(outcome)
          if (completion instanceof Promise) void completion.catch(() => undefined)
        } catch {
          // A broken exporter must not suppress subsequent completions.
        }
      }
    }
  }
}
