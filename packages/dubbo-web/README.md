# @apachedubbo/dubbo-web

Dubbo is a family of libraries for building and consuming APIs on different languages and platforms.
[@apachedubbo/dubbo](https://www.npmjs.com/package/@apachedubbo/dubbo) brings type-safe APIs with Protobuf to
TypeScript.

`@apachedubbo/dubbo-web` provides the following adapters for web browsers, and any other platform that has
the fetch API on board:

## Choose a transport

Use `createDubboTransport()` for a Triple browser endpoint. The default
encoding is JSON. Use `createGrpcWebTransport()` for a gRPC-Web endpoint or
gateway. Its default encoding is binary Protobuf. Both support unary and
server-streaming RPCs over Fetch.

```ts
import { createPromiseClient } from "@apachedubbo/dubbo";
import { createDubboTransport } from "@apachedubbo/dubbo-web";
import { ExampleService } from "./util/gen/example_dubbo.js";

const transport = createDubboTransport({
  baseUrl: new URL("/rpc", window.location.origin).href,
});
const client = createPromiseClient(ExampleService, transport, {
  serviceGroup: "dubbo",
  serviceVersion: "1.0.0",
});
const reply = await client.say({ sentence: "Ada" }, { timeoutMs: 1500 });
console.log(reply.sentence);
```

The [workspace browser example](../../example/dubbo-web-example/README.md)
provides this service and a development proxy. It also demonstrates gRPC-Web,
and both transports honor `serviceGroup` and `serviceVersion` in the client
configuration when the server requires them. Both accept an `AbortSignal` in
the call options.

## Message size limits

Set `writeMaxBytes` to bound the serialized request message before it is framed
or placed in a Triple GET query. Set `readMaxBytes` to bound each response frame,
including the terminal frame. For Triple unary calls, `readMaxBytes` also bounds
the body exposed by Fetch after HTTP decompression, including JSON error bodies.
A call that exceeds either limit fails with `Code.ResourceExhausted`.

For example, set `readMaxBytes: 4 * 1024 * 1024` and
`writeMaxBytes: 1024 * 1024` for a client that reads up to 4 MiB and writes up
to 1 MiB per message. When `readMaxBytes` is omitted, Triple unary calls use
native Fetch buffering. When a custom Fetch implementation is supplied and the
call has a deadline, signal, or interceptor, the transport manages the reader
so it can cancel pending reads. Framed payloads and serialized requests default
to 2³²−1 bytes.

## HTTP/1.1 interoperability with Dubbo Java

In Dubbo Java 3.3.7, a generated IDL provider can expose two HTTP mappings for
a unary RPC and return `AMBIGUOUS_MAPPING`. Override the overload that takes a
`StreamObserver`, annotate it with `@Mapping(enabled = false)`, and delegate
to the generated implementation. This keeps the synchronous HTTP mapping and
the native Triple RPC available. The interoperability suite exercises both.
Dubbo Java 3.3.0 returns HTTP 404 for this suite's IDL provider over HTTP/1.1.

## Getting started

To get started with Dubbo, head over to the [docs](https://cn.dubbo.apache.org/zh-cn/overview/quickstart/)
for a tutorial, or take a look at [our example](https://github.com/apache/dubbo-js/tree/dubbo3/example/).

Dubbo plays nice with Vue, Svelte, Remix, Next.js, Angular and many others. Take a look at
[our examples](https://github.com/apache/dubbo-js/tree/dubbo3/example) for various frameworks.
