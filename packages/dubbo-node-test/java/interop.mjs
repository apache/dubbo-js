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

import { defineJavaInterface, java, createJavaTransport } from "@apachedubbo/dubbo-node/java";
import { createRpcMetrics } from "@apachedubbo/dubbo-observable";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { Agent, createServer as createHttpServer } from "node:http";
import {
  connect as connectHttp2,
  constants as http2Constants,
  createServer as createHttp2Server,
} from "node:http2";
import { connect, createServer as createTcpServer } from "node:net";
import { join } from "node:path";
import { env as processEnv } from "node:process";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import {
  Code, DubboError, createDubboRouter, createClient,
} from "@apachedubbo/dubbo";
import {
  createAsyncIterable, createFetchHandler, encodeEnvelope,
} from "@apachedubbo/dubbo/protocol";
import {
  Http2SessionManager,
  compressionBrotli,
  compressionGzip,
  createDubbo,
  createHttpTransport,
  createNodeHttpClient,
  createTripleTransport,
  dubboNodeAdapter,
} from "@apachedubbo/dubbo-node";
import { createTripleTransport as createWebTransport } from "@apachedubbo/dubbo-web";
import grpc from "@grpc/grpc-js";
import {
  buildJavaFixture, fixtureVersion, runtimeVersion, dubboVersion as version,
} from "./build-fixture.mjs";
import { createManualMetricReader } from "./metric-reader.mjs";
import { registerContentTypeTests } from "./content-type.mjs";
import { registerHessianCompatibilityTests } from "./hessian-compat.mjs";
import { registerHessianTypeTests } from "./hessian-types.mjs";
import { registerHessianWireTests } from "./hessian-wire.mjs";
import { executable } from "../src/helpers/executable.mjs";

const directory = fileURLToPath(new URL(".", import.meta.url));
const options = { serviceGroup: "interop", serviceVersion: "2.1.0" };
const host = "127.0.0.1";
const count = 9_007_199_254_740_993n;
const legacyName = "org.apache.dubbo.js.interop.LegacyService";
const call = { timeoutMs: 5_000 };
const scopeHeaders = {
  "tri-service-group": options.serviceGroup,
  "tri-service-version": options.serviceVersion,
};

const javaMethods = defineJavaInterface(legacyName, {
  describe: java.method({ name:"describe", args:[java.string(), java.int()], returns:java.string() }),
  identifyText: java.method({ name:"identify", args:[java.string()], returns:java.string() }),
  identifyLong: java.method({ name:"identify", args:[java.long()], returns:java.string() }),
  echoLong: java.method({ name:"echoLong", args:[java.long()], returns:java.long() }),
  echoUser: java.method({args:[java.custom(legacyName+"$User")],returns:java.custom(legacyName+"$User")}),
  echoList: java.method({ name:"echoList", args:[java.custom("java.util.List")], returns:java.custom("java.util.List") }),
  stringMap: java.method({name:"echoMap", args:[java.map(java.string(),java.string())],returns:java.map(java.string(),java.string())}),
  echoMap: java.method({ name:"echoMap", args:[java.custom("java.util.Map")], returns:java.custom("java.util.Map") }),
  echoInts: java.method({ name:"echoInts", args:[java.array(java.int())], returns:java.array(java.int()) }),
  echoStrings: java.method({ name:"echoStrings", args:[java.array(java.string())], returns:java.array(java.string()) }),
  ping: java.method({ name:"ping", args:[], returns:java.void() }),
});

let Payload;
let TripleInterop;
let FormatInterop;
let FormatSample;
let classpath;
let buildDirectory;
let hessianVersion;
let javaProvider;
let javaPort;
let javaSession;
let nodeH2;
let nodeHttp;
let handler;
const sessions = new Set();
const wire = [];
let gzipRequests = 0;
let gzipResponses = 0;
const nodeImplementation = {
  unary(request) {
    if (request.text === "reject")
      throw new DubboError("Rejected by JS", Code.InvalidArgument);
    return nodeReply(request);
  },
  async *serverStream(request) {
    yield nodeReply(request);
    yield nodeReply({ ...request, count: request.count + 1n });
  },
  async clientStream(requests) {
    const texts = [];
    let total = 0n;
    for await (const request of requests) {
      texts.push(request.text);
      total += request.count;
    }
    return nodeReply({ text: texts.join(","), count: total });
  },
  async *bidiStream(requests) {
    for await (const request of requests) yield nodeReply(request);
  },
};

before(
  async () => {
    const fixture = await buildJavaFixture(fixtureVersion, runtimeVersion);
    buildDirectory = fixture.directory;
    classpath = fixture.classpath;
    Payload = fixture.Payload;
    TripleInterop = fixture.TripleInterop;
    FormatInterop = fixture.FormatInterop;
    FormatSample = fixture.FormatSample;

    javaPort = await freePort();
    javaProvider = fixtureProcess("provider", javaPort);
    await javaProvider.waitFor("JAVA_READY");
    assert.equal(javaProvider.line("DUBBO_VERSION"), version);
    hessianVersion = fixture.hessian;
    assert.equal(javaProvider.line("HESSIAN_LITE_VERSION"), hessianVersion);
    javaSession = new Http2SessionManager(`http://${host}:${javaPort}`);

    handler = dubboNodeAdapter({
      acceptCompression: [
        {
          name: compressionGzip.name,
          async compress(bytes, signal) {
            gzipResponses++;
            return compressionGzip.compress(bytes, signal);
          },
          async decompress(bytes, maxBytes, signal) {
            gzipRequests++;
            return compressionGzip.decompress(bytes, maxBytes, signal);
          },
        },
      ],
      routes(router) {
        router.service(TripleInterop, nodeImplementation, options);
        router.service(FormatInterop, { echo: (request) => request }, options);
      },
    });
    nodeH2 = createHttp2Server((request, response) => {
      wire.push({
        path: request.url,
        type: request.headers["content-type"],
        group: request.headers["tri-service-group"],
        version: request.headers["tri-service-version"],
      });
      handler(request, response);
    });
    nodeH2.on("session", (session) => {
      sessions.add(session);
      session.on("close", () => sessions.delete(session));
    });
    nodeHttp = createHttpServer(handler);
    await Promise.all([listen(nodeH2, "::1"), listen(nodeHttp)]);
  },
  { timeout: 240_000 }
);

after(async () => {
  javaSession?.abort();
  for (const session of sessions) session.destroy();
  try {
    await Promise.all([
      javaProvider?.stop(),
      nodeH2?.listening ? close(nodeH2) : undefined,
      nodeHttp?.listening ? close(nodeHttp) : undefined,
    ]);
  } finally {
    if (buildDirectory) await rm(buildDirectory, { recursive: true, force: true });
  }
});

if (processEnv.DUBBO_TEST_TRIPLE_BROWSER === "1") {
  test("Triple browser CORS with Java and Node providers", { timeout: 120000 }, async () => {
    assert.equal(processEnv.DUBBO_TEST_TRIPLE_CODECS, "1", "Browser interop needs the TripleCodec fixture");
    const { verifyBrowser } = await import("./browser-cors.mjs");
    await verifyBrowser({ java:fixtureProcess, listen, close, freePort, TripleInterop, buildDirectory, options });
  });
}

registerContentTypeTests(() => ({
  javaPort, Payload, TripleInterop, handler, javaMethods, version,
  httpPort: nodeHttp.address().port,
  assertJavaConsumer, listen, close,
}));

test("Java and JS generate the same Protobuf bytes for the reference request", () => {
  const expected = Buffer.from("0a0568656c6c6f108180808080808010", "hex");
  assert.deepEqual(Buffer.from(new Payload({ text: "hello", count }).toBinary()), expected);
  assert.deepEqual(Buffer.from(javaProvider.line("JAVA_PROTOBUF"), "base64"), expected);
});

test(
  "Java produces real ZooKeeper application registration, mapping and metadata",
  { timeout: 35_000 },
  async () => {
    const listenPort = await freePort();
    const registry = fixtureProcess("registry", listenPort);
    try {
      await registry.waitFor("JAVA_REGISTRY_OK");
      assert.equal(await registry.exit, 0, registry.output());
      assert.equal(registry.line("DUBBO_VERSION"), version);
      const app = "dubbo-js-interop-provider";
      const instance = JSON.parse(registry.line("JAVA_INSTANCE_RECORD"));
      const metadata = JSON.parse(registry.line("JAVA_METADATA"));
      assert.equal(instance.name, app);
      assert.equal(instance.port, listenPort);
      assert.equal(
        registry.line("JAVA_INSTANCE_PATH"),
        `/services/${app}/${instance.id}`
      );
      assert.equal(
        instance.payload.metadata["dubbo.metadata.revision"],
        metadata.revision
      );
      assert.equal(
        instance.payload.metadata["dubbo.metadata.storage-type"],
        "remote"
      );
      assert.deepEqual(
        JSON.parse(instance.payload.metadata["dubbo.endpoints"]),
        [{ port: listenPort, protocol: "tri" }]
      );
      assert.equal(metadata.app, app);
      assert.match(metadata.revision, /^[a-f0-9]{32}$/);
      assert.equal(registry.line("JAVA_MAPPING"), app);
      assert.equal(registry.line("JAVA_LEGACY_MAPPING"), app);

      for (const name of [legacyName, TripleInterop.typeName]) {
        const { group, version, protocol, path, port } =
          metadata.services[`interop/${name}:2.1.0:tri`];
        assert.deepEqual(
          { group, version, protocol, path, port },
          {
            group: "interop",
            version: "2.1.0",
            protocol: "tri",
            path: name,
            port: listenPort,
          }
        );
      }
    } finally {
      await registry.stop();
    }
  }
);

test("Node invokes all four Protobuf RPC types on Java over HTTP/2", async () => {
  await verifyRpcTypes(javaIdlClient(false));
});

function javaIdlClient(json, sessionManager = javaSession) {
  const transport = {
    baseUrl: `http://${host}:${javaPort}`,
    sessionManager,
  };
  return createClient(
    TripleInterop,
    createTripleTransport(json ? { ...transport, contentType: "application/grpc+json" } : transport),
    options
  );
}

if (process.env.DUBBO_TEST_JAVA_PEERS === "1" && runtimeVersion && runtimeVersion !== fixtureVersion) {
  test("Content-Type: release and candidate Java peers preserve IDL and Wrapper in both directions", async () => {
    const release = await buildJavaFixture(fixtureVersion, fixtureVersion, process.env.DUBBO_JAVA_BASELINE_SHA256 || null);
    let provider, consumer;
    try {
      consumer = launchJava(release.classpath, "java-peer", javaPort);
      await consumer.waitFor("JAVA_CONSUMER_OK");
      assert.equal(await consumer.exit, 0, consumer.output());
      assert.equal(consumer.line("DUBBO_VERSION"), fixtureVersion);
      const port = await freePort();
      provider = launchJava(release.classpath, "provider-baseline", port);
      await provider.waitFor("JAVA_READY");
      assert.equal(provider.line("DUBBO_VERSION"), fixtureVersion);
      await assertJavaConsumer("java-peer", port);
      if (process.env.DUBBO_TEST_TRIPLE_HTTP === "1") {
        for (const type of ["application/proto", "application/json"]) {
          for (const version of ["2", "1.1"]) await assertJavaConsumer("java-peer", javaPort, type, version);
        }
      }
    } finally {
      await consumer?.stop();
      await provider?.stop();
      await rm(release.directory, { recursive: true, force: true });
    }
  });
}

test("Content-Type: managed provider intersects policies, isolates routes and rolls back invalid reexports", async () => {
  const proto = "application/proto", json = "application/json", grpc = "application/grpc";
  const unary = { ...TripleInterop, methods: { unary: TripleInterop.methods.unary } };
  let calls = 0;
  const impl = { unary(input) { calls++; return input; } };
  const app = createDubbo({
    name: "format-provider",
    listeners: { tri: { host, port: 0, accept: [json, grpc, proto] } },
  });
  const handle = app.publish(unary, impl, { registration:"private", group: "first", accept: [json, proto],
      methods: { unary: { accept: [json, grpc] } } })
  app.publish(unary, impl, { registration:"private", group: "second", accept: [grpc] });
  try {
    await app.start();
    const url = `http://${host}:${app.address().port}`;
    const client = group => app.reference(unary, {target:{url},group,cluster:{strategy:"failover",retries:0}});
    const first = client("first"), second = client("second");
    const invoke = (client, contentType) => client.unary({ text: "ok" }, { ...call, contentType });
    assert.equal((await invoke(first, json)).text, "ok");
    await assert.rejects(invoke(first, grpc));
    await assert.rejects(invoke(first, proto));
    await assert.rejects(invoke(second, json));
    assert.equal((await invoke(second, grpc)).text, "ok");
    assert.equal(calls, 2);
    await assert.rejects(handle.reexport({ accept: [proto] }), { code: Code.InvalidArgument });
    assert.equal((await invoke(first, json)).text, "ok");
    await handle.reexport({ accept: [grpc] });
    await assert.rejects(invoke(first, json));
    assert.equal((await invoke(first, grpc)).text, "ok");
    assert.equal(calls, 4);
  } finally {
    await app.close();
  }
});

if (process.env.DUBBO_TEST_TRIPLE_HTTP === "1") {
  for (const httpVersion of ["2", "1.1"]) {
    test(`Content-Type HTTP/${httpVersion} managed Node switches formats without leaking call settings`, async () => {
      const app = createDubbo({ name: "managed-http",
        defaults: { client: { contentType: "application/json" } } });
      const policies = [];
      const client = app.reference({...TripleInterop,methods:{unary:TripleInterop.methods.unary}}, { target:{url:`http://${host}:${javaPort}`}, transport:{httpVersion},
        group: options.serviceGroup, version: options.serviceVersion, diagnostics:{onPolicy: p => policies.push(p.contentType)} });
      try {
        await app.start();
        for (const contentType of [undefined, "application/proto", undefined]) {
          assertPayload(await client.unary({ text: "混合", count }, { ...call, contentType }), "java:混合", count);
        }
        assert.deepEqual(policies.map(p => p.source), ["referenceDefault", "call", "referenceDefault"]);
        const binary = client.unary({ text: "grpc", count }, { ...call, contentType: "application/grpc" });
        if (httpVersion === "2") assertPayload(await binary, "java:grpc", count);
        else await assert.rejects(binary, { code: Code.InvalidArgument });
      } finally {
        await app.close();
      }
    });
    for (const type of ["json", "proto"]) {
      const contentType = "application/" + type;
      test(`Content-Type HTTP/${httpVersion} Node calls Java with ${type}`, async () => {
        const transport = createHttpTransport({
          baseUrl: `http://${host}:${javaPort}`, httpVersion, contentType,
          ...(httpVersion === "2" ? { sessionManager: javaSession } : {}),
        });
        const client = createClient(TripleInterop, transport, options);
        assertPayload(await client.unary({ text: "你好", count }, call), "java:你好", count);
        assertPayload(await client.unary({}, call), "java:", 0n);
        const sample = FormatSample.fromJson({
          data: "AAH/", state: "READY", id: count.toString(), time: "2023-11-14T22:13:20.123456789Z",
        });
        const echo = createClient(FormatInterop, transport, options);
        assert.ok(FormatSample.equals(await echo.echo(sample, call), sample));
        if (httpVersion === "1.1") {
          const web = createWebTransport({ baseUrl: `http://${host}:${javaPort}` });
          const browser = createClient(FormatInterop, web, options);
          assert.ok(FormatSample.equals(await browser.echo(sample, { ...call, contentType }), sample));
        }
      });
      test(`Content-Type HTTP/${httpVersion} Java Reference calls Node with ${type}`, async () => {
        const sockets = new Set();
        const seen = [];
        const server = (httpVersion === "2" ? createHttp2Server : createHttpServer)((req, res) => {
          seen.push(req.headers["content-type"]);
          if (req.url.endsWith("/Unary") && seen.length <= 2) sockets.add(req.stream?.session ?? req.socket);
          if (seen.length >= 3 && seen.length <= 5) {
            req.resume();
            if (seen.length === 3) res.setHeader("content-type", type === "proto" ? "application/json" : "application/proto");
            if (seen.length === 4) {
              res.statusCode = 415;
              res.setHeader("content-type", contentType);
            }
            // The body is valid for the requested type. A lax client could silently accept it.
            const reply = new Payload({ text: "should-not-parse", count });
            res.end(type === "proto" ? reply.toBinary() : reply.toJsonString());
            return;
          }
          handler(req, res);
        });
        try {
          await assertJavaConsumer(`bare-${type}-${httpVersion}`, await listen(server, "::1"));
          assert.deepEqual(seen, Array(7).fill(contentType));
          assert.equal(sockets.size, 1);
        } finally {
          await close(server);
        }
      });
    }
  }
}

if (process.env.DUBBO_TEST_GRPC_JSON === "1") {
  test("Content-Type: Node invokes Java with gRPC ProtoJSON on all four RPC types", async () => {
    await verifyRpcTypes(javaIdlClient(true));
  });
  test("Content-Type: Java invokes Node with gRPC ProtoJSON on all four RPC types", async () => {
    const seen = [];
    const server = createHttp2Server((req, res) => {
      seen.push(req.headers["content-type"]);
      handler(req, res);
    });
    try {
      await assertJavaConsumer("consumer-json", await listen(server, "::1"));
      assert.deepEqual(seen, Array(5).fill("application/grpc+json"));
    } finally {
      await close(server);
    }
  });
  test("Content-Type: managed direct IDL calls honor the method and per-call format", async () => {
    const app = createDubbo({ name: "format-consumer" });
    const policies = [];
    const reference = app.reference(TripleInterop, {
      target:{url:`http://${host}:${javaPort}`},
      group: options.serviceGroup,
      version: options.serviceVersion,
      contentType: "application/grpc+json",
      methods: { unary: { contentType: "application/grpc+proto" } },
      diagnostics:{ onPolicy: policy => policies.push(policy.contentType) },
    });
    try {
      await app.start();
      await verifyRpcTypes(reference);
      assert.deepEqual(policies.map(p => p.source), ["method", "reference", "reference", "reference", "method"]);
      const json = "application/grpc+json";
      assertPayload(await reference.unary({ text: "once", count }, { ...call, contentType: json }), "java:once", count);
      assert.deepEqual(policies.at(-1), { source: "call", key: "contentType", value: json });
      assertPayload(await reference.unary({ text: "again", count }, call), "java:again", count);
      assert.equal(policies.at(-1).value, "application/grpc+proto");
      await assert.rejects(reference.unary({}, { ...call, headers: { "Content-Type": json } }), {
        code: Code.InvalidArgument,
      });
    } finally {
      await app.close();
    }
  });
  test("Content-Type: mixed HTTP/2 calls keep their own format across 32 concurrent streams", async () => {
    const manager = new Http2SessionManager(`http://${host}:${javaPort}`);
    const request = manager.request.bind(manager);
    const connections = new Set();
    const streamIds = new Set();
    manager.request = async (...args) => {
      const stream = await request(...args);
      assert.ok(stream.session);
      connections.add(stream.session);
      const record = () => streamIds.add(stream.id);
      if (stream.pending) stream.once("ready", record);
      else record();
      return stream;
    };
    try {
      const clients = [javaIdlClient(false, manager), javaIdlClient(true, manager)];
      if (process.env.DUBBO_TEST_TRIPLE_HTTP === "1") {
        for (const contentType of ["application/proto", "application/json"]) {
          clients.push(createClient(TripleInterop, createHttpTransport({
            baseUrl: `http://${host}:${javaPort}`, httpVersion: "2", sessionManager: manager, contentType,
          }), options));
        }
      }
      const calls = async () => (await javaIdlClient(false).unary({ text: "wire-calls" }, call)).count;
      const before = await calls();
      for (const first of [0, 1]) {
        await Promise.all(Array.from({ length: 32 }, async (_, i) => {
          for (let j = 0; j < 16; j++) {
            const text = `mix-${first}-${i}-${j}`;
            const response = await clients[(first + i + j) % clients.length].unary({ text, count }, call);
            assertPayload(response, `java:${text}`, count);
          }
        }));
      }
      assert.equal(connections.size, 1);
      assert.equal(streamIds.size, 1024);
      assert.equal(await calls() - before, 1024n);
    } finally {
      manager.abort();
    }
  });
}

async function verifyRpcTypes(client) {
  const request = { text: "hello", count };
  assertPayload(await client.unary(request, call), "java:hello", count);
  const list = await collect(client.serverStream(request, call));
  assert.equal(list.length, 2);
  assertPayload(list[0], "java:hello", count);
  assertPayload(list[1], "java:hello", count + 1n);
  assertPayload(await client.clientStream(input(), call), "java:one,two", 3n);

  let sendSecond;
  const firstResponse = new Promise((resolve) => { sendSecond = resolve; });
  async function* duplexInput() {
    yield { text: "one", count: 1n };
    await firstResponse;
    yield { text: "two", count: 2n };
  }
  const duplex = client.bidiStream(duplexInput(), call)[Symbol.asyncIterator]();
  try {
    assertPayload((await duplex.next()).value, "java:one", 1n);
    sendSecond();
    assertPayload((await duplex.next()).value, "java:two", 2n);
    assert.equal((await duplex.next()).done, true);
  } finally {
    sendSecond();
    await duplex.return?.();
  }
  await assert.rejects(client.unary({ text: "reject" }, call), {
    code: Code.InvalidArgument,
  });
}

test("Node reads a fragmented Java response and enforces its message limit", async () => {
  const baseUrl = `http://${host}:${javaPort}`;
  const transport = (readMaxBytes) =>
    createTripleTransport({ baseUrl, sessionManager: javaSession, readMaxBytes });
  const client = createClient(TripleInterop, transport(), options);
  const constrained = createClient(
    TripleInterop,
    transport(64 * 1024),
    options
  );
  const text = Array.from({ length: 150_000 }, (_, index) =>
    index.toString(16)
  ).join("/");
  const response = await client.unary({ text, count }, call);
  assert.ok(response.text === "java:" + text, "fragmented response payload");
  assert.equal(response.count, count);
  await assert.rejects(constrained.unary({ text, count }, call), {
    code: Code.ResourceExhausted,
  });
  assertPayload(
    await constrained.unary({ text: "after-limit", count }, call),
    "java:after-limit",
    count
  );
});

test(
  "the Web Triple transport limits a Java ProtoJSON response and can call again",
  {
    skip:
      version === "3.3.0" &&
      "3.3.0 does not register the fixture's IDL HTTP/1.1 mapping",
  },
  async () => {
    const client = createClient(
      TripleInterop,
      createWebTransport({
        baseUrl: `http://${host}:${javaPort}`,
        readMaxBytes: 256,
      }),
      options
    );
    const response = await client
      .unary({ text: "before-limit", count }, call)
      .catch((error) => {
        throw new Error(`${error.message}\n${javaProvider.output()}`, {
          cause: error,
        });
      });
    assertPayload(response, "java:before-limit", count);
    await assert.rejects(
      client.unary({ text: "用户".repeat(512), count }, call),
      { code: Code.ResourceExhausted }
    );
    assertPayload(
      await client.unary({ text: "after-limit", count }, call),
      "java:after-limit",
      count
    );
  }
);

test(
  "Node cancels a call before sending it on a new Java HTTP/2 connection",
  { timeout: 10_000 },
  async () => {
    const baseUrl = `http://${host}:${javaPort}`;
    let started;
    const connecting = new Promise((resolve) => {
      started = resolve;
    });
    const sessionManager = new Http2SessionManager(baseUrl, {}, {
      createConnection() {
        started();
        return connect(javaPort, host);
      },
    });
    const request = sessionManager.request.bind(sessionManager);
    let openedStreams = 0;
    sessionManager.request = async (...args) => {
      const stream = await request(...args);
      openedStreams++;
      return stream;
    };
    const client = createClient(
      TripleInterop,
      createTripleTransport({ baseUrl, sessionManager }),
      options
    );
    try {
      const controller = new AbortController();
      const canceled = assert.rejects(
        client.unary(
          { text: "canceled", count },
          { ...call, signal: controller.signal }
        ),
        { code: Code.Canceled }
      );
      await connecting;
      assert.equal(sessionManager.state(), "connecting");
      controller.abort();
      await canceled;
      assertPayload(
        await client.unary({ text: "after-cancel", count }, call),
        "java:after-cancel",
        count
      );
      assert.equal(openedStreams, 1);
    } finally {
      sessionManager.abort();
    }
  }
);

for (const [scenario, failOnHeader] of [
  ["the consumer stops reading", false],
  ["the header callback throws before reading", true],
]) {
  test(
    `Node cancels an active Java bidi stream when ${scenario}`,
    { timeout: 10_000 },
    async () => {
      const baseUrl = `http://${host}:${javaPort}`;
      const sessionManager = new Http2SessionManager(baseUrl);
      const request = sessionManager.request.bind(sessionManager);
      let firstStream;
      let firstSession;
      let lastSession;
      sessionManager.request = async (...args) => {
        const stream = await request(...args);
        lastSession = stream.session;
        firstStream ??= stream;
        firstSession ??= lastSession;
        return stream;
      };
      const client = createClient(
        TripleInterop,
        createTripleTransport({ baseUrl, sessionManager }),
        options
      );
      let releaseInput;
      const pause = new Promise((resolve) => {
        releaseInput = resolve;
      });
      async function* input() {
        yield { text: "first", count };
        await pause;
      }
      let closed;
      function waitForClose() {
        assert.equal(sessionManager.state(), "open");
        return once(firstStream, "close", {
          signal: AbortSignal.timeout(2_000),
        });
      }
      const callbackError = new Error("header callback failed");
      const replies = client
        .bidiStream(input(), {
          ...call,
          onHeader: failOnHeader
            ? () => {
                closed = waitForClose();
                throw callbackError;
              }
            : undefined,
        })
        [Symbol.asyncIterator]();
      try {
        if (failOnHeader) {
          await assert.rejects(
            replies.next(),
            (error) => error === callbackError
          );
        } else {
          const reply = await replies.next();
          assert.equal(reply.done, false);
          assertPayload(reply.value, "java:first", count);
          closed = waitForClose();
          await replies.return?.();
        }
        assert.ok(closed, "Java returned a bidi response");
        await closed;
        assert.equal(firstStream.rstCode, http2Constants.NGHTTP2_CANCEL);
        assert.equal(sessionManager.state(), "idle");
        assertPayload(
          await client.unary({ text: "after-bidi", count }, call),
          "java:after-bidi",
          count
        );
        assert.ok(firstSession);
        assert.equal(lastSession, firstSession);
      } finally {
        releaseInput();
        sessionManager.abort();
        await replies.return?.();
      }
    }
  );
}

for (const completeEarly of [true, false]) {
  test(
    `a pending bidi request producer is closed when ${
      completeEarly ? "Java completes early" : "the caller aborts"
    }`,
    { timeout: 10_000 },
    async () => {
      const baseUrl = `http://${host}:${javaPort}`;
      const sessionManager = new Http2SessionManager(baseUrl);
      const request = sessionManager.request.bind(sessionManager);
      let currentSession;
      let firstStream;
      sessionManager.request = async (...args) => {
        const stream = await request(...args);
        currentSession = stream.session;
        firstStream ??= stream;
        return stream;
      };
      const client = createClient(
        TripleInterop,
        createTripleTransport({ baseUrl, sessionManager }),
        options
      );
      let startedSecond;
      let resolveSecond;
      const waiting = new Promise((resolve) => {
        startedSecond = resolve;
      });
      const pending = new Promise((resolve) => {
        resolveSecond = resolve;
      });
      const controller = new AbortController();
      const cause = new Error("cancel pending upload");
      const text = completeEarly ? "complete-after-one" : "pending-upload";
      let reads = 0;
      let returns = 0;
      const input = {
        [Symbol.asyncIterator]() {
          return {
            next() {
              reads++;
              if (reads === 1) {
                return Promise.resolve({ done: false, value: { text, count } });
              }
              startedSecond();
              return pending;
            },
            return() {
              returns++;
              // A producer can start closing while its pending next remains unresolved.
              return new Promise(() => {});
            },
          };
        },
      };
      const replies = client
        .bidiStream(input, {
          ...call,
          signal: controller.signal,
        })
        [Symbol.asyncIterator]();
      try {
        assertPayload((await replies.next()).value, `java:${text}`, count);
        const originalSession = currentSession;
        await waiting;
        const closed = firstStream.closed
          ? Promise.resolve()
          : once(firstStream, "close", { signal: AbortSignal.timeout(2_000) });
        if (completeEarly) {
          assert.equal((await replies.next()).done, true);
        } else {
          const canceled = assert.rejects(replies.next(), {
            code: Code.Canceled,
            cause,
          });
          controller.abort(cause);
          await canceled;
        }
        await closed;
        assert.equal(
          firstStream.rstCode,
          completeEarly
            ? http2Constants.NGHTTP2_NO_ERROR
            : http2Constants.NGHTTP2_CANCEL
        );
        assert.equal(
          returns,
          1,
          "source is closed without waiting for its second message"
        );
        resolveSecond({ done: false, value: { text: "too-late", count } });
        assertPayload(
          await client.unary({ text: "after-upload", count }, call),
          "java:after-upload",
          count
        );
        assert.equal(currentSession, originalSession);
        assert.equal(reads, 2);
      } finally {
        resolveSecond({ done: true, value: undefined });
        sessionManager.abort();
        await replies.return?.();
      }
    }
  );
}

test(
  "Node sends CANCEL to Java for an in-flight unary canceled with a custom cause",
  {
    timeout: 10_000,
  },
  async () => {
    const baseUrl = `http://${host}:${javaPort}`;
    const sessionManager = new Http2SessionManager(baseUrl);
    const request = sessionManager.request.bind(sessionManager);
    let opened;
    const streamOpened = new Promise((resolve) => {
      opened = resolve;
    });
    let currentSession;
    sessionManager.request = async (...args) => {
      const stream = await request(...args);
      currentSession = stream.session;
      opened(stream);
      return stream;
    };
    const client = createClient(
      TripleInterop,
      createTripleTransport({ baseUrl, sessionManager }),
      options
    );
    try {
      const controller = new AbortController();
      const cause = new Error("cancel one unary call");
      const canceled = assert.rejects(
        client.unary({ text: "slow" }, { ...call, signal: controller.signal }),
        { code: Code.Canceled, rawMessage: cause.message, cause }
      );
      const stream = await streamOpened;
      const originalSession = currentSession;
      const signal = AbortSignal.timeout(2_000);
      const closed = once(stream, "close", { signal });
      if (!stream.writableFinished) await once(stream, "finish", { signal });
      controller.abort(cause);
      await canceled;
      await closed;
      assert.equal(stream.rstCode, http2Constants.NGHTTP2_CANCEL);
      assertPayload(
        await client.unary({ text: "after-custom-cancel", count }, call),
        "java:after-custom-cancel",
        count
      );
      assert.ok(originalSession);
      assert.equal(currentSession, originalSession);
    } finally {
      sessionManager.abort();
    }
  }
);

test(
  "Java invokes all four Protobuf RPC types on Node and exchanges gzip messages",
  { timeout: 35_000 },
  async () => {
    const requestsBefore = gzipRequests;
    const responsesBefore = gzipResponses;
    await assertJavaConsumer("consumer", nodeH2.address().port);
    assert.deepEqual(
      wire.splice(0),
      ["Unary", "Unary", "ServerStream", "ClientStream", "BidiStream"].map((method) => ({
        path: `/${TripleInterop.typeName}/${method}`,
        type: "application/grpc+proto",
        group: "interop",
        version: "2.1.0",
      }))
    );
    assert.ok(gzipRequests > requestsBefore, "Node decoded Java's gzip request");
    assert.ok(gzipResponses > responsesBefore, "Java decoded Node's gzip response");
  }
);

test("canceled HTTP/2 admission leaves one shared Java handshake and preserves the survivor's wire deadline", { timeout: 15_000 }, async () => {
  const sockets = new Set();
  let acceptedConnections = 0;
  let forward;
  const settings = new Promise((resolve) => { forward = resolve; });
  const relay = createTcpServer({ pauseOnConnect: true }, (socket) => {
    acceptedConnections++;
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.once("close", () => sockets.delete(socket));
    void settings.then(() => {
      if (socket.destroyed) return;
      const upstream = connect(javaPort, host);
      socket.once("close", () => upstream.destroy());
      upstream.once("close", () => socket.destroy());
      upstream.on("error", () => socket.destroy());
      socket.pipe(upstream).pipe(socket);
    });
  });
  const baseUrl = `http://${host}:${await listen(relay)}`;
  const manager = new Http2SessionManager(baseUrl, { connectTimeoutMs: 5000 });
  const client = createClient(TripleInterop, createTripleTransport({
    baseUrl, sessionManager: manager,
  }), options);
  const controller = new AbortController();
  let canceledDispatches = 0;
  let inputReads = 0;
  async function* input() {
    inputReads++;
    yield { text: "expired", count };
  }
  try {
    const accepted = once(relay, "connection");
    const canceled = assert.rejects(manager.request("POST", "/canceled", {}, {}, controller.signal, undefined, {
      beforeDispatch() {},
      onDispatch() { canceledDispatches++; },
    }), { name: "AbortError" });
    void canceled.catch(() => undefined);
    const continued = client.unary({ text: "wire-deadline" }, { timeoutMs: 4000 });
    void continued.catch(() => undefined);
    await accepted;
    controller.abort();
    assert.equal(await Promise.race([canceled.then(() => true), delay(750, false, { ref: false })]), true);
    await assert.rejects(client.clientStream(input(), { timeoutMs: 250 }), { code: Code.DeadlineExceeded });
    assert.equal(inputReads, 0);
    assert.equal(manager.state(), "connecting");
    assert.equal(sockets.size, 1);

    forward();
    const response = await continued;
    assert.equal(response.text, "java:wire-deadline");
    assert.ok(response.count > 0n && response.count <= 3800n, `Java saw ${response.count}ms`);
    assert.equal(canceledDispatches, 0);
    assert.equal(acceptedConnections, 1);
  } finally {
    manager.abort();
    for (const socket of sockets) socket.destroy();
    forward();
    await close(relay);
  }
});

test("Node waits for Java's stream capacity without reading queued RPC input", async () => {
  const port = await freePort();
  const provider = fixtureProcess("provider-limited", port);
  const baseUrl = `http://${host}:${port}`;
  const client = createClient(
    TripleInterop,
    createTripleTransport({ baseUrl, maxPendingRequests: 1 }),
    options
  );
  let endFirst;
  const held = new Promise((resolve) => {
    endFirst = resolve;
  });
  async function* holdInput() {
    yield { text: "hold", count };
    await held;
  }
  let reads = 0;
  async function* queuedInput() {
    reads++;
    yield { text: "timed-out", count };
  }
  try {
    await provider.waitFor("JAVA_READY");
    const first = client.bidiStream(holdInput(), call)[Symbol.asyncIterator]();
    assertPayload((await first.next()).value, "java:hold", count);
    await assert.rejects(
      client.clientStream(queuedInput(), { timeoutMs: 100 }),
      {
        code: Code.DeadlineExceeded,
      }
    );
    assert.equal(reads, 0);
    const next = client.unary({ text: "wire-deadline" }, call);
    const overflow = client.unary({ text: "overflow", count }, call);
    try {
      await assert.rejects(overflow, { code: Code.ResourceExhausted });
      await delay(150);
    } finally {
      endFirst();
      assert.equal((await first.next()).done, true);
      const response = await next;
      assert.equal(response.text, "java:wire-deadline");
      assert.ok(
        response.count > 0n && response.count <= 4_900n,
        `Java saw ${response.count}ms`
      );
    }
  } finally {
    endFirst();
    await provider.stop();
  }
});

test("a Triple gateway propagates the inbound deadline to Java through the handler signal", async () => {
  const downstream = createClient(
    TripleInterop,
    createTripleTransport({
      baseUrl: `http://${host}:${javaPort}`,
      sessionManager: javaSession,
    }),
    options
  );
  const proxy = createHttp2Server(
    dubboNodeAdapter({
      routes(router) {
        router.service(
          TripleInterop,
          {
            async unary(request, context) {
              await delay(150);
              return downstream.unary(request, { signal: context.signal });
            },
          },
          options
        );
      },
    })
  );
  const port = await listen(proxy);
  const baseUrl = `http://${host}:${port}`;
  const sessionManager = new Http2SessionManager(baseUrl);
  try {
    const client = createClient(
      TripleInterop,
      createTripleTransport({ baseUrl, sessionManager }),
      options
    );
    const response = await client.unary({ text: "wire-deadline" }, call);
    assert.equal(response.text, "java:wire-deadline");
    assert.ok(
      response.count > 0n && response.count <= 4_900n,
      `Java saw ${response.count}ms`
    );
  } finally {
    sessionManager.abort();
    await close(proxy);
  }
});

test("HTTP/1.1 advertises the remaining deadline after waiting for an Agent socket", async () => {
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  let seen;
  const firstReceived = new Promise((resolve) => {
    seen = resolve;
  });
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const received = [];
  const peer = createHttpServer(
    dubboNodeAdapter({
      routes(router) {
        router.service(
          TripleInterop,
          {
            async unary(request, context) {
              received.push(request.text);
              if (request.text === "hold") {
                seen();
                await held;
              }
              return {
                text:
                  context.requestHeader.get("tri-service-timeout") ?? "missing",
              };
            },
          },
          options
        );
      },
    })
  );
  const port = await listen(peer);
  const client = createClient(
    TripleInterop,
    createHttpTransport({
      baseUrl: `http://${host}:${port}`,
      httpVersion: "1.1",
      nodeOptions: { agent },
    }),
    options
  );
  try {
    const first = client.unary({ text: "hold" }, call);
    await firstReceived;
    await assert.rejects(client.unary({ text: "expired" }, { timeoutMs: 60 }), {
      code: Code.DeadlineExceeded,
    });
    const queued = client.unary({ text: "queued" }, call);
    await delay(150);
    release();
    await first;
    const response = await queued;
    const advertised = Number(response.text);
    assert.ok(
      advertised > 0 && advertised <= 4_900,
      `Node saw ${response.text}ms`
    );
    assert.deepEqual(received, ["hold", "queued"]);
  } finally {
    release();
    agent.destroy();
    await close(peer);
  }
});

const oversizedChunk = "x".repeat(256);
for (const [scenario, uploadHeaders, bytes, httpStatus, code, legacyReader] of [
  [
    "stalled JSON upload",
    ["Content-Length: 96", "tri-service-timeout: 200"],
    '{"text":',
    408,
    Code.DeadlineExceeded,
  ],
  [
    "oversized Content-Length",
    ["Content-Length: 256"],
    "",
    429,
    Code.ResourceExhausted,
  ],
  [
    "oversized chunked upload",
    ["Transfer-Encoding: chunked"],
    `100\r\n${oversizedChunk}\r\n`,
    429,
    Code.ResourceExhausted,
  ],
  [
    "oversized chunked upload on the legacy Node reader",
    ["Transfer-Encoding: chunked"],
    `100\r\n${oversizedChunk}\r\n`,
    429,
    Code.ResourceExhausted,
    true,
  ],
]) {
  test(`HTTP/1.1 reports ${scenario} before closing its connection`, async () => {
    let connections = 0;
    let handled = 0;
    const handle = dubboNodeAdapter({
      readMaxBytes: 128,
      routes(router) {
        router.service(
          TripleInterop,
          {
            unary(request) {
              handled++;
              return nodeReply(request);
            },
          },
          options
        );
      },
    });
    const peer = createHttpServer((request, response) => {
      if (legacyReader) request.iterator = undefined;
      handle(request, response);
    }).on("connection", () => connections++);
    const port = await listen(peer);
    const socket = connect(port, host);
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const body = [];
      socket.on("data", (chunk) => body.push(chunk));
      const ended = once(socket, "end", { signal: AbortSignal.timeout(1500) });
      socket.write(
        [
          `POST /${TripleInterop.typeName}/Unary HTTP/1.1`,
          `Host: ${host}:${port}`,
          "Connection: keep-alive",
          "Content-Type: application/json",
          ...Object.entries(scopeHeaders).map(
            ([key, value]) => `${key}: ${value}`
          ),
          ...uploadHeaders,
          "",
          bytes,
        ].join("\r\n")
      );
      await ended;
      const decoded = Buffer.concat(body).toString();
      const separator = decoded.indexOf("\r\n\r\n");
      assert.ok(
        separator >= 0,
        "the client receives the final response before EOF"
      );
      const headers = decoded.slice(0, separator);
      assert.match(headers, new RegExp(`^HTTP/1\\.1 ${httpStatus} `));
      assert.match(headers, /^connection:\s*close\s*$/im);
      assert.equal(JSON.parse(decoded.slice(separator + 4)).status, code);
      assert.equal(handled, 0);

      const client = createClient(
        TripleInterop,
        createHttpTransport({
          baseUrl: `http://${host}:${port}`,
          httpVersion: "1.1",
          nodeOptions: { agent },
        }),
        options
      );
      for (const text of ["after-rejection", "reuse-complete-request"]) {
        assertPayload(
          await client.unary({ text, count }, call),
          `js:${text}`,
          count
        );
      }
      assert.equal(handled, 2);
      assert.equal(
        connections,
        2,
        "both complete requests reuse a fresh socket"
      );
    } finally {
      socket.destroy();
      agent.destroy();
      await close(peer);
    }
  });
}

test(
  "the Fetch adapter times out a pending JSON body read and releases its reader",
  { timeout: 5000 },
  async () => {
    let handled = false;
    const router = createDubboRouter();
    router.service(
      TripleInterop,
      {
        unary(request) {
          handled = true;
          return request;
        },
      },
      options
    );
    const handler = router.handlers.find(
      (entry) => entry.method === TripleInterop.methods.unary
    );
    assert.ok(handler);
    const completed = [];
    const fetchHandler = createFetchHandler(
      async (request) => {
        const response = await handler(request);
        const complete = response.onComplete;
        return {
          ...response,
          onComplete(deliveryError) {
            completed.push({ deliveryError, status: response.getRpcStatus() });
            complete?.(deliveryError);
          },
        };
      },
      { httpVersion: "1.1" }
    );
    let canceled = 0;
    const upload = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"text":'));
      },
      cancel() {
        canceled++;
        return new Promise(() => {});
      },
    });
    const response = await fetchHandler(
      new Request(`http://localhost/${TripleInterop.typeName}/Unary`, {
        method: "POST",
        body: upload,
        duplex: "half",
        headers: {
          "content-type": "application/json",
          "tri-service-timeout": "200",
          ...scopeHeaders,
        },
      })
    );
    assert.equal(response.status, 408);
    assert.equal((await response.json()).status, Code.DeadlineExceeded);
    assert.deepEqual(completed, [
      { deliveryError: undefined, status: Code.DeadlineExceeded },
    ]);
    assert.equal(canceled, 1);
    assert.equal(upload.locked, false);
    assert.equal(handled, false);
  }
);

test("HTTP/1.1 handlers remain active after request EOF and cancel on peer disconnect", async () => {
  let enter;
  const entered = new Promise((resolve) => {
    enter = resolve;
  });
  let stop;
  const stopped = new Promise((resolve) => {
    stop = resolve;
  });
  const peer = createHttpServer(
    dubboNodeAdapter({
      routes(router) {
        router.service(
          TripleInterop,
          {
            async unary(request, context) {
              if (request.text === "cancel-http1") {
                enter(context.signal);
                if (!context.signal.aborted)
                  await once(context.signal, "abort");
                stop();
              } else {
                await delay(25, undefined, { signal: context.signal });
              }
              return request;
            },
          },
          options
        );
      },
    })
  );
  const port = await listen(peer);
  const client = createClient(
    TripleInterop,
    createHttpTransport({
      baseUrl: `http://${host}:${port}`,
      httpVersion: "1.1",
      nodeOptions: { agent: false },
    }),
    options
  );
  try {
    assertPayload(
      await client.unary({ text: "after-eof", count }, call),
      "after-eof",
      count
    );
    const controller = new AbortController();
    const canceled = assert.rejects(
      client.unary(
        { text: "cancel-http1" },
        { ...call, signal: controller.signal }
      ),
      { code: Code.Canceled }
    );
    const handlerSignal = await entered;
    assert.equal(handlerSignal.aborted, false);
    controller.abort();
    await canceled;
    assert.ok(
      await Promise.race([stopped.then(() => true), delay(500, false)])
    );
  } finally {
    await close(peer);
  }
});

test(
  "Java cancels an open upload and Node stops reading without replacing the session",
  {
    timeout: 25_000,
  },
  async () => {
    let stopped;
    const release = new Promise((resolve) => {
      stopped = resolve;
    });
    let bidiSession;
    let bidiStream;
    let unarySession;
    const peer = createHttp2Server(
      dubboNodeAdapter({
        routes(router) {
          router.service(
            TripleInterop,
            {
              async *bidiStream(requests, context) {
                const input = requests[Symbol.asyncIterator]();
                const first = await input.next();
                if (first.done) throw new Error("missing first request");
                try {
                  yield nodeReply(first.value);
                  await input.next();
                } catch (error) {
                  stopped({ error, signal: context.signal });
                  throw error;
                }
              },
              unary: nodeReply,
            },
            options
          );
        },
      })
    );
    peer.on("stream", (stream, headers) => {
      if (String(headers[":path"]).endsWith("/BidiStream")) {
        bidiStream = stream;
        bidiSession = stream.session;
      } else if (String(headers[":path"]).endsWith("/Unary")) {
        unarySession = stream.session;
      }
    });
    const port = await listen(peer, "::1");
    try {
      await assertJavaConsumer("consumer-cancel-upload", port);
      const observed = await Promise.race([release, delay(1000, null)]);
      assert.ok(
        observed,
        "the request iterator rejected on remote cancellation"
      );
      assert.equal(observed.error.code, Code.Canceled);
      assert.equal(observed.signal.reason.code, Code.Canceled);
      assert.equal(bidiStream.rstCode, http2Constants.NGHTTP2_CANCEL);
      assert.ok(bidiSession);
      assert.equal(unarySession, bidiSession);
    } finally {
      await close(peer);
    }
  }
);

for (const [contentType, timeoutHeader, timeout, waitOnInput] of [
  ["application/connect+proto", "tri-service-timeout", "350", true],
  ["application/grpc+proto", "grpc-timeout", "350m", false],
  ["application/grpc-web+proto", "grpc-timeout", "350m", false],
]) {
  test(
    `the ${contentType} server sends a deadline status with the upload still open`,
    { timeout: 10_000 },
    async () => {
      let entered;
      const enteredHandler = new Promise((resolve) => {
        entered = resolve;
      });
      let releaseWork;
      const unfinishedWork = new Promise((resolve) => {
        releaseWork = resolve;
      });
      let inputFailure;
      let serverSession;
      let nextSession;
      const peer = createHttp2Server(
        dubboNodeAdapter({
          routes(router) {
            router.service(
              TripleInterop,
              {
                async *bidiStream(requests, context) {
                  const input = requests[Symbol.asyncIterator]();
                  const first = await input.next();
                  if (first.done) throw new Error("missing first request");
                  entered(context.signal);
                  if (waitOnInput) {
                    try {
                      await input.next();
                    } catch (error) {
                      inputFailure = error;
                      throw error;
                    }
                  } else {
                    await unfinishedWork;
                  }
                  // This handler deliberately produces an empty response stream.
                  yield* [];
                },
                unary: nodeReply,
              },
              options
            );
          },
        })
      );
      peer.on("stream", (stream) => {
        if (!serverSession) serverSession = stream.session;
        else nextSession = stream.session;
      });
      const port = await listen(peer);
      const session = connectHttp2(`http://${host}:${port}`);
      try {
        const stream = session.request({
          ":method": "POST",
          ":path": `/${TripleInterop.typeName}/BidiStream`,
          "content-type": contentType,
          [timeoutHeader]: timeout,
          ...scopeHeaders,
        });
        const chunks = [];
        let status;
        stream.on("response", (headers) => {
          status ??= headers["grpc-status"];
        });
        stream.on("trailers", (headers) => {
          status ??= headers["grpc-status"];
        });
        stream.on("data", (chunk) => chunks.push(chunk));
        const responseEnd = once(stream, "end", {
          signal: AbortSignal.timeout(2000),
        });
        const outcome = responseEnd.then(
          () => undefined,
          (error) => error
        );
        stream.write(
          encodeEnvelope(0, new Payload({ text: "first" }).toBinary())
        );
        const signal = await Promise.race([
          enteredHandler,
          outcome.then((error) => {
            throw error ?? new Error("the RPC did not reach its handler");
          }),
        ]);
        assert.equal(
          await outcome,
          undefined,
          "server sends the status without waiting for request EOF or handler completion"
        );
        assert.ok(signal.aborted);
        assert.equal(signal.reason.code, Code.DeadlineExceeded);
        if (waitOnInput) {
          assert.equal(inputFailure?.code, Code.DeadlineExceeded);
        }
        const body = Buffer.concat(chunks);
        if (contentType === "application/connect+proto") {
          assert.equal(body[0], 2);
          assert.equal(
            JSON.parse(body.subarray(5)).error.status,
            Code.DeadlineExceeded
          );
        } else if (contentType === "application/grpc-web+proto") {
          assert.equal(body[0], 128);
          assert.match(body.subarray(5).toString(), /grpc-status:\s*4\b/i);
        } else {
          assert.equal(status, String(Code.DeadlineExceeded));
        }
        if (!stream.writableEnded && !stream.destroyed) stream.end();
        const next = session.request({
          ":method": "POST",
          ":path": `/${TripleInterop.typeName}/Unary`,
          "content-type": "application/json",
          ...scopeHeaders,
        });
        next.end('{"text":"after-deadline"}');
        const reply = Buffer.concat(await collect(next));
        assert.equal(JSON.parse(reply).text, "js:after-deadline");
        assert.ok(serverSession);
        assert.equal(nextSession, serverSession);
      } finally {
        releaseWork();
        session.destroy();
        await close(peer);
      }
    }
  );
}

for (const [phase, bytes] of [
  ["finish", 2 * 1024],
  ["drain", 512 * 1024],
]) {
  test(
    `an HTTP/2 response stalled at ${phase} releases its stream at the RPC deadline`,
    { timeout: 10_000 },
    async () => {
      let handlerSignal;
      let producerClosed = false;
      let stalledStream;
      const sessions = new Set();
      const peer = createHttp2Server(
        dubboNodeAdapter({
          routes(router) {
            router.service(
              TripleInterop,
              {
                unary: nodeReply,
                async *serverStream(_request, context) {
                  handlerSignal = context.signal;
                  try {
                    yield { text: "x".repeat(bytes) };
                  } finally {
                    producerClosed = true;
                  }
                },
              },
              options
            );
          },
        })
      );
      peer.on("stream", (stream, headers) => {
        sessions.add(stream.session);
        if (String(headers[":path"]).endsWith("/ServerStream"))
          stalledStream = stream;
      });
      const port = await listen(peer);
      const session = connectHttp2(`http://${host}:${port}`, {
        settings: { initialWindowSize: 1024 },
      });
      try {
        const stalled = session.request({
          ":method": "POST",
          ":path": `/${TripleInterop.typeName}/ServerStream`,
          "content-type": "application/grpc+proto",
          "grpc-timeout": "400m",
          ...scopeHeaders,
        });
        const headers = once(stalled, "response", {
          signal: AbortSignal.timeout(2500),
        });
        stalled.end(
          encodeEnvelope(0, new Payload({ text: "start" }).toBinary())
        );
        await headers;
        assert.ok(stalledStream);
        assert.ok(!stalledStream.writableFinished);
        // Keep the client paused so it cannot replenish this stream's window.
        await once(stalledStream, "close", {
          signal: AbortSignal.timeout(1500),
        });
        assert.equal(stalledStream.rstCode, http2Constants.NGHTTP2_CANCEL);
        assert.ok(producerClosed);
        assert.ok(handlerSignal.aborted);
        if (phase === "drain") {
          assert.equal(handlerSignal.reason.code, Code.DeadlineExceeded);
        } else {
          assert.equal(handlerSignal.reason.name, "AbortError");
        }

        if (!stalled.destroyed) {
          const closed = once(stalled, "close", {
            signal: AbortSignal.timeout(1000),
          });
          stalled.resume();
          await closed;
        }
        assert.equal(stalled.rstCode, http2Constants.NGHTTP2_CANCEL);

        const next = session.request({
          ":method": "POST",
          ":path": `/${TripleInterop.typeName}/Unary`,
          "content-type": "application/json",
          ...scopeHeaders,
        });
        next.end('{"text":"after-stall"}');
        assert.equal(
          JSON.parse(Buffer.concat(await collect(next))).text,
          "js:after-stall"
        );
        assert.equal(sessions.size, 1);
      } finally {
        session.destroy();
        await close(peer);
      }
    }
  );
}

for (const [contentType, acceptHeader, timeoutHeader, timeout] of [
  [
    "application/connect+proto",
    "connect-accept-encoding",
    "tri-service-timeout",
    "350",
  ],
  ["application/grpc+proto", "grpc-accept-encoding", "grpc-timeout", "350m"],
  [
    "application/grpc-web+proto",
    "grpc-accept-encoding",
    "grpc-timeout",
    "350m",
  ],
  ["application/json", "accept-encoding", "tri-service-timeout", "350"],
]) {
  for (const code of [Code.DeadlineExceeded, Code.Internal]) {
    test(
      `${contentType} reports response codec ${Code[code]} and still serves RPCs`,
      { timeout: 10_000 },
      async () => {
        let codecSignal;
        let codecCalls = 0;
        let release;
        const pending = new Promise((resolve) => {
          release = resolve;
        });
        const codec = {
          name: "test-wire",
          async compress(bytes, signal) {
            codecCalls++;
            codecSignal = signal;
            if (code === Code.Internal) throw new Error("test codec failed");
            await pending;
            return bytes;
          },
          async decompress(bytes) {
            return bytes;
          },
        };
        const handler = dubboNodeAdapter({
          acceptCompression: [codec],
          compressMinBytes: 0,
          routes(router) {
            router.service(
              TripleInterop,
              {
                unary: nodeReply,
                async *serverStream(request) {
                  yield nodeReply(request);
                },
              },
              options
            );
          },
        });
        const json = contentType === "application/json";
        const peer = json
          ? createHttpServer(handler)
          : createHttp2Server(handler);
        const sessions = new Set();
        if (!json) peer.on("stream", (stream) => sessions.add(stream.session));
        const port = await listen(peer);
        const url = `http://${host}:${port}`;
        const path = `/${TripleInterop.typeName}/Unary`;
        const callPath =
          contentType === "application/connect+proto"
            ? `/${TripleInterop.typeName}/ServerStream`
            : path;
        const session = json ? undefined : connectHttp2(url);
        const headers = {
          "content-type": contentType,
          [acceptHeader]: codec.name,
          ...(code === Code.DeadlineExceeded
            ? { [timeoutHeader]: timeout }
            : {}),
          ...scopeHeaders,
        };
        try {
          if (json) {
            const response = await fetch(url + path, {
              method: "POST",
              headers,
              body: '{"text":"codec"}',
              signal: AbortSignal.timeout(1800),
            });
            assert.equal(
              response.status,
              code === Code.DeadlineExceeded ? 408 : 500
            );
            assert.equal(response.headers.get("content-encoding"), null);
            assert.equal((await response.json()).status, code);
            const next = await fetch(url + path, {
              method: "POST",
              headers: { "content-type": "application/json", ...scopeHeaders },
              body: '{"text":"after-codec"}',
              signal: AbortSignal.timeout(1800),
            });
            assert.equal((await next.json()).text, "js:after-codec");
          } else {
            const stream = session.request({
              ":method": "POST",
              ":path": callPath,
              ...headers,
            });
            let status;
            stream.on("response", (headers) => {
              status ??= headers["grpc-status"];
            });
            stream.on("trailers", (headers) => {
              status ??= headers["grpc-status"];
            });
            const chunks = [];
            stream.on("data", (chunk) => chunks.push(chunk));
            const ended = once(stream, "end", {
              signal: AbortSignal.timeout(1800),
            });
            stream.end(
              encodeEnvelope(0, new Payload({ text: "codec" }).toBinary())
            );
            await ended;
            const body = Buffer.concat(chunks);
            if (contentType === "application/connect+proto") {
              assert.equal(body[0], 2);
              assert.equal(JSON.parse(body.subarray(5)).error.status, code);
            } else if (contentType === "application/grpc-web+proto") {
              assert.equal(body[0], 128);
              assert.match(
                body.subarray(5).toString(),
                new RegExp(`grpc-status:\\s*${code}\\b`, "i")
              );
            } else {
              assert.equal(status, String(code));
            }
            const next = session.request({
              ":method": "POST",
              ":path": path,
              "content-type": "application/json",
              ...scopeHeaders,
            });
            next.end('{"text":"after-codec"}');
            assert.equal(
              JSON.parse(Buffer.concat(await collect(next))).text,
              "js:after-codec"
            );
            assert.equal(sessions.size, 1);
          }
          assert.equal(codecCalls, 1);
          assert.ok(codecSignal?.aborted);
          if (code === Code.DeadlineExceeded)
            assert.equal(codecSignal.reason.code, code);
        } finally {
          release();
          session?.destroy();
          peer.closeAllConnections?.();
          await close(peer);
        }
      }
    );
  }
}

test("Node returns the RPC size limit error and serves a follow-up on the same HTTP/2 session", async () => {
  let handled = 0;
  let connections = 0;
  const peer = createHttp2Server(
    dubboNodeAdapter({
      readMaxBytes: 1024,
      routes(router) {
        router.service(
          TripleInterop,
          {
            unary(request) {
              handled++;
              return request;
            },
          },
          options
        );
      },
    })
  ).on("session", () => connections++);
  const port = await listen(peer);
  const baseUrl = `http://${host}:${port}`;
  const sessionManager = new Http2SessionManager(baseUrl);
  const client = createClient(
    TripleInterop,
    createTripleTransport({ baseUrl, sessionManager }),
    options
  );
  try {
    await assert.rejects(client.unary({ text: "x".repeat(512 * 1024) }, call), {
      code: Code.ResourceExhausted,
    });
    for (const sendCompression of [compressionGzip, compressionBrotli]) {
      const compressed = createClient(
        TripleInterop,
        createTripleTransport({
          baseUrl,
          sessionManager,
          sendCompression,
          compressMinBytes: 0,
        }),
        options
      );
      await assert.rejects(
        compressed.unary({ text: "x".repeat(64 * 1024) }, call),
        {
          code: Code.ResourceExhausted,
          message: /after decompression/,
        }
      );
    }
    assert.equal(handled, 0);
    assert.equal(
      (await client.unary({ text: "accepted" }, call)).text,
      "accepted"
    );
    assert.equal(handled, 1);
    assert.equal(connections, 1);
  } finally {
    sessionManager.abort();
    await close(peer);
  }
});

test("Java and Node discard reserved gRPC flags on live HTTP/2 requests", async () => {
  for (const [peer, authority] of [
    ["Java", `http://${host}:${javaPort}`],
    ["Node", `http://[::1]:${nodeH2.address().port}`],
  ]) {
    const sessionManager = new Http2SessionManager(authority);
    const rawClient = createNodeHttpClient({
      httpVersion: "2",
      sessionProvider: () => sessionManager,
    });
    const client = createClient(
      TripleInterop,
      createTripleTransport({ baseUrl: authority, sessionManager }),
      options
    );
    const prefix = peer === "Java" ? "java" : "js";
    try {
      assertPayload(
        await client.unary({ text: "before-reserved", count }, call),
        prefix + ":before-reserved",
        count
      );
      const request = new Payload({ text: "reserved", count });
      const response = await rawClient({
        url: `${authority}/${TripleInterop.typeName}/Unary`,
        method: "POST",
        header: new Headers({
          ...scopeHeaders,
          "content-type": "application/grpc+proto",
          te: "trailers",
        }),
        body: createAsyncIterable([encodeEnvelope(0x02, request.toBinary())]),
        signal: AbortSignal.timeout(call.timeoutMs),
      });
      assert.equal((await collect(response.body)).length, 0, peer);
      const status = response.trailer.get("grpc-status") ?? response.header.get("grpc-status");
      if (peer === "Java") {
        assert.ok(status !== null && Number(status) > 0, `Java status: ${status}`);
      } else {
        assert.equal(status, String(Code.InvalidArgument));
      }
      assertPayload(
        await client.unary({ text: "after-reserved", count }, call),
        prefix + ":after-reserved",
        count
      );
    } finally {
      sessionManager.abort();
    }
  }
});

test("Node rejects an invalid HTTP/1.1 Host and keeps serving the RPC", async () => {
  const rawClient = createNodeHttpClient({ httpVersion: "1.1" });
  const url = `http://${host}:${nodeHttp.address().port}/${TripleInterop.typeName}/Unary`;
  async function send(hostHeader) {
    return rawClient({
      url,
      method: "POST",
      header: new Headers({
        ...scopeHeaders,
        "content-type": "application/json",
        ...(hostHeader === undefined ? {} : { host: hostHeader }),
      }),
      body: createAsyncIterable([Buffer.from('{"text":"host"}')]),
      signal: AbortSignal.timeout(call.timeoutMs),
    });
  }
  const invalid = await send("[::1");
  assert.equal(invalid.status, 400);
  assert.equal((await collect(invalid.body)).length, 0);

  const valid = await send();
  assert.equal(valid.status, 200);
  const body = Buffer.concat(await collect(valid.body));
  assert.deepEqual(JSON.parse(body.toString("utf8")), { text: "js:host" });
});

test("Node reports a live gRPC response that ends without grpc-status as Unknown", async () => {
  const server = createHttp2Server().on("stream", (stream) => {
    stream.on("error", () => undefined);
    stream.resume();
    stream.respond({ ":status": 200, "content-type": "application/grpc+proto" });
    stream.end(encodeEnvelope(0, new Payload({ text: "incomplete", count }).toBinary()));
  });
  const port = await listen(server);
  const baseUrl = `http://${host}:${port}`;
  const sessionManager = new Http2SessionManager(baseUrl);
  try {
    const client = createClient(
      TripleInterop,
      createTripleTransport({ baseUrl, sessionManager }),
      options
    );
    await assert.rejects(client.unary({ text: "caller", count }, call), {
      code: Code.Unknown,
      rawMessage: "missing grpc-status in response",
    });
  } finally {
    sessionManager.abort();
    await close(server);
  }
});

test("Node invokes a Java interface over plain JSON and preserves long precision", async () => {
  const client = legacyClient("http-json");
  assert.equal(await client.describe("alice", 2, call), "alice:2");
  const entries = new Map([["owner", "Ada"]]);
  assert.deepEqual(await client.stringMap(entries, call), entries);
  const cycle = {};
  cycle.owner = cycle;
  await assert.rejects(client.echoUser(cycle, call), {code: Code.InvalidArgument});
  assert.equal(await client.echoLong(count, call), count);
  assert.deepEqual(await client.echoUser({ id: count, name: "Ada" }, call), {
    id: count,
    name: "Ada",
  });
  assert.deepEqual(await client.echoInts([1, -2, 3], call), [1, -2, 3]);
  assert.deepEqual(await client.echoStrings(["alpha", "beta"], call), [
    "alpha",
    "beta",
  ]);
  assert.equal(await client.ping(call), undefined);
});

test("Java-interface JSON and Hessian2 clients preserve caller cancellation", async () => {
  const controller = new AbortController();
  const cause = new Error("cancel Java-interface call");
  controller.abort(cause);
  for (const mode of ["http-json", "wrapper"]) {
    await assert.rejects(
      legacyClient(mode).describe("alice", 2, {
        ...call,
        signal: controller.signal,
      }),
      { code: Code.Canceled, rawMessage: cause.message, cause }
    );
  }
});

test("Java-interface calls share one deadline across request encoding and response conversion", async (t) => {
  const timeoutMs = 300;
  const blockPastDeadline = () => {
    const end = performance.now() + timeoutMs + 60;
    while (performance.now() < end) { /* Synchronous codec or application work. */ }
  };
  let conversions = 0;
  const contract = defineJavaInterface(legacyName, {
    echoUser: java.method({args:[java.custom(legacyName+"$User")], returns:java.custom(legacyName+"$User")}),
    convertUser: java.method({
      name:"echoUser", args:[java.custom(legacyName+"$User")],
      returns: java.custom(legacyName+"$User", {
      decode(value) {
        conversions++;
        blockPastDeadline();
        return value;
      } }),
    }),
  });
  const dispatches = [];
  const managed = createDubbo({
    name: "java-codec-deadline",
    diagnostics: { onEvent(event) {
      if (event.type === "rpc" && event.phase === "complete")
        dispatches.push(event.attempts);
    } },
  });
  const baseUrl = `http://${host}:${javaPort}`;
  const scope = { group: options.serviceGroup, version: options.serviceVersion };
  await managed.start();
  try {
    for (const encoding of ["wrapper", "http-json"]) {
      for (const mode of ["standalone", "managed"]) {
        await t.test(`${mode} ${encoding}`, async () => {
          const client = mode === "managed"
            ? managed.reference(contract, { ...scope, target:{url:baseUrl}, contentType: encoding === "wrapper" ? undefined : "application/json" })
            : createClient(contract, createJavaTransport({
                ...scope,
                baseUrl,
                contentType: encoding === "wrapper" ? undefined : "application/json",
                ...(encoding === "wrapper" ? { sessionManager: javaSession } : {}),
                dispatch: {
                  beforeDispatch() {},
                  onDispatch() { dispatches.push(1); },
                },
              }));
          const user = { id: count, name: "Ada" };
          assert.deepEqual(await client.echoUser(user, call), user);
          dispatches.length = 0;
          let reads = 0;
          const slow = {
            id: count,
            get name() {
              if (++reads === 1) blockPastDeadline();
              return "Ada";
            },
          };
          const canceled = new AbortController();
          canceled.abort();
          await assert.rejects(client.echoUser(slow, { signal: canceled.signal }), {
            code: Code.Canceled,
          });
          assert.equal(reads, 0);
          assert.deepEqual(dispatches.splice(0), mode === "managed" ? [0] : []);
          await assert.rejects(client.echoUser(slow, { timeoutMs }), {
            code: Code.DeadlineExceeded,
          });
          assert.ok(reads > 0);
          assert.deepEqual(dispatches.splice(0), mode === "managed" ? [0] : []);

          const previous = conversions;
          await assert.rejects(client.convertUser(user, { timeoutMs }), {
            code: Code.DeadlineExceeded,
          });
          assert.equal(conversions, previous + 1);
          assert.deepEqual(dispatches.splice(0), [1]);
          assert.deepEqual(await client.echoUser(user, call), user);
        });
      }
    }
  } finally {
    await managed.close();
  }
});

test("Hessian2 sends the timeout remaining after synchronous request encoding", async () => {
  let wireTimeout;
  const peer = createHttp2Server((request, response) => {
    wireTimeout = request.headers["grpc-timeout"];
    request.resume();
    response.writeHead(200, {
      "content-type": "application/grpc+proto",
      "grpc-status": "3",
    });
    response.end();
  });
  const port = await listen(peer);
  const baseUrl = `http://${host}:${port}`;
  const sessionManager = new Http2SessionManager(baseUrl);
  try {
    assert.equal(await sessionManager.connect(), "idle");
    const client = createClient(javaMethods, createJavaTransport({
      baseUrl,

      sessionManager,
    }));
    const user = {
      id: count,
      get name() {
        const end = performance.now() + 150;
        while (performance.now() < end) { /* Synchronous encoding work. */ }
        return "Ada";
      },
    };
    await assert.rejects(client.echoUser(user, { timeoutMs: 1000 }), {
      code: Code.InvalidArgument,
    });
    assert.match(wireTimeout, /^\d+m$/);
    const remaining = Number(wireTimeout.slice(0, -1));
    assert.ok(remaining > 0 && remaining <= 860, `wire timeout: ${wireTimeout}`);
  } finally {
    sessionManager.abort();
    await close(peer);
  }
});

test("Node invokes a Java interface with Triple Wrapper and Hessian2", async () => {
  const client = legacyClient("wrapper");
  assert.equal(await client.describe("alice", 2, call), "alice:2");
  const entries = new Map([["owner", "Ada"]]);
  assert.deepEqual(await client.stringMap(entries, call), entries);
  assert.equal(await client.identifyText("value", call), "string:value");
  assert.equal(await client.identifyLong(count, call), `long:${count}`);
  assert.equal(await client.echoLong(count, call), count);
  assert.deepEqual(await client.echoUser({ id: count, name: "Ada" }, call), {
    id: count,
    name: "Ada",
  });
  assert.deepEqual(await client.echoList(["first", "second"], call), [
    "first",
    "second",
  ]);
  assert.deepEqual(await client.echoMap({ one: "first" }, call), {
    one: "first",
  });
  assert.deepEqual(await client.echoInts([1, -2, 3], call), [1, -2, 3]);
  assert.deepEqual(await client.echoStrings(["alpha", "beta"], call), [
    "alpha",
    "beta",
  ]);
  assert.equal(await client.ping(call), undefined);
});

const hessianConnection = () => ({
  baseUrl: `http://${host}:${javaPort}`,
  sessionManager: javaSession,
  group: options.serviceGroup,
  version: options.serviceVersion,
});
registerHessianTypeTests(hessianConnection);

if (version !== "3.3.0") {
  registerHessianWireTests(async (fixture) => {
    const process = fixtureProcess("hessian-wire", 0, fixture);
    try {
      await process.waitFor("JAVA_HESSIAN_WIRE_OK");
      assert.equal(await process.exit, 0, process.output());
      assert.equal(process.line("DUBBO_VERSION"), version);
      assert.equal(process.line("HESSIAN_LITE_VERSION"), hessianVersion);
    } finally {
      await process.stop();
    }
  }, () => buildDirectory);
}
registerHessianCompatibilityTests(hessianConnection);

test("a plain HTTP/1.1 client accesses the same Node IDL implementation with ProtoJSON", async () => {
  const { stdout } = await promisify(execFile)(
    "curl",
    [
      "--silent",
      "--show-error",
      "--fail",
      "--http1.1",
      "--max-time",
      "5",
      "-H",
      "content-type: application/json; charset=utf-8",
      ...Object.entries(scopeHeaders).flatMap(([name, value]) => [
        "-H",
        `${name}: ${value}`,
      ]),
      "--data",
      JSON.stringify({ text: "hello", count: count.toString() }),
      `http://${host}:${nodeHttp.address().port}/${
        TripleInterop.typeName
      }/Unary`,
    ],
    { encoding: "utf8" }
  );
  assert.deepEqual(JSON.parse(stdout), {
    text: "js:hello",
    count: count.toString(),
  });
});

test("an independent grpc-js client calls the same Node IDL endpoint", async () => {
  const metadata = new grpc.Metadata();
  for (const [name, value] of Object.entries(scopeHeaders))
    metadata.set(name, value);
  const client = new grpc.Client(
    `[::1]:${nodeH2.address().port}`,
    grpc.credentials.createInsecure()
  );
  try {
    const response = await new Promise((resolve, reject) => {
      client.makeUnaryRequest(
        `/${TripleInterop.typeName}/Unary`,
        (message) => Buffer.from(message.toBinary()),
        (bytes) => Payload.fromBinary(bytes),
        new Payload({ text: "grpc", count }),
        metadata,
        { deadline: Date.now() + 5_000 },
        (error, result) => (error ? reject(error) : resolve(result))
      );
    });
    assertPayload(response, "js:grpc", count);
  } finally {
    client.close();
  }
});

test("Node and Java exchange compressed Protobuf and propagate cancel and deadline", async () => {
  const client = createClient(
    TripleInterop,
    createTripleTransport({
      baseUrl: `http://${host}:${javaPort}`,
      sessionManager: javaSession,
      sendCompression: compressionGzip,
      compressMinBytes: 0,
    }),
    options
  );
  const text = "compressed".repeat(1_000);
  assertPayload(
    await client.unary({ text, count }, call),
    `java:${text}`,
    count
  );

  const abort = new AbortController();
  abort.abort();
  await assert.rejects(
    client.unary({ text }, { signal: abort.signal, ...call }),
    { code: Code.Canceled }
  );
  await assert.rejects(client.unary({ text: "slow" }, { timeoutMs: 30 }), {
    code: Code.DeadlineExceeded,
  });
});

test(
  "Java Triple and standard HTTPS clients share one native Node TLS port",
  { timeout: 55_000 },
  async () => {
    const tlsDir = await mkdtemp(join(buildDirectory, "tls-"));
    const certPath = join(tlsDir, "cert.pem");
    const keyPath = join(tlsDir, "key.pem");
    let provider;
    let app;
    let javaTlsSession;
    let jsTlsSession;
    try {
      execFileSync(
        executable("openssl"),
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-days",
          "1",
          "-subj",
          "/CN=localhost",
          "-addext",
          "subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1",
          "-keyout",
          keyPath,
          "-out",
          certPath,
        ],
        { stdio: "pipe" }
      );
      const [key, cert] = await Promise.all([
        readFile(keyPath),
        readFile(certPath),
      ]);
      app = createDubbo({
        name: "wire-interop-tls",
        listeners: { tri: { host: "::1", port: 0, tls: { key, cert } } },
      });
      app.publish(TripleInterop, nodeImplementation, {
        group: options.serviceGroup,
        version: options.serviceVersion,
      });
      await app.start();
      const jsTlsPort = app.address().port;
      assert.equal(app.address().httpJsonPort, jsTlsPort);
      const javaTlsPort = await freePort();
      provider = fixtureProcess("provider-tls", javaTlsPort, certPath, keyPath);

      await provider.waitFor("JAVA_READY");
      const baseUrl = `https://${host}:${javaTlsPort}`;
      javaTlsSession = new Http2SessionManager(
        baseUrl,
        {},
        { ca: cert, servername: "localhost" }
      );
      const client = createClient(
        TripleInterop,
        createTripleTransport({ baseUrl, sessionManager: javaTlsSession }),
        options
      );
      assertPayload(
        await client.unary({ text: "tls", count }, call),
        "java:tls",
        count
      );

      const jsBaseUrl = `https://[::1]:${jsTlsPort}`;
      jsTlsSession = new Http2SessionManager(
        jsBaseUrl,
        {},
        { ca: cert, servername: "localhost" }
      );
      const jsClient = createClient(
        TripleInterop,
        createTripleTransport({
          baseUrl: jsBaseUrl,
          sessionManager: jsTlsSession,
        }),
        options
      );
      assertPayload(
        await jsClient.unary({ text: "tls", count }, call),
        "js:tls",
        count
      );

      await assertJavaConsumer("consumer-tls", jsTlsPort, certPath, keyPath);

      for (const alpn of [[], ["--no-alpn"]]) {
        const { stdout } = await promisify(execFile)(
          "curl",
          [
            "--silent",
            "--show-error",
            "--fail",
            "--http1.1",
            ...alpn,
            "--noproxy",
            "*",
            "--max-time",
            "5",
            "--cacert",
            certPath,
            "-H",
            "content-type: application/json",
            ...Object.entries(scopeHeaders).flatMap(([name, value]) => [
              "-H",
              `${name}: ${value}`,
            ]),
            "--data",
            '{"text":"tls"}',
            `https://[::1]:${jsTlsPort}/${TripleInterop.typeName}/Unary`,
          ],
          { encoding: "utf8" }
        );
        assert.deepEqual(JSON.parse(stdout), { text: "js:tls" });
      }
    } finally {
      jsTlsSession?.abort();
      javaTlsSession?.abort();
      await provider?.stop();
      await app?.close();
      await rm(tlsDir, { recursive: true, force: true });
    }
  }
);

test(
  "client metrics report the final Protobuf, Hessian2 and HTTP JSON outcomes",
  { timeout: 15_000 },
  async () => {
    const metricReader = createManualMetricReader();
    const rpcMetrics = createRpcMetrics({metricReader});
    const baseUrl = `http://${host}:${javaPort}`;
    const client = createClient(
      TripleInterop,
      createTripleTransport({
        baseUrl,
        sessionManager: javaSession,
        metrics:rpcMetrics,
      }),
      options
    );
    const wrapper = createClient(defineJavaInterface(legacyName, {
        fail: java.method({ name:"fail", args:[], returns:java.string() }),
      }), createJavaTransport({
        baseUrl,
        group: options.serviceGroup,
        version: options.serviceVersion,

        sessionManager: javaSession,
        metrics:rpcMetrics,
      }));
    const json = createClient(javaMethods, createJavaTransport({
      baseUrl,
      group: options.serviceGroup,
      version: options.serviceVersion,
      contentType: "application/json",
      metrics:rpcMetrics,
    }));
    const web = createClient(
      TripleInterop,
      createWebTransport({
        baseUrl: `http://${host}:${nodeHttp.address().port}`,
        metrics:rpcMetrics,
      }),
      options
    );
    async function collectMetrics() {
      const { resourceMetrics } = await metricReader.collect();
      return resourceMetrics.scopeMetrics.flatMap(({ metrics }) => metrics);
    }
    try {
      assertPayload(
        await client.unary({ text: "metrics", count }),
        "java:metrics",
        count
      );
      await assert.rejects(client.unary({ text: "slow" }, { timeoutMs: 40 }), {
        code: Code.DeadlineExceeded,
      });

      const stream = client
        .serverStream({ text: "late-stream-error", count })
        [Symbol.asyncIterator]();
      assertPayload(
        (await stream.next()).value,
        "java:late-stream-error",
        count
      );
      const midCall = (await collectMetrics()).find(
        (metric) => metric.descriptor.name === "dubbo_consumer_request_duration"
      );
      assert.ok(
        midCall.dataPoints.every(
          ({ attributes }) => attributes.method !== "ServerStream"
        )
      );
      await assert.rejects(stream.next(), { code: Code.ResourceExhausted });

      const abandoned = client
        .serverStream({ text: "abandon", count })
        [Symbol.asyncIterator]();
      assertPayload((await abandoned.next()).value, "java:abandon", count);
      await abandoned.return();
      await assert.rejects(wrapper.fail(), { code: Code.Unknown });
      assert.equal(await json.describe("metrics", 2), "metrics:2");
      assertPayload(
        await web.unary({ text: "web-metrics", count }),
        "js:web-metrics",
        count
      );

      const metrics = await collectMetrics();
      const points = (name) =>
        metrics.find((metric) => metric.descriptor.name === name).dataPoints;
      const total = (name) =>
        points(name).reduce((sum, point) => sum + point.value, 0);
      assert.equal(total("dubbo_consumer_requests_total"), 7);
      assert.equal(total("dubbo_consumer_requests_succeed_total"), 3);
      assert.equal(total("dubbo_consumer_requests_failed_total"), 4);
      const durations = points("dubbo_consumer_request_duration");
      assert.ok(
        durations.every(
          ({ attributes, value }) =>
            attributes.serviceGroup === "interop" &&
            attributes.error === undefined &&
            attributes.rt === undefined &&
            value.count === 1
        )
      );
      assert.deepEqual(
        durations
          .map(({ attributes }) => [
            attributes.method,
            attributes.protocol,
            attributes["rpc.status_code"],
          ])
          .sort(),
        [
          ["ServerStream", "grpc", "CANCELED"],
          ["ServerStream", "grpc", "RESOURCE_EXHAUSTED"],
          ["Unary", "connect", "OK"],
          ["Unary", "grpc", "DEADLINE_EXCEEDED"],
          ["Unary", "grpc", "OK"],
          ["describe", "connect", "OK"],
          ["fail", "grpc", "UNKNOWN"],
        ]
      );
    } finally {
      await metricReader.shutdown();
    }
  }
);

test("managed references keep explicit readers isolated and reuse shared readers", async () => {
  const readers = [createManualMetricReader(), createManualMetricReader()];
  const apps = [0, 0, 1].map((index, app) => createDubbo({
    name: `metric-consumer-${app}`,
    observers:[createRpcMetrics({
        metricReader: readers[index],
        serviceName: `consumer-reader-${index}`,
    })],
  }));
  const references = apps.map((app) => app.reference(TripleInterop, {
    target:{url:`http://${host}:${javaPort}`},
    group: options.serviceGroup,
    version: options.serviceVersion,
  }));
  const invoke = async (reference, text) => assertPayload(
    await reference.unary({ text, count }), `java:${text}`, count
  );
  async function check(index, expected) {
    const { resourceMetrics, errors } = await readers[index].collect();
    assert.deepEqual(errors, []);
    assert.equal(resourceMetrics.resource.attributes["service.name"], `consumer-reader-${index}`);
    const points = resourceMetrics.scopeMetrics.flatMap(({ metrics }) => metrics)
      .find(({ descriptor }) => descriptor.name === "dubbo_consumer_requests_succeed_total")
      .dataPoints;
    assert.equal(points.length, 1);
    assert.equal(points[0].attributes.method, "Unary");
    assert.equal(points[0].value, expected);
  }
  try {
    await Promise.all(apps.map((app) => app.start()));
    await Promise.all(references.map((reference, index) => invoke(reference, `reader-${index}`)));
    await check(0, 2);
    await check(1, 1);
    await apps[0].close();
    await invoke(references[1], "shared-reader-after-close");
    await invoke(references[2], "other-reader-after-close");
    await check(0, 3);
    await check(1, 2);
  } finally {
    await Promise.all(apps.map((app) => app.close()));
    await Promise.all(readers.map((reader) => reader.shutdown()));
  }
});

async function assertJavaConsumer(mode, port, ...args) {
  const consumer = fixtureProcess(mode, port, ...args);
  try {
    await consumer.waitFor("JAVA_CONSUMER_OK");
    assert.equal(await consumer.exit, 0, consumer.output());
    assert.equal(consumer.line("DUBBO_VERSION"), version);
  } finally {
    await consumer.stop();
  }
}

function fixtureProcess(mode, port, ...args) {
  return launchJava(classpath, mode, port, ...args);
}

function launchJava(classpath, mode, port, ...args) {
  // The Java 3.3.7 TLS client initializes its Netty engine without a peer host.
  // This fixture trusts only the generated self-signed server certificate.
  const tlsProperties = mode === "consumer-tls" && version === "3.3.7"
    ? ["-Dio.netty.handler.ssl.defaultEndpointVerificationAlgorithm=NONE"]
    : [];
  const process = spawn(
    executable("java"),
    [
      "-Ddubbo.application.logger=jdk",
      ...tlsProperties,
      ...(processEnv.DUBBO_TEST_TRIPLE_CODECS === "1" && mode === "provider"
        ? ["-Dinterop.codec=true"] : []),
      ...(processEnv.DUBBO_TEST_GRPC_JSON === "1" && mode === "provider"
        ? ["-Dinterop.grpc.json.provider=true"] : []),
      ...(processEnv.DUBBO_TEST_TRIPLE_MEDIA === "1" && mode === "provider"
        ? ["-Dinterop.wrapper.provider=true"] : []),
      ...(processEnv.DUBBO_TEST_TRIPLE_HTTP === "1" && mode === "provider"
        ? ["-Dinterop.http.provider=true"] : []),
      ...(mode.startsWith("bare-") ? [
        "-Dinterop.http.format=application/" + mode.split("-")[1],
        "-Dinterop.http.version=" + mode.split("-")[2],
      ] : []),
      ...(mode === "consumer-json" ? ["-Dinterop.grpc.json.consumer=true"] : []),
      "-cp",
      classpath,
      "org.apache.dubbo.js.interop.InteropMain",
      mode === "provider-baseline" ? "provider" : mode === "consumer-json" || mode.startsWith("bare-") ? "consumer" : mode,
      String(port),
      ...args,
    ],
    {
      cwd: directory,
      stdio: ["ignore", "pipe", "pipe"],
      env: mode === "consumer"
        ? { ...processEnv, DUBBO_RPC_TRI_COMPRESSOR: "gzip" }
        : undefined,
    }
  );
  let stdout = "";
  let stderr = "";
  process.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
  });
  process.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  const exit = new Promise((resolve) => {
    process.on("error", (error) => {
      stderr += String(error);
    });
    process.on("close", (status) => resolve(status));
  });
  const output = () => stdout + stderr;
  return {
    exit,
    output,
    line: (key) =>
      stdout
        .split("\n")
        .find((line) => line.startsWith(`${key} `))
        ?.slice(key.length + 1),
    async waitFor(marker) {
      const deadline = Date.now() + 25_000;
      while (!stdout.split("\n").includes(marker)) {
        if (
          process.exitCode !== null ||
          process.signalCode ||
          Date.now() >= deadline
        ) {
          throw new Error(`Java ${mode} did not reach ${marker}\n${output()}`);
        }
        await delay(50);
      }
    },
    async stop() {
      if (process.exitCode === null && !process.signalCode) process.kill();
      const kill = setTimeout(() => process.kill("SIGKILL"), 5_000).unref();
      await exit;
      clearTimeout(kill);
    },
  };
}

function legacyClient(encoding) {
  return createClient(javaMethods, createJavaTransport({
    baseUrl: `http://${host}:${javaPort}`,
    group: options.serviceGroup,
    version: options.serviceVersion,
    ...(encoding === "wrapper"
      ? { sessionManager: javaSession }
      : { contentType: "application/json" }),
  }));
}

function nodeReply(request) {
  return { text: `js:${request.text}`, count: request.count };
}

function assertPayload(actual, text, count) {
  assert.deepEqual({ text: actual.text, count: actual.count }, { text, count });
}

async function* input() {
  yield { text: "one", count: 1n };
  yield { text: "two", count: 2n };
}

async function collect(input) {
  const result = [];
  for await (const message of input) result.push(message);
  return result;
}

async function listen(server, address = host) {
  server.listen(0, address);
  await once(server, "listening");
  return server.address().port;
}

function close(server) {
  return new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve()))
  );
}

async function freePort() {
  const server = createHttpServer();
  const port = await listen(server);
  await close(server);
  return port;
}
