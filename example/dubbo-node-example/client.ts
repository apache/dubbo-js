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

import { createDubbo } from "@apachedubbo/dubbo-node";
import type { ReferenceConfig } from "@apachedubbo/dubbo-node";
import { ExampleService } from "./gen/example_dubbo.js";
import { discoveryOptions, registryAddress, scope } from "./settings.js";

const app = createDubbo({
  application: { name: "example-consumer" },
  ...discoveryOptions(),
  reference: { loadbalance: "roundrobin", preferReady: true, maxPendingCalls: 8 },
  connection: { connectTimeoutMs: 2500, tcpKeepAliveMs: 30_000, recoveryInitialDelayMs: 500 },
});
const target = process.env.DUBBO_URL;
const reference: ReferenceConfig = {
  ...scope,
  ...(target || !registryAddress
    ? { url: target ?? "http://127.0.0.1:50051", subscribe: false }
    : { providedBy: process.env.DUBBO_PROVIDER_APP }),
  check: true,
  checkTimeoutMs: 5000,
  timeoutMs: 1500,
  methods: { say: { idempotent: true, retries: 1, retryBackoffMs: 100, actives: 4 } },
};
const client = app.reference(ExampleService, reference);
try {
  await app.start();
  const subscription = app.subscribe(ExampleService, reference);
  try {
    const endpoints = await subscription.ready(5000);
    console.log("Discovered endpoints", endpoints.map(({ url }) => url));
    const reply = await client.say({ sentence: process.argv[2] ?? "Hello World" }, {
      timeoutMs: 1000,
      waitForReady: true,
      headers: { "x-demo-client": "node-example" },
    });
    console.log(reply.sentence);
  } finally {
    subscription.close();
  }
} finally {
  app.releaseReference(client);
  await app.close();
}
