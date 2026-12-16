# Tests

This package provides test coverage for @apachedubbo/dubbo-node with the test
framework [Jasmine](https://jasmine.github.io/).

Run the suite with `make testnode` from the project root. The Node TLS fixtures
generate a fresh localhost certificate using OpenSSL, and the Node README
examples run against loopback servers.

The tests run against:
- dubbo-go (h1/h2) via Docker
- grpc-go (h2) via Docker
- @apachedubbo/dubbo-node (h1)

## Dubbo Java interoperability

From the repository root, use Node.js 18 or later, JDK 17 or later, Maven,
`protoc`, OpenSSL, and `curl`.

```sh
npm run build
npm run build --workspace=@apachedubbo/protoc-gen-apache-dubbo-es
npm run test:interop --workspace=@apachedubbo/dubbo-node-test
DUBBO_JAVA_VERSION=3.3.0 npm run test:interop --workspace=@apachedubbo/dubbo-node-test
```

The suite defaults to Dubbo Java 3.3.7. Set `DUBBO_JAVA_VERSION=3.3.0` to run
the same fixture against the initial 3.3 release. The suite starts the Java
provider and consumer in separate JVMs and verifies Java-produced registration
and metadata with a local ZooKeeper instance.

Use `test:java` to run the wire protocol cases alone and `test:discovery` to
run the registry cases alone. The same `DUBBO_JAVA_VERSION` and registry
settings apply to `test:interop`. Each run has its own Maven and Protobuf
build output, so the two Java versions can run in parallel. For concurrent
Nacos runs, use separate test namespaces.

### Reproduce the Triple wire tests

Both direct and discovery suites accept `DUBBO_JAVA_RUNTIME_VERSION`. It
selects the Maven `org.apache.dubbo:dubbo` runtime independently of the
compiler and stub generator selected by `DUBBO_JAVA_VERSION`. The fixture
prints the version reported by Java, the actual Triple jar and its SHA-256,
the loaded Hessian Lite version, and the JS package version. Set
`DUBBO_JAVA_RUNTIME_SHA256` to reject a different artifact before running
the suite. Prefer an isolated local Maven version for a modified Java runtime.

Run the following commands from the dubbo-js root after building the packages.
Use the same candidate version in both commands. The first one builds the Java
aggregate jar from a local checkout at `../dubbo`.

```sh
candidate=3.3.8-content-type-SNAPSHOT
(cd ../dubbo && mvn -B -ntp -Pdubbo-all -Drevision="$candidate" \
  -pl dubbo-distribution/dubbo-all -am -DskipTests -Dmaven.javadoc.skip=true install)
jar="$HOME/.m2/repository/org/apache/dubbo/dubbo/$candidate/dubbo-$candidate.jar"
export DUBBO_JAVA_RUNTIME_VERSION="$candidate"
export DUBBO_JAVA_RUNTIME_SHA256="$(shasum -a 256 "$jar" | cut -d ' ' -f 1)"
node --test --test-name-pattern='Content-Type|all four Protobuf' packages/dubbo-node-test/java/interop.mjs
DUBBO_TEST_TRIPLE_MEDIA=1 DUBBO_TEST_GRPC_JSON=1 DUBBO_TEST_TRIPLE_HTTP=1 DUBBO_TEST_JAVA_PEERS=1 \
  node --test packages/dubbo-node-test/java/interop.mjs
DUBBO_TEST_TRIPLE_MEDIA=1 node --test \
  --test-name-pattern='^Triple media|^zookeeper (mixed releases|Java consumer (honors|checks)|(local|remote) metadata (Java to JS|JS to Java) discovery)|^JS verifies discovery' \
  packages/dubbo-node-test/java/discovery.mjs
# With DUBBO_NACOS_HOME, Docker and the Nacos cluster prerequisites below
DUBBO_TEST_TRIPLE_MEDIA=1 node packages/dubbo-node-test/java/run-nacos-cluster.mjs \
  --test-name-pattern='^Triple media mergeable .*ZooKeeper and Nacos|^nacos(-zookeeper-metadata)? (mixed releases|(local|remote) metadata (Java to JS|JS to Java) discovery)'
# For a runtime that includes the TripleCodec SPI
# Set CHROME_BIN to the Chrome executable if it is not on the default path.
DUBBO_TEST_TRIPLE_CODECS=1 DUBBO_TEST_TRIPLE_BROWSER=1 \
  node --test --test-name-pattern='Triple browser' packages/dubbo-node-test/java/interop.mjs
DUBBO_TEST_TRIPLE_CODECS=1 DUBBO_TEST_TRIPLE_PROFILE=media \
  node --expose-gc --test --test-name-pattern='Triple profile' packages/dubbo-node-test/java/interop.mjs
DUBBO_TEST_TRIPLE_CODECS=1 DUBBO_TEST_TRIPLE_MEDIA=1 DUBBO_TEST_TRIPLE_HTTP=1 DUBBO_TEST_GRPC_JSON=1 \
  node --test --test-name-pattern='Content-Type P2' packages/dubbo-node-test/java/interop.mjs
DUBBO_TEST_TRIPLE_CODECS=1 DUBBO_TEST_TRIPLE_MEDIA=1 \
  node packages/dubbo-node-test/java/run-nacos-cluster.mjs \
  --test-name-pattern='^Triple media|^(zookeeper|nacos|nacos-zookeeper-metadata) (mixed releases|Java consumer|(local|remote) metadata (Java to JS|JS to Java) discovery)|^JS verifies discovery'
unset DUBBO_JAVA_RUNTIME_VERSION DUBBO_JAVA_RUNTIME_SHA256
```

Leave the test switches unset when using an unmodified release as
the primary runtime. The default run checks historical header mismatches
and includes an independent JDK HTTP client.

- `DUBBO_TEST_GRPC_JSON=1` checks framed ProtoJSON in both directions for
  all four RPC shapes. The mixed test sends 1,024 calls on one HTTP/2
  connection and counts actual provider invocations.
- `DUBBO_TEST_TRIPLE_BROWSER=1` with `DUBBO_TEST_TRIPLE_CODECS=1` runs
  [headless Chrome](java/browser-cors.mjs) from two local page origins.
  It exercises the Web SDK against native Java CORS and Node middleware,
  including JSON, binary Protobuf, a custom codec and both Node gRPC-Web
  formats. The test verifies denied preflights with business call counts.
  It uses a fresh Chrome profile, the default browser security policy and
  a temporary bundle of the generated service. On Linux the default binary
  is `google-chrome`. On macOS it is the system Google Chrome application.
- `DUBBO_TEST_TRIPLE_PROFILE=media` with `DUBBO_TEST_TRIPLE_CODECS=1`
  compares five IDL and four Java interface encodings on a shared HTTP/2
  connection. Each case warms up with 8192 validated calls and measures six
  rounds of 8192 calls at concurrency 32. The order reverses within pairs
  and rotates between pairs. Compare medians **within each service** since
  the two methods use different messages. Run the profile separately from
  other tests. Timing is diagnostic and has no machine-specific threshold.
- `DUBBO_TEST_TRIPLE_PROFILE=1` adds a local unary profile. Run
  `node --expose-gc --test --test-name-pattern='^Triple profile' packages/dubbo-node-test/java/interop.mjs`
  with that variable set. After warmup the test checks 8192 replies at
  concurrency 32, then reports throughput, latency, event loop lag, CPU time
  per request and the heap delta after GC. To compare versions, also set
  `DUBBO_TEST_TRIPLE_BASELINE` to an absolute path containing separately
  installed `node_modules/@apachedubbo/dubbo` and `dubbo-node` packages.
  Each client warms up with 8192 requests on its own connection to the same
  provider JVM. Six pairs of measurements alternate which client goes first.
  Retained heap deltas do not measure allocation rates.
- `DUBBO_TEST_TRIPLE_CODECS=1` compiles the [Java codec](java/src/codec/Base64Codec.java)
  and writes its SPI entry only for the selected candidate runtime. Keep the
  release generator version separate. The tests compare fixed Hessian2 Wrapper
  bytes, exchange custom Protobuf messages over HTTP/1.1 and HTTP/2, and
  exercise discovery with legacy peers. Enable `triple_codecs` in a manual
  workflow run for these tests plus browser CORS, media, HTTP and gRPC JSON. To check
  rollback, run the same candidate with `DUBBO_TEST_TRIPLE_MEDIA=1` and leave
  the codecs switch unset. The `Content-Type P1-only` test expects HTTP 415
  for both new types and compares the existing Wrapper reply byte for byte.
- `DUBBO_TEST_TRIPLE_MEDIA=1` enables Java interface gRPC JSON and explicit
  Wrapper tests, metadata assertions and real mixed-release discovery. The
  ZooKeeper and Nacos fixtures run release and candidate Java processes
  alongside Node, withdraw and restore capabilities and check business
  invocation counts. The workflow dispatch input is `triple_media`.
  The `Triple media` discovery cases cover active streams during reexport,
  failback, signing and merging groups across registries. Java consumers also
  merge replies from two Node groups using a fixture-specific Merger SPI.
  Enable `DUBBO_TEST_TRIPLE_HTTP` and `DUBBO_TEST_GRPC_JSON` as well to run
  the `response loss` test. It forwards the original HTTP/2 requests, drains
  successful replies and disconnects before delivering a byte to either
  caller. Node uses `idempotent: false` and Java uses `retries=0`.
- `DUBBO_TEST_TRIPLE_HTTP=1` enables native Java Reference and Service
  options. It exercises bare JSON and Protobuf on HTTP/1.1 and HTTP/2,
  connection reuse, status and media mismatches, and recovery. When both
  switches are set, the mixed test uses all four media types. The separate
  `formats.proto` sample checks bytes, enum, oneof, int64 and Timestamp.
- `DUBBO_TEST_JAVA_PEERS=1` builds a second fixture with the release
  identified by `DUBBO_JAVA_VERSION`. It checks default IDL and Hessian2
  Wrapper calls between release and candidate Java processes in both
  directions. Set `DUBBO_JAVA_BASELINE_SHA256` to pin the release jar too.
  With the HTTP switch enabled it also runs native Java HTTP round trips.

The SHA-256 of `java/content-type-vectors.json` must also match the resource
in `dubbo-rpc/dubbo-rpc-triple/src/test/resources` in the Java repository.
Run `TripleWireCompatibilityTest`, `TripleContentTypeTest` and
`TripleClientStreamTest` there when changing the wire format.

To check a previous installation, point `DUBBO_TEST_PACKAGE_CONSUMER` at a
separate npm consumer containing the old core, Node, Web, observable and ES
generator packages, `@bufbuild/protoc-gen-es` and `@grpc/grpc-js`. On Node 22,
the loader checks that all SDK imports resolve from that installation.
Use the runtime variables above to pair it with a candidate JVM.

```sh
DUBBO_TEST_PACKAGE_CONSUMER=/path/to/consumer node \
  --import ./packages/dubbo-node-test/java/register-installed.mjs --test \
  --test-name-pattern='all four Protobuf|Node invokes a Java interface|Java HTTP client sends|Node Java interface client emits|Java mappings|HTTPS clients share' \
  packages/dubbo-node-test/java/interop.mjs
```

### Registry and configuration cases

The ZooKeeper configuration cases publish two groups and versions of the same
interface, verify scoped Triple and HTTP/1.1 JSON requests, and exercise a
configuration change with an existing reference and a new one. They also check
that registry metadata, router rules, and consumer metrics use the resolved
service identity. The direct URL case uses a ZooKeeper configuration document,
a Java Triple server, and a JS TLS server to verify Protobuf, Hessian2 and
HTTP JSON calls and address selection after a configuration change.
The retry case drops the client connection after the Java provider has executed
the request. It checks method `retry=false`, per-call overrides, reuse of a
single eligible address and protection against replay after a non-idempotent
call has reached the provider. It also checks provider-advertised retry limits
and cancellation of retry backoff by the deadline, caller, reference release
or application shutdown. The address policy case uses a Java and a JS provider
to verify `providedBy`, exclusions, connection readiness and a custom load
balancer. The provider-property case makes a real Java consumer call a JS
service exported with Java-style deprecation and retry metadata.

The startup cases use a Java fixture to update ZooKeeper properties, check
named templates and property removal, and start two mutually dependent Node
applications. They also verify rollback, manual registration, direct access,
and retry counts observed by HTTP/2 servers that disconnect after dispatch.
Run them from the workspace root after building the SDK and the generator.

```sh
DUBBO_JAVA_VERSION=3.3.7 node --test \
  --test-name-pattern='Java startup|manual registration|Java failover defaults|named provider and consumer|reference startup|closing during the startup|closing an application cancels|checked Triple and HTTPS' \
  packages/dubbo-node-test/java/discovery.mjs
```

The [wire fixture](java/src/main/proto/wire.proto) uses distinct IDL and
Java packages. The path tests start both Java providers and consumers, check
native stubs, Java POJO Wrapper and JSON routes, local and remote metadata,
TLS, and reject invalid or conflicting routes before export. To run just
these cases from the workspace root:

```sh
for version in 3.3.7 3.3.0; do
  DUBBO_JAVA_VERSION="$version" node --test --test-name-pattern='service paths' \
    packages/dubbo-node-test/java/discovery.mjs || exit 1
done
```

The [configurator fixture](java/src/main/java/org/apache/dubbo/js/interop/ConfiguratorVectors.java)
uses the Java release's ConfigParser, Configurator ordering and service
affinity router. The discovery tests use a separate JVM to publish, replace
and delete rules in ZooKeeper while Node clients have live subscriptions
and streams. A separate ZooKeeper process hosts the configuration center for
the outage case. It stops for longer than the session timeout while two
services continue using their last valid rules. After restart the test swaps
the disabled service, removes the rules and checks watch counts. Java 3.3.0
lacks the service affinity router, so the Java affinity vector is skipped.

```sh
DUBBO_JAVA_VERSION=3.3.7 node --test \
  --test-name-pattern='configurator vectors|configurators update|configurators retain|Java affinity vectors|service affinity respects' \
  packages/dubbo-node-test/java/discovery.mjs
```

The provider tests use the Java parser against a provider URL, then check
the same policy through real ZooKeeper discovery, HTTP JSON deadlines and a
live Triple stream. They cover local and remote metadata, invalid documents,
withdrawal, unexport, restoration and removal. The same selection checks
listener registration, the Java defaults preset and scoped observers.

```sh
for version in 3.3.7 3.3.0; do
  DUBBO_JAVA_VERSION="$version" node --test \
    --test-name-pattern='provider configurators|protocol registration and external|scoped RPC observers|RPC observers pair|named provider and consumer|Java startup|manual registration|Java failover defaults|configurator vectors|configurators update|configurators retain|ZooKeeper service lifecycle|^service lifecycle|service paths resolve named|endpoint-scoped actives|method-scoped executes|provider timeout covers endpoint' \
    packages/dubbo-node-test/java/discovery.mjs || exit 1
done
```

The [registry fixture](java/src/main/java/org/apache/dubbo/js/interop/RegistryVectors.java)
invokes the release's ZoneAwareClusterInvoker. Two ZooKeeper roots exercise
overlapping addresses, forced zones and recovery. A controlled HTTP server
tests transient Nacos empty lists, explicit removals and failed confirmations.

```sh
for version in 3.3.7 3.3.0; do
  DUBBO_JAVA_VERSION="$version" node --test \
    --test-name-pattern='Java registry vectors|zone-aware references|Nacos empty protection|aborting a directory waiter|reference refresh switches|directory changes honor' \
    packages/dubbo-node-test/java/discovery.mjs || exit 1
done
```

The metadata cases use embedded ZooKeeper and temporary encrypted files.
They inject failures after individual writes, remove records, and start a
[new Node process](java/isolated-consumer.mjs) to call the provider without a
second metadata fetch. A separate case holds back live confirmation to check
that cached mappings alone cannot authorize traffic.

```sh
DUBBO_JAVA_VERSION=3.3.7 node --test \
  --test-name-pattern='metadata reporting|metadata report retry|encrypted discovery cache|manual registration' \
  packages/dubbo-node-test/java/discovery.mjs
```

The [Java interoperability workflow](../../.github/workflows/java-interop.yml)
runs both releases with embedded ZooKeeper and an authenticated Nacos 3.2.4
cluster backed by PostgreSQL. Supply `java_runtime_version` on a manual
workflow run to include strict TLS discovery on the 3.3.7 fixture.

To run the same suite locally on macOS or Linux, use Docker and the extracted
[Nacos 3.2.4 distribution](https://github.com/alibaba/nacos/releases/tag/3.2.4).
Set `DUBBO_NACOS_POSTGRES_IMAGE` to use a local PostgreSQL image instead of the default `postgres:16-alpine`.
The runner starts three local Nacos members and a PostgreSQL container, creates
scoped test accounts, and confirms Naming replication with a temporary
instance before starting the suite. It stops those resources when the suite
exits.
The credential refresh case uses a loopback relay to hold a refresh after an
authorization failure. It cancels 20 Naming and Config watches, checks that
the poll slots and login socket are released, then discovers and calls a real
Java provider through Nacos using the refreshed credentials.
The same runner supports the
[Nacos 3.2.0 distribution](https://github.com/alibaba/nacos/releases/tag/3.2.0)
for compatibility tests. Use 3.2.4 for the full cluster suite.

```sh
DUBBO_NACOS_HOME=/path/to/nacos DUBBO_JAVA_VERSION=3.3.7 \
  npm run test:interop:nacos --workspace=@apachedubbo/dubbo-node-test
```

The members use HTTP ports 19010, 19020, and 19030 by default. Use
`DUBBO_NACOS_FIXTURE_PORT` to select a different starting port for a parallel
run. Pass Node test options after `--` to run only matching discovery cases.

For focused reruns after rebuilding the workspace, select the RPC and lifecycle cases from the repository root.

```sh
node --test --test-name-pattern='service lifecycle|managed Triple|private Triple sessions|RPC observers|RPC telemetry|unary policies validate' packages/dubbo-node-test/java/discovery.mjs
node --test --test-name-pattern='Hessian2|Java.interface' packages/dubbo-node-test/java/interop.mjs
```

The service lifecycle cases check registry withdrawal, direct access, in-flight
streams, rollback after a lost acknowledgement and Java discovery after
restoration. Set the Nacos fixture address to include its variant. The RPC
cases check retry counts, cancellation before dispatch and during a live
stream, failing exporters, per-tenant cache isolation and fallback failures.
The telemetry case uses an in-memory exporter in a fresh process so other
tests cannot replace its global providers. It needs no external collector.
The Wrapper cases cover decode budgets on both Java versions. Byte vectors
target the pinned 3.3.7 serializer.

### Diagnose HTTP/2 stream reuse

Run the [single-stream regression](http2-early-response.mjs) after building
the SDK. Use Node.js 26 to exercise the immediate reuse guard. Each round
opens a new session with a one-stream limit and sends two POST requests. The
test compares a server that waits for request EOF with one that replies early.
The native early-response run reports reset codes for comparison. The SDK
must reuse the same session with zero resets, even with no pending queue.

```sh
node --test packages/dubbo-node-test/http2-early-response.mjs
DUBBO_HTTP2_REUSE_ROUNDS=3000 node --test packages/dubbo-node-test/http2-early-response.mjs
```

The discovery suite also covers delayed service export under the same
application instance, including two aliases of the same Nacos cluster and
revision recovery after owner handoff. It also checks per-call endpoint
selection, load balancing, and removal of canceled and expired calls from the
consumer admission queue. The `waitForReady` cases verify a TCP fault against a
live Java provider, delayed discovery, and a peer that raises its HTTP/2 stream
limit from zero. Canceled and expired calls produce zero business attempts.
The connection capacity cases cancel a reservation while a Java handshake is
pending, verify that the next call reuses that handshake, and confirm that a
normal GOAWAY wakes a queued call while the accepted stream continues.
The peer stream queue regression switches ZooKeeper routes with unary and
bidirectional calls already waiting in the transport. It verifies one
execution per request on Java, no reads from the request producer while queued,
reference release before dispatch, and continued delivery on the accepted stream.
The ZooKeeper routing regression switches a queued call to a live Java
provider without changing instance membership. It also withholds HTTP/2
SETTINGS from a pending dial and verifies that a rule change or confirmed
provider withdrawal reroutes the call within a one-connection pool.
Adaptive balancing cases verify feedback from live Java Protobuf and Hessian2
providers, a Java consumer reading a JS provider's feedback, selection as peer
load changes, and fallback when a peer reports invalid data.
The shared `leastactive` case keeps a call waiting for HTTP/2 SETTINGS and then
holds it at the provider. Another reference chooses a live Java peer in both
phases and can use the busy address again after the held call completes. It
also checks shared `shortestresponse` samples and changes their window through
a live ZooKeeper configuration update.

```sh
DUBBO_NACOS_HOME=/path/to/nacos DUBBO_JAVA_VERSION=3.3.7 \
  npm run test:interop:nacos --workspace=@apachedubbo/dubbo-node-test -- \
  --test-name-pattern='delayed service export|Nacos shares registration|managed call policies|consumer actives'
```

The cases cover bidirectional Triple calls with gzip, Java-interface calls
with Hessian2 and HTTP JSON, Protobuf streaming, and registry-based Java-to-JS
and JS-to-Java discovery. The wire suite also checks the status returned when
response compression fails or exceeds the RPC deadline, plus HTTP/2 session
reuse after the failed call. It also verifies that a paused HTTP/2 reader
cannot keep a response write or its final flush open past the RPC deadline.
Java-interface tests expire the deadline during request encoding and response
conversion for standalone and managed clients. A wire-level case checks the
remaining Hessian2 request timeout after encoding.
Nacos cases require a configured test server as described below.

Server RPC outcome metrics are recorded when the adapter finishes delivering
the response. The `dubbo_provider_request_duration` histogram measures the
whole call in milliseconds. The outcome counters and histogram use
`rpc.status_code` values such as `OK`, `DEADLINE_EXCEEDED`, and `CANCELED`.
The `protocol` label names the negotiated protocol, such as `grpc`,
`grpc-web`, or `connect` for Triple JSON and Connect-style streams.

The Java wire suite also exercises client metrics from the native Triple
transport, the Java-interface client, and the Web Fetch transport. With
`createRpcMetrics()` attached, `dubbo_consumer_request_duration` and
the consumer outcome counters use the same status labels as the server.
The managed reference cases also run three applications in one process to
verify reader isolation, reuse of a shared reader, and metric collection after
one of the applications closes.
The discovery suite checks that a managed reference records one outcome per
logical call across transparent retries. It also verifies that cancellation,
deadlines, and a TCP reset on a live Java stream release the connection slot
before the caller reads again. After a reset, a new call verifies recovery
through the same discovered Java endpoint.

The TLS test trusts only its generated self-signed certificate. The Dubbo Java
3.3.7 TLS child uses that trust anchor with a fixture-only Netty setting because
the release initializes its SSL engine without a peer host.
The reference TLS case uses one live Java endpoint for Protobuf, Hessian2 and
HTTP JSON. It checks pool sharing, isolation between valid and invalid trust
settings, and inheritance after the application rotates its default CA. A
mutual TLS listener checks that a reference without client credentials cannot
reuse a connection authenticated by a reference with client credentials.
The native TLS wire case uses one application port for released Java Triple,
ALPN HTTP/2, and HTTPS JSON. A separate case verifies fragmented HTTP/2
prefaces, client certificate enforcement, preface timeout, and graceful
shutdown of an admitted stream on a connection without ALPN.
The native rotation test checks PEM and PKCS#12 replacement, invalid
credentials, a resumed TLS session ticket, and a stream kept open across
rotation. The strict Java tests rotate the default provider identity at the
discovered address to verify hostname rejection on a fresh connection.
Client rotation cases cover TLS trust removal and recovery with real Java
Triple and HTTP/1.1 JSON providers, local TLS metadata fetched after rotation,
connection limits, draining HTTP/2 streams and HTTP/1.1 requests, and a pending
connection that restarts within its original RPC budget.

The strict Java TLS discovery cases use a runtime containing the
[peer hostname fix](https://github.com/apache/dubbo/pull/16590). They verify
the DNS name published for the native JS TLS listener with local and remote
metadata. A different SAN from the same CA is rejected before any business RPC
reaches the provider.

```sh
DUBBO_JAVA_RUNTIME_VERSION=3.3.8-20261128.122246-9 \
  node --test --test-name-pattern='Java verifies the JS ingress hostname' \
  packages/dubbo-node-test/java/discovery.mjs
```

`DUBBO_JAVA_RUNTIME_VERSION` selects the Maven `org.apache.dubbo:dubbo` runtime
used by the direct and discovery suites. This command pins an Apache snapshot. The
compiler and serializer fixtures use `DUBBO_JAVA_VERSION`, which defaults
to 3.3.7. The strict cases explicitly enable Netty's HTTPS endpoint
verification and resolve the published test DNS name inside the Java JVM.
The command runs against embedded ZooKeeper by default. With the Nacos v3
address and credentials configured below, it also runs against Nacos for
both Naming and metadata, and against Nacos Naming with ZooKeeper metadata.
With those same registry settings, run the reverse direction against a
released Java provider. The JS consumer discovers the HTTPS endpoint and
exercises both Triple Protobuf and HTTP/1.1 JSON.

```sh
node --test --test-name-pattern='JS uses TLS for a Java provider' \
  packages/dubbo-node-test/java/discovery.mjs
```

To run the Hessian2 compatibility cases against Dubbo Java 3.3.7:

```sh
node --test --test-name-pattern=Hessian2 packages/dubbo-node-test/java/interop.mjs
```

The cases check Java runtime types inside DTOs and generic collections, round
trips of native Map and Set values, shared and cyclic references, and Java
exceptions received over Triple Wrapper.

The `Hessian2 Java types` matrix drives the Java provider with the same cases
on Dubbo 3.3.0 and 3.3.7. It checks enum names, exact decimals and big integers,
nanosecond instants, multidimensional arrays, and concrete DTOs behind Java
interface fields. Run just this matrix with either version.

```sh
DUBBO_JAVA_VERSION=3.3.0 node --test --test-name-pattern='Hessian2 Java types' packages/dubbo-node-test/java/interop.mjs
DUBBO_JAVA_VERSION=3.3.7 node --test --test-name-pattern='Hessian2 Java types' packages/dubbo-node-test/java/interop.mjs
```

The `Hessian2 byte vectors` test also exchanges raw values with a separate
Dubbo Java 3.3.7 JVM. It pins exact bytes for compact integers, signed doubles,
Unicode and binary chunks, collection encodings, and the value, class and type
reference tables. For indefinite lists, Java emits bytes with Hessian Lite's
variable-length writer, and the JS test sends fixed input vectors to Java.
Dubbo's object reader accepts the indefinite `int[]` vector. Hessian Lite
4.0.5's collection reader rejects scalar elements in indefinite `List` and
`Set` vectors. Those vectors also exercise the Java token reader and the JS
value decoder.

The Caucho serialization draft and Dubbo vectors are recorded separately for
compact doubles (`5f`), 32-bit payloads for longs (`4c` and `59`), and binary
continuations (`62` and `41`). Java's default writer emits the compact positive
zero tag for negative zero. The JS writer emits a full IEEE double for negative
zero, which both readers decode with its sign intact. Chunked binary also pins
the different JS and Java writer chunk sizes.

## Application-level service discovery

```sh
npm run test:discovery --workspace=@apachedubbo/dubbo-node-test
```

The suite starts an embedded ZooKeeper 3.9.3 server for the default run. Set
`DUBBO_ZOOKEEPER_ADDRESS=zookeeper://127.0.0.1:22181` to use an external
ZooKeeper. To add Nacos 2.5.1 to the matrix, start a local standalone server
and make both its HTTP port and the Java client's gRPC port available.

```sh
docker run --rm -d --name dubbo-js-test-nacos \
  -e MODE=standalone -e NACOS_AUTH_ENABLE=false \
  -p 127.0.0.1:18848:8848 -p 127.0.0.1:19848:9848 nacos/nacos-server:v2.5.1
curl --fail http://127.0.0.1:18848/nacos/v1/console/health/readiness
DUBBO_NACOS_ADDRESS=nacos://127.0.0.1:18848 \
  npm run test:discovery --workspace=@apachedubbo/dubbo-node-test
```

Append `?nacosApiVersion=v2` to that address to run the same suite using the
Nacos 2.5 HTTP v2 API. To exercise credential refresh on 2.5.1, start the
fixture with authentication enabled, initialize its local admin password and
provide credentials through `DUBBO_NACOS_RUNTIME_*` and `DUBBO_NACOS_JAVA_*`.
For a standalone Nacos 3.2 instance with auth enabled,
set `DUBBO_NACOS_ADDRESS` to
`nacos://127.0.0.1:18849?nacosApiVersion=v3&namespace=dubbo-test`. Expose
the Java SDK port at 19849 and provision these identities in the test namespace.

| Environment variable prefix | Permissions |
| --- | --- |
| `DUBBO_NACOS_RUNTIME_` | Naming read/write in `DEFAULT_GROUP`, `LEFT` and `RIGHT`, plus Config read. |
| `DUBBO_NACOS_WRITER_` | Config write. |
| `DUBBO_NACOS_JAVA_` | Naming and Config read/write. |
| `DUBBO_NACOS_ADMIN_` | Writes test configuration and withdraws test instances. |

Set both `USERNAME` and `PASSWORD` for each prefix. The v3 roles test expects
Config writes from the runtime identity to be denied.

For a Nacos 3.2.4 cluster with external PostgreSQL, use the same v3 settings
with the cluster's address and backup nodes. For any of the three HTTP API
versions, run the tests whose names begin with `nacos-zookeeper-metadata` to
exercise Nacos for Naming with a shared ZooKeeper metadata center. The tests
include concurrent publication by two Java providers and a JS provider and
use no Nacos Config writer on the JS side.

An HTTP v3 address with `backup=host:port,host:port` also enables the
live failover test. It waits for replicas to report both providers, blocks
the JS client's primary route, and checks continued RPCs, two renewals via a
backup, Java discovery, and withdrawal on the surviving replica views.

Each registry runs both Java-to-JS and JS-to-Java discovery with local and
remote metadata. The Java consumer uses application-level discovery without a
direct provider URL. The ZooKeeper fault test covers concurrent mapping
updates, multiple revisions of one application, withdrawn endpoints, TCP
quarantine and recovery, and application configuration changes. Additional
cases cover stale snapshots during a ZooKeeper outage, Nacos heartbeat
registration recovery, per-registry metadata, and replay rules for unary and
streaming calls. Rerun with `DUBBO_JAVA_VERSION=3.3.0` to verify the initial
release line.

The configuration center cases write Java-style service and method properties
through a JVM using ZooKeeper. They check JS provider metadata, the HTTP/1.1
default timeout, and Triple execution limits before a Java consumer calls the
service. They also check inline and dotted extension parameters, parameter-based
startup checks, and hot reload of method deadlines and routing for subsequent
calls to a live Java provider. The reference case also checks per-call
overrides.

The Reference startup cases verify `check`, `init`, `lazy`, and `provided-by`
against a live Java provider and a second discovered application. A peer that
stalls the HTTP/2 handshake verifies the separate startup timeout and socket
cleanup before service publication.

The consumer admission case keeps bidirectional streams open against a live JVM
while ZooKeeper changes `actives`. It checks occupancy across updates, calls to
other methods, immediate re-admission when capacity increases, and Java-side
execution counts for canceled, expired, and rejected calls.

The Nacos v3 source-outage regression runs a Java provider against the real
authenticated cluster. Two independent consumer routes verify duplicate address
merging, calls during the stale window, address withdrawal on expiry, and
recovery when one route returns. A direct call confirms the JVM stays available
while registry discovery is interrupted.

The mixed-registry case mirrors one live Java endpoint through ZooKeeper and
Nacos with distinct weights and metadata. It verifies declared and explicit
registry order through withdrawal and re-registration. The same case uses
ZooKeeper configuration to assign two JS service groups to different registries.

The ZooKeeper scan regression starts an embedded ZooKeeper server, registers 192
instances across six large applications, and holds SDK replies to check both
concurrency limits, config and small application reads, and cancellation.
The bulk removal regression starts with 1,024 instances, holds removal
acknowledgements, checks that new
reads still complete, resubscribes before releasing the acknowledgements, and
drains outstanding removals across a session reconnect.
The registration replay regression expires a session with 32 registrations,
checks the restore concurrency limit, and withdraws queued and in-flight
registrations. It also verifies that a withdrawal during a temporary disconnect
is applied when the same session reconnects.
The quorum regression starts a real three-member ZooKeeper ensemble and stops
the member serving the JS application's active session. It checks that the
same session resumes through a surviving member, new configuration is readable,
Java and JS continue to call each other, and a new Java consumer can discover
the JS provider. Both surviving members must observe the JS instance withdrawal.
Run these cases independently with the metadata repair and invalidation regressions.

```sh
node --test \
  --test-name-pattern='ZooKeeper (bounds large instance scans|drains bulk native watch removals|quorum member failure|bounds registration replay|drops an in-flight snapshot|discovers a repaired Java metadata revision)' \
  packages/dubbo-node-test/java/discovery.mjs
```

### Provider governance, authentication and RPC policies

From the repository root, build the SDK first. Run the following with
`DUBBO_JAVA_VERSION` set to `3.3.7` or `3.3.0`. The first command starts
the embedded ZooKeeper fixture and Java peers for Basic authentication and
configuration updates. Filter and cluster cases use local Node providers.

```sh
export DUBBO_JAVA_VERSION=3.3.7
node --test --test-name-pattern='RPC Basic authentication|RPC filters gate|RPC observers pair|forking and broadcast|call policy diagnostics' packages/dubbo-node-test/java/discovery.mjs

DUBBO_NACOS_HOME=/path/to/unpacked/nacos \
DUBBO_NACOS_POSTGRES_IMAGE=postgres:17-alpine \
node packages/dubbo-node-test/java/run-nacos-cluster.mjs \
  --test-name-pattern='Nacos 3.2 rapid revision|Nacos 3.2 provider governance|Nacos service lifecycle|Nacos re-registers'
```

Use the Nacos 3.2.4 distribution and Docker for the second command. It starts
three authenticated members. Eight publishers alternate between two real
revisions for 48 transitions. A loopback proxy separately rejects the provider's
configuration reads, then only metadata writes. The assertions cover last
valid state, pending revisions, superseding a failed update, deletion,
withdrawal, recovery, and Java discovery. A separate ZooKeeper subscriber
checks that its registry receives newer revisions during the Nacos write
failure. The two readers must agree on the recovered revision.

## Canary rollback under load

Run an open-loop Triple workload before publishing a JS canary, while Java and
JS are both serving, and after withdrawing the canary. The fixture keeps a real
Java provider available throughout. It checks payloads, the removal of the
retired address, and duplicate execution by comparing request IDs recorded by
both providers. Ordinary retries are disabled. A transport can send a request
one more time when the peer explicitly says it was unprocessed.

```sh
DUBBO_NACOS_HOME=/path/to/nacos DUBBO_INTEROP_LOAD_RPS=250 \
  npm run test:interop:nacos --workspace=@apachedubbo/dubbo-node-test -- \
  --test-name-pattern='measures canary withdrawal'
```

This command runs both Nacos and ZooKeeper. Use `DUBBO_JAVA_VERSION` to select
the Java release. Set `DUBBO_INTEROP_LOAD_WINDOW_MS` to change the 5-second
minimum for stable phases and `DUBBO_INTEROP_LOAD_MAX_IN_FLIGHT` to change the
default limit of 64 active requests. The scheduler supports rates from 1 to
1,000 requests per second. At low rates a phase can run longer to receive
replies from its expected providers.

Each case emits a JSON diagnostic with offered and started calls, scheduler
misses, peak concurrency, concurrency drops, RPC errors and their first
observed reason, the distribution of transport attempts, duplicate executions,
successful RPC p50, p95 and p99, and
registry requests observed by the Node processes. It also reports the time to
publish the canary address, remove it from the consumer directory, and close
the canary. Compare those measurements with the service's pre-production
baseline and SLO.

## HTTP/2 response and handshake retention

After building the workspace, run the loopback regression with explicit
garbage collection enabled by the script. The Java interoperability workflow
runs this check and the fragmented-envelope checks on Node.js 22.

```sh
npm run test:stream-retention --workspace=@apachedubbo/dubbo-node-test
```

The response test reads 150,000 chunks from one open response and samples the JavaScript
heap before closing the stream. The 16 MiB tolerance catches growth from
retained read operations while allowing for runtime allocation noise.
The handshake test keeps a TCP peer open without sending HTTP/2 SETTINGS and
checks that canceled calls release their signals while another call still waits.
The Java fixture then verifies that a surviving RPC uses the same handshake and
sends only its remaining deadline to a live Java provider.

## Fragmented envelopes

After building the workspace, run the same 4 MiB message through the async
iterable and WHATWG stream decoders in 1 KiB chunks.

```sh
npm run test:envelope-fragments --workspace=@apachedubbo/dubbo-node-test
```

Both cases verify the complete payload and report local elapsed time.

## Test the npm release artifacts

Use Node.js 22 or later and the Java interoperability prerequisites above.
Build the packages and both Dubbo Protobuf plugins before running the check.

```sh
npm run build
npm run build --workspace=@apachedubbo/protoc-gen-apache-dubbo-es
npm run build --workspace=@apachedubbo/protoc-gen-apache-dubbo-web
npm run test:package --workspace=@apachedubbo/dubbo-node-test
```

The check packs the nine public workspaces and installs their tarballs into a
temporary consumer directory. It loads both module formats, type-checks the two
formats and the generated Protobuf service code, then bundles the installed Web
entry points. The Java protocol suite uses the installed packages and
generators. Set `DUBBO_JAVA_VERSION` to choose the Java release.

### Group merging, custom authentication, failback and service re-export

From the repository root after building the workspace, run the focused matrix
with the Java fixture prerequisites above. Each run starts an embedded ZooKeeper.

```sh
for version in 3.3.0 3.3.7; do
  DUBBO_JAVA_VERSION="$version" node --test --test-reporter=spec \
    --test-name-pattern='named RPC authenticators|^mergeable|^failback bounds|^service reexport|^refreshExport|unary calls explicitly unprocessed' \
    packages/dubbo-node-test/java/discovery.mjs || exit 1
done
```

The Java fixture includes a test-only `Authenticator` SPI. It exercises signing in both directions, managed Java Hessian and HTTP JSON, a group merge across JS and Java, deferred Java invocation and rediscovery after changing the JS group. Separate cases check queue capacity, payload snapshots, cancellation, per-selection events, drain timeouts, lost registry acknowledgements and rejected property changes.
The Nacos cluster command above accepts `--test-name-pattern='Nacos 3.2 provider governance'` to verify a group change across Nacos and ZooKeeper.


## SDK contracts and integrations

From the workspace root, build the packages and both code generators. The SDK tests need Node 22, the locked TypeScript compiler and local loopback sockets. No registry is needed for the following commands.

```sh
npm run build
npm run build --workspace=@apachedubbo/protoc-gen-apache-dubbo-es
npm run build --workspace=@apachedubbo/protoc-gen-apache-dubbo-web
npm run test:sdk --workspace=@apachedubbo/dubbo-node-test
npm run test:frameworks --workspace=@apachedubbo/dubbo-node-test
npm run test:docs --workspace=@apachedubbo/dubbo-node-test
```

`test:sdk` runs the public application, service and reference lifecycles, middleware and close semantics. It also checks strict declarations, invalid inputs, JS with `checkJs` and TypeScript editor completions. Node consumer tests omit DOM declarations. Browser tests use bundler resolution. `test:frameworks` starts local Express, Fastify and Next Pages API handlers. `test:docs` type-checks the Node package README. To include both website locales, run `node packages/dubbo-node-test/documentation.mjs ../dubbo-website`.

`test:package` runs against installed tarballs, including framework requests, ESM and CommonJS, generated code, a browser bundle and real JVM calls. It additionally requires the Java interop prerequisites above. `java/runtime-fixture.mjs` is private to tests for fault injection and normalized runtime policies. Public interop scenarios use the package entry points.

To measure natural variation, add `DUBBO_TEST_PROFILE_CONTROL=1` to the existing `DUBBO_TEST_TRIPLE_PROFILE=1` command with an installed baseline. That run compares two clients built from the same baseline. Remove this flag to compare the candidate with the baseline.

For a separate compiler and an installed consumer, set `DUBBO_TEST_TYPESCRIPT` to the absolute path of the TypeScript package and pass the consumer root to `node packages/dubbo-node-test/type-contracts.mjs`. The suite includes a service with 500 methods and a nested DTO. It reports elapsed time and instantiation counts for each program.

Run `npm run test:profile --workspace=@apachedubbo/dubbo-node-test` separately from other tests to measure managed RPCs on loopback. It rotates the order of four clients over four rounds, covering a single endpoint, middleware, metrics and two endpoints with round-robin selection. Separate samples check 256 KiB messages, streams of 256 responses and reconnection after a lost request. Each retry must reach the test peer exactly twice. The output includes both the local server and the client in process CPU and memory figures. Compare matching workloads on the same host.
