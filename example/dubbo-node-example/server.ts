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

import { setTimeout as delay } from "node:timers/promises";
import { accessLog, createDubbo } from "@apachedubbo/dubbo-node";
import { ExampleService } from "./gen/example_dubbo.js";
import { discoveryOptions, region, rpcAuth, scope } from "./settings.js";

const app = createDubbo({
  application: {
    name: "example-provider", metadataType: "local",
    parameters: region ? { region } : undefined,
  },
  provider: { api: { executesScope: "method", weight: 100, warmupMs: 0 } },
  ...discoveryOptions(true),
  protocol: {
    tri: {
      host: process.env.DUBBO_HOST ?? "127.0.0.1",
      advertisedHost: process.env.DUBBO_ADVERTISED_HOST,
      register: process.env.DUBBO_DIRECT_ONLY === "1" ? false : undefined,
      parameters: { listener: "example-api" },
      contextPath: process.env.DUBBO_CONTEXT_PATH,
      port: Number(process.env.DUBBO_TRIPLE_PORT ?? "50051"),
      accepts: 256,
      triple: { maxMessageSize: 4 * 1024 * 1024, maxConcurrentStreams: 100 },
      httpJson: {
        port: Number(process.env.DUBBO_JSON_PORT ?? "8080"),
        advertisedPort: process.env.DUBBO_ADVERTISED_JSON_PORT
          ? Number(process.env.DUBBO_ADVERTISED_JSON_PORT) : undefined,
      },
      contentTypes: process.env.DUBBO_TRIPLE_MEDIA === "1"
        ? ["application/grpc", "application/grpc+json", "application/json", "application/proto"]
        : undefined,
    },
  },
});

const replyDelayMs = Number(process.env.DUBBO_REPLY_DELAY_MS ?? "0");
if (!Number.isFinite(replyDelayMs) || replyDelayMs < 0) {
  throw new Error("DUBBO_REPLY_DELAY_MS must be a non-negative number");
}

app.publish(ExampleService, {
  async say({ sentence }, { signal }) {
    if (replyDelayMs > 0) await delay(replyDelayMs, undefined, { signal });
    return { sentence: `You said: ${sentence}` };
  },
}, {
  ...scope,
  auth: rpcAuth,
  token: process.env.DUBBO_SERVICE_TOKEN,
  path: process.env.DUBBO_SERVICE_PATH,
  javaDiscoveryAlias: process.env.DUBBO_JAVA_DISCOVERY_ALIAS === "true",
  delayMs: Number(process.env.DUBBO_EXPORT_DELAY_MS ?? "0"),
  provider: "api",
  rpcObservers: process.env.DUBBO_ACCESS_LOG === "1" ? [accessLog(entry => console.log(entry))] : [],
  parameters: { team: "examples" },
  methods: { say: { timeoutMs: 1500, executes: 16 } },
});

await app.start();
console.log("Dubbo provider is listening", app.address());
if (process.env.DUBBO_SERVICE_CONTROL === "1") {
  const route = app.service(ExampleService, scope);
  process.on("SIGUSR2", () => {
    const change = app.status().services[0]?.phase === "serving"
      ? route.unexport(5000) : route.restore();
    void change.then(() => console.log("Service phase", app.status().services[0]?.phase), console.error);
  });
  console.log("Toggle service with kill -USR2", process.pid);
}
function stop() {
  void app.close().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
