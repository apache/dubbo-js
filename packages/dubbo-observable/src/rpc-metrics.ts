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

import { getMetricReaderProvider, type ObservableOptions } from './observable.js'
import { ConsumerMeterCollector, ProviderMeterCollector } from './meter-collector.js'

interface Operation {
  scope: 'call' | 'execution' | 'attempt'
  service: string
  method: string
  protocol?: string
  protocolVersion?: string
  serviceGroup?: string
  serviceVersion?: string
}
const status = [
  'OK',
  'CANCELED',
  'UNKNOWN',
  'INVALID_ARGUMENT',
  'DEADLINE_EXCEEDED',
  'NOT_FOUND',
  'ALREADY_EXISTS',
  'PERMISSION_DENIED',
  'RESOURCE_EXHAUSTED',
  'FAILED_PRECONDITION',
  'ABORTED',
  'OUT_OF_RANGE',
  'UNIMPLEMENTED',
  'INTERNAL',
  'UNAVAILABLE',
  'DATA_LOSS',
  'UNAUTHENTICATED'
]

/** Inject in application observers or a transport's metrics option. The caller owns the reader. */
export function createRpcMetrics(configuration?: ObservableOptions['configuration']) {
  const provider = getMetricReaderProvider(configuration)
  const server = new ProviderMeterCollector(
    { name: 'DubboJS Provider Metrics Collector', version: 'v1.0.0' },
    provider
  )
  const client = new ConsumerMeterCollector(
    { name: 'DubboJS Consumer Metrics Collector', version: 'v1.0.0' },
    provider
  )
  return (operation: Operation) => {
    if (operation.scope === 'attempt') return
    const attributes = {
      service: operation.service,
      method: operation.method,
      serviceGroup: operation.serviceGroup ?? '',
      serviceVersion: operation.serviceVersion ?? '',
      protocol: operation.protocol ?? 'grpc',
      protocolVersion: operation.protocolVersion ?? ''
    }
    const consumer = operation.scope === 'call'
    if (consumer) client.consumerRequest(attributes)
    else server.providerRequest(attributes)
    return ({ code, durationMs }: { code: number; durationMs: number }) => {
      const outcome = { ...attributes, 'rpc.status_code': status[code] ?? 'UNKNOWN' }
      if (consumer) {
        client.consumerRequestDuration(durationMs, outcome)
        if (code) client.consumerRequestFailed(outcome)
        else client.consumerRequestSucceed(outcome)
      } else {
        server.providerRequestDuration(durationMs, outcome)
        if (code) server.providerRequestFailed(outcome)
        else server.providerRequestSucceed(outcome)
      }
    }
  }
}
