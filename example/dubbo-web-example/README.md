# 浏览器调用 Dubbo 服务

本示例用 `@apachedubbo/dubbo-web` 从浏览器调用 [Node.js 提供者](../dubbo-node-example/README.md) 的 Protobuf 服务。同一个页面可以切换 Triple HTTP JSON 和 gRPC-Web。

## 运行

使用 Node.js 22 和 pnpm 8.15.9，在仓库根目录执行。

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm --filter dubbo-node-example build
pnpm --filter dubbo-web-example build
```

在两个终端分别运行以下命令。

```sh
pnpm --filter dubbo-node-example server
```

```sh
pnpm --filter dubbo-web-example dev --host 127.0.0.1
```

打开 Vite 打印的地址，输入 `Ada` 并点击 **Send**，页面显示 `You said: Ada`。切换 **Protocol** 后可用另一种协议调用同一个方法。`VITE_DUBBO_PROTOCOL=grpc-web` 设定初始选项。

每次调用的截止时间为 1.5 秒，序列化请求和响应消息上限均为 64 KiB。将提供者改用 `DUBBO_REPLY_DELAY_MS=3000 pnpm --filter dubbo-node-example server` 启动，发送后点击 **Cancel** 可观察取消，继续等待可观察超时。取消会触发浏览器的 `AbortSignal`，提供者的模拟延迟也支持取消。

## 代理与协议配置

浏览器访问同源 `/rpc`，Vite 去掉该前缀后转发到提供者的 HTTP 端口（默认 `http://127.0.0.1:8080`）。启动 Vite 时通过 `DUBBO_HTTP_ORIGIN` 覆盖上游地址。生产部署时为静态站点配置同源反向代理，并让上游接收原始的 Dubbo 请求头。

两种传输都使用 `createPromiseClient()` 的 `serviceGroup` 和 `serviceVersion` 配置，生成 `tri-service-group` 和 `tri-service-version` 请求头。对应代码见 [App.tsx](src/App.tsx)。

## 重新生成类型

修改 [Proto](src/util/proto/example.proto) 后同步 [提供者的 Proto](../dubbo-node-example/proto/example.proto)。安装 `protoc`，在仓库根目录运行下列命令。

```sh
pnpm --filter @apachedubbo/protoc-gen-apache-dubbo-es build
pnpm --filter dubbo-web-example generate
pnpm --filter dubbo-node-example generate
```
