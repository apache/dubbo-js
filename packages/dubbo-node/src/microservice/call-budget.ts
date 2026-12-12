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


/** One monotonic deadline and one retry allowance per logical invocation. */
export class CallBudget {
  private firstProvider = true
  providerTimeoutKey?: string
  providerRetriesKey?: string
  private limit: number
  private retryLimit: number

  constructor(
    private readonly startedAt: number,
    private readonly inherited: number,
    private readonly consumer: { timeoutMs?: number; retries?: number },
    defaults: { timeoutMs: number; retries: number },
    private readonly now = () => performance.now()
  ) {
    this.limit = Math.min(startedAt + (consumer.timeoutMs ?? defaults.timeoutMs), inherited)
    this.retryLimit = consumer.retries ?? defaults.retries
  }

  get deadline(): number { return this.limit }
  get retries(): number { return this.retryLimit }
  remaining(): number { return this.limit - this.now() }

  // Resolve before waiting for the endpoint's concurrency slot. The provider
  // supplies defaults only once, even if the call is rerouted before dispatch.
  select(
    params: Readonly<Record<string, string>>, local: string, wire: string,
    override?: { timeoutMs?: number; retries?: number }
  ): void {
    if (!this.firstProvider) return
    this.firstProvider = false
    const paramKey = (key: string) => params[wire + '.' + key] != null ? wire + '.' + key :
      params[local + '.' + key] != null ? local + '.' + key : key
    if (override?.timeoutMs !== undefined)
      this.limit = Math.min(this.startedAt + override.timeoutMs, this.inherited)
    else if (this.consumer.timeoutMs === undefined) {
      const key = paramKey('timeout')
      const timeout = Number(params[key])
      if (Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 2_147_483_647) {
        this.providerTimeoutKey = key
        this.limit = Math.min(this.startedAt + timeout, this.inherited)
      }
    }
    if (override?.retries !== undefined) this.retryLimit = override.retries
    else if (this.consumer.retries === undefined) {
      const key = paramKey('retries')
      const retries = params[key]
      if (retries !== undefined && /^\d+$/.test(retries) && Number(retries) <= 10) {
        this.providerRetriesKey = key
        this.retryLimit = Number(retries)
      }
    }
  }
}
