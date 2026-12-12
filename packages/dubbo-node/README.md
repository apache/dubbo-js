# @apachedubbo/dubbo-node

Dubbo is a family of libraries for building and consuming APIs on different languages and platforms, and 
[@apachedubbo/dubbo](https://www.npmjs.com/package/@apachedubbo/dubbo) brings type-safe APIs with Protobuf to 
TypeScript.

`@apachedubbo/dubbo-node` provides adapters and application-level service
discovery for Node.js.

## Publish and discover services

Use the descriptor generated from a `.proto` file on both sides. The Node
provider registers its application instance and the interface-to-application
mapping. A consumer can resolve that mapping, fetch each instance's metadata
revision, and call the matching service over Triple.

```ts
import { createDubbo } from "@apachedubbo/dubbo-node";
import { Greeter } from "./gen/greeter_dubbo.js";

const registry = {
  main: { address: "nacos://127.0.0.1:8848" },
  // To use ZooKeeper, set address to "zookeeper://127.0.0.1:2181".
};
const scope = { group: "demo", version: "2.1.0" };

const provider = createDubbo({
  application: { name: "greeter-provider", metadataType: "local" },
  registry,
  protocol: { tri: { host: "0.0.0.0", port: 50051, httpJson: { port: 8080 } } },
});
provider.publish(Greeter, {
  greet: (request) => ({ message: `Hello, ${request.name}` }),
}, scope);
await provider.start();

const consumer = createDubbo({
  application: { name: "greeter-consumer" },
  registry,
});
const greeter = consumer.reference(Greeter, { ...scope, check: true, timeoutMs: 1500 });
await consumer.start();
try {
  const reply = await greeter.greet({ name: "Ada" });
  console.log(reply.message);
} finally {
  await consumer.close();
  await provider.close();
}
```

Configure Dubbo Java 3.3 with the same registry, group, and version. Use
`tri` for the service protocol and `instance` for the registry registration
mode. A Java provider using local metadata should expose its metadata service
over Triple (`dubbo.application.metadata-service-protocol=tri`). For remote
metadata, use the same metadata report registry on both sides and publish
with `application.metadataType: "remote"` on JS or
`dubbo.application.metadata-type=remote` on Java.

| API | Behavior |
| --- | --- |
| `publish(service, impl, config?)` | Adds a Protobuf service before startup. |
| `reference(service, config?)` | Returns a typed Protobuf client. Register the reference before startup to include it in the startup check with `check: true`. |
| `referenceJava(contract, config)` | Returns a typed unary client for a Java interface. Set `encoding` to `"wrapper"` or `"http-json"`. |
| `releaseReference(client)` | Releases a client from `reference()` or `referenceJava()`. Returns `true` on the first release. Dispatched calls can finish, and later calls fail with `FailedPrecondition`. |
| `subscribe(service, config?)` | After startup, returns a subscription with `current()`, `ready(timeoutMs?, signal?)`, `watch(listener)`, and `close()`. Snapshots contain the resolved URL, instance, and service metadata. |
| `start()` | By default, starts required registries and checks references before binding listeners. Unchecked references normally subscribe on the first call. |
| `register()` | After startup, registers services held by `application.manualRegister` and `delayMs: -1`. Concurrent calls share the same operation. |
| `address(protocol?)` | Returns the bound Triple port, advertised endpoint, and the HTTP/1.1 JSON port if enabled. |
| `rotateTlsIdentity(identity, protocol?)` | Replaces the default TLS credentials for new connections on a running listener. |
| `rotateClientTls(tls, options?)` | Updates TLS settings for new application-managed client connections and local metadata reads. |
| `connectionStatus()` | Reports HTTP version, active calls, connection state, failures and the next recovery attempt. |
| `status()` | Returns lifecycle, addresses and connections. `ready` requires a running application and available checked references. Inspect `referencesReady`, `exportsReady` and `services` separately for partial startup and delayed publication. |
| `close()` | Withdraws registrations, stops subscriptions, and drains server connections up to the shutdown deadline. |

### Application configuration

| Option | Settings |
| --- | --- |
| `application` | `name`, `metadataType` (`"local"` by default, or `"remote"`), common extension `parameters` and `manualRegister`. Keep secrets out of shared parameters, which can appear in provider metadata. |
| `provider`, `consumer` | Named templates for services and references. Select one with `publish(..., { provider: "api" })` or `reference(..., { consumer: "reads" })`. |
| `module` | `checkReferenceTimeoutMs` sets the startup check budget. `exportBeforeCheck` controls whether listeners and immediate services start before checking required references. |
| `compatibility` | Independent opt-ins for Java-style reference startup, unary timeout and failover retries. All default to false. |
| `registry` | Named Nacos or ZooKeeper registries. Supports group, namespace, credentials, timeouts, reconciliation interval, and `register` / `subscribe` switches for each registry. Set `check: false` to retry initial connection and publication in the background. |
| `metadataReport` | Points to a registry by name. By default each registry stores its own service mappings and remote metadata. |
| `configCenter` | Set `registry` to read global `dubbo.properties` from group `dubbo` and application properties from the group bearing the application name. Use `group`, `configFile`, and `appConfigFile` to select other documents. Local property maps can be used alone. |
| `protocol` | Named Triple listeners. Configure host, port, advertised host and port, TLS, HTTP/1.1 JSON and router options. Use `port: 0` for an OS-assigned port. Listeners in one registry instance share an advertised host. |
| `service` | Defaults for service export, registration, deadlines, execution limits, method metadata, group, version, listener, registry IDs, weight, warmup and tag. Publishing options take precedence. |
| `reference` | Defaults for startup checks, subscription, routing, retries, concurrency, request headers and TLS. A reference can select applications explicitly or supply direct Triple addresses. |
| `connection` | HTTP/2 PING interval and timeout, TCP keepalive and no-delay, connect and idle timeouts, health thresholds, connection and concurrency limits, and message sizes. Supply common HTTP/1.1 and HTTP/2 TLS options through `tls`. |
| `discovery` | Metadata revision timeout, retry delay and maximum age of a snapshot following registry errors. `maxConcurrentMetadataRequests` defaults to 8 per application. |

#### Named templates and startup

For example, declare `provider: { api: { executesScope: "method", executes: 8 } }`
and `consumer: { reads: { check: true, timeoutMs: 1500 } }` in `createDubbo()`.
At the same scope, explicit service or reference settings override the selected
template, which overrides the application defaults. Method settings merge in
the same order. Within one layer the JS method name wins over the wire name.
Zero and false are explicit values. Headers merge case-insensitively,
parameters merge by key and endpoint exclusions accumulate. Declare each
selected template locally, even if it is an empty object whose defaults come
from `dubbo.providers.api.*` or `dubbo.consumers.reads.*`.

- Set `compatibility: { javaDefaults: true }` to enable the three switches below
  and default to `executesScope: "method"` and `activesScope: "endpoint"`.
  Each switch accepts an explicit `false`. Explicit concurrency scopes, including
  the corresponding properties, take precedence. The preset is off by default.
- `compatibility.javaReferenceStartup` subscribes and checks by default.
  With this option, `init: false` skips the startup check even with `check: true`.
  The fallback check timeout is 30 seconds. Immediate services can receive
  traffic before checks finish. A failed check withdraws the registrations.
  Set `module.exportBeforeCheck: false` to check dependencies first.
- `compatibility.javaUnaryTimeout` changes the fallback from 5000 to 3000 ms
  for unary calls. `compatibility.javaFailoverRetries` changes the fallback
  from zero to two ordinary retries for eligible idempotent unary calls.
  Explicit consumer policies and valid advertised provider defaults still
  take precedence. Neither switch changes streaming defaults.
- With `application.manualRegister: true` (or
  `dubbo.application.manual-register=true`), a service with `delayMs: -1`
  accepts direct calls after binding. Call `await app.register()` after
  `await app.start()` to publish it. Private services stay private.
  Check `status().services` for each route's `listening`, `exported`,
  `registration` and `registeredRegistryIds`. Use `exportsReady` if traffic
  must wait for all exports, including delayed and optional registrations.

#### Configuration center properties

Seed the global and application scopes with string maps. Supply a registry
only when also reading remote files or rules.

```ts
const app = createDubbo({
  application: { name: "shop" },
  configCenter: {
    externalConfig: { "dubbo.consumer.timeout": "3000" },
    appExternalConfig: { "dubbo.consumer.retries": "0" },
  },
});
await app.start();
console.log(app.propertySource(["dubbo.reference.example.Greeter", "dubbo.consumer"], "timeout"));
// { key: "dubbo.consumer.timeout", source: "externalConfig" }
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
Setting `protocol.tri.register: false` keeps routes on that listener directly
callable. An explicit `publish(..., { register: true })` can opt a service back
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
- Set `refreshSubscription: true` on a discovered `reference()` or `subscribe()`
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

### Service export and call policy

Use `token: true` in `publish()` to generate a UUID per export, or supply a
fixed service token from a secret store. A managed client reads the token
from the selected provider's service metadata before each attempt. This
works with both Protobuf and Java interface references. A direct HTTP
origin has no discovery metadata. For a fixed credential, set
`headers: { token: serviceToken }` on that reference. Explicit headers
override discovery, so do not share them across different trust domains.

The provider checks the token before invoking unary, streaming and HTTP
JSON handlers. Missing or incorrect credentials return `PermissionDenied`
(HTTP 403 for JSON). A token is visible to readers of service metadata.
Restrict access to the registry and metadata, use TLS, and keep credentials
out of URLs and logs. Setting `token: false` overrides an inherited token.
An existing `parameters.token` now enables validation too.

```ts
provider.publish(Greeter, implementation, {
  group: "demo",
  version: "2.1.0",
  delayMs: 1200,
  timeoutMs: 1500,
  executes: 32,
  parameters: { "team": "identity" },
  methods: {
    greet: { timeoutMs: 800, weight: 50, parameters: { "owner": "api" } },
  },
});

const client = consumer.reference(Greeter, {
  group: "demo",
  version: "2.1.0",
  lazy: false,
  providedBy: ["greeter-service"],
  actives: 16,
  maxPendingCalls: 32,
  methods: { greet: { timeoutMs: 700, actives: 8, retryBackoffMs: 100 } },
});

await client.greet({ name: "Ada" }, {
  timeoutMs: 500,
  loadbalance: "consistenthash",
  hashKey: "tenant-7",
  waitForReady: false,
  headers: { "x-request-id": "request-7" },
});
```

- `export: false` omits both the route and its registry metadata.
  `register: false` leaves the direct route available. Positive `delayMs`
  activates a service after listeners bind and updates the existing registry
  instance to a new metadata revision. Immediate services can serve while
  delayed services are pending. Closing the application cancels queued exports.
  `delayMs: -1` and `delayMs: 0` activate during startup after binding.
  The equivalent startup properties are `dubbo.service.<interface>.export`,
  `.register`, and `.delay`, or `dubbo.provider.*`. When several aliases
  use overlapping server lists for the same Nacos cluster and publish the
  same service set, they share the registration, its latest metadata revision,
  and its renewal. An alias
  that connects later joins the current revision. If distinct publication
  plans share the same Nacos instance identity, a conflicting update is
  rejected.
- Provider `timeoutMs` applies when the incoming call omits a deadline and is
  advertised in service metadata. `maxTimeoutMs` caps a deadline sent by the
  caller. `executes` limits concurrent provider executions at the service or
  method level. By default both limits apply. Set `executesScope: "method"`
  on the service to give each method its own default instead. For example,
  with `executes: 1` and `methods.greet.executes: 2`, two greet calls and
  one call per other method may run together. Zero disables that method's
  limit. The startup property is `executes-scope=method`.
  Extension parameters are merged with application defaults and
  appear in metadata. Method parameters use the Protobuf wire method as their
  prefix. A discovered consumer uses the first selected provider's advertised
  timeout when it has no configured timeout of its own.
  Set `deprecated: true` to mark a service in discovery metadata. Service and
  method `retries` advertise a default count from zero to ten. In the absence
  of a consumer retry setting, JS uses the first selected provider's advertised
  count. Post-dispatch retries still require an idempotent unary method.
- Set `init: true` to subscribe during startup. With `lazy: true`, the first
  call opens the connection. With `lazy: false`, the reference probes in the
  background and subscribes at startup when `init` is omitted. `check: true`
  requires a reachable address at startup and, in the default JS mode, takes
  precedence over both flags. `checkTimeoutMs` overrides
  `module.checkReferenceTimeoutMs` and then `dubbo.module.check-reference-timeout`.
  When all three are omitted the default JS mode uses an explicit reference
  `timeoutMs` or 5 seconds. RPC deadlines come from the call policy.
- `url` accepts an HTTP(S) origin or a Dubbo Java Triple URL such as
  `tri://host:50051/example.Greeter?group=internal&version=2.1.0`. A Triple URL
  uses port `50051` by default and the reference interface when the path is
  omitted. Its `group` and `version` override the reference for that endpoint.
  Set `ssl-enabled=true` on a Triple URL to use TLS. Use an array or separate
  addresses with `;` to enable balancing and failover across direct origins.
  Duplicate origins must resolve to the same service path, group and version.
  Set `subscribe: false` to require direct addresses. For registry discovery,
  `providedBy` accepts a list or comma-separated string of application names.
  The existing `application` option also selects provider applications.
  `excludedEndpoints` accepts HTTP(S) origins or `tri://` URLs. Reference-level
  exclusions apply to subscriptions and startup checks. Method and call exclusions
  add to those limits, including when a call also sets `endpoint`.
  A call can use `endpoint` to select an eligible origin. The default waits
  for the first discovery snapshot. Use `waitForReady: false` to return
  immediately if the directory is empty. Set `waitForReady: true` to hold a
  call before dispatch until routing selects a usable address and the
  connection can accept it. This includes temporary loss of providers,
  connection recovery, and HTTP/2 capacity. Changes to the directory or a
  relevant routing rule wake the queued call. An RPC waiting for an HTTP/2
  connection also reselects when its directory or routing rules change. The
  original deadline and cancellation apply throughout. Once dispatched, the
  cluster and retry policies govern the RPC.
- Call options override a method's and reference's timeout, load balancing,
  retry, idempotency, cluster and tag policies. Header defaults merge from the
  application, reference, method and call, with later values replacing earlier
  values. Consumer `parameters` merge at the same levels and are available to
  routing rules and consistent hashing. Set `cluster: "failfast"` to return
  the first selected attempt's transport failure. An explicit `waitForReady:
  true` can still wait after a setup failure before any request is sent. The
  default `"failover"` uses the retry policy below.
  `cluster: "available"` chooses the first eligible provider with a ready
  connection, or tries eligible addresses in directory order when it needs to
  open a connection. It can switch addresses before sending an RPC and makes
  at most one dispatched attempt. For failover, failfast and forking,
  `preferReady: true` narrows the load balancer's selection to already connected
  endpoints with admission capacity when any are available.
  For failover and failfast, `sticky: true` prefers the last accepted endpoint for that method while it
  remains eligible. Consistent hashing uses its routing key to select affinity.
- Publish `loadbalance` at the service or method level to advertise a default
  strategy. With no consumer override, the JS consumer uses the first routed
  provider's supported method or service strategy. Unsupported advertised
  strategies fall back to weighted random.
  A JS reference, method or call can also set `loadbalance` to a synchronous
  function. It receives the service name, wire method, next dispatch attempt
  number and eligible candidates with their active call counts and connection
  readiness. Return one of the candidate origins. Selection can run again
  before dispatch if the connection or directory changes.
- Set `actives` at the reference and method levels to bound concurrent logical
  calls, including streams. The JS reference option caps all its methods
  combined. Configuration-center `actives` resolves per method across the
  reference's providers, with interface and `dubbo.consumer.*` values supplying
  defaults. An explicit JS method setting takes precedence. Lowering a limit
  lets calls already admitted finish. Raising it or setting it to zero rechecks
  queued calls immediately.
  An invalid value returns `InvalidArgument` to calls waiting on that limit
  and to new calls that use it.
  Set `activesScope: "endpoint"` on a reference to count attempts per
  address, service identity and wire method across endpoint-scoped references
  in one application. The reference value then supplies the default per method.
  A method may override it, including with zero for unlimited concurrency.
  Each reference keeps its own waiting budget. A retry releases the old
  address before acquiring another slot. The corresponding property is
  `actives-scope=endpoint`. Set the scope before starting the application.
  The execution limit and explicit `waitForReady` calls share a
  `maxPendingCalls` budget of 64 by default. Set it to zero to
  reject calls that would enter that queue. Reaching the limit returns
  `ResourceExhausted`. Queue wait contributes to the RPC deadline, and
  cancellation removes the queued call before dispatch.
- `leastactive` favors endpoints with fewer active attempts, including attempts
  waiting for a connection. `shortestresponse` uses successful RPC latency in a
  30-second window and current activity. References in the same application
  share these statistics by provider address, service identity, method and
  connection profile. Set `shortestResponseSlidePeriod` in the configuration
  center to change the window in milliseconds.
  Both use weighted selection for ties. `consistenthash` uses an MD5 ring with
  160 virtual nodes per endpoint by default. Set `parameters["hash.nodes"]`
  or `parameters["hash.arguments"]` to tune it. Consumer parameters override
  the first routed provider's method and service defaults. A call's `hashKey`
  takes priority over a synchronous `hashKeySelector` for unary calls.
  Without a selector the SDK concatenates the selected Java scalar arguments.
  For streams, pass `hashKey` explicitly. Without a usable key, the SDK emits
  a `hashFallback` event and uses weighted random selection. Set
  `missingHashKey: "reject"` to fail with `InvalidArgument` before dispatch.
  A selector is evaluated once, even if the RPC retries.

  ```ts
  const byTenant = consumer.reference(Greeter, {
    methods: {
      greet: {
        loadbalance: "consistenthash",
        hashKeySelector: ([request]) => (request as { tenantId?: string }).tenantId,
        missingHashKey: "reject",
      },
    },
  });
  ```

- `adaptive` samples two eligible endpoints and compares available load
  feedback, observed latency, in-flight calls, success rate, and provider
  weight. For streaming calls, it measures time to response headers and counts
  the stream as active until completion. It revisits idle endpoints and uses
  local observations when either candidate lacks fresh feedback. Managed Triple calls request `lb_adaptive`
  feedback. Dubbo Java 3.3 returns it in HTTP/2 trailers for Protobuf and
  Hessian2. HTTP/1.1 calls to Java can use the same policy with local
  observations. Services published through `createDubbo()` report normalized
  host load when a caller requests feedback.

Connection failures count toward an endpoint's quarantine threshold. The client
probes quarantined endpoints with backoff and returns them to selection when
they recover.
Checked references contribute to application readiness after an eligible address
passes its connection check. New addresses are verified in the background using
the connection pool. Probes do not send business RPCs.
Business RPC failures preserve the endpoint's health. Calls to a new endpoint
can move to an available peer when connection establishment fails before
dispatch. An application reference can transparently retry a unary call once
when `REFUSED_STREAM` or the peer's GOAWAY stream ID proves that the request
was unprocessed when the cluster policy is `failover`. This retry shares the original deadline and is independent
of `retries`. For other transport failures before a response starts, use
`idempotent: true` and `retries` together. Set `retryBackoffMs` on a reference,
method or call to delay these retries with up to 20% jitter. The pause consumes
the original deadline and ends on cancellation, reference release or application
shutdown. The default is zero.
Ordinary retries prefer eligible addresses that have yet to attempt the call.
When those are exhausted, they can return to a previously attempted address
that is still eligible. HTTP/2
response headers commit a call to its current attempt. Streaming calls run on
one endpoint after dispatch.

Node clients send the remaining RPC timeout when the HTTP/2 stream opens or the
HTTP/1.1 socket is ready. A managed call uses one deadline across selection,
connection setup, queueing, and retries. A gateway can pass
`signal: context.signal` to a downstream call to share the inbound deadline.
An explicit downstream timeout can shorten that deadline.

After a registry read fails, discovery retains its snapshot until
`discovery.maxStaleMs` has elapsed since the last successful check. When several
registries report the same address for a service, discovery prefers an address
confirmed by a current instance snapshot and, when needed, a current service
mapping. Among equally fresh copies, the last selected registry supplies the
instance attributes and service metadata. Selection follows `registryIds` when
specified, or the declared `registry` order otherwise. Eligible addresses from
retained snapshots can still serve calls until they expire.

### Authenticate requests and apply filters

Set `auth: { username, password }` on both `publish()` and `reference()` or
`referenceJava()`. Dubbo Java peers use `auth=true`, `authenticator=basic`,
and matching credentials. Pass secrets through a secret store and use TLS.
The SDK sends a Basic Authorization header unless a header was supplied.
It keeps these credentials out of JS discovery metadata. An invalid header
fails with `Unauthenticated` (HTTP JSON 401). A configured service token
is checked independently. Registry credentials are separate.

To use another wire scheme, register a named `authenticators` entry in
`createDubbo()` and select it with `auth: { authenticator: "orders" }` on a
Service or Reference. The consumer's `sign(ctx)` runs after selecting each
physical target, including background retries. Its private header copy can
carry a ticket for that origin. The provider's `authenticate(ctx)` runs
before business filters and handlers for unary and streaming RPCs and
HTTP JSON. Resolve with no value on success. Throw to reject. Only an explicit
`PermissionDenied` survives as an authorization failure. Other hook errors
become `Unauthenticated` and the original error text stays local. Honor
`ctx.signal` for external credential lookups. Both applications must agree
on the headers and verification algorithm. A Java peer can implement the
Dubbo `Authenticator` SPI. Use TLS for credential-bearing calls.

Request `filters` run in order from defaults to named template, service or
reference, method, then call (consumer only). A consumer filter runs once per
logical RPC. Provider filters run after authentication, before the handler.
They can edit headers, await an asynchronous check using the supplied signal,
or throw a `DubboError`. An optional completion callback receives 0 or a
Dubbo status code. Callbacks unwind in reverse order, including on streaming
completion and cancellation. Never log the entire header collection.

### Merge groups, defer failed calls, and inspect endpoint selections

| Option | Runtime behavior |
| --- | --- |
| `cluster: "mergeable"` | For an idempotent unary RPC, subscribe to `group: "*"` or a comma-separated list. Each group/version gets one load-balanced replica from the eligible pool. Without a merger only the first eligible group is called. |
| `merger` | `"list"` concatenates, `"set"` removes duplicates and `"map"` combines entries with later groups winning. `true` or `"default"` selects by result shape. Use `false` to disable an inherited merger. A synchronous callback receives successful replies in group order and must return the RPC result type. For a Protobuf response, return a message or its fields. A single result passes through. Direct `tri://` URLs should identify each concrete group/version in their query parameters. |
| `mergeErrors` | Default `"fail"` cancels outstanding calls on the first error. `"skip"` permits partial results. Authentication, permission, cancellation, deadline, precondition and abort errors still fail the call, as does failure of every selected group. |
| `cluster: "failback"` | For an idempotent unary RPC, a foreground `Unavailable` can enqueue a snapshot for a new call. A successful foreground call returns its ordinary result. Other errors propagate. `failbackResult()` supplies the local acknowledgement. Java-interface calls require this callback. Protobuf defaults to an empty response message. |
| `failbackTasks`, `failbackDelayMs`, `retries` | Defaults are 100 in-memory jobs per Reference, 5000 ms between attempts and 3 background attempts. A full queue raises `ResourceExhausted`. Each replay has its own RPC budget, signs again and prefers a different eligible origin. A caller abort, reference release, identity switch or application close cancels pending jobs. Process exit loses them. |
| `onSelection(event)` | The most specific listener (call, method, reference, application) receives the logical `callId`, selection number, phase, reason, candidate counts, and the selected origin, group and version when available. A background attempt also carries its failback `job`. Headers, arguments and URL query strings are excluded. |

A failback acknowledgement means the local process accepted the work. A
server may have processed the first request even though the caller saw a
transport failure. Use an idempotency key for side effects and a durable
queue when the operation must survive a restart. Follow `onEvent` events
with `type === "failback"` and the same `job` through `queued`, `retry`,
and `succeeded`, `exhausted` or `canceled`.

### Change a live service export

Get the service handle after startup and call
`await app.service(ExampleService, { group: "east" }).reexport({ group: "west", weight: 80 }, 5000)`.
The handle stays valid. The SDK validates route collisions, withdraws the old
address, drains active work on that service and publishes the new revision
on the same listener. Other services keep serving. A validation, drain or
registry failure rejects the promise and attempts to restore the old export.
Consumers observe registry changes asynchronously. Explicitly withdrawn or
unexported services retain their previous visibility until registered or restored.

The patch can also change version, path and aliases, authentication, token,
method policy, filters and parameters. Supplied maps and arrays replace the
corresponding explicit service setting. An unrelated patch preserves a generated
token. Explicit `token: true` rotates it. Moving ports, registries or the
implementation requires a new export. With `refreshExport: true`, changes to
effective group, version or path in Dubbo properties use the same transition.
Typed settings take precedence. Invalid changes leave the last working route in
place. Provider configurator documents retain their existing allowlist.

The [runnable local example](../../example/dubbo-node-example/policies.ts)
combines a named authenticator, group aggregation, per-selection diagnostics,
re-export and a failback job.

### Select multiple targets and inspect the call policy

Use these strategies only for idempotent unary calls. Both use distinct
eligible origins in the selected registry pool, share a deadline, and bypass
sticky selection, ordinary retries, response caching and fallback.
Cancellation cannot undo work already executed on the server.

- `cluster: "forking"` races up to `forks` providers (default 2, 0 selects
  all). The first success cancels outstanding local attempts. When choosing
  a subset, the balancer selects without replacement.
- `cluster: "broadcast"` visits providers in directory order. On success it
  returns the last result. Any failure fails the call. `broadcastFailPercent`
  (0–100, default 100) stops dispatch after floor(size × percent / 100)
  failures, with a minimum of one. Cancellation, expiry or a changed
  subscription can terminate the operation earlier.

```ts
const client = app.reference(ExampleService, {
  filters: [({ headers }) => { headers.set("x-client", "orders"); }],
  methods: { say: { cluster: "forking", forks: 2, idempotent: true } },
});
await client.say({ sentence: "hello" }, {
  timeoutMs: 1000,
  onPolicy({ timeoutMs, cluster }) { console.log(timeoutMs, cluster); },
});
```

The closest `onPolicy` listener wins (call, method, reference including
templates and defaults, application). It reports the effective budget and
policy at first selection, or `selected: false` if selection ends without a
target. Early validation and filter failures can precede policy resolution.
Inspect `value`, `source` and optional `key` and `document`. Check
`ordinaryRetriesEnabled` alongside the configured retry count. The report
omits request data, headers, arbitrary parameters and endpoint URLs.

### Choose a registry before balancing providers

The default `registryStrategy: "merge"` deduplicates addresses. To distribute traffic by registry weight even if one registry has one provider and the other has nine, set `"zone-aware"` on the reference. The [Node example](../../example/dubbo-node-example/) uses two ZooKeeper roots and a client that selects west.

- The client applies tag, routing, endpoint and connection constraints and favors current snapshots. Among equally fresh candidates the first eligible `preferred: true` registry in `registryIds` order wins, followed by the requested zone. **As in Java 3.3, a preferred registry takes precedence over a forced zone.** For strict isolation, include only permitted registries in `registryIds`. The Nacos naming `cluster` is independent of the registry `zone`.
- Set `registryZone` and `registryZoneForce` per reference, method or call. With `check: true`, `registryZone: "west"` and `registryZoneForce: true`, a missing west zone fails the check unless an eligible preferred registry is available. Without force, a missing zone falls back to registry weights. Give east weight 3 and west weight 1, omit the zone and keep both registries available for a roughly 75% east and 25% west split, then round robin within each registry. The default weight is 100. All zero weights give each registry the same probability.
- In this mode `subscribe()` retains each copy of a shared address with its `registryId` and `registryStale` flag. The first address satisfies `ready(timeoutMs, signal)`. Canceling that wait leaves other subscribers intact. Inspect the `registrySelection` event to see the actual choice.

### Handle a transient empty Nacos list

Set `emptyProtectionMs: 1500` on a Nacos registry to retain the last usable snapshot as `stale` on the first successful empty list. A second empty list withdraws it immediately. The hold lasts at most 1500 ms and never exceeds `discovery.maxStaleMs` since the last successful check. Failed reads cannot extend it. Missing services, disabled or unhealthy rows, mapping removal and ZooKeeper node deletion still take effect immediately. Keep the default of zero when the first empty list must stop traffic.

### Recover metadata publication

The provider writes remote metadata, adds the provider application to each
interface mapping, then registers the instance. Local metadata skips the
remote document. Under `status().registries[id]`, inspect `report.stage`,
`report.state` and `report.attempt` separately from the overall `publish.state`.
For example, pass the following option to `createDubbo()` to retry a failed
report twice and periodically repair missing records.

```ts
const metadataReport = {
  registry: "metadata",
  check: true,
  retryTimes: 2,
  retryPeriodMs: 500,
  cycleReportMs: 60_000,
};
```

- Omit `registry` to keep the existing metadata center selection. A dedicated
  registry with `register: false` and `subscribe: false` uses the report
  check for its initial connection. A naming registry keeps its own check.
- Set `check: false` for background publication. Check `exportsReady` before
  directing callers to the process. By default required publication waits
  and optional registry work retries in the background. An explicit
  `retryTimes` bounds additional report attempts per wave. The retry period
  defaults to 250 ms. Naming failures retain the registry recovery policy.
- Periodic repair is off by default. A positive `cycleReportMs` repeats
  metadata and mapping writes without registering an unchanged instance again.
  Concurrent manual registrations share failures and cancellation.

### Reuse discovery metadata across restarts

Pass `discovery.cache` with an absolute private `directory`, a secret
32-byte `key` (Uint8Array) from the application's secret store and a positive
`maxAgeMs`. Leave it unset to keep discovery in memory. Each consumer and
registry configuration, including the metadata center and credentials, has
a separate AES-256-GCM file limited to 256 entries and 8 MiB of plaintext.
Keep the key outside the directory. Rotate the key when revoking access.

A cached mapping starts up to 16 speculative instance watches. The live
mapping must confirm the provider before discovery can use it. A current
instance must advertise the exact remote metadata revision. Local metadata
still requires a provider read. No instance lists are restored. Corrupt
files and expired entries fall back to live reads. The cache is best effort,
so concurrent processes sharing a file may replace one another's snapshots.

### ZooKeeper watches

List the other ensemble members in the `backup` parameter, as in
`zookeeper://zk-a:2181?backup=zk-b:2181,zk-c:2181`. The client can resume
its current session on another member if it reconnects within the session
timeout. Set `sessionTimeoutMs` on the registry to request a different
timeout from ZooKeeper.

ZooKeeper instance discovery, application mappings, and configuration use
native watch notifications when the server supports removing watches. The
registry shares one native callback per path and removes the watch when its
last subscription ends. It detaches local callbacks immediately and sends up
to eight server removals concurrently per session. A new subscription cancels
a queued removal for the same path. Older servers such as ZooKeeper 3.4 use
periodic reads. Set `pollIntervalMs` on the registry to tune the reconciliation
interval.
An invalidated read is discarded and followed by a fresh reconciliation.
ZooKeeper limits instance data reads to four per application snapshot and
16 per session. Configuration, mapping, and metadata reads can still use
the session during large scans. Invalidating or closing a scan cancels its
queued reads. Waiting for a slot is bounded by the registry request timeout.
Dispatched requests hold their slots until the SDK replies.
Disconnects mark snapshots stale even between periodic reads.

After a session expires, active ZooKeeper registrations are restored with up
to four concurrent operations. Withdrawing a registration cancels any queued
restore and removes an instance already restored on that path. Withdrawals
requested during a temporary disconnect are applied when that session
reconnects.

### Nacos HTTP APIs

Select `nacosApiVersion: "v2"` for the v2 APIs on Nacos 2.x or
`nacosApiVersion: "v3"` for Nacos 3.2. The default is `"v1"` for existing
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
const registry = {
  address: "nacos://nacos-a:8848?backup=nacos-b:8848",
  nacosApiVersion: "v3" as const,
  namespace: "my-services",
  username: process.env.NACOS_RUNTIME_USERNAME,
  password: process.env.NACOS_RUNTIME_PASSWORD,
  nacosConfigWriter: {
    username: process.env.NACOS_WRITER_USERNAME!,
    password: process.env.NACOS_WRITER_PASSWORD!,
  },
};
```

In v3, the runtime identity reads Naming and Config and writes its own
instance registration. Omit `nacosConfigWriter` for consumers. A provider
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
JS Nacos registry set `useAsMetadataCenter: false`. Add a ZooKeeper registry with
`register: false` and `subscribe: false`, and point `metadataReport.registry`
to its ID. On Java, set `dubbo.registry.use-as-metadata-center=false` and
`dubbo.metadata-report.address=zookeeper://your-zookeeper:2181`.

### Withdraw or restore one service

After `start()`, select the group and version used by `publish()`. Set `interfaceName` when you changed the discovery interface. The example exercises the operations in sequence.

```ts
const orders = provider.service(ExampleService, { group: "dubbo", version: "1.0.0" });
await orders.unregister();
await orders.register();
await orders.drain(5000);
await orders.unexport();
await orders.restore();
```

`unregister()` removes the route from discovery and keeps direct access. `register()` publishes that route. `drain(5000)` stops admitting calls, withdraws the service and waits up to five seconds for its active handlers. `unexport()` drains if necessary and removes the route. Other services on the listener keep accepting requests. `restore()` reattaches the route and republishes it, respecting `register: false`. Inspect `phase`, `activeCalls`, `registration` and `registeredRegistryIds` in `provider.status().services`. On a timeout or registry failure the SDK restores the previous local route and attempts to restore discovery. Check `onError` if a compensating write also fails.

For the same service identity on two listeners, specify `protocol` when selecting the handle. Use distinct registries or keep an extra listener private. The Java metadata key cannot represent two Triple ports for the same identity in one registry.

### Limit Triple traffic on a listener

```ts
const app = createDubbo({
  application: { name: "order-api" },
  protocol: {
    tri: {
      host: "127.0.0.1", port: 50051, accepts: 256,
      triple: {
        maxMessageSize: 1024 * 1024,
        maxDecompressedMessageSize: 512 * 1024,
        maxBodySize: 4 * 1024 * 1024,
        maxResponseBodySize: 8 * 1024 * 1024,
        maxHeaderSize: 16384, maxHeaderListSize: 16384,
        maxConcurrentStreams: 64,
      },
    },
  },
  connection: { maxConnections: 32, maxConnectionsPerAddress: 2 },
});
```

`accepts` limits incoming TCP connections per listener. Zero leaves the limit unset. Plaintext HTTP/1 JSON has a separate listener. TLS can share one port across HTTP versions. `triple.maxHeaderSize` limits HTTP/1 headers. HTTP/2 uses `maxHeaderListSize` including the 32-byte overhead per field. An oversized list can cause a stream reset before the handler can return 431.

`maxMessageSize` limits individual RPC messages in either direction. The default is 4 MiB unless changed in the router. An explicit smaller router limit wins. `maxDecompressedMessageSize` further restricts each decoded compressed request. `maxBodySize` and `maxResponseBodySize` cap the cumulative wire bytes per request and response, including each five-byte frame prefix and excluding final status and trailers. For HTTP/1 JSON the body has no prefix. A stream may deliver earlier messages before hitting the limit.

`maxConcurrentStreams`, `headerTableSize`, `initialWindowSize` and `maxFrameSize` set HTTP/2 parameters. `connectionInitialWindowSize` sets the connection receive window, starting at 65535. Use properties such as `dubbo.protocols.tri.triple.max-body-size` before startup. The outbound `connection` settings in this example are independent of the listener limits.

### Share or isolate outbound sessions

Set `connection.maxConnectionsPerAddress` to allow several Triple sessions per address and TLS profile. The default is one. With two, a long stream using the last peer stream slot can coexist with a short call on a second session. Sessions open on demand before queuing. All references share the application's `maxConnections` limit. A full session does not count as a connection failure.

On Node.js 26, when the peer allows only one concurrent stream and another request immediately reuses the same session, the client can send a PING before dispatch. This adds up to one round trip to confirm the peer has processed the previous stream. The call deadline still applies. No business request is replayed by this check.

`app.reference(ExampleService, { connections: 2 })` gives this reference a private pool of up to two sessions per address. Omit `connections` or set it to zero to share. `isolateConnections: true` uses the application limit per address in a private pool. HTTP JSON supports agent isolation with this flag when no custom agent is supplied. It does not accept a positive Triple session count. Properties `connections` and `isolate-connections` are read when the reference initializes. `connectionStatus()` includes a zero-based `sessionIndex` for multi-session pools and `isolated` for private connections. Releasing a reference lets its admitted streams finish.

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

Set `protocol.tri.tls` to serve TLS from `createDubbo()`. The listener accepts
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
publish its address with `advertisedHost`, `advertisedPort`, and `advertisedTls`.

### Traffic rules and runtime events

Set `tag` on a service for static isolation and on a reference to select
that group. Individual calls can override the selection with the
`dubbo.tag` header. `dubbo.force.tag: true` requires the requested tag
and `dubbo.tag: "*"` selects across tag groups.

Set `configCenter.routes: true` to consume Dubbo Java v3.0 tag and condition
rules from the configured group. A tag rule uses
`<provider-application>.tag-router` and matches addresses or labels.
Supported label matchers are `exact`, `prefix`, `wildcard`, `empty` and
`noempty`. A condition rule uses
`<interface>:<version>:<group>.condition-router` or an application name
with the same suffix. Use the Protobuf RPC name, such as `Greet`, for
method conditions. The resolver retains the last valid rule if an update
fails validation.

On providers, enable `configCenter.providerConfigurators: true` with a named
registry. Before the first publication, the SDK loads
`<provider-app>.configurators` followed by `<interface>:<version>:<group>.configurators`.
It applies `side: provider` entries for `timeout`, `retries` and `weight` including
method keys such as `Greet.timeout`. A method default wins over a service default.
Updates publish new local or remote metadata. The timeout also changes the
handler default for new requests without an incoming deadline. Open streams
keep their settings. A malformed initial document fails startup unless
`configCenter.check` is false. Invalid updates retain the last valid rules.
Deletion restores the underlying settings. Rules cannot re-register a
withdrawn service or change identity, token, TLS or lifecycle. Use the
[Node example](../../example/dubbo-node-example/README.md) to try it.

With Nacos 3.2 HTTP v3, keep the runtime reader and configuration writer
credentials separate. A temporary configuration read failure preserves the
last valid rules. Inspect `app.status().services` for `providerOverrides` and
`pendingRegistryIds`. While a new revision is pending, `exportsReady` stays
false even if an older registration remains available. On recovery the
publisher retries the latest desired revision. A registry acknowledgment
does not guarantee every Naming replica already sees the change. After a
managed v3 instance update, the next renewal checks the visible revision
once. If the same enabled, healthy instance still has the previous revision
and matching published attributes, the SDK resends its current registration.
A failed or unauthorized list read cannot trigger a corrective write.

For discovered references, enable `configCenter.configurators: true` to read
`<consumer-app>.configurators` and `<interface>:<version>:<group>.configurators`.
Keep both colons for missing fields. The consumer applies application rules
first, then service rules. The service key **inside** a document uses
`[group/]interface[:version]`. For example, publish the following document
under `example.Greeter:1.0.0:blue.configurators` in the configured group.

```yaml
configVersion: v3.0
scope: service
key: blue/example.Greeter:1.0.0
enabled: true
configs:
  - side: consumer
    applications: [shop]
    parameters:
      Greet.timeout: 800
      Greet.retries: 0
  - side: consumer
    providerAddresses: ["10.0.0.5:50051"]
    parameters:
      disabled: true
```

The supported controls are `timeout` (ms), `retries` (0–10), `weight` and
endpoint-wide `disabled`. The first three accept a method prefix. Use
`addresses` for consumer hosts and `providerAddresses` for target addresses.
The SDK reads consumer items from v2.7 and v3.0 documents. It supports
v3.0 address, application, service and parameter matches with a limited set
of string matchers. Unsupported controls or matchers reject the update.
The client waits for the first valid snapshots and retains the last valid
policy on malformed updates. Delete a document to remove its overrides.
Per-call timeout and retries win over matching rules. The rules override
reference defaults. In-flight calls retain their budget, while each new
dispatch must still use an eligible address. Direct URLs bypass these rules.

Enable `configCenter.affinity: true` for v3.1 service rules under
`<interface>:<version>:<group>.affinity-router`. Set `affinityAware.key`
to a shared parameter such as `region` and `affinityAware.ratio` to the
minimum matching percentage (0–100). At the threshold, only matching
providers remain. Below it, the SDK keeps the candidates allowed by prior
rules. The Java default of zero can yield an empty list if nothing matches.
Use a positive threshold for fallback. The `affinity` and `configurator`
events report selection counts and rule sources without raw configuration.

Provide `onEvent` to receive lifecycle, registry request, discovery,
connection quarantine and recovery, GOAWAY, shutdown deadline and RPC
events. RPC events include status, timing, and the number of dispatch attempts.
Set `observableOptions.enable: true` on `createDubbo()` to export consumer
metrics for application references. Each logical call contributes one outcome
and one sample to `dubbo_consumer_request_duration` in milliseconds, including
time spent on discovery, connection setup, and any retry. A stream records its
terminal outcome and releases its pool slot on cancellation, deadline, or
HTTP/2 transport failure, even when the caller has paused reading.

Set `observableOptions.configuration.metricReader` to send consumer metrics to
a dedicated reader. Applications that supply the same reader share its metrics
and resource configuration. Applications with distinct readers collect
independently, while clients without a reader use the process-wide meter
provider. The caller owns the reader lifetime and can shut it down once all of
its applications and transports have finished. When another SDK already owns
the reader, omit the option and use the process-wide provider.

Use `status()` for an application probe. The
status includes the last connect and publication result for each registry,
snapshot freshness and counts by state, the number of active subscriptions and routing listeners,
and address and routing eligibility for references declared with `check: true`
before startup. A registry configured with `check: false` can be recovering
while the application is ready. Use `connectionStatus()` for per-endpoint
socket and call state. An unreachable address can remain quarantined after its
idle connection is evicted. `pooled` indicates whether the entry occupies a
connection slot. Background recovery shares the pool with calls and probes
connectivity without dispatching an RPC. Triple probes wait for HTTP/2 SETTINGS.
HTTPS JSON probes complete the TLS handshake with the same `httpOptions` and
agent as the RPC. References with their own `httpOptions` track verification
and retry backoff independently, including when they share an endpoint.
The probe observes TLS alerts through connection shutdown, including a TLS 1.3
peer's rejection of a missing client certificate.

Set `tls` on a reference to override fields in `connection.tls` for Protobuf,
Hessian2 or HTTP JSON. Set `reference.tls` on the application for the default
reference overrides. Each TLS options object has its own pool and health state.
References using the same options object can share a pool for the same address
and HTTP version. Use a new options object to create a different profile.
For HTTP JSON, explicit `httpOptions` take precedence and a supplied native
agent keeps its normal Node.js option precedence. Application TLS rotation
updates the connection defaults that references inherit. Discovery reads local
provider metadata with the application-wide `connection.tls` settings.

Application references respect the peer's concurrent stream limit and try
another eligible endpoint when the selected peer has no stream capacity.
`connection.maxPendingRequests` lets each connection queue up to the given
number of calls before new calls try another endpoint. Queued calls keep their
deadline and cancellation. A call waiting for the first HTTP/2 SETTINGS or a
PING verification releases its wait on cancellation or deadline expiry. Other
calls continue waiting on the shared connection within their own deadlines.
HTTP/2 stream capacity is returned on native stream close. When the upload is
already finished, the client waits for that event before reporting response EOF.
Managed calls apply the current routes and service directory until native
dispatch, including while queued for a stream or an
HTTP/1.1 socket. Releasing a reference cancels these pending calls. Client TLS
rotation reselects pending calls on retired connections.
RPC attempt counts and load-balancing latency samples start at native
dispatch. End-to-end RPC duration includes queue and connection time.
Releasing a connection reservation before dispatch
wakes waiting references when there is capacity to proceed. A normal GOAWAY
wakes capacity waiters so they can open a replacement session while
accepted streams continue on the old session. Standalone client transports and
`Http2SessionManager` default to 1024 waiting requests per connection. A full
queue returns `ResourceExhausted`.

HTTP/1.1 calls honor cancellation while waiting for a socket from the agent.
Once the socket is ready, the transport sends the request headers before
reading the body and reports the time remaining for any configured deadline.

For Nacos, `status().registries[id].polls` reports the concurrency limit,
active reads, queued reads, and the oldest queued read's age when there is
a backlog. `registryPoll` events report `queueWaitMs` when a queued read
starts. `registryRequest` events report HTTP attempt duration and outcome.
Use the registry's instance and mapping snapshot states to track staleness.

### Observe calls and set unary policies

Use `rpcObservers` on the application, service or reference defaults, a named
provider or consumer, an individual service or reference, or a method.
Observers accumulate from broader to narrower scopes. They finish in reverse
order. Setting an empty list on one method preserves application observers.
To log only one operation, put `rpcObservers: [accessLog(write)]` under
`methods.say` and omit the application-wide logger.

Register observers on the consumer and the provider separately. `accessLog` writes one completion record per logical call, dispatched attempt and provider execution. The fields are service, method, scope, optional attempt number, elapsed milliseconds and status code. A call canceled in the admission queue has no attempt. A stream finishes at completion or cancellation. `createRpcTelemetry()` uses the application's existing OpenTelemetry providers and propagator. For spans and metrics, install a matching version of `@apachedubbo/dubbo-observable` and initialize OpenTelemetry first. For access logs alone, omit its import and the call to `createRpcTelemetry()`. With the provider running, the second successful read within 500 ms uses the cached reply. Look for two `call` records and one `attempt`. Different content types use separate cache entries and share the same method’s `maxEntries` and `maxBytes` limits.

```ts
import { accessLog, createDubbo } from "@apachedubbo/dubbo-node";
import { createRpcTelemetry } from "@apachedubbo/dubbo-observable";
import { ExampleService } from "./gen/example_dubbo.js";

const consumer = createDubbo({
  application: { name: "shop-reader" },
  rpcObservers: [accessLog(entry => console.log(entry)), createRpcTelemetry()],
});
const client = consumer.reference(ExampleService, {
  url: "http://127.0.0.1:50051",
  group: "dubbo", version: "1.0.0",
  methods: {
    say: {
      idempotent: true,
      validate([request]) {
        if (!(request as { sentence?: string }).sentence) throw new Error("Missing sentence");
      },
      cache: { ttlMs: 500, maxEntries: 32, partition: () => "public-demo" },
      fallback: () => ({ sentence: "Temporarily unavailable" }),
    },
  },
});

try {
  await consumer.start();
  for (let i = 0; i < 2; i++) {
    console.log((await client.say({ sentence: "Ada" })).sentence);
  }
} finally {
  await consumer.close();
}
```

This public demo uses one cache partition. For private data, use a trusted tenant and authorization scope or return `undefined` to bypass the cache. Successful idempotent Protobuf unary replies are cached per reference and method. The key also separates request bytes, headers, service identity, route, address and metadata revision. Cache hits reconstruct only the message, with empty headers and trailers. Keep the TTL shorter than the acceptable data staleness. Each method defaults to 64 entries and 4 MiB of serialized response data.

`validate` runs synchronously on unary arguments before dispatch or, on a Service, after authorization. The synchronous `fallback` receives the original error and arguments only for an idempotent unary call that ends in `Unavailable`. Fallback results are not cached. `onEvent` distinguishes `cacheHit`, `fallback` with the original code, and the first dispatch of a deprecated method per reference. Mark a service or method with `deprecated: true` in the provider metadata.

### Access a Node service over HTTP/1.1

The built-in adapter serves unary Protobuf methods as ProtoJSON when the
request has `content-type: application/json`. Cleartext HTTP/1.1 uses the
configured `httpJson.port` or an OS-assigned port. With TLS, clients use the
Triple port and negotiate HTTP/1.1 or HTTP/2 through ALPN.

The unary request deadline and read limit also apply while the adapter reads
the body. When it sends an error before receiving the entire body over
HTTP/1.1, it sends `Connection: close` and closes the connection after the reply.

```sh
curl http://127.0.0.1:8080/example.Greeter/Greet \
  -H 'Content-Type: application/json' \
  -H 'tri-service-group: demo' \
  -H 'tri-service-version: 2.1.0' \
  --data '{"name":"Ada"}'
```

The router also serves native gRPC and gRPC-Web. Use the corresponding
transport when calling through a native gRPC client or a browser.

### Call Dubbo Java 3.3 with Protobuf

Use `createTripleTransport()` with the service descriptor generated from your
`.proto` file. It supports unary, server-streaming, client-streaming, and
bidirectional RPCs over HTTP/2. Use an `http://` URL for h2c or an `https://` URL
for TLS.

```ts
import { createPromiseClient } from "@apachedubbo/dubbo";
import { createTripleTransport } from "@apachedubbo/dubbo-node";
import { Greeter } from "./gen/greeter_dubbo.js";

const transport = createTripleTransport({ baseUrl: "http://127.0.0.1:50051" });
const greeter = createPromiseClient(Greeter, transport, {
  serviceGroup: "demo",
  serviceVersion: "2.1.0",
});
const response = await greeter.greet({ name: "Ada" }, { timeoutMs: 1000 });
```

The default wire format is `application/grpc+proto`. Use that default with
Dubbo Java 3.3.0 or 3.3.7. To call an IDL provider explicitly configured to
accept framed ProtoJSON, pass `contentType: "application/grpc+json"` to
`createTripleTransport`. With a Java runtime that supports this option, the
IDL service can call `ServiceConfig.setContentTypes("application/grpc+proto",
"application/grpc+json", "application/json", "application/proto")`.
A Java consumer selects a format with `ReferenceConfig.setContentType`.
The `tri.content-types` and `tri.content-type` parameters remain supported.

For a managed IDL reference, choose the format on the
protocol, consumer, reference, method, or single call. The most specific
option wins. Explicit formats are reported in `onPolicy`. Both gRPC formats
and the two bare unary formats can share the same HTTP/2 session. An unexpected successful response format fails the call
without sending a second request in a different format.

With application-level discovery, the client checks each routed instance
against the requested format and HTTP version before load balancing. This
also applies to pinned endpoints and retries. A provider without a capability
list can still receive default binary IDL, legacy Wrapper and
`encoding: "http-json"` calls. New explicit formats require a matching declaration.
If no routed instance matches, the call fails with `Code.FailedPrecondition`
and `onSelection` reports `incompatible-content-type`. Direct URLs bypass this
check, so select only formats known to be supported by that endpoint.

```ts
const client = app.reference(Greeter, {
  url: "http://127.0.0.1:50051",
  contentType: "application/grpc+proto",
});
await client.greet({ name: "Ada" }, { contentType: "application/grpc+json" });
await client.greet({ name: "Ada" }, { contentType: "application/proto" });
```

A managed HTTP/1.1 reference needs `httpVersion: "1.1"` and a unary HTTP
format such as `application/json`, `application/proto` or a registered codec.
It reuses the HTTP agent. Streaming methods and gRPC need HTTP/2.

On the provider, restrict the accepted formats with `contentTypes` on
the protocol, provider, service, or method. The lists intersect. An empty
intersection rejects publication or reexport. Keep at least one framed
format enabled for a service that includes streaming RPCs.

```ts
provider.publish(Greeter, implementation, {
  contentTypes: ["application/grpc", "application/json", "application/proto"],
  methods: { greet: { contentTypes: ["application/grpc", "application/json"] } },
});
```

Include the gRPC-Web or Connect streaming media types explicitly when
restricting a route used by those clients. Omitting all lists preserves
the existing protocol handlers and publishes no new media parameters.

When an allowlist is set, the provider exports `tri.content-types` and the
`.h2` and `.h1` subsets in the service metadata. A narrower method adds
keys such as `Greet.tri.content-types`. On a plaintext listener, explicitly
configure the reachable HTTP/1.1 port, for example
`httpJson: { port: 8080, advertisedPort: 8080 }` under `protocol.tri`.
A separate ephemeral port is never implicitly published. A shared TLS
listener uses the advertised TLS port. Discovery keeps the instance host and
TLS settings when using `tri.http1.port`.

Discovery applies the requested format before sticky selection and load
balancing. A deferred failback attempt retains that format, selects from
the current directory and signs the request again. With `cluster: "mergeable"`
and a `merger`, each routed group/version needs a compatible replica.
If a group has none, the call fails with `Code.FailedPrecondition` before
dispatch, even with `mergeErrors: "skip"`. For zone-aware references this
check covers the selected registry. Without a merger the first eligible
group is sufficient.

```ts
const client = app.reference(Greeter, {
  group: "demo", version: "1.0.0", contentType: "application/grpc+json",
});
await client.greet({ name: "Ada" });
```

Use `createDubboTransport` with `contentType: "application/json"` or
`"application/proto"` for bare HTTP unary messages. Use the default transport
options to retain automatic streaming framing. An explicit `contentType` and
`useBinaryFormat` must agree.

Client-streaming and bidirectional RPCs ask the request iterator to close when
the call ends, including when the server finishes with an upload still pending.
The transport can stop the upload while producer cleanup runs. If an async
generator waits on external work, make that wait cancelable so its cleanup
can run after the caller cancels.

Service implementations receive cancellation and deadlines through
`context.signal`. Pass that signal to downstream calls and other asynchronous
work so they stop with the RPC.

### Register an HTTP unary codec

Use an extension only when both peers implement the same wire format.
A `TripleCodec` handles a single Protobuf IDL message per HTTP/1.1 or HTTP/2
POST. The successful reply uses the same media type. Choose a unique name
of the form `application/vnd.triple.<name>`, where the suffix matches
`[a-z][a-z0-9-]{0,47}`. Names are case insensitive and take no parameters.
This extension point leaves gRPC, gRPC-Web, streaming and Java interface
calls on their existing encodings. The `application/vnd.triple.` prefix,
`application/triple+wrapper` and `application/triple+hessian2` are Dubbo
wire conventions. Configure each exact media type independently. Incompatible
codec revisions require a new suffix such as `orders-v2`. Do not infer the
message format from the part after a plus sign or advertise a generic wildcard.

This example uses Base64 of the Protobuf bytes so that the request body is
easy to inspect. Both peers must agree on the exact encoding.

```ts
import type { TripleCodec } from "@apachedubbo/dubbo";
import { createDubbo, createDubboTransport } from "@apachedubbo/dubbo-node";

const codec: TripleCodec = {
  contentType: "application/vnd.triple.base64",
  serialize(message) {
    return Buffer.from(Buffer.from(message.toBinary()).toString("base64"));
  },
  parse(type, bytes) {
    const wire = Buffer.from(bytes).toString("utf8");
    const binary = Buffer.from(wire, "base64");
    if (binary.toString("base64") !== wire) throw new Error("invalid Base64");
    return type.fromBinary(binary);
  },
};

const provider = createDubbo({ application: { name: "greeter" }, codecs: [codec] });
provider.publish(Greeter, implementation, {
  contentTypes: ["application/grpc+proto", codec.contentType],
});
await provider.start();

const transport = createDubboTransport({
  baseUrl: "http://localhost:50051", codecs: [codec], contentType: codec.contentType,
});
```

Use the actual listener URL for direct calls. For discovery, give the consumer
application the same `codecs` option and set `contentType` on the reference,
method or call. A provider must also allow the format in `contentTypes`.
With `dubboNodeAdapter`, set `codecs` on the adapter and `contentTypes` on
the route. Registration is local to the application or transport. Omit
`useBinaryFormat` when selecting a custom type. Discovery skips instances
that lack the requested capability. Changing formats after a failure could
repeat a business operation, so no implicit retry in another format occurs.

On a Java runtime providing `org.apache.dubbo.rpc.protocol.tri.TripleCodec`,
implement that SPI and report the matching media type. See the runnable
[Java codec](../dubbo-node-test/java/src/codec/Base64Codec.java) and
[JS codec](../dubbo-node-test/java/codec.mjs). Put the following mapping in
`META-INF/dubbo/org.apache.dubbo.rpc.protocol.tri.TripleCodec` on the classpath.

```properties
base64=org.apache.dubbo.js.interop.Base64Codec
```

Use `service.setContentTypes("application/grpc+proto", "application/vnd.triple.base64")`
on a Java provider, or `reference.setContentType("application/vnd.triple.base64")`
on a Java consumer with that codec installed. The original Java 3.3.0 and
3.3.7 releases lack this SPI. Keep the existing media types enabled while
upgrading providers and switch consumers only after discovery reflects the
new capabilities.

### Separate discovery identity and RPC paths

Use `interfaceName` in `reference()` and `subscribe()` when the Java
interface differs from the IDL name. For example, for IDL package
`dubbo.js.wire` and Java package `org.apache.dubbo.js.interop`:

```ts
const scope = {
  interfaceName: "org.apache.dubbo.js.interop.WireInterop",
  group: "demo",
  version: "2.1.0",
};
const client = consumer.reference(WireInterop, scope);
provider.publish(WireInterop, implementation, {
  ...scope,
  useJavaPackageAsPath: true,
});
```

By default a service uses its IDL name for the wire path. On a provider,
`useJavaPackageAsPath` selects the interface name instead. An explicit
`path` overrides either default. Set `protocol.tri.contextPath` to prefix
business routes. The built-in metadata service keeps its standard path.
For example, the service path `orders` under `edge` accepts
`/edge/orders/Unary` and can be addressed as `tri://localhost:50051/edge/orders`.
Set a reference's `path` to override its wire path without changing its
discovery identity. The service path excludes the RPC method.

Java 3.3.0 and 3.3.7 index application instances by advertised path and
subscribe by interface. If they differ, Java can report no provider.
To keep a custom route and support these consumers, explicitly set
`javaDiscoveryAlias: true` on the service. It also exposes and advertises
the unprefixed interface path. Both routes share the same group, version,
token and execution limits. Apply ingress controls to both paths.

For discovered Java interfaces, Wrapper and gRPC JSON use the Java interface for a
single-segment alias and the exported path with a context prefix. HTTP JSON
uses the exported prefix followed by the interface, unless already present.
Direct `tri://` paths are literal. Custom Java REST mappings require an
explicit path. The client never retries an invocation to probe another path.

### Call a Java interface without a Protobuf IDL

Describe each unary method using its Java method name and the parameter names
returned by `Class.getName()`. Use distinct JavaScript method names for Java
overloads. Choose `encoding: "wrapper"` for HTTP/2 with Triple Wrapper and
Hessian2, or `encoding: "http-json"` for direct HTTP/1.1 JSON. Wrapper mode
uses the declared parameter types to select a Java overload. Use `bigint` for
Java `long` values.

The call timeout covers request encoding and response conversion for both
the standalone Java interface client and managed references. If synchronous
work runs past the deadline, the client reports `DeadlineExceeded` when
control returns to it.

Dubbo Java 3.3 accepts `application/grpc+proto` for both IDL calls and Triple
Wrapper calls over HTTP/2. The client chooses the message layout from its
contract and encoding. Triple Wrapper carries the Java types and serializer
in its envelope. HTTP/1.1 JSON uses `application/json`.

Both `createJavaInterfaceClient` and `app.referenceJava` also accept an
explicit `contentType`. Use one of the following options on a provider that
advertises the corresponding format. The original Java 3.3.0 and 3.3.7
releases do not advertise these capabilities.

| Option | Transport and Java argument mapping |
| --- | --- |
| `encoding: "wrapper"` | Legacy HTTP/2 `application/grpc+proto` with a Hessian2 Wrapper |
| `encoding: "http-json"` | Legacy HTTP/1.1 Java JSON |
| `contentType: "application/triple+wrapper"` | HTTP/2 with the same Wrapper bytes and `tri.serializations=hessian2` |
| `contentType: "application/triple+hessian2"` | HTTP/2 with fixed Hessian2, the same Wrapper bytes and a separate capability |
| `contentType: "application/grpc+json"` | HTTP/2 framed Java JSON for unambiguous unary signatures |
| `contentType: "application/json"` | HTTP/1.1 Java JSON with an explicit discovery check |

The fixed Hessian2 type takes no parameters. A provider must advertise
`application/triple+hessian2` explicitly and support `tri.serializations=hessian2`.
A Wrapper declaration alone is insufficient. Raw `application/hessian2` lacks
the Java argument and overload information carried by the Wrapper.

For Java JSON, zero arguments use `[]`, a single value occupies the whole
body, and multiple arguments use an ordered array. A single list stays a
single argument. Use Wrapper for overloads, cycles and shared object identity.
The optional Wrapper parameter `serialization=hessian2` accepts the historical
`hessian4` wire alias. Node publishes Protobuf services only.

```ts
import {
  createJavaInterfaceClient,
  defineJavaInterface,
  javaUnary,
} from "@apachedubbo/dubbo-node";

const Users = defineJavaInterface("com.example.UserService", {
  findById: javaUnary<[id: bigint], { id: bigint; name: string }>({
    method: "find",
    parameterTypes: ["long"],
    returnType: "com.example.User",
  }),
});
const users = createJavaInterfaceClient(Users, {
  baseUrl: "http://127.0.0.1:50051",
  encoding: "wrapper",
  group: "demo",
  version: "2.1.0",
});

const user = await users.findById(42n, { timeoutMs: 1000 });
```

#### Bound Hessian2 replies

On a Wrapper reference or direct Java interface client, set `hessian: { maxDepth: 32, maxCollectionSize: 1024, maxReferences: 2048 }` to bound nested values, each list, map or class definition and the object, class and type tables. Defaults are 64, 65536 and 65536. Keep `readMaxBytes` as the outer wire limit. To restrict typed values, set `allowedTypes` to the exact wire names of all DTOs, typed containers and exceptions the client accepts. An empty array rejects named types. Omitting it leaves names unrestricted.

A budget violation returns `ResourceExhausted`, a rejected type returns `PermissionDenied`, and a malformed reply returns `DataLoss`. The checks apply before schema conversion. They do not change HTTP JSON. A Java exception sent as a failure remains distinct from an exception returned as a value.

#### Hessian2 value schemas

Keep `parameterTypes` and `returnType` as Java runtime class names. Add
`parameterSchemas` and `returnSchema` to describe nested fields, generic
elements, or a native collection result. The schemas apply to
`encoding: "wrapper"`. A class name string can describe a simple value. Use
`kind: "object"` with `className` and `fields` for a nested DTO, and
`kind: "list"`, `"set"`, or `"map"` to describe the contents of collections.
For a Java array, use `kind: "array"` with its JVM class name and element schema.

```ts
import { defineJavaInterface, javaUnary } from "@apachedubbo/dubbo-node";
import type { JavaTypeSchema } from "@apachedubbo/dubbo-node";

type User = { id: bigint; name: string };
type Groups = Map<string, User[]>;
const userSchema: JavaTypeSchema = {
  kind: "object",
  className: "com.example.User",
  fields: { id: "long", name: "java.lang.String" },
};
const groupsSchema: JavaTypeSchema = {
  kind: "map",
  key: "java.lang.String",
  value: { kind: "list", element: userSchema },
};

const Directory = defineJavaInterface("com.example.DirectoryService", {
  save: javaUnary<[Groups], Groups>({
    method: "save",
    parameterTypes: ["java.util.Map"],
    parameterSchemas: [groupsSchema],
    returnType: "java.util.Map",
    returnSchema: groupsSchema,
  }),
});
```

Pass native `Map` and `Set` values as arguments. A map or set return schema
returns the corresponding native JS collection. Without a return schema, the
client uses its original plain-object and array representations. For maps with
non-string keys, use a map return schema to access all keys with their types.
Use `key: "java.lang.Object"` for mixed keys. If a Java `Integer` and `Double`
have the same numeric key, the integer keeps its `number` key and the double
appears as `{ $class: "double", $: value }` when iterating the Map. You can pass
that tagged key back to Java. Double keys without a collision remain numbers,
and passing the returned Map back retains their wire type. A legacy object
result exposes the same Map through `$map` when that property is available.
Shared and cyclic references are preserved within each argument or reply. A
Java exception signaled by Triple rejects with a `DubboError` containing the
decoded exception as its cause.

Hessian2 schemas support these additional Java values.

| Java value | Schema | JavaScript value |
| --- | --- | --- |
| Enum | `{ kind: "enum", className: "example.Status" }` | Constant name, such as `"READY"` |
| `BigDecimal` | `"java.math.BigDecimal"` | Decimal string. The returned spelling follows `BigDecimal.toString()` and preserves scale. |
| `BigInteger` | `"java.math.BigInteger"` | `bigint` with arbitrary precision |
| `Instant` | `"java.time.Instant"` | `JavaInstant`, with `epochSecond: bigint` and `nano: number` |
| Multidimensional array | JVM descriptor such as `"[[I"`, or a recursive `array` schema | Nested arrays with support for ragged, empty and null rows |

Use a polymorphic schema on a Java interface field when it can contain several
concrete DTOs. Each variant declares the concrete Java class and its field
schemas. Use a discriminator field reserved for the JS representation and
give each variant a distinct Java class. The encoder selects the concrete class
from that field, and the decoder restores the field from the received class.

```ts
const entrySchema: JavaTypeSchema = {
  kind: "polymorphic",
  discriminator: "kind",
  variants: {
    limit: {
      kind: "object",
      className: "example.Limit",
      fields: { threshold: "java.math.BigDecimal" },
    },
    schedule: {
      kind: "object",
      className: "example.Schedule",
      fields: { startsAt: "java.time.Instant" },
    },
  },
};
```

With this schema, `{ kind: "limit", threshold: "120.00" }` is sent as an
`example.Limit` and returns with `kind: "limit"`. Use `entrySchema` in a DTO's
`fields`, as an array's `element`, or as a method parameter or return schema.
Keep the Java method's declared type in `parameterTypes` and `returnType`.

### Serve HTTP/1.1 JSON and HTTP/2 RPCs

Pass the same `dubboNodeAdapter()` handler to an `http.createServer()` and an
`http2.createServer()` to publish both protocols on separate cleartext ports.
For direct compatibility with the Dubbo Java TLS client, publish through
`createDubbo()` and configure `protocol.tri.tls` with the TLS key and certificate.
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

### createDubboTransport()

Lets your clients running on Node.js talk to a server with the Dubbo protocol:

```diff
import { createPromiseClient } from "@apachedubbo/dubbo";
+ import { createDubboTransport } from "@apachedubbo/dubbo-node";
import { ElizaService } from "./gen/eliza_dubbo.js";

+ // A transport for clients using the Dubbo protocol with Node.js `http` module
+ const transport = createDubboTransport({
+   baseUrl: "https://demo.connect.build",
+   httpVersion: "1.1"
+ });

const client = createPromiseClient(ElizaService, transport);
const { sentence } = await client.say({ sentence: "I feel happy." });
console.log(sentence) // you said: I feel happy.
```

### createGrpcTransport()

Lets your clients running on Node.js talk to a server with the gRPC protocol:

```diff
import { createPromiseClient } from "@apachedubbo/dubbo";
+ import { createGrpcTransport } from "@apachedubbo/dubbo-node";
import { ElizaService } from "./gen/eliza_dubbo.js";

+ // A transport for clients using the gRPC protocol with Node.js `http2` module
+ const transport = createGrpcTransport({
+   baseUrl: "https://demo.connect.build",
+   httpVersion: "2"
+ });

const client = createPromiseClient(ElizaService, transport);
const { sentence } = await client.say({ sentence: "I feel happy." });
console.log(sentence) // you said: I feel happy.
```

### createGrpcWebTransport()

Lets your clients running on Node.js talk to a server with the gRPC-web protocol:

```diff
import { createPromiseClient } from "@apachedubbo/dubbo";
+ import { createGrpcWebTransport } from "@apachedubbo/dubbo-node";
import { ElizaService } from "./gen/eliza_dubbo.js";

+ // A transport for clients using the Dubbo protocol with Node.js `http` module
+ const transport = createGrpcWebTransport({
+   baseUrl: "https://demo.connect.build",
+   httpVersion: "1.1"
+ });

const client = createPromiseClient(ElizaService, transport);
const { sentence } = await client.say({ sentence: "I feel happy." });
console.log(sentence) // you said: I feel happy.
```


### dubboNodeAdapter()

Run your Dubbo RPCs on the Node.js `http`, `https`, or `http2` modules.

```ts
// connect.ts
import { DubboRouter } from "@apachedubbo/dubbo";

export default function(router: DubboRouter) {
  // implement rpc Say(SayRequest) returns (SayResponse)
  router.rpc(ElizaService, ElizaService.methods.say, async (req) => ({
    sentence: `you said: ${req.sentence}`,
  }));
}
```

```diff
// server.ts
import * as http2 from "http2";
+ import routes from "dubbo";
+ import { dubboNodeAdapter } from "@apachedubbo/dubbo-node";

http2.createServer(
+ dubboNodeAdapter({ routes }) // responds with 404 for other requests
).listen(8080);
```


With that server running, you can make requests with any gRPC, gRPC-Web, or Dubbo client.

`buf curl` with the gRPC protocol:

```bash
buf curl --schema buf.build/bufbuild/eliza \
  --protocol grpc --http2-prior-knowledge \
  -d '{"sentence": "I feel happy."}' \
  http://localhost:8080/buf.connect.demo.eliza.v1.ElizaService/Say
```

`curl` with the Dubbo protocol:

```bash
curl \
    --header "Content-Type: application/json" \
    --data '{"sentence": "I feel happy."}' \
     --http2-prior-knowledge \
    http://localhost:8080/buf.connect.demo.eliza.v1.ElizaService/Say
```

Node.js with the gRPC protocol:

```ts
import { createPromiseClient } from "@apachedubbo/dubbo";
import { createGrpcTransport } from "@apachedubbo/dubbo-node";
import { ElizaService } from "./gen/eliza_dubbo.js";

const transport = createGrpcTransport({
  baseUrl: "http://localhost:8080",
  httpVersion: "2",
});

const client = createPromiseClient(ElizaService, transport);
const { sentence } = await client.say({ sentence: "I feel happy." });
console.log(sentence) // you said: I feel happy.
```

A client for the web browser actually looks identical to this example - it would
simply use `createDubboTransport` from [@apachedubbo/dubbo-web](https://www.npmjs.com/package/@apachedubbo/dubbo-web) 
instead.


## Getting started

To get started with Dubbo, head over to the [docs](https://cn.dubbo.apache.org/zh-cn/overview/quickstart/) 
for a tutorial, or take a look at [our example](https://github.com/apache/dubbo-js/tree/dubbo3/example/). 
