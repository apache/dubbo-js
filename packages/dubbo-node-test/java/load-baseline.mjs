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
import { createHistogram, performance } from 'node:perf_hooks'
import { Code, DubboError } from '@apachedubbo/dubbo'

function recordLatency(latency, durationMs) {
  latency.record(Math.max(1, Math.round(durationMs * 1_000_000)))
}

function quantiles(latency) {
  return latency.count
    ? Object.fromEntries(
        [50, 95, 99].map((percentile) => [
          'p' + percentile,
          latency.percentile(percentile) / 1_000_000
        ])
      )
    : null
}

export function sampleRpcLoad({ rate, maxInFlight, call }) {
  const period = 1000 / rate
  const phases = new Map()
  const inFlight = new Set()
  let active
  let timer
  let nextAt
  let sequence = 0
  let invalid
  let maxAttempts = 0
  const attempts = new Map()

  function dispatch() {
    const now = performance.now()
    if (now < nextAt) return
    const due = Math.floor((now - nextAt) / period) + 1
    nextAt += due * period
    const phase = active
    phase.offered += due
    phase.schedulerMisses += due - 1
    if (inFlight.size >= maxInFlight) {
      phase.concurrencyDrops++
      return
    }
    phase.started++
    phase.peakInFlight = Math.max(phase.peakInFlight, inFlight.size + 1)
    const operation = call(String(++sequence))
      .then(
        (peer) => {
          phase.peers[peer]++
          recordLatency(phase.latency, performance.now() - now)
        },
        (error) => {
          if (!(error instanceof DubboError)) {
            invalid ??= error
            return
          }
          const code = Code[error.code] ?? String(error.code)
          phase.errors[code] = (phase.errors[code] ?? 0) + 1
          phase.errorExamples[code] ??= {
            message: error.rawMessage,
            cause: error.cause?.code
          }
        }
      )
      .finally(() => inFlight.delete(operation))
    inFlight.add(operation)
  }

  function schedule() {
    dispatch()
    // Anchor each tick to the original rate so timer drift does not accumulate.
    timer = setTimeout(
      schedule,
      Math.max(1, Math.ceil(nextAt - performance.now()))
    )
  }

  function setPhase(name) {
    assert.ok(!phases.has(name))
    const now = performance.now()
    if (active) active.finishedAt = now
    active = {
      startedAt: now,
      finishedAt: now,
      offered: 0,
      started: 0,
      schedulerMisses: 0,
      concurrencyDrops: 0,
      peakInFlight: 0,
      peers: { java: 0, js: 0 },
      errors: {},
      errorExamples: {},
      latency: createHistogram(),
      registry: new Map()
    }
    phases.set(name, active)
    if (!timer) {
      nextAt = now + period
      timer = setTimeout(schedule, Math.ceil(period))
    }
  }

  return {
    setPhase,
    served: (phase, peer) => phases.get(phase)?.peers[peer] ?? 0,
    observe(source, event) {
      if (event.type === 'rpc' && event.phase === 'complete') {
        const count = event.attempts ?? 0
        maxAttempts = Math.max(maxAttempts, count)
        attempts.set(count, (attempts.get(count) ?? 0) + 1)
      }
      if (!active || event.type !== 'registryRequest') return
      const key = [source, event.operation, event.outcome].join('.')
      let histogram = active.registry.get(key)
      if (!histogram) {
        histogram = createHistogram()
        active.registry.set(key, histogram)
      }
      recordLatency(histogram, event.durationMs)
    },
    async stop() {
      clearTimeout(timer)
      timer = undefined
      if (active) active.finishedAt = performance.now()
      active = undefined
      await Promise.all(inFlight)
      if (invalid) throw invalid
      return {
        maxAttempts,
        attempts: Object.fromEntries(attempts),
        phases: Object.fromEntries(
          [...phases].map(([name, phase]) => {
            const durationMs = phase.finishedAt - phase.startedAt
            const failed = Object.values(phase.errors).reduce(
              (sum, errors) => sum + errors,
              0
            )
            return [
              name,
              {
                durationMs,
                offered: phase.offered,
                started: phase.started,
                schedulerMisses: phase.schedulerMisses,
                concurrencyDrops: phase.concurrencyDrops,
                peakInFlight: phase.peakInFlight,
                replies: phase.peers,
                errors: phase.errors,
                errorExamples: phase.errorExamples,
                errorRate: phase.started ? failed / phase.started : null,
                latencyMs: quantiles(phase.latency),
                registry: Object.fromEntries(
                  [...phase.registry].map(([key, latency]) => [
                    key,
                    { requests: latency.count, latencyMs: quantiles(latency) }
                  ])
                )
              }
            ]
          })
        )
      }
    }
  }
}
