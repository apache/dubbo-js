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
import { defineJavaInterface, java } from '@apachedubbo/dubbo-node/java'
import { discoveryOptions, registryAddress, scope } from './settings.js'

const Profile = java.object('org.apache.dubbo.example.Profile', {
  id: java.long(),
  tags: java.list(java.string())
})
const GreetingService = defineJavaInterface('org.apache.dubbo.example.GreetingService', {
  greet: java.method({ args: [java.string()], returns: java.string() }),
  findProfile: java.method({ args: [java.long()], returns: Profile })
})

const format = process.argv[2] ?? 'wrapper'
const contentType = format === 'wrapper' ? undefined : format === 'http-json' ? 'application/json' : format
if (
  contentType !== undefined &&
  contentType !== 'application/json' &&
  contentType !== 'application/triple+wrapper' &&
  contentType !== 'application/grpc+json' &&
  contentType !== 'application/triple+hessian2'
)
  throw new Error('Unsupported Java media type')
const app = createDubbo({ name: 'java-example-consumer', ...discoveryOptions() })
const url = process.env.DUBBO_JAVA_URL
const client = app.reference(GreetingService, {
  ...scope,
  contentType,
  target: url || !registryAddress ? { url: url ?? 'http://127.0.0.1:50052' } : undefined,
  transport: contentType?.endsWith('json')
    ? undefined
    : { hessian: { maxDepth: 32, maxCollectionSize: 1024, maxReferences: 2048 } },
  startup: { mode: 'check', timeoutMs: 5000 }
})
try {
  await app.start()
  console.log(await client.greet(process.argv[3] ?? 'Ada', { timeoutMs: 1500 }))
  if (!contentType?.endsWith('json')) {
    const profile = await client.findProfile(9007199254740993n, { timeoutMs: 1500 })
    console.log(profile.id.toString(), profile.tags.join(', '))
  }
} finally {
  await app.close()
}
