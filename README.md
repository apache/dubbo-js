# Apache Dubbo for ECMAScript
![License](https://img.shields.io/github/license/alibaba/dubbo.svg)
[![Build](https://github.com/apache/dubbo-js/blob/dubbo3/.github/workflows/node.js.yml/badge.svg)](https://github.com/apache/dubbo-js/blob/dubbo3/.github/workflows/node.js.yml)

Apache Dubbo is an easy-to-use Web and RPC framework that provides different
language implementations([Java](https://github.com/apache/dubbo), [Go](https://github.com/apache/dubbo-go), [Rust](https://github.com/apache/dubbo-rust), Node.js, Javascript) for communication, service discovery, traffic management,
observability, security, tools, and best practices for building enterprise-ready microservices.

Dubbo-js is the TypeScript implementation of [Dubbo triple protocol (a fully gRPC compatible and http friendly protocol)](https://dubbo.apache.org/zh-cn/overview/reference/protocols/triple-spec/), which can be used for Node.js and web application development. With dubbo-js, you can easily build applications working on browser and frontend that can communicate with backend services through http-based protocol.

![arc](./docs/imgs/arc.png)

## Get Started

Use `createClient(Service, transport)` with a generated contract and `createDubbo({ name })` for service discovery, call policies and managed lifecycles. See the [3.0.0 release notes](RELEASE_NOTES.md) and the [3.0 API migration guide](docs/migration-3.md) for the nine npm packages, Java interoperability and upgrade instructions.

The [Node.js example](./example/dubbo-node-example/) builds from this workspace. It publishes a Protobuf service and calls it over HTTP/2 Triple and HTTP/1.1 ProtoJSON. Use Node.js 22 and pnpm 8.15.9.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm --filter dubbo-node-example build
pnpm --filter dubbo-node-example server
```

In another terminal, run the typed client or send a ProtoJSON request.

```sh
pnpm --filter dubbo-node-example direct
pnpm --filter dubbo-node-example client
curl --fail --http1.1 \
  -H 'content-type: application/json' \
  -H 'tri-service-group: dubbo' \
  -H 'tri-service-version: 1.0.0' \
  --data '{"sentence":"Hello World"}' \
  http://127.0.0.1:8080/apache.dubbo.demo.example.v1.ExampleService/Say
```

- The [Node.js example](./example/dubbo-node-example/README.md#使用注册中心) also covers Nacos and ZooKeeper discovery and calling a Dubbo Java 3.3.7 interface.
- The [Web example](./example/dubbo-web-example/) calls the same service from a browser using Triple or gRPC-Web.
- The [observability example](./example/dubbo-observable-example/) exports provider and consumer metrics to Prometheus.
- The [Node.js SDK reference](./packages/dubbo-node/README.md) covers startup checks, routing, load balancing, connection management, and per-call options.

## How to contribute

Please check [CONTRIBUTING](./CONTRIBUTING.md) for how to contribute to this project.

## Connect us

Search Dingding group number and join us: 27690019068

## Credit

This project is based on [bufbuild/connect-es](https://github.com/bufbuild/connect-es), an open-source project released under Apache License v2. Dubbo JS adds Triple interoperability with Dubbo Java, Java interface clients, and service governance for Node.js.

We have a announcement in our LICENSE file and keep all license headers of files come from connect-es unchanged.
