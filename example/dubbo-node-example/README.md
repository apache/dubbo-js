# Node.js Triple 示例

同一个 Protobuf 服务可以由 Node.js 客户端通过 HTTP/2 Triple 调用，也可以通过 HTTP/1.1 ProtoJSON 访问。本示例还包含 Nacos、ZooKeeper 应用级发现，以及调用 Dubbo Java 3.3.7 原生接口的客户端。

## 从源码运行

在仓库根目录执行以下命令。使用 Node.js 22 和 pnpm 8.15.9。示例使用当前工作区编译出来的 SDK。

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm --filter dubbo-node-example build
pnpm --filter dubbo-node-example server
```

在另一个终端运行：

```sh
pnpm --filter dubbo-node-example client
curl --fail --http1.1 \
  -H 'content-type: application/json' \
  -H 'tri-service-group: dubbo' \
  -H 'tri-service-version: 1.0.0' \
  --data '{"sentence":"Hello World"}' \
  http://127.0.0.1:8080/apache.dubbo.demo.example.v1.ExampleService/Say
```

两个客户端都收到 `You said: Hello World`。服务端默认在 `50051` 提供明文 HTTP/2，在 `8080` 提供 HTTP/1.1。用 Ctrl+C 关闭服务并撤销注册。

- [server.ts](server.ts) 用 `publish()` 发布服务，设置分组、版本、权重、扩展参数及方法级超时和并发上限。设置 `DUBBO_EXPORT_DELAY_MS` 可延迟导出。
- [client.ts](client.ts) 通过 `reference()` 创建客户端，用 `subscribe().ready()` 查看解析出的地址，并演示启动检查、轮询、幂等重试、就绪等待和单次调用超时。用 `DUBBO_URL` 指定直连地址，多个地址用分号分隔。
- [Proto](proto/example.proto) 和生成的 TypeScript 已随示例提供。修改 Proto 后安装 `protoc`，运行 `pnpm --filter @apachedubbo/protoc-gen-apache-dubbo-es build`，再运行 `pnpm --filter dubbo-node-example generate` 和 `pnpm --filter dubbo-node-example build`。

## 使用注册中心

发布者和消费者在各自终端设置相同的 `DUBBO_REGISTRY_URL` 后，使用原有的 `server` 和 `client` 命令。运行发现示例时清除 `DUBBO_URL`。

| 注册中心 | `DUBBO_REGISTRY_URL` |
| --- | --- |
| ZooKeeper | `zookeeper://127.0.0.1:2181` |
| Nacos 3.2 | `nacos://127.0.0.1:8848?nacosApiVersion=v3` |
| Nacos 2.x HTTP v2 | `nacos://127.0.0.1:8848?nacosApiVersion=v2` |

需要鉴权时，在两个终端设置 `DUBBO_REGISTRY_USERNAME` 和 `DUBBO_REGISTRY_PASSWORD`。使用 Nacos v3 作为元数据中心时，发布者还需通过 `DUBBO_NACOS_WRITER_USERNAME` 和 `DUBBO_NACOS_WRITER_PASSWORD` 指定用于写服务映射的 Config 身份。跨机器运行时，用 `DUBBO_HOST` 绑定监听地址，用 `DUBBO_ADVERTISED_HOST` 声明消费者可达的地址。

设置 `DUBBO_CONFIG_CENTER=1` 可从同一注册中心加载配置中心的 `dubbo.properties`。消费端默认通过接口映射找到发布应用。设置 `DUBBO_PROVIDER_APP=example-provider` 可按应用名订阅。要查看负载均衡的候选地址，可以启动第二个提供者，同时设置 `DUBBO_TRIPLE_PORT=50053 DUBBO_JSON_PORT=8082`，然后查看客户端打印的两个地址。

## 调用 Java 接口

安装 JDK 17 或以上版本及 Maven。在一个终端启动示例 Java 服务，在另一个终端使用 Node.js 调用。

```sh
mvn -f example/dubbo-node-example/java-provider/pom.xml compile exec:java
```

```sh
pnpm --filter dubbo-node-example client:java wrapper Ada
pnpm --filter dubbo-node-example client:java http-json Ada
```

两种调用均返回 `Hello, Ada`。Wrapper 模式还调用 `findProfile(long)`，用 Hessian2 value schema 将 Java DTO 中的 `long` 和 `List<String>` 解码为 `bigint` 和数组，输出 `9007199254740993 dubbo, hessian2`。

用 `DUBBO_JAVA_URL` 可指定直连端点。要通过注册中心发现 Java 服务，为 Java 进程设置 `DUBBO_JAVA_REGISTRY_URL`，为 Node.js 进程设置指向同一注册中心的 `DUBBO_REGISTRY_URL`。Java 侧使用实例注册和 Triple 元数据服务。使用 Nacos 时，Java 地址使用 Java SDK 的格式，Node.js 地址可带 `nacosApiVersion` 查询参数。

浏览器请参阅 [Web 示例](../dubbo-web-example/README.md)。Prometheus 指标请参阅 [可观测性示例](../dubbo-observable-example/README.md)。
