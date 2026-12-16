# Dubbo 应用的 Prometheus 指标

本示例使用 `createDubbo()` 发布服务和创建 Triple 客户端。提供者使用 `createObservable()` 启动 OpenTelemetry，两端都通过 `observers: [createRpcMetrics({ metricReader })]` 接入指标。两个进程各自持有一个 Prometheus reader。

在仓库根目录执行：

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm --filter dubbo-observable-example build
```

在两个终端依次启动提供者和消费者：

```sh
pnpm --filter dubbo-observable-example server
```

```sh
pnpm --filter dubbo-observable-example client
```

触发一次真实的 Triple 调用，再查询两侧的指标：

```sh
curl --fail http://127.0.0.1:8081/
curl --fail http://127.0.0.1:9464/metrics
curl --fail http://127.0.0.1:9465/metrics
```

提供者默认占用 RPC 端口 `50051` 和 HTTP JSON 端口 `8080`。与 Node.js 快速开始示例分开运行。使用 Ctrl+C 关闭 Dubbo 应用和 reader。

可用 [Docker Compose 示例](docker/README.md) 采集和展示指标。
