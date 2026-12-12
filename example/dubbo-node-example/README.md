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

示例服务端用 `executesScope: "method"` 分别限制各方法，客户端用 `activesScope: "endpoint"` 按提供方地址和方法计数。默认使用轮询。设置 `DUBBO_HASH_BY_SENTENCE=true` 后，客户端会用请求中的 `sentence` 作为一致性哈希键。可以把 `DUBBO_URL` 设为两个以分号分隔的服务地址，重复发送相同内容。实际业务中建议使用稳定的租户或订单标识。流式调用直接传入 `hashKey`。

## 复用服务和引用配置

`server.ts` 在 `createDubbo()` 中定义了 `api` 模板，在 `publish()` 的第三个参数中选择 `provider: "api"`。给模板增加 `executes: 8` 后，示例里的 `methods.say.executes: 16` 仍会覆盖方法的默认上限。

在 `client.ts` 中，`check`、`checkTimeoutMs` 和 `activesScope` 位于 `reads` 模板。共享的 `reference` 配置对象指定 `consumer: "reads"`，让 `reference()` 和 `subscribe()` 使用同一套模板。模板名必须在本地声明。

若希望预热完成后再注册，在服务端的 `application` 中增加 `manualRegister: true`，设置 `DUBBO_EXPORT_DELAY_MS=-1`，在 `await app.start()` 后完成预热并调用 `await app.register()`。注册前仍可用直连地址测试该服务。通过 `app.status().services` 查看各服务的监听、导出和注册状态。

## 切换单个服务和观察调用

在 macOS 或 Linux 上运行构建后的示例。在另一个终端执行客户端命令，再用 `read` 输入服务启动日志中的进程号。

```sh
DUBBO_ACCESS_LOG=1 DUBBO_SERVICE_CONTROL=1 node dist/server.js
DUBBO_REFERENCE_CONNECTIONS=2 node dist/client.js
read -r provider_pid
kill -USR2 "$provider_pid"
```

第一次发送信号后等待 `Service phase unexported`，此时前面的 HTTP JSON 请求返回 404。再次发送信号后等待 `Service phase serving` 并重试，HTTP JSON 和 Triple 都可以调用。生产代码可直接用 `app.service(ExampleService, scope)` 返回的句柄，不依赖信号。`DUBBO_ACCESS_LOG=1` 打印执行结果和耗时，不打印业务请求。`DUBBO_REFERENCE_CONNECTIONS=2` 为示例引用独立分配每地址最多两个会话，默认使用共享池。

## 自定义服务路径

在示例目录中执行以下命令，第二条命令在另一个终端运行。

```sh
DUBBO_CONTEXT_PATH=edge DUBBO_SERVICE_PATH=orders pnpm server
DUBBO_URL=tri://127.0.0.1:50051/edge/orders pnpm client
```

HTTP JSON 的对应路径为 `/edge/orders/Say`。沿用前面的分组、版本和请求体。使用注册中心时，Node.js 客户端从元数据获取路径。若同时需要 Java 3.3 应用级发现，可在服务端显式设置 `DUBBO_JAVA_DISCOVERY_ALIAS=true`。此选项会额外开放并通告不带前缀的接口全名路径。确认网关和访问控制覆盖两个入口后再启用。

## 可选的服务令牌

通过注册中心发现服务时，在服务端设置 `DUBBO_SERVICE_TOKEN=true` 即可为本次导出生成令牌。客户端按每次选中的实例自动读取令牌。使用 HTTP 地址直连时，在两端设置同一个固定的 `DUBBO_SERVICE_TOKEN`，避免使用保留值 `true`、`default` 和 `false`。用 curl 验证时加上 `-H "token: $DUBBO_SERVICE_TOKEN"`。缺少令牌或令牌错误时，HTTP JSON 返回 403。

服务元数据包含令牌。请限制元数据读取权限，在生产环境使用 TLS，并避免打印令牌或完整订阅快照。

## Basic 鉴权、过滤器与多实例调用

在两个终端分别设置相同的 `DUBBO_RPC_USERNAME` 和 `DUBBO_RPC_PASSWORD`，再启动服务和客户端。两项必须同时提供。直连 HTTP JSON 时加上 `--user "$DUBBO_RPC_USERNAME"`，按 curl 提示输入密码。缺少或错误的 Basic 凭证会返回 401。若还配置了服务令牌，两项检查都要通过。明文示例只适合本机测试，请勿使用真实业务凭证。生产环境使用 TLS。

客户端的 `filters` 在一次逻辑调用开始时写入 `x-demo-client`。设置 `DUBBO_SHOW_POLICY=1` 后，先查看发现的服务参数，再对照 `Call policy` 中的生效值和来源。例如本例的单次调用设置了 1000 毫秒，`timeoutMs.source` 为 `call`。

在第二个终端用 `DUBBO_TRIPLE_PORT=50052 DUBBO_JSON_PORT=8081 pnpm server` 启动另一个实例。两个实例使用相同的鉴权设置。在客户端终端运行以下命令。

```sh
export DUBBO_URL='http://127.0.0.1:50051;http://127.0.0.1:50052'
DUBBO_CLUSTER=forking DUBBO_SHOW_POLICY=1 pnpm client
DUBBO_CLUSTER=broadcast DUBBO_SHOW_POLICY=1 pnpm client
```

`Say` 已声明幂等。`forking` 并发调用两个实例，采用首个成功结果。`broadcast` 依次调用各实例，全部成功才返回最后的结果。两者共用一次调用的截止时间，均不叠加普通重试。取消无法撤销对端已经执行的操作。

## 使用注册中心

发布者和消费者在各自终端设置相同的 `DUBBO_REGISTRY_URL` 后，使用原有的 `server` 和 `client` 命令。运行发现示例时清除 `DUBBO_URL`。

| 注册中心 | `DUBBO_REGISTRY_URL` |
| --- | --- |
| ZooKeeper | `zookeeper://127.0.0.1:2181` |
| Nacos 3.2 | `nacos://127.0.0.1:8848?nacosApiVersion=v3` |
| Nacos 2.x HTTP v2 | `nacos://127.0.0.1:8848?nacosApiVersion=v2` |

需要鉴权时，在两个终端设置 `DUBBO_REGISTRY_USERNAME` 和 `DUBBO_REGISTRY_PASSWORD`。使用 Nacos v3 作为元数据中心时，发布者还需通过 `DUBBO_NACOS_WRITER_USERNAME` 和 `DUBBO_NACOS_WRITER_PASSWORD` 指定用于写服务映射的 Config 身份。跨机器运行时，用 `DUBBO_HOST` 绑定监听地址，用 `DUBBO_ADVERTISED_HOST` 声明消费者可达的地址。

设置 `DUBBO_CONFIG_CENTER=1` 可从同一注册中心加载配置中心的 `dubbo.properties`。消费端默认通过接口映射找到发布应用。设置 `DUBBO_PROVIDER_APP=example-provider` 可按应用名订阅。要查看负载均衡的候选地址，可以启动第二个提供者，同时设置 `DUBBO_TRIPLE_PORT=50053 DUBBO_JSON_PORT=8082`，然后查看客户端打印的两个地址。

### 先选注册中心，再选实例

在同一台 ZooKeeper 上用两个根目录模拟两个独立目录。分别启动服务，第三个终端指定 west，应看到 `registrySelection` 的 `id` 为 `secondary`，原因为 `zone`。

```sh
DUBBO_REGISTRY_URL='zookeeper://127.0.0.1:2181?rootPath=/east' pnpm server
DUBBO_REGISTRY_URL='zookeeper://127.0.0.1:2181?rootPath=/west' DUBBO_TRIPLE_PORT=50053 DUBBO_JSON_PORT=8082 pnpm server
DUBBO_REGISTRY_URL='zookeeper://127.0.0.1:2181?rootPath=/east' \
  DUBBO_SECOND_REGISTRY_URL='zookeeper://127.0.0.1:2181?rootPath=/west' \
  DUBBO_REGISTRY_ZONE=west DUBBO_FORCE_ZONE=1 pnpm client
```

停止 west 后再运行客户端，强制选区会在启动检查时失败。取消 `DUBBO_FORCE_ZONE` 后可回退到 east。第二个中心使用独立的 `DUBBO_SECOND_REGISTRY_USERNAME` 和 `DUBBO_SECOND_REGISTRY_PASSWORD`。下面的亲和示例按实例参数筛选，运行前清除第二个中心的环境变量。

### 验证同区域优先

在示例目录的三个终端中设置相同的 `DUBBO_REGISTRY_URL`。分别启动两台提供者。

```sh
DUBBO_REGION=east pnpm server
DUBBO_REGION=west DUBBO_TRIPLE_PORT=50053 DUBBO_JSON_PORT=8082 pnpm server
```

在配置中心的 `dubbo` 分组发布 `apache.dubbo.demo.example.v1.ExampleService:1.0.0:dubbo.affinity-router`。

```yaml
configVersion: v3.1
scope: service
key: dubbo/apache.dubbo.demo.example.v1.ExampleService:1.0.0
enabled: true
runtime: true
affinityAware:
  key: region
  ratio: 50
```

在第三个终端执行以下命令。

```sh
DUBBO_CONFIG_CENTER=1 DUBBO_GOVERNANCE=1 DUBBO_REGION=east pnpm client
```

两台实例均已发现时，`affinity` 事件会显示 `candidates: 2`、`matched: 1` 和 `fallback: false`。把阈值改为 51 再运行，匹配比例低于阈值，两个候选都可使用。示例中的 `DUBBO_GOVERNANCE=1` 同时开启标签、条件、亲和及 Configurator 规则。测试结束后删除上面的配置。

## 在提供方动态更新权重和超时

两个终端设置相同的 `DUBBO_REGISTRY_URL`，清除 `DUBBO_URL`。在提供方执行 `DUBBO_CONFIG_CENTER=1 DUBBO_PROVIDER_CONFIGURATORS=1 pnpm server`。在配置中心的 `dubbo` 分组写入 `example-provider.configurators`。

```yaml
configVersion: v3.0
scope: application
key: example-provider
enabled: true
configs:
  - side: provider
    parameters:
      weight: 40
      Say.timeout: 900
```

执行 `DUBBO_SHOW_POLICY=1 pnpm client`，查看 `example-api` 监听器发布的权重 40 和方法超时 900。删除这份规则，再次运行客户端，确认恢复到 100 和 1500。`Discovered policy` 显示服务元数据，`Call policy` 显示客户端显式指定的 1000 毫秒单次超时。

要验证只直连的服务，在提供方设置 `DUBBO_DIRECT_ONLY=1` 后重新启动。客户端使用 `DUBBO_URL=http://127.0.0.1:50051`。不注册不会阻止其他客户端直连，请另行设置访问控制。

## 在发现的实例中选择报文格式

设置 `DUBBO_TRIPLE_MEDIA=1` 启动示例服务，显式允许二进制 gRPC、gRPC JSON、一元 JSON 和一元 Protobuf。使用上面的注册中心配置启动客户端时，加上 `DUBBO_CONTENT_TYPE=application/grpc+json` 即可限定本次调用的格式。没有兼容实例时，客户端返回 `FailedPrecondition`。取消这两个环境变量即可恢复默认模式。

明文 HTTP/1.1 使用单独的监听端口。若要允许客户端通过注册中心发现该端口，将 `DUBBO_ADVERTISED_JSON_PORT` 设为客户端能访问的端口，例如 `8080`。本例的 Node 客户端默认走 HTTP/2。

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

### 使用支持显式媒体类型的 Java 版本

先将支持 `tri.content-types` 的 Java 构件安装到 Maven 仓库，设置 `DUBBO_VERSION` 为该构件的版本号。停止前面的服务，执行下列命令启动支持新旧调用的提供方。

```sh
DUBBO_TRIPLE_MEDIA=1 mvn -f example/dubbo-node-example/java-provider/pom.xml \
  -Ddubbo.version="$DUBBO_VERSION" compile exec:java
```

在另一个终端调用。第一条使用 Hessian2 参数类型向量，第二条用 gRPC 帧传输 Java 参数 JSON，适用于能按方法名唯一定位的一元方法。

```sh
pnpm --filter dubbo-node-example client:java application/triple+wrapper Ada
pnpm --filter dubbo-node-example client:java application/grpc+json Ada
```

用 `DUBBO_JAVA_URL` 可指定直连端点。要通过注册中心发现 Java 服务，为 Java 进程设置 `DUBBO_JAVA_REGISTRY_URL`，为 Node.js 进程设置指向同一注册中心的 `DUBBO_REGISTRY_URL`。Java 侧使用实例注册和 Triple 元数据服务。使用 Nacos 时，Java 地址使用 Java SDK 的格式，Node.js 地址可带 `nacosApiVersion` 查询参数。

浏览器请参阅 [Web 示例](../dubbo-web-example/README.md)。Prometheus 指标请参阅 [可观测性示例](../dubbo-observable-example/README.md)。

### Run the group merger and failback example

After generating the Protobuf bindings and building the example, run `npm run policies`.
[policies.ts](./policies.ts) starts a local provider with two groups on the same port and a consumer with a named authenticator.
The example prints each dispatched group, merges the two replies, changes one group through its service handle, and waits for a queued call to succeed before closing the reference. It needs no registry or external credentials.
