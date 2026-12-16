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

import type {
  JavaInterfaceClient,
  JavaInterfaceClientOptions,
  JavaInterface,
  JavaUnaryMethod
} from './java-interface-client.js'
import type { TripleTransportOptions } from './grpc-transport.js'
import type { HessianDecodeLimits } from './hessian-options.js'
import type { JavaContentType } from './microservice/api-types.js'
import { javaEncoding } from './java-encoding.js'
import { DubboStateError, invalid } from './microservice/validation.js'

type Http = Extract<JavaInterfaceClientOptions, { encoding: 'http-json' }>
type H2 = Omit<TripleTransportOptions, 'contentType'> & {
  contentType?: Exclude<JavaContentType, 'application/json'>
  hessian?: HessianDecodeLimits
}
export type JavaTransportOptions = Pick<
  JavaInterfaceClientOptions,
  'baseUrl' | 'group' | 'version' | 'timeoutMs' | 'readMaxBytes' | 'writeMaxBytes' | 'metrics'
> &
  (H2 | { contentType: 'application/json'; nodeOptions?: Http['nodeOptions'] })

export interface JavaTransport {
  readonly protocol: 'java'
  bind<M extends Record<string, JavaUnaryMethod<readonly unknown[], unknown>>>(
    service: JavaInterface<M>
  ): JavaInterfaceClient<M>
  close(): Promise<void>
}

export function createJavaTransport(options: JavaTransportOptions): JavaTransport {
  for (const key of ['serialization', 'encoding'])
    if (key in options) invalid('transport.' + key, 'choose contentType instead')
  const encoding = options.contentType === undefined ? 'wrapper' : javaEncoding(options)
  const resources = new Set<() => Promise<void>>()
  let closed = false
  return {
    protocol: 'java',
    bind(service) {
      if (closed) throw new DubboStateError('transport', 'transport closed')
      return service.open(service, { ...options, encoding } as JavaInterfaceClientOptions, (close) =>
        resources.add(close)
      )
    },
    async close() {
      if (closed) return
      closed = true
      await Promise.all([...resources].map((close) => close()))
      resources.clear()
    }
  }
}
