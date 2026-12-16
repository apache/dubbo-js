# Upgrading to the 3.0 API

Use the same SDK version for the core, the transport and both generators. Regenerate the descriptors and type-check the application before migrating network settings. This guide covers 3.0.0-alpha and earlier development snapshots. The public TypeScript API changes independently of the Triple wire protocol.

## Pick a client

| Earlier spelling | 3.0 |
| --- | --- |
| `createPromiseClient` / `PromiseClient` | `createClient` / `Client` from `@apachedubbo/dubbo` |
| Callback client from the root package | `createCallbackClient` from `@apachedubbo/dubbo/callback` |
| Node `createDubboTransport` | `createHttpTransport` for HTTP. Keep `createTripleTransport` for framed binary HTTP/2 |
| Web `createDubboTransport` | `createTripleTransport` from `@apachedubbo/dubbo-web`. Fetch exposes unary and server streaming |
| `runUnary`, `runStreaming` and protocol implementation tools | Use the `/protocol` subpath when writing a transport |
| `new DubboApplication(...)` | `createDubbo({ name, ... })`. `DubboApplication` is a type |
| `publish(...).publish(...)` / `app.service(...)` | Save each `app.publish()` result or use `app.getService(identity)` |
| `releaseReference(client)` | `app.createReference(...).close()` for dynamic references. `app.reference(...)` returns a plain RPC client owned by the application |
| `javaUnary`, `referenceJava` and `createJavaInterfaceClient` | Define a contract with `java.method` and `defineJavaInterface` from `@apachedubbo/dubbo-node/java`. Pass it to `app.reference` or `createClient(contract, createJavaTransport(...))` |

For direct calls keep the [transport](../example/dubbo-node-example/direct.ts) alive across calls and close it when its owner shuts down. A Node transport cancels its own calls. A supplied session manager belongs to its creator. A browser uses Fetch and cancels a request through its signal.

## Move application settings

| Earlier option | Replacement |
| --- | --- |
| `application.name`, `application.metadataType`, `application.parameters` | `name`, `metadata.type`, `parameters` |
| `registry.main.address` | `registry: nacos(address)` or `registries: { main: zookeeper(address) }`. Import the matching `/nacos` or `/zookeeper` factory |
| `nacosApiVersion`, `nacosConfigWriter` | `nacos({ address, apiVersion: "v3", credentials, configWriter })` |
| `protocol.tri`, `httpJson`, `triple`, `accepts` | `listeners.tri`, `http1`, `limits`, `maxConnections`. Use `app.listen(options)` for one unnamed listener |
| `service` / `reference` defaults, named `provider` / `consumer` | `defaults.server` / `defaults.client`, `templates.server` / `templates.client`. Select with `template` |
| `export`, `register`, `manualRegister` or `delayMs: -1` | `enabled`, `registration: "auto" \| "manual" \| "private"`. `delayMs` is nonnegative |
| `protocol`, `registryIds`, `contentTypes` on a service | `listener`, `registries`, `accept` |
| `url`, `providedBy`, `registryIds`, `refreshSubscription` | `target: { url }` for direct URLs or `target: { providedBy, registries, refresh }` for discovery |
| `lazy`, `init`, `check`, `checkTimeoutMs` | `startup: { mode: "lazy" \| "subscribe" \| "warm" \| "check", timeoutMs }` |
| `actives` / `executes` | `concurrency.limit` with `scope` on the reference or service |
| `loadbalance: "roundrobin"`, `cluster: "failover"`, `retries` | `loadBalance: "roundRobin"` and `cluster: { strategy: "failover", retries: 1 }`. Use `policy.cluster` for one call |
| `filters`, `rpcObservers`, `onPolicy` / `onSelection` | `middleware` with `await next()` and `ctx.onFinish`, `observers`, `diagnostics.onPolicy` / `diagnostics.onSelection` |
| `observableOptions` | Inject `createRpcMetrics(...)` from `@apachedubbo/dubbo-observable` in `observers`. For direct transports use `metrics` |
| `encoding` / `serialization` | The contract selects IDL or a Java interface. Set `contentType` only for an explicit format. Use `transport.hessian` on a managed Java reference |

## Verify a migration

1. Bind a generated descriptor and use `satisfies ReferenceOptions<typeof Service>` or `satisfies ServiceOptions<typeof Service>`. Local policy keys use `say`, Java properties and metadata keep `Say`. Reusable application templates contain shared settings. Put method settings on the bound descriptor.
2. Verify the default binary request against the previous provider. For a Java interface the default is the legacy Wrapper with Hessian2. Select explicit media only when supported. Do not change registry data, Java property names or existing Proto service names to match JS spelling.
3. Test a deadline, cancellation and an auth failure. Use `diagnostics.onPolicy` and `onSelection` to confirm the effective budget and the number of dispatched attempts. Enable replay only for idempotent operations.
4. Exercise shutdown and a registry reconnect. The [Node example](../example/dubbo-node-example/) and [interoperability tests](../packages/dubbo-node-test/) cover these paths.
