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

import { createDubbo, defineJavaInterface, javaUnary } from "@apachedubbo/dubbo-node";
import { discoveryOptions, registryAddress, scope } from "./settings.js";

interface Profile {
  id: bigint;
  tags: string[];
}

const GreetingService = defineJavaInterface("org.apache.dubbo.example.GreetingService", {
  greet: javaUnary<[name: string], string>({
    method: "greet",
    parameterTypes: ["java.lang.String"],
    returnType: "java.lang.String",
  }),
  findProfile: javaUnary<[id: bigint], Profile>({
    method: "findProfile",
    parameterTypes: ["long"],
    returnType: "org.apache.dubbo.example.Profile",
    returnSchema: {
      kind: "object",
      className: "org.apache.dubbo.example.Profile",
      fields: {
        id: "long",
        tags: { kind: "list", element: "java.lang.String" },
      },
    },
  }),
});

const encoding = process.argv[2] ?? "wrapper";
if (encoding !== "wrapper" && encoding !== "http-json" &&
    encoding !== "application/triple+wrapper" && encoding !== "application/grpc+json") {
  throw new Error("Choose wrapper, http-json, application/triple+wrapper or application/grpc+json.");
}
const hessian = { maxDepth: 32, maxCollectionSize: 1024, maxReferences: 2048 };

const app = createDubbo({ application: { name: "java-example-consumer" }, ...discoveryOptions() });
const target = process.env.DUBBO_JAVA_URL;
const client = app.referenceJava(GreetingService, {
  ...scope,
  ...(target || !registryAddress
    ? { url: target ?? "http://127.0.0.1:50052", subscribe: false }
    : {}),
  ...(encoding === "wrapper" ? { encoding, hessian }
    : encoding === "http-json" ? { encoding }
    : encoding === "application/triple+wrapper" ? { contentType: encoding, hessian }
    : { contentType: encoding }),
  check: true,
  checkTimeoutMs: 5000,
});
try {
  await app.start();
  console.log(await client.greet(process.argv[3] ?? "Ada", { timeoutMs: 1500 }));
  if (encoding === "wrapper" || encoding === "application/triple+wrapper") {
    const profile = await client.findProfile(9007199254740993n, { timeoutMs: 1500 });
    console.log(profile.id.toString(), profile.tags.join(", "));
  }
} finally {
  app.releaseReference(client);
  await app.close();
}
