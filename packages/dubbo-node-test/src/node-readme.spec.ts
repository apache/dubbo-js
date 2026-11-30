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

import * as http from "node:http";
import * as http2 from "node:http2";
import { Message, MethodKind, proto3 } from "@bufbuild/protobuf";
import { createPromiseClient, createRouterTransport } from "@apachedubbo/dubbo";
import type { DubboRouter } from "@apachedubbo/dubbo";
import {
  dubboNodeAdapter,
  createGrpcTransport,
  createGrpcWebTransport,
  createDubboTransport,
} from "@apachedubbo/dubbo-node";

/* eslint-disable @typescript-eslint/require-await */

describe("node readme", function () {
  interface SayR extends Message<SayR> {
    sentence: string;
  }
  const SayR = proto3.makeMessageType<SayR>(
    "buf.connect.demo.eliza.v1.SayRequest",
    [{ no: 1, name: "sentence", kind: "scalar", T: 9 /* ScalarType.STRING */ }]
  );

  interface IntroduceRequest extends Message<IntroduceRequest> {
    name: string;
  }
  const IntroduceRequest = proto3.makeMessageType<IntroduceRequest>(
    "buf.connect.demo.eliza.v1.IntroduceRequest",
    [{ no: 1, name: "name", kind: "scalar", T: 9 /* ScalarType.STRING */ }]
  );

  const ElizaService = {
    typeName: "buf.connect.demo.eliza.v1.ElizaService",
    methods: {
      say: {
        name: "Say",
        I: SayR,
        O: SayR,
        kind: MethodKind.Unary,
      },
      introduce: {
        name: "Introduce",
        I: IntroduceRequest,
        O: SayR,
        kind: MethodKind.ServerStreaming,
      },
    },
  } as const;

  function routes(router: DubboRouter) {
    router.rpc(ElizaService, ElizaService.methods.say, async (req) => ({
      sentence: `you said: ${req.sentence}`,
    }));
  }
  const h1 = http.createServer(dubboNodeAdapter({ routes }));
  const h2 = http2.createServer(dubboNodeAdapter({ routes }));
  const sessions = new Set<http2.ServerHttp2Session>();
  h2.on("session", (session) => {
    sessions.add(session);
    session.once("close", () => sessions.delete(session));
  });

  beforeAll(async () => {
    await Promise.all([
      new Promise<void>((resolve) => h1.listen(0, "127.0.0.1", resolve)),
      new Promise<void>((resolve) => h2.listen(0, "127.0.0.1", resolve)),
    ]);
  });
  afterAll(async () => {
    for (const session of sessions) session.destroy();
    await Promise.all([
      new Promise<void>((resolve) => h1.close(() => resolve())),
      new Promise<void>((resolve) => h2.close(() => resolve())),
    ]);
  });

  function baseUrl(server: http.Server | http2.Http2Server) {
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("local readme fixture is not listening");
    }
    return `http://127.0.0.1:${address.port}`;
  }

  it("createDubboTransport()", async function () {
    // A transport for clients using the gRPC protocol with Node.js `http` module
    const transport = createDubboTransport({
      baseUrl: baseUrl(h1),
      httpVersion: "1.1",
    });
    const client = createPromiseClient(ElizaService, transport);
    const { sentence } = await client.say({ sentence: "I feel happy." });
    expect(sentence).toBe("you said: I feel happy.");
  });

  it("createGrpcTransport()", async function () {
    // A transport for clients using the gRPC protocol with Node.js `http2` module
    const transport = createGrpcTransport({
      baseUrl: baseUrl(h2),
      httpVersion: "2",
    });
    const client = createPromiseClient(ElizaService, transport);
    const { sentence } = await client.say({ sentence: "I feel happy." });
    expect(sentence).toBe("you said: I feel happy.");
  });

  it("createGrpcWebTransport()", async function () {
    // A transport for clients using the gRPC-web protocol with Node.js `http` module
    const transport = createGrpcWebTransport({
      baseUrl: baseUrl(h1),
      httpVersion: "1.1",
    });
    const client = createPromiseClient(ElizaService, transport);
    const { sentence } = await client.say({ sentence: "I feel happy." });
    expect(sentence).toBe("you said: I feel happy.");
  });

  it("createRouterTransport()", async function () {
    // A transport for clients using the in-memory createRouterTransport
    const transport = createRouterTransport(
      ({ service }) => {
        service(ElizaService, {
          say: async () => ({
            sentence: "server response",
          }),
        });
      },
      {
        transport: { baseUrl: baseUrl(h1) },
      }
    );
    const client = createPromiseClient(ElizaService, transport);
    const { sentence } = await client.say({ sentence: "I feel happy." });
    expect(sentence).toBeDefined();
  });

  it("should work as well", async function () {
    let port = -1;

    function startServer() {
      return new Promise<http2.Http2Server>((resolve) => {
        const handler = dubboNodeAdapter({ routes });
        const server = http2.createServer(handler).listen(0, () => {
          const a = server.address();
          if (a !== null && typeof a !== "string") {
            port = a.port;
          }
          resolve(server);
        });
      });
    }

    async function runClient() {
      const transport = createGrpcTransport({
        baseUrl: `http://localhost:${port}`,
        httpVersion: "2",
      });
      const client = createPromiseClient(ElizaService, transport);
      const res = await client.say({ sentence: "I feel happy." });
      // console.log(res.sentence) // you said: I feel happy.
      expect(res.sentence).toBe("you said: I feel happy.");
    }

    const server = await startServer();
    await runClient();
    server.close();
  });
});
