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


import { CallBudget } from './call-budget.js'

describe('logical RPC budget', () => {
  const defaults = { timeoutMs: 5000, retries: 0 }
  it('charges admission, handshake, backoff, reselection and first response to one deadline', () => {
    let time = 500
    const call = new CallBudget(time, Infinity, {}, defaults, () => time)
    time += 80 // reference queue and discovery
    call.select({ 'Say.timeout': '750', 'say.timeout': '850', timeout: '950', retries: '2' }, 'say', 'Say')
    expect(call.remaining()).toBe(670)
    time += 125 // endpoint queue
    time += 70 // HTTP/2 settings
    expect(call.remaining()).toBe(475)
    time += 200 // retry backoff
    call.select({ timeout: '3000', retries: '10' }, 'say', 'Say')
    expect(call.deadline).toBe(1250)
    expect(call.retries).toBe(2)
    expect(call.remaining()).toBe(275)
    time += 275 // first response
    expect(call.remaining()).toBe(0)
  })

  it('preserves explicit zero retries and uses the earlier inherited deadline', () => {
    const call = new CallBudget(250, 650, { timeoutMs: 800, retries: 0 }, defaults, () => 400)
    call.select({ timeout: '50', retries: '3' }, 'say', 'Say')
    expect(call.remaining()).toBe(250)
    expect(call.retries).toBe(0)
    const inherited = new CallBudget(250, 650, {}, defaults, () => 700)
    inherited.select({ timeout: '9999' }, 'say', 'Say')
    expect(inherited.remaining()).toBeLessThan(0)
  })

  it('does not grant a fresh timeout after discovery or accept invalid provider limits', () => {
    const late = new CallBudget(100, Infinity, {}, defaults, () => 850)
    late.select({ 'say.timeout': '500' }, 'say', 'Say')
    expect(late.remaining()).toBeLessThan(0)
    const invalid = new CallBudget(100, Infinity, {}, defaults, () => 100)
    invalid.select({ timeout: '2147483648', retries: '11' }, 'say', 'Say')
    expect(invalid.remaining()).toBe(5000)
    expect(invalid.retries).toBe(0)
  })
})
