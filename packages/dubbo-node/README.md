# @apachedubbo/dubbo-node

Dubbo is a family of libraries for building and consuming APIs on different languages and platforms, and 
[@apachedubbo/dubbo](https://www.npmjs.com/package/@apachedubbo/dubbo) brings type-safe APIs with Protobuf to 
TypeScript.

`@apachedubbo/dubbo-node` provides adapters and application-level service
discovery for Node.js.

## Direct clients

Use a generated Protobuf descriptor from the [example project](../../example/dubbo-node-example). Reuse transports and close each Node transport when its owner shuts down. Keep an externally supplied session manager alive until all its users have finished.

```ts
import { createClient } from "@apachedubbo/dubbo";
import { createTripleTransport } from "@apachedubbo/dubbo-node";
import { ExampleService } from "./gen/example_dubbo.js";

const transport = createTripleTransport({ baseUrl: "http://127.0.0.1:50051" });
const client = createClient(ExampleService, transport, {
  serviceGroup: "dubbo",
  serviceVersion: "1.0.0",
});
try {
  const response = await client.say({ sentence: "Hello World" }, { timeoutMs: 1000 });
  console.log(response.sentence);
} finally {
  await transport.close();
}
```

| Factory | Requests |
| --- | --- |
| `createTripleTransport` | Native HTTP/2, binary gRPC framing by default, all four IDL RPC shapes |
| `createGrpcTransport` | Native gRPC. Use the gRPC transport options and content types |
| `createHttpTransport` | HTTP/1.1 or HTTP/2 with `httpVersion`. Explicit HTTP JSON, Protobuf and custom bare messages are unary |
| `createGrpcWebTransport` | gRPC-Web framing over HTTP |
| `createJavaTransport` from `/java` | Unary Java interface calls. Legacy Wrapper and Hessian2 by default |

The [migration guide](../../docs/migration-3.md) lists changed entry points. For a browser, import `createTripleTransport` or `createGrpcWebTransport` from [dubbo-web](../dubbo-web/README.md).

## Publish and discover services

Application-level discovery resolves the interface to provider applications, watches their instances and reads metadata at each instance revision. The directory matches interface, group and version. Each call also checks method availability, media capabilities, routing and connection health.

## Run a provider and consumer

Build the [quick start](../../example/dubbo-node-example/). With ZooKeeper running, execute the commands in separate terminals. Unset `DUBBO_URL` because the example gives direct addresses precedence.

```sh
DUBBO_REGISTRY_URL=zookeeper://127.0.0.1:2181 pnpm --filter dubbo-node-example server
DUBBO_REGISTRY_URL=zookeeper://127.0.0.1:2181 DUBBO_SHOW_POLICY=1 pnpm --filter dubbo-node-example client Ada
```

[settings.ts](../../example/dubbo-node-example/settings.ts) also accepts `DUBBO_REGISTRY_URL` set to `nacos://127.0.0.1:8848?namespace=public&nacosApiVersion=v3`. Quote the entire value in the shell. Set `DUBBO_REGISTRY_USERNAME` and `DUBBO_REGISTRY_PASSWORD` for runtime access. For Nacos 3.2 v3 configuration writes, supply `DUBBO_NACOS_WRITER_USERNAME` and `DUBBO_NACOS_WRITER_PASSWORD` only to publishers. Align namespaces, instance groups and mapping data across both peers.

## One or more registries

Use `registry: zookeeper("127.0.0.1:2181")` for one registry. Name multiple entries under `registries` and select them through `target.registries` on clients or `registries` on services. The example merges both directories. With `zoneAware` the client chooses a registry before balancing its providers. For a single registry, remove the other entry and adjust the target list.

```ts
import { createDubbo } from "@apachedubbo/dubbo-node";
import { nacos } from "@apachedubbo/dubbo-node/nacos";
import { zookeeper } from "@apachedubbo/dubbo-node/zookeeper";
import { ExampleService } from "./gen/example_dubbo.js";

const app = createDubbo({
  name: "example-consumer",
  registries: {
    east: nacos({ address: "127.0.0.1:8848", apiVersion: "v3", zone: "east", emptyProtectionMs: 1500 }),
    west: zookeeper({ address: "127.0.0.1:2181", zone: "west" }),
  },
  connection: {
    connectTimeoutMs: 2500, tcpKeepAliveMs: 30000, tcpNoDelay: true,
    maxConnectionsPerAddress: 2, maxConcurrentCallsPerConnection: 64,
    health: { failureThreshold: 3, recoveryInitialDelayMs: 500, recoveryMaxDelayMs: 10000 },
  },
});
const ref = app.createReference(ExampleService, {
  group: "dubbo", version: "1.0.0",
  target: { registries: ["east", "west"], strategy: "merge", providedBy: "example-provider" },
  routing: { preferReady: true },
  startup: { mode: "subscribe", timeoutMs: 5000 },
  loadBalance: "roundRobin",
});
try {
  await app.start();
  const stop = ref.watch(list => console.log(list.map(item => item.url)));
  try {
    await ref.ready({ timeoutMs: 5000 });
    console.log(ref.endpoints().length);
    console.log(await ref.client.say({ sentence: "Ada" }, { timeoutMs: 1000 }));
    console.log(app.connectionStatus().map(({ state, activeCalls }) => ({ state, activeCalls })));
  } finally {
    stop();
    await ref.close();
  }
} finally {
  await app.close();
}
```

Set `providedBy` when the application is known or omit it to use the interface mapping. To watch addresses alone, after startup use `app.subscribe({ name: ExampleService.typeName, group: "dubbo", version: "1.0.0" }, { providedBy: "example-provider" })`. Read `current()`, register `watch()` or await `ready({ timeoutMs, signal })`. Finish with `await subscription.close()`. Log only necessary fields because metadata can contain tokens.

### Separate instance registration and metadata

For example, keep instances in Nacos and metadata in ZooKeeper. Use the same `metadataReport.registry` on both sides. With `remote`, clients need access to the metadata center. With `local`, expose the provider’s Triple metadata service. Give the two applications different names.

```ts
import { createDubbo } from "@apachedubbo/dubbo-node";
import { nacos } from "@apachedubbo/dubbo-node/nacos";
import { zookeeper } from "@apachedubbo/dubbo-node/zookeeper";

const app = createDubbo({
  name: "orders",
  metadata: { type: "remote" },
  registries: {
    instances: nacos({ address: "127.0.0.1:8848", roles: { metadata: false } }),
    metadata: zookeeper({ address: "127.0.0.1:2181", register: false, subscribe: false }),
  },
  metadataReport: { registry: "metadata", check: true, retries: 3, backoffMs: 1000 },
});
```

Bound stale addresses during source failures with `discovery.maxStaleMs`. For restart recovery configure `directory`, `key` and `maxAgeMs` under `discovery.cache`, isolating tenants and environments. Nacos `emptyProtectionMs` allows time to confirm a transient empty list. Withdrawn services must still disappear. ZooKeeper uses native watches and resubscribes after session recovery.

## Selection and connection recovery

Choose `random`, `roundRobin`, `leastActive`, `shortestResponse`, `adaptive` or `consistentHash` for random, rotating, activity-based, latency-based, feedback-driven or key-based selection. See [method policies](#references-methods-and-individual-calls) for hashing. Combine `target.strategy: "zoneAware"` with `routing.zone`. Set `requireZone: true` to prevent cross-zone fallback. Exclude origins with `routing.excludedEndpoints`.

The shared pool reuses HTTP/2 sessions by destination. Use `connection: { poolSize: 2 }` on a reference to isolate its sessions. Repeated connection failures quarantine the affected endpoint. Probes back off between the initial and maximum delays and return healthy connections to service. Business errors differ from TCP failures. Use `app.status()` for discovery, `app.connectionStatus()` for pool state and `diagnostics.onSelection` to distinguish filtered candidates from dispatches.

### When the directory has addresses but a call fails

Verify reachability from the client, TLS hostnames, group/version, path and instance [message formats](#triple-media-types). Use listener `advertise` for the external address and `http1.advertisedPort` for cleartext HTTP/1.1. Configure trust roots and client certificates under `connection.tls`. Inspect quarantine and recovery events and each attempt’s origin before changing retry policy, especially for writes.

### Application configuration

Local options progress from application defaults through named templates, the service or reference, the method and finally one call. Use the local descriptor key, such as `say`. Java properties, metadata and wire paths can still use `Say`. Use the [quick start](../../example/dubbo-node-example/) project for the examples.

## Publication, warm-up and withdrawal

```ts
import { createDubbo, type ServiceOptions } from "@apachedubbo/dubbo-node";
import { ExampleService } from "./gen/example_dubbo.js";

const app = createDubbo({
  name: "example-provider",
  templates: { server: { publicApi: { weight: 100, warmupMs: 30000 } } },
  listeners: {
    api: {
      host: "127.0.0.1", port: 50051, http1: { port: 8080 },
      maxConnections: 256,
      limits: { maxMessageSize: 4194304, maxConcurrentStreams: 100 },
    },
  },
});
const options = {
  listener: "api", template: "publicApi", group: "dubbo", version: "1.0.0",
  registration: "auto", delayMs: 0, concurrency: { scope: "method" },
  parameters: { team: "examples" },
  methods: {
    say: { timeoutMs: 1500, concurrency: { limit: 16 }, advertise: { retries: 0 } },
  },
} satisfies ServiceOptions<typeof ExampleService>;
const service = app.publish(ExampleService, {
  say: ({ sentence }) => ({ sentence: "You said: " + sentence }),
}, options);
await app.start();
console.log(service.status()?.phase);
process.once("SIGTERM", () => { void app.close() });
```

For a single listener, omit `listeners` and call `await app.listen({ port: 50051 })` once after publication. `publish` returns a stable handle. Implement every method or opt into `partial: true` to publish a subset. `enabled: false` disables export. `delayMs` delays export and `warmupMs` affects selection weight.

With [discovery](#publish-and-discover-services), `auto` registers at startup, `manual` waits for `await service.register()` after warm-up, and `private` serves direct traffic. Use `unregister()` to remove registration, `drain({ timeoutMs: 5000 })` to wait for in-flight work, `unexport()` to stop routing and `restore()` to resume. `await service.reexport({ version: "2.0.0", weight: 40 }, { timeoutMs: 5000 })` switches identity or policy on the same listener and rolls back on failure. Look up an existing export with `app.getService({ name: ExampleService.typeName, group: "dubbo", version: "2.0.0" })`.

## References, methods and individual calls

```ts
import { createDubbo, type ReferenceOptions } from "@apachedubbo/dubbo-node";
import { ExampleService } from "./gen/example_dubbo.js";

const app = createDubbo({
  name: "example-consumer",
  defaults: { client: { timeoutMs: 1700 } },
  templates: { client: { reads: { loadBalance: "roundRobin" } } },
  diagnostics: {
    onPolicy: report => console.log(report.timeoutMs),
    onSelection: event => console.log(event.callId, event.phase, event.origin),
  },
});
const options = {
  template: "reads", group: "dubbo", version: "1.0.0",
  target: { url: "http://127.0.0.1:50051" },
  startup: { mode: "check", timeoutMs: 5000 },
  concurrency: { scope: "endpoint", limit: 8, maxPending: 16 },
  methods: {
    say: {
      timeoutMs: 350, idempotent: true,
      cluster: { strategy: "failover", retries: 1, backoffMs: 25 },
      loadBalance: { strategy: "consistentHash", key: req => req.sentence, missingKey: "reject" },
      validate(req) { if (!req.sentence) throw Error("empty sentence") },
    },
  },
} satisfies ReferenceOptions<typeof ExampleService>;
const client = app.reference(ExampleService, options);
try {
  await app.start();
  const controller = new AbortController();
  console.log(await client.say({ sentence: "Ada" }));
  console.log(await client.say({ sentence: "Grace" }, {
    timeoutMs: 200, signal: controller.signal,
    headers: { "x-demo": "one" }, policy: { waitForReady: true, idempotent: false },
  }));
} finally {
  await app.close();
}
```

The first call has 350 ms and the second 200 ms, subject to any shorter upstream deadline. Inspect `diagnostics.onPolicy` to see the source. Waiting, queueing and retries consume the same budget. One call can disable replay but cannot grant idempotency to a write. `satisfies` flags typos such as `methods.sya` at declaration. JavaScript gets a `DubboConfigError` with a field `path` at binding.

### Startup and failure policies

Choose `lazy` to subscribe on first use, `subscribe` to watch at startup, `warm` to preconnect in the background or `check` to wait for readiness during startup. Startup `timeoutMs` is independent of each call. `app.createReference` gives a separately closable handle. The application owns the pool.

| `cluster.strategy` | Behavior and limits |
| --- | --- |
| `failfast` / `available` | Fail on the first error or select an available provider. Streams support single-target strategies |
| `failover` | Retry another target using `retries` and `backoffMs` |
| `forking` | Limit competing requests with `parallelism` and return the first success |
| `broadcast` | Call multiple targets with a `failPercent` threshold |
| `mergeable` | Call each group and combine with `merge`. `onError: "skip"` cannot override missing media capabilities |
| `failback` | Return `acknowledge` and schedule retries with `delayMs` and `retries`. The in-memory queue is canceled on shutdown |

Only use multi-target calls or background retries when repeated execution is safe. Run `pnpm --filter dubbo-node-example policies` for [signing, grouped results, re-export and failback](../../example/dubbo-node-example/policies.ts). Correlate selections in `diagnostics.onSelection` by `callId`. A `dispatch` event indicates an actual attempt.

## Authentication, middleware and observability

```ts
import { defineMiddleware } from "@apachedubbo/dubbo-node";

const timing = defineMiddleware(async (ctx, next) => {
  const start = performance.now();
  ctx.onFinish(code => console.log(ctx.method, code, performance.now() - start));
  await next();
});
```

Attach `middleware: [timing]` to the application, service, reference, method or call. Each logical call enters in scope order and unwinds in reverse. Call `next()` exactly once to continue, or throw a `DubboError` to reject. Streams finish on completion or cancellation. Direct transport `interceptors` operate on actual requests. Use `observers` with `accessLog` or `createRpcMetrics` from `@apachedubbo/dubbo-observable`.

Configure Basic authentication with `auth: { username, password }` on both sides over TLS. Select `auth: { authenticator: "demo" }` to use a local `authenticators.demo.sign` or `authenticate` hook. Authentication precedes service middleware. Restrict metadata access when `token: true` publishes a generated service token. Direct calls need a shared fixed token.

Unary IDL methods can use `cache: { ttlMs: 500, partition: req => req.sentence }` and `fallback: (error, req) => ({ sentence: req.sentence })` under `methods.say`. Only cache shareable results. For user-specific responses partition by trusted tenant or return `undefined` to bypass caching. Use synchronous callbacks.

## Set defaults in the configuration center

Use `configCenter: { registry: "main" }` to read global `dubbo.properties` from the `dubbo` group and application properties from the group named after the application. Use the fully qualified interface name and the JS method name or the Protobuf wire name for specific settings.

```properties
dubbo.provider.delay=500
dubbo.consumer.loadbalance=roundrobin
dubbo.service.apache.dubbo.demo.example.v1.ExampleService.Say.executes=8
dubbo.reference.apache.dubbo.demo.example.v1.ExampleService.Say.timeout=900
dubbo.reference.apache.dubbo.demo.example.v1.ExampleService.Say.retry=false
dubbo.reference.apache.dubbo.demo.example.v1.ExampleService.parameters.zone=local
```

For RPC policies such as timeout, retries, and load balancing, the consumer checks per-call options, explicit JS method settings, explicit JS Reference settings, then configuration-center values. Application properties take precedence over global properties. Headers and extension parameters merge by key, with per-call values applied last. Provider properties are read on startup. Reference identity and subscription settings are read when the subscription is created. By default, recreate the reference to apply changes to its service group, version, or provider applications. The SDK reads supported per-RPC policies on each call.

### Local properties and diagnostics

Use `externalConfig` for global defaults and `appExternalConfig` for application defaults. A registry is optional for local maps alone.

```ts
import { createDubbo } from "@apachedubbo/dubbo-node";
const shop = createDubbo({
  name: "shop",
  configCenter: {
    externalConfig: { "dubbo.consumer.timeout": "3000" },
    appExternalConfig: { "dubbo.consumer.timeout": "1200" },
  },
});
await shop.start();
console.log(shop.propertySource(["dubbo.consumer"], "timeout"));
// { key: "dubbo.consumer.timeout", source: "appExternalConfig" }
await shop.close();
```

The SDK snapshots the maps at startup. Application settings win over global settings. Within a scope, remote keys replace matching local keys until removed. `propertySource()` searches the supplied prefixes in order in each scope. It returns the matching scalar key and source or `undefined`. It omits values, JS options, dynamic overrides and per-call policies.

### Update a running provider

Set `configCenter: { registry: "main", rules: { providerConfigurators: true } }` on the provider. It loads `example-provider.configurators` first, then the service rules. Publish this document in the `dubbo` group under `apache.dubbo.demo.example.v1.ExampleService:1.0.0:dubbo.configurators`.

```yaml
configVersion: v3.0
scope: service
key: dubbo/apache.dubbo.demo.example.v1.ExampleService:1.0.0
enabled: true
configs:
  - side: provider
    applications: [example-provider]
    parameters:
      weight: 40
      Say.timeout: 800
      Say.retries: 0
```

The provider reads rules before registration and republishes metadata when service or method `weight`, `timeout` or `retries` change. New requests without a deadline use the updated timeout. Method settings take precedence over service defaults. Open streams continue. An invalid initial document fails startup unless `configCenter.check` is false. Later invalid updates retain the last valid rules. Deletion restores the underlying settings. Rules cannot change tokens or identity or re-register a withdrawn service. Consumer overrides use the separate `configCenter.configurators` option.

For Nacos 3.2 HTTP v3, separate runtime reader and metadata writer credentials. A transient configuration read failure preserves the last valid rules. Inspect `app.status().services` for the applied `providerOverrides` and the `pendingRegistryIds` awaiting the latest revision. A failed publication makes `exportsReady` false even when the old version is still discoverable. Publication resumes with the latest rules after recovery.

An acknowledged Nacos update can leave a previous revision visible. The SDK checks up to three times and repairs only an exact match for its previous healthy registration. It leaves another publisher’s data, disabled instances and inconclusive reads alone.

### Refresh a live subscription

Set `target: { refresh: true }` on `reference()` or `subscribe()` to follow
`group`, `version`, `provided-by`, `registry-ids` and `registry-strategy`
from the configuration center. Leave those fields unset in code if you
want to change them dynamically. Direct URL changes and transitions between
direct and discovered modes still require a new reference.

```ts
const client = app.reference(ExampleService, { target: { refresh: true } });
```

Publish related fields in one properties document. A successful switch uses
only the new directory and emits a `subscription` event with outcome
`replaced`. Calls waiting for dispatch may receive `Code.Aborted`. Dispatched
calls and accepted streams can finish. If setup fails, an unchanged service
identity and provider list allow the previous directory to stay active
(`retained`). Otherwise the client stops using the old addresses until
configuration is corrected (`blocked`).

[Node.js SDK options and configuration-center reference](#application-configuration)

#### Configuration center properties

Seed the global and application scopes with string maps. Supply a registry
only when also reading remote files or rules.

```ts
import { createDubbo } from "@apachedubbo/dubbo-node";
const app = createDubbo({
  name: "shop",
  configCenter: {
    externalConfig: { "dubbo.consumer.timeout": "3000" },
    appExternalConfig: { "dubbo.consumer.retries": "0" },
  },
});
await app.start();
console.log(app.propertySource(["dubbo.reference.example.Greeter", "dubbo.consumer"], "timeout"));
await app.close();
```

The runtime snapshots these maps at startup. Within each scope a remote key
overrides the same local key. Removing it restores the local value. The
application scope wins over the global scope. `propertySource()` searches the
prefixes in order within each scope and returns a scalar key and its source
(`application`, `global`, `appExternalConfig`, or `externalConfig`). It returns
`undefined` on a miss and never returns a value. It does not inspect typed JS
options, merged parameter maps, dynamic rules or individual calls.

For `register` and `parameters`, typed settings take precedence over properties.
Within the typed options the order from lowest to highest is application
parameters, service defaults, named provider, selected protocol and the
individual `publish()` options. In each properties scope, service keys win over
`dubbo.protocols.<id>`, then `dubbo.protocol`, then provider defaults.
Setting `listeners.tri.registration: "private"` keeps routes on that listener directly
callable. An explicit `publish(..., { registration: "auto" })` can opt a service back
in. A registry with registration disabled stays disabled. Listener parameters
are public metadata. Keep credentials out of them and use dedicated options
for service identity, TLS and tokens.

The configuration center accepts the Dubbo Java interface and method property formats.

```properties
dubbo.service.example.Greeter.group=internal
dubbo.service.example.Greeter.version=2.1.0
dubbo.service.example.Greeter.timeout=1500
dubbo.service.example.Greeter.deprecated=true
dubbo.service.example.Greeter.registry-ids=primary
dubbo.service.example.Greeter.greet.executes=16
dubbo.service.example.Greeter.parameters=[{zone:edge},{owner:identity}]
dubbo.reference.example.Greeter.greet.timeout=800
dubbo.reference.example.Greeter.greet.retry=false
dubbo.reference.example.Greeter.greet.retry-backoff=100
dubbo.reference.example.Greeter.greet.actives=8
dubbo.reference.example.Greeter.greet.parameters.hash.arguments=0,1
dubbo.reference.example.Greeter.group=internal
dubbo.reference.example.Greeter.version=2.1.0
dubbo.reference.example.Greeter.check=true
dubbo.reference.example.Greeter.registry-ids=backup,primary
dubbo.reference.example.Greeter.provided-by=greeter-service
dubbo.consumer.loadbalance=roundrobin
shortestResponseSlidePeriod=30000
dubbo.module.check-reference-timeout=8000
```

- References read `timeout`, `retries`, `retry-backoff`, `loadbalance`,
  `cluster`, `forks`, `broadcast.fail.percent`, `sticky`, and `prefer-ready`
  on each call. Call options and explicit JS method and reference settings take
  precedence. The consumer defaults use `dubbo.consumer.*`.
- A method-level `retry=false` sets its ordinary retry count to zero and takes
  precedence over `retries` at the same configuration scope. A higher-priority
  method `retry=true` clears an inherited `retry=false` so the method can use
  its configured retry count. A per-call `retries` option can override the
  configuration center.
- References read `check`, `init`, and `lazy` when initialized. Set `provided-by`
  to a comma-separated list of provider applications to bypass interface mapping.
  Explicit JS `providedBy` or `application` takes precedence. By default, recreate the subscription
  to apply a new `provided-by` value.
- Set `dubbo.reference.<interface>.url` to use a fixed list of direct addresses
  for the interface. Separate multiple addresses with `;`. An explicit JS
  `url` takes precedence. New subscriptions read the current property. Clear
  the property to restore registry discovery for new subscriptions. Set
  `dubbo.reference.<interface>.subscribe=false` to require a direct URL.
- Use `registry-ids` to name the registries for a service export or reference.
  Services read the list at startup and references read it when creating a
  subscription. Explicit JS `registryIds` takes precedence.
- Use `group` and `version` to match a specific service export. Services read
  both at startup and use them in the registry metadata and Triple handlers.
  References read them when subscribing and use the same values for discovery
  and routing. Explicit JS values take precedence. By default, create a new reference to
  pick up `group` or `version` changes from the configuration center.
- Set `target: { refresh: true }` on a discovered `reference()` or `subscribe()`
  to follow changes to `group`, `version`, `provided-by`, `registry-ids` and
  `registry-strategy`. Existing JavaScript settings keep their precedence.
  The original directory handle follows replacements. A valid new directory
  starts with its own addresses, even if empty. Requests waiting for dispatch
  abort with `Code.Aborted` on a switch. Dispatched requests and accepted
  streams can finish. An invalid registry configuration retains the previous
  directory only for the same service identity and provider list. Otherwise
  new requests wait for a corrected configuration or fail. Observe
  `subscription` events for `replaced`, `retained` or `blocked`.
  Direct URL and discovery mode changes still require a new reference.
- Providers read `export`, `register`, `delay`, `deprecated`, `timeout`,
  `retries`, `executes`, `weight`, `warmup`, `loadbalance`, and `tag` at startup.
  The defaults use `dubbo.provider.*`. Method properties can specify `timeout`,
  `retries`, `retry`, `executes`, `weight`, and `loadbalance`. At each scope, explicit JS settings override
  properties. The runtime handlers and the published metadata use the same
  resolved policy. Provider property changes take effect on restart.
- Application properties take precedence over corresponding global
  properties. References search each document from method to interface to
  defaults. Providers fill method and service settings separately. Method
  properties accept the JS local name or Protobuf wire name. The existing
  `dubbo.services.<interface>` and
  `dubbo.references.<interface>` prefixes, including `.methods.<method>`
  aliases, continue to work.
- Extension parameters merge per key across application, provider or consumer,
  interface, and method settings. A nonempty inline declaration takes precedence
  over dotted keys for the same prefix in the same document. Use dotted keys
  for values that contain commas. Explicit JS parameters take precedence over
  configuration center values, with per-call parameters applied last. Providers
  advertise resolved parameters in metadata. References use them for routing
  and consistent hashing. Startup checks use reference-level parameters.

Providers also read `dubbo.protocols.<id>.port` or `dubbo.protocol.port` during
startup. Weighted `random` and `roundrobin` honor endpoint weights and provider
warmup. Set `warmupMs: 0` on a service to use full weight at registration.

Discovery shares metadata requests for the same registry source, application,
and revision. When the last reference releases a revision, queued work is
removed and the client cancels the active lookup.
Malformed service definitions and empty results for a non-empty revision are
rejected before caching. Discovery tries the remaining metadata targets and
retries that revision if needed. Other revisions can continue routing while
metadata is being recovered.
ZooKeeper and Nacos skip malformed instance records when reconciling a
successful registry read. A failed list request still follows the discovery
staleness policy. For a Triple service with a port in its service metadata,
discovery uses that port. It consults the instance's protocol endpoint list
only when the service metadata omits the port.

### Nacos HTTP APIs

Select `apiVersion: "v2"` for the v2 APIs on Nacos 2.x or
`apiVersion: "v3"` for Nacos 3.2. The default is `"v1"` for existing
Nacos 2.x integrations. An address can specify `nacosApiVersion=v3` and one or
more `backup=hostname:8848` parameters for peers in the same Nacos cluster.
Set `secure=true` on the address to use HTTPS.

When an ingress restricts the Nacos API paths, allow the public
`GET /nacos/v3/admin/core/state/readiness` route for v3 registry startup.
For a custom context path, replace the `/nacos` prefix.

Shutdown waits for a pending instance registration before deregistering it.
The client can cancel a pending v3 renewal immediately. If a registration
response is lost, the client attempts to remove the possibly registered
instance before reporting the failure.

Within a Node.js runtime, registrations for the same Nacos namespace, group,
service and advertised IP and port share one renewal task when their configured
server lists overlap. The remaining registrations keep the instance online
until the final one is released. A remaining registry client can continue
renewals if the current client's Nacos route fails. Conflicting cluster,
metadata, instance attributes, or runtime credentials are reported as a
registration error.

Each Nacos registry client shares one poll per service or configuration
group and key. Application mappings share the poll for the corresponding
`mapping` configuration. Instance and configuration polls share a limit of
16 active reads per client, leaving HTTP capacity for registration, renewal,
and deregistration. Extra polls wait in order and start their HTTP timeout when
they run. Releasing the last subscription removes a queued poll or cancels
its active request, including a pending login or token refresh. Concurrent
requests within each identity share a login. The client closes that
request as soon as its last waiter cancels, and a new request can start a fresh
login. The runtime and Config writer identities refresh independently.

Set `cluster` for the provider's registration cluster. It also selects the
consumer's cluster unless `clusters` supplies a list for discovery. For
example, `clusters: ["BLUE", "GREEN"]` reads both. Nacos 3.2.0 HTTP v3
uses `DEFAULT` when the list is omitted. Nacos 3.2.4 returns all clusters
when omitted.

```ts
import { nacos } from "@apachedubbo/dubbo-node/nacos";

const registry = nacos({
  address: "127.0.0.1:8848", apiVersion: "v3",
  credentials: {
    username: process.env.NACOS_RUNTIME_USERNAME!,
    password: process.env.NACOS_RUNTIME_PASSWORD!,
  },
  configWriter: {
    username: process.env.NACOS_WRITER_USERNAME!,
    password: process.env.NACOS_WRITER_PASSWORD!,
  },
});
```

In v3, the runtime identity reads Naming and Config and writes its own
instance registration. Omit `configWriter` for consumers. A provider
whose metadata center is Nacos uses the dedicated writer for configuration
writes, including atomic updates in the `mapping` group and revision groups
for remote metadata. A revision with identical content can be reused.
A different payload for the same revision fails publication. Scope the writer's
Config permission to the application's namespace and required groups. If the deployment exposes
the Nacos Client API for Naming and restricts access to the Admin Config API,
point `metadataReport.registry` to an approved metadata store shared with
the Java applications.

Nacos 3.2.4 with external PostgreSQL supports sharing the Nacos metadata
center directly with Dubbo Java. The JS publisher waits for a concurrent
first mapping write to become visible before retrying with its version.

With Nacos 3.2.4 clusters using embedded Derby, the Config Client API can
return the payload of a rejected mapping CAS while the Admin API still
returns the committed value. Concurrent Dubbo Java publishers on Nacos
2.5.1 standalone with embedded Derby can report success for multiple first
writes to a missing mapping while the stored mapping omits an application.
A JS publisher reads its own mapping back before registering its instance.

For concurrent publication on these Derby deployments, use Nacos for Naming
and configure ZooKeeper as the metadata center on both Java and JS. On the
JS Nacos registry set `roles: { metadata: false }`. Add a ZooKeeper registry with
`register: false` and `subscribe: false`, and point `metadataReport.registry`
to its ID. On Java, set `dubbo.registry.use-as-metadata-center=false` and
`dubbo.metadata-report.address=zookeeper://your-zookeeper:2181`.

### TLS for discovered services

Use `connection.tls` to specify a CA, optional client identity, and Node
hostname verification settings. For a discovery environment that requires
TLS, set `discovery.requireTls: true` so application metadata and business
RPCs both use HTTPS. This also handles Java 3.3 providers whose local
metadata address omits the TLS flag. The DNS name or IP in the endpoint must
match the certificate SAN. Set `connection.tls.servername` when an
advertised IP reaches a server whose identity is a DNS name.

Use `app.rotateClientTls({ ca, key, cert }, { drainTimeoutMs: 5000 })` to update
outbound TLS on a running application. The update merges into `connection.tls`.
For example, pass just `{ ca }` to change the trusted authorities. Set `ca` to
`[]` for an empty trust store, or set a field to `undefined` to clear that
override. The application validates the update before replacing connections.
New business calls and local metadata reads use the updated settings. Retired
managed HTTPS connections finish admitted calls until `drainTimeoutMs` (by
default `shutdownTimeoutMs`). The old and new connection entries together
are limited to twice `connection.maxConnections` during that interval.
Existing endpoint health is verified again under the new TLS settings.
Reference-level HTTP overrides and caller-supplied agents and sockets keep
their configured behavior.

Set `listeners.tri.tls` to serve TLS from `createDubbo()`. The listener accepts
HTTP/2 with ALPN and the HTTP/2 connection preface sent by Dubbo Java 3.3
without ALPN. HTTP/1.1 JSON uses the same port unless `httpJson: false`.
`tls.unknownProtocolTimeout` bounds how long the listener waits to classify a
connection without ALPN and defaults to 10 seconds.

Call `app.rotateTlsIdentity({ key, cert })` after the application starts to
replace the default PEM key and certificate chain. Pass the protocol ID as the
second argument to select a different listener. For PKCS#12, pass
`{ pfx, passphrase }`. The application validates the credentials before
installation and rotates the TLS session ticket keys on success. Established
connections, the listener address, and its registry publications stay in use.
TLS policy still comes from the listener configuration. With PKCS#12, Node also
uses any CA certificates supplied in the bundle. Custom `SNICallback` handlers
continue to supply their own contexts when they return one.

For strict Java client hostname checks,
use a Java build containing the peer hostname fix in
[Apache Dubbo #16590](https://github.com/apache/dubbo/pull/16590).
Publish a host covered by the server certificate's SAN and configure the
Java consumer to trust its issuing CA. With Dubbo's `SslConfig` certificate
provider, configure the client certificate chain and private key along
with the CA so the Java client initializes TLS.

Nacos 3.2.4 HTTP v3 retains the published DNS name in the ephemeral Naming
instance's `ip` field. Dubbo Java uses that name when connecting to the TLS
listener. This applies when Nacos also stores metadata and when ZooKeeper is
configured as the metadata center. For TLS terminated by an external ingress,
publish its address with `advertise.host`, `advertise.port`, and `advertise.tls`.

### Call Dubbo Java 3.3 with Protobuf

Use the same Proto service and message descriptors on both sides. Use `group` and `version` on managed references and services, or `serviceGroup` and `serviceVersion` in the third argument to `createClient`. Advertise addresses reachable from the other application. With local metadata, Java must expose its metadata service over Triple. With remote metadata, configure the same metadata store. The [Java fixtures](../dubbo-node-test/README.md) exercise both directions.

### Discovery interface and request path

If the Proto `package` is `dubbo.js.wire` and `java_package` is `org.apache.dubbo.js.interop`, the generated service names can differ. Pass the registered Java interface name to `reference()` and `subscribe()`. Node.js obtains the wire path from the service metadata. The following calls run on the respective consumer and provider using the generated `WireInterop` descriptor.

```ts
const scope = {
  interfaceName: "org.apache.dubbo.js.interop.WireInterop",
  group: "demo",
  version: "2.1.0",
};
const client = consumer.reference(WireInterop, scope);
provider.publish(WireInterop, implementation, {
  ...scope,
  java: { usePackageAsPath: true },
});
```

The default provider path is the IDL name. Set `java: { usePackageAsPath: true }` to use `interfaceName` instead. A service's `path` overrides either default. The protocol's `contextPath` prefixes business routes. With prefix `edge` and path `orders`, use `tri://127.0.0.1:50051/edge/orders` for direct calls. The client appends the method. A reference can override the full service path with `path`.

Dubbo Java 3.3.0 and 3.3.7 index advertised paths and look up interfaces in application-level discovery. If they differ, Java consumers may see no providers. To keep a custom path and support these consumers, set `java: { discoveryAlias: true }` on the service. This also exposes and advertises the unprefixed interface route. Both routes share the same group, version, token and execution limits. Check ingress rules for both routes before enabling this option.

### Call a Java interface without a Protobuf IDL

For a discovered Java interface such as `demo.Orders` with advertised path `edge/billing`, Wrapper uses `edge/billing` and HTTP JSON uses `edge/billing/demo.Orders`. For a single-segment alias such as `billing`, Wrapper uses the interface name on these Java releases. Direct `tri://` paths are literal. Set an explicit path for a custom REST mapping. The SDK never replays a request to guess a path.

On the Java provider, export the Java interface through Triple and set `dubbo.protocol.serialization=hessian2` on that protocol. On Node.js, describe each unary RPC with `defineJavaInterface()` and `java.method()`. Schemas in `args` and `returns` supply both runtime Java signatures and JS types. For an overloaded Java method, give each signature a distinct JavaScript method name. The wrapper carries the declared Java types and serializer to the provider.

Dubbo Java 3.3 can use `application/grpc+proto` on both the IDL and Wrapper paths. The client chooses the message format through the service descriptor or `defineJavaInterface()`.

Build the workspace example as described in the [Quick Start](../../example/dubbo-node-example/). Start the Java 3.3.7 example provider with JDK 17 or later and Maven. Set the same ZooKeeper URL on the Java provider and Node.js consumer to exercise application-level discovery.

```ts
import { createDubbo } from "@apachedubbo/dubbo-node";
import { defineJavaInterface, java } from "@apachedubbo/dubbo-node/java";
import { zookeeper } from "@apachedubbo/dubbo-node/zookeeper";

const Profile = java.object("org.apache.dubbo.example.Profile", {
  id: java.long(), tags: java.list(java.string()),
});
const GreetingService = defineJavaInterface("org.apache.dubbo.example.GreetingService", {
  greet: java.method({ args: [java.string()], returns: java.string() }),
  findProfile: java.method({ args: [java.long()], returns: Profile }),
});
const app = createDubbo({ name: "java-consumer", registry: zookeeper("127.0.0.1:2181") });
const client = app.reference(GreetingService, {
  group: "dubbo", version: "1.0.0",
  transport: { hessian: { maxDepth: 32, maxReferences: 2048 } },
  startup: { mode: "check", timeoutMs: 5000 },
});
try {
  await app.start();
  console.log(await client.greet("Ada", { timeoutMs: 1000 }));
  const profile = await client.findProfile(9007199254740993n);
  console.log(profile.id, profile.tags);
} finally {
  await app.close();
}
```

For a direct call use `createClient(GreetingService, transport)` with `createJavaTransport({ baseUrl })` from `@apachedubbo/dubbo-node/java`. Close the transport in a `finally` block. The [Java example](../../example/dubbo-node-example/java-client.ts) lets you select a direct URL, discovery and explicit media.

#### Hessian2 value schemas

Use `java.long()` with `bigint`. Use `java.object(className, fields)` for DTOs and compose collection schemas with `java.list`, `java.array`, `java.set` and `java.map`. Use `java.boxed` and `java.nullable` for boxed and nullable values. Preserve shared and circular object references within an argument using Wrapper. JSON cannot represent cycles and requires string map keys.

```ts
import { java, type JavaSchema } from "@apachedubbo/dubbo-node/java";

interface Link { label: string; next: Link | null }
const node: JavaSchema<Link> = java.object("example.Link", {
  label: java.string(),
  next: java.lazy(() => java.nullable(node)),
});
const graph = java.map(java.string(), java.list(node));
```

Specify an enum class and its constants with `java.enum`. Select a concrete object schema by a discriminator with `java.polymorphic`. For a custom type, `java.custom<T>(name, { schema, validate, encode, decode })` supplies local conversion. Configure distinct JS method names with the same `name` for overloads. Keep Java properties on the wire name.

### Bound Hessian2 replies

On a managed Wrapper reference set `transport.hessian`. For `createJavaTransport` set `hessian`. Use `{ maxDepth: 32, maxCollectionSize: 1024, maxReferences: 2048 }` to bound nested values, each list, map or class definition and the object, class and type tables. Defaults are 64, 65536 and 65536. Keep `readMaxBytes` as the outer wire limit. To restrict typed values, set `allowedTypes` to the exact wire names of all DTOs, typed containers and exceptions the client accepts. An empty array rejects named types. Omitting it leaves names unrestricted.

A budget violation returns `ResourceExhausted`, a rejected type returns `PermissionDenied`, and a malformed reply returns `DataLoss`. The checks apply before schema conversion. They do not change HTTP JSON. A Java exception sent as a failure remains distinct from an exception returned as a value.

## Triple media types

## Override one call

Use the following code in the sample's `client.ts`. The first call overrides the reference default. The second uses binary gRPC again. Both can share one HTTP/2 session.

```ts
import { createDubbo } from "@apachedubbo/dubbo-node";
import { ExampleService } from "./gen/example_dubbo.js";

const app = createDubbo({ name: "example-consumer" });
const client = app.reference(ExampleService, {
  group: "dubbo", version: "1.0.0",
  target: { url: "http://127.0.0.1:50051" },
  contentType: "application/grpc+proto",
});
try {
  await app.start();
  const first = await client.say({ sentence: "Ada" }, { contentType: "application/grpc+json" });
  const next = await client.say({ sentence: "Bob" });
  console.log(first.sentence, next.sentence);
} finally {
  await app.close();
}
```

Precedence runs from call to `methods.say`, reference, consumer and protocol. Inspect the result with `diagnostics.onPolicy`. For plaintext HTTP/1.1 use `target: { url: "http://127.0.0.1:8080" }, transport: { httpVersion: "1.1" }, contentType: "application/json"` and remove the framed override. HTTP/1.1 supports plain unary JSON, Protobuf and custom formats. Use HTTP/2 for native gRPC and streaming. With standalone transports, pick `createTripleTransport` for gRPC framing and `createHttpTransport` for plain HTTP.

## Restrict the provider

Replace the quick start provider's `publish` call. This example deliberately restricts `say` to two framed formats. Direct `application/proto` calls now fail. Remove the method restriction to accept all four.

```ts
app.publish(ExampleService, {
  say: ({ sentence }) => ({ sentence: "You said: " + sentence }),
}, {
  group: "dubbo", version: "1.0.0",
  accept: ["application/grpc+proto", "application/grpc+json", "application/json", "application/proto"],
  methods: { say: { accept: ["application/grpc+proto", "application/grpc+json"] } },
});
```

The SDK intersects `accept` on `listeners.tri`, provider, service and method. An empty intersection prevents publication or reexport. Keep a framed format for streaming. Explicitly include required gRPC-Web or Connect streaming media on shared browser routes. Omitting all lists preserves the original handlers and publishes no new media parameters.

## Roll out with discovery

1. Enable old and new formats together. In [application discovery](#publish-and-discover-services), inspect `tri.content-types`, its `.h1` and `.h2` subsets and method keys such as `Say.tri.content-types`. Advertise a reachable plaintext port with `http1: { port: 8080, advertisedPort: 8080 }` under `listeners.tri`. Separate ephemeral ports are never advertised implicitly.
2. Check routed candidates before switching consumers. Each attempt matches format and HTTP version before balancing or sticky selection. Pinned endpoints must also match. No match yields `incompatible-content-type` in `diagnostics.onSelection` and `Code.FailedPrecondition`. Direct URLs bypass discovery checks. An unexpected success format fails without a resend in another format.
3. `failback` retains the format, reselects the endpoint and signs again. With `mergeable` and a `merger`, each participating group and version needs a compatible replica, even with `onError: "skip"`. See [call policies](#references-methods-and-individual-calls).
4. For older Java instances without declarations, retain binary IDL, `defineJavaInterface()` or legacy `contentType: "application/json"`. Both `app.reference` and `createJavaTransport` can explicitly request `application/triple+wrapper` or `application/triple+hessian2`. Each requires its own exact name and `tri.serializations=hessian2`. Unambiguous unary methods can also use `application/grpc+json` or `application/json`. Keep [Wrapper with parameter types](#call-a-java-interface-without-a-protobuf-idl) for overloads. Node.js providers publish Protobuf IDL services.

## Install a custom HTTP codec

This example encodes one Protobuf message per unary POST.

```ts
import type { TripleCodec } from "@apachedubbo/dubbo";

const codec: TripleCodec = {
  contentType: "application/vnd.triple.base64",
  serialize(message) {
    return Buffer.from(Buffer.from(message.toBinary()).toString("base64"));
  },
  parse(type, bytes) {
    const text = Buffer.from(bytes).toString("utf8");
    const binary = Buffer.from(text, "base64");
    if (binary.toString("base64") !== text) throw new Error("Invalid Base64");
    return type.fromBinary(binary);
  },
};
```

Pass `codecs: [codec]` to `createDubbo` on both peers. Include `codec.contentType` in each applicable provider allow list and set `contentType: codec.contentType` on the client. For a direct `createHttpTransport`, pass `codecs` and `contentType` to the transport and omit `useBinaryFormat`. Use a suffix matching `[a-z][a-z0-9-]{0,47}` and a new name for incompatible revisions. See [Java](https://dubbo.apache.org/en/overview/mannual/java-sdk/tasks/protocols/triple/content-type/), [Python](https://dubbo.apache.org/en/overview/mannual/python-sdk/custom-serialization/) and [browser integration](../dubbo-web/README.md).

### Serve HTTP/1.1 JSON and HTTP/2 RPCs

Pass the same `dubboNodeAdapter()` handler to an `http.createServer()` and an
`http2.createServer()` to publish both protocols on separate cleartext ports.
For direct compatibility with the Dubbo Java TLS client, publish through
`createDubbo()` and configure `listeners.tri.tls` with the TLS key and certificate.
When setting up the lower-level adapter directly with
`http2.createSecureServer({ key, cert, allowHTTP1: true })`, the Node server uses
its standard ALPN negotiation.

Send plain ProtoJSON to the IDL service using HTTP/1.1 POST.

```sh
curl --http1.1 \
  --header 'Content-Type: application/json' \
  --data '{"name":"Ada"}' \
  http://localhost:8080/demo.Greeter/Greet
```

### dubboNodeAdapter()

Mount one handler on an existing server. The application that created the server owns its shutdown. For framework-specific integration see [Express](../dubbo-express/), [Fastify](../dubbo-fastify/) and [Next.js](../dubbo-next/).

```ts
import { createServer } from "node:http";
import { dubboNodeAdapter } from "@apachedubbo/dubbo-node";
import { ExampleService } from "./gen/example_dubbo.js";

const handler = dubboNodeAdapter({
  routes(router) {
    router.service(ExampleService, { say: ({ sentence }) => ({ sentence }) });
  },
});
const server = createServer(handler).listen(8080);
process.once("SIGTERM", () => { server.close() });
```
