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

import * as os from 'node:os'
import type { HandlerContext } from '@apachedubbo/dubbo'

export const adaptiveLoadHeader = 'lb_adaptive'
export const adaptiveLoadRequest = 'mem,load'

export interface AdaptiveFeedback {
  time: number
  load: number
}

export function parseAdaptiveFeedback(value?: string | null): AdaptiveFeedback | undefined {
  if (!value) return
  let time: number | undefined
  let load: number | undefined
  for (const field of value.split(',')) {
    const separator = field.indexOf(':')
    if (separator < 0) continue
    const key = field.slice(0, separator).trim()
    const text = field.slice(separator + 1).trim()
    if (key === 'curTime') {
      if (time !== undefined || !/^\d+$/.test(text)) return
      time = Number(text)
    } else if (key === 'load') {
      if (load !== undefined || !/^\d+(?:\.\d+)?(?:[Ee][+-]?\d+)?$/.test(text)) return
      load = Number(text)
    }
  }
  if (
    time !== undefined && Number.isSafeInteger(time) && time > 0 &&
    load !== undefined && Number.isFinite(load) && load >= 0
  ) return { time, load }
  return undefined
}

let processors: number | undefined
let sample: { at: number; value: string } | undefined

export function reportAdaptiveFeedback(context: HandlerContext): void {
  if (context.responseTrailer.has(adaptiveLoadHeader)) return
  const at = performance.now()
  if (!sample || at - sample.at >= 1000) {
    processors ??= Math.max(1, os.availableParallelism?.() ?? os.cpus().length)
    const load = os.loadavg()[0] * 100 / processors
    if (!Number.isFinite(load) || load < 0) return
    sample = { at, value: `curTime:${Date.now()},load:${load}` }
  }
  context.responseTrailer.set(adaptiveLoadHeader, sample.value)
}
