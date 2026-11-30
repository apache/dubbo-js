// Copyright 2021-2023 Buf Technologies, Inc.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//      http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { once } from "node:events";
import { createServer } from "node:http";
import { createPromiseClient } from "@apachedubbo/dubbo";
import { Empty } from "../gen/grpc/testing/empty_pb.js";
import { TestService } from "../gen/grpc/testing/test_dubbo.js";
import { createTestServers } from "../helpers/testserver.js";

describe("HTTP/1.1 cross-test listeners", function () {
  for (const name of [
    "@apachedubbo/dubbo-node (h1)",
    "@apachedubbo/dubbo-node (h1 + Service Isolation)",
    "@apachedubbo/dubbo-node (h1 + tls)",
    "@apachedubbo/dubbo-express (h1)",
    "@apachedubbo/dubbo-express (h1 + Service Isolation)",
  ] as const) {
    it(`rejects an occupied IPv4 loopback port for ${name}`, async function () {
      const occupied = createServer();
      await once(occupied.listen(0, "127.0.0.1"), "listening");
      const fixture = createTestServers().servers[name];
      try {
        const address = occupied.address();
        if (!address || typeof address === "string") {
          throw new Error("test server has no TCP address");
        }
        const start = fixture.start(address.port).then(() => fixture.stop());
        await expectAsync(start).toBeRejectedWith(
          jasmine.objectContaining({ code: "EADDRINUSE" })
        );
      } finally {
        await new Promise<void>((resolve, reject) => {
          occupied.close((error) => error ? reject(error) : resolve());
        });
      }
    });
  }

  it("uses the TLS listener for the HTTPS gRPC-web fixtures", async function () {
    const { servers, transports } = createTestServers();
    const tls = servers["@apachedubbo/dubbo-node (h1 + tls)"];
    await tls.start();
    try {
      for (const name of [
        "@apachedubbo/dubbo-node (gRPC-web, JSON, https) against @apachedubbo/dubbo-node (h1 + tls)",
        "@apachedubbo/dubbo-node (gRPC-web, binary, https) against @apachedubbo/dubbo-node (h1 + tls)",
      ] as const) {
        const client = createPromiseClient(TestService, transports[name]());
        expect((await client.emptyCall({})) instanceof Empty).toBeTrue();
      }
    } finally {
      await tls.stop();
    }
  });
});
