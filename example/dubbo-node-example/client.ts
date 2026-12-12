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
import { discoveryOptions, region, registryAddress, rpcAuth, scope, secondRegistry } from "./settings.js";

const app = createDubbo({
  application: { name: "example-consumer", parameters: region ? { region } : undefined },
  ...discoveryOptions(),
  reference: { loadbalance: "roundrobin", preferReady: true, maxPendingCalls: 8 },
  consumer: { reads: { check: true, checkTimeoutMs: 5000, activesScope: "endpoint" } },
  connection: { connectTimeoutMs: 2500, tcpKeepAliveMs: 30_000, recoveryInitialDelayMs: 500, maxConnectionsPerAddress: 2 },
  onEvent(event) {
    if (event.type === "configurator" || event.type === "affinity" || event.type === "registrySelection") console.log(event);
  },
});
const target = process.env.DUBBO_URL;
const directToken = process.env.DUBBO_SERVICE_TOKEN;
const cluster = process.env.DUBBO_CLUSTER ?? "failover";
if (cluster !== "failover" && cluster !== "available" && cluster !== "failfast" &&
    cluster !== "forking" && cluster !== "broadcast") {
  throw new Error("Unsupported DUBBO_CLUSTER");
}
const reference: ReferenceConfig = {
  auth: rpcAuth,
  filters: [({ headers }) => { headers.set("x-demo-client", "node-example"); }],
  onSelection: process.env.DUBBO_SHOW_POLICY === "1" ? e => console.log("Endpoint selection", e) : undefined,
  onPolicy: process.env.DUBBO_SHOW_POLICY === "1" ? policy => console.log("Call policy", policy) : undefined,
  ...scope,
  ...(target || !registryAddress
    ? {
      url: target ?? "http://127.0.0.1:50051",
      subscribe: false,
      headers: directToken ? { token: directToken } : undefined,
    }
    : {
      providedBy: process.env.DUBBO_PROVIDER_APP,
      ...(secondRegistry && {
        registryStrategy: "zone-aware" as const,
        registryZone: process.env.DUBBO_REGISTRY_ZONE,
        registryZoneForce: process.env.DUBBO_FORCE_ZONE === "1",
      }),
    }),
  consumer: "reads",
  connections: Number(process.env.DUBBO_REFERENCE_CONNECTIONS ?? "0"),
  timeoutMs: 1500,
  methods: {
    say: {
      cluster, forks: 2, idempotent: true, retries: 1, retryBackoffMs: 100, actives: 4,
      ...(process.env.DUBBO_HASH_BY_SENTENCE === "true" ? {
        loadbalance: "consistenthash" as const,
        hashKeySelector: ([input]: readonly unknown[]) => (input as { sentence?: string }).sentence,
        missingHashKey: "reject" as const,
        preferReady: false,
      } : {}),
    },
  },
};
const client = app.reference(ExampleService, reference);
try {
  await app.start();
  const subscription = app.subscribe(ExampleService, reference);
  try {
    const endpoints = await subscription.ready(5000);
    console.log("Discovered endpoints", endpoints.map(({ url }) => url));
    if (process.env.DUBBO_SHOW_POLICY === "1") {
      for (const { url, service } of endpoints) {
        const { weight, listener, "Say.timeout": timeout } = service.params;
        console.log("Discovered policy", { url, listener, weight, timeout });
      }
    }
    const contentType = process.env.DUBBO_CONTENT_TYPE;
    if (contentType !== undefined && contentType !== "application/grpc+proto" &&
        contentType !== "application/grpc+json" && contentType !== "application/json" &&
        contentType !== "application/proto") {
      throw new Error("Unsupported Triple content type");
    }
    const reply = await client.say({ sentence: process.argv[2] ?? "Hello World" }, {
      contentType,
      timeoutMs: 1000,
      waitForReady: true,
    });
    console.log(reply.sentence);
  } finally {
    subscription.close();
  }
} finally {
  app.releaseReference(client);
  await app.close();
}
