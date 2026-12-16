# Apache Dubbo for JavaScript 3.0.0

## What changed

- Build typed clients with `createClient(Service, transport)` and manage service discovery, call policies and shutdown with `createDubbo({ name })`. The Node.js SDK provides separate entry points for Java interfaces, Nacos and ZooKeeper. ([#411](https://github.com/apache/dubbo-js/pull/411))
- Run Node.js providers and consumers against Dubbo Java services using Triple, Protobuf contracts or Java interface clients. Select a wire format per call and discover compatible providers in mixed-version deployments. ([#407](https://github.com/apache/dubbo-js/pull/407), [#410](https://github.com/apache/dubbo-js/pull/410))
- Discover services through Nacos or ZooKeeper and configure routing, load balancing, retries, timeouts and connection management in the Node.js SDK. ([#409](https://github.com/apache/dubbo-js/pull/409))
- Use the Web SDK with Triple or gRPC-Web. The browser examples cover cross-origin calls and proxy deployment. ([#408](https://github.com/apache/dubbo-js/pull/408), [#410](https://github.com/apache/dubbo-js/pull/410))
- Collect provider and consumer metrics through the new `@apachedubbo/dubbo-observable` package.

## Upgrade from 3.0.0-alpha

The TypeScript API has breaking changes. Replace `createPromiseClient` with `createClient` and import `createCallbackClient` from `@apachedubbo/dubbo/callback`. For browser calls, replace `createDubboTransport` with `createTripleTransport`. See the [3.0 migration guide](https://github.com/apache/dubbo-js/blob/dubbo3-3.0.0/docs/migration-3.md) for transport, middleware, registry and metrics changes.

Keep the `@apachedubbo` packages you use at the same version. For Node.js install `@apachedubbo/dubbo@3.0.0` and `@apachedubbo/dubbo-node@3.0.0`. For a browser client pair the core package with `@apachedubbo/dubbo-web@3.0.0`. Start with the default binary format when calling older Java providers.

The release also includes `dubbo-express`, `dubbo-fastify`, `dubbo-next`, `protoc-gen-apache-dubbo-es` and `protoc-gen-apache-dubbo-web` under the same scope. Rebuild generated clients with the matching generators.

[Node.js example](https://github.com/apache/dubbo-js/tree/dubbo3-3.0.0/example/dubbo-node-example) · [Browser example](https://github.com/apache/dubbo-js/tree/dubbo3-3.0.0/example/dubbo-web-example)

[Full changelog](https://github.com/apache/dubbo-js/compare/dubbo3-3.0.0-alpha...dubbo3-3.0.0)
