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

import { createDubbo } from '@apachedubbo/dubbo-node'
import { createObservable, createRpcMetrics } from '@apachedubbo/dubbo-observable'
import { PrometheusExporter } from '@opentelemetry/exporter-prometheus'
import { implementation, scope } from './dubbo.js'
import { ExampleService } from './gen/example_dubbo.js'

const metricReader = new PrometheusExporter({ port: 9464 })
const telemetry = createObservable({
  enable: true,
  configuration: { serviceName: 'example-observable-provider', metricReader }
})
const provider = createDubbo({
  name: 'example-observable-provider',
  observers: [createRpcMetrics({ metricReader })],
  listeners: {
    tri: {
      host: '127.0.0.1',
      port: 50051,
      http1: { port: 8080 }
    }
  }
})
provider.publish(ExampleService, implementation, scope)

try {
  telemetry.start()
  await provider.start()
  console.log('Dubbo provider is listening', provider.address())
} catch (error) {
  await telemetry.shutdown()
  throw error
}

function stop() {
  void provider
    .close()
    .finally(() => telemetry.shutdown())
    .catch((error: unknown) => {
      console.error(error)
      process.exitCode = 1
    })
}
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
