# 浏览器调用 Dubbo 服务

本示例用 `@apachedubbo/dubbo-web` 调用 [Node.js 示例](../dubbo-node-example/README.md) 的 Protobuf 服务。浏览器请求同源 `/rpc`，Vite 将请求转发到 Node.js 的 HTTP/1.1 监听端口。

在仓库根目录安装和编译工作区。分别在两个终端启动 Node.js 提供者和 Vite。

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm --filter dubbo-node-example build
pnpm --filter dubbo-web-example build
```

```sh
pnpm --filter dubbo-node-example server
```

```sh
pnpm --filter dubbo-web-example dev --host 127.0.0.1
```

打开 Vite 打印的 URL，输入消息并发送。页面展示服务端回复、进行中的取消操作和错误。客户端单次调用超时为 1.5 秒，传输层的请求与响应上限均为 64 KiB。点击 **Cancel** 会通过 `AbortSignal` 取消正在进行的调用。

在启动 Vite 时设置 `VITE_DUBBO_PROTOCOL=grpc-web`，可以用 gRPC-Web 传输调用同一个服务。

可以用 `DUBBO_HTTP_ORIGIN` 覆盖 Vite 的上游地址，默认是 `http://127.0.0.1:8080`。生产部署时让 Web 服务器把同源的 `/rpc/*` 转发到 Dubbo HTTP 端口，并去掉 `/rpc` 前缀。

修改 [Proto](src/util/proto/example.proto) 后，安装 `protoc`，运行 `pnpm --filter @apachedubbo/protoc-gen-apache-dubbo-es build` 和 `pnpm --filter dubbo-web-example generate`。
