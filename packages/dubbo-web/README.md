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

### Select an explicit message format

For unary methods, `createDubboTransport` accepts `contentType` values
`"application/json"` and `"application/proto"`. Leave `contentType` unset
for automatic unary and streaming framing. For a gRPC-Web endpoint, use
`createGrpcWebTransport` with `"application/grpc-web+proto"` or
`"application/grpc-web+json"`. The server must support the selected format.
A conflicting `useBinaryFormat` value fails before Fetch starts. Successful
responses must match the explicit format.

A call can override the transport default within the same protocol. For
example, `client.greet({ name: "Ada" }, { contentType: "application/proto" })`
selects a binary unary response from a Triple HTTP endpoint. The next call
uses the original transport default. A gRPC-Web client accepts only its own
media types. An incompatible override fails before sending the request.

### Supply a browser codec

For a Protobuf IDL unary POST, supply a browser-compatible `TripleCodec` and
select its exact media type. The endpoint must explicitly allow the same type.
Use a browser implementation that returns `Uint8Array` and reconstructs the
declared message class in `parse`.

```ts
import type { TripleCodec } from "@apachedubbo/dubbo";
import { createDubboTransport } from "@apachedubbo/dubbo-web";

export function transportFor(codec: TripleCodec) {
  return createDubboTransport({
    baseUrl: "https://api.example.com",
    codecs: [codec],
    contentType: codec.contentType,
  });
}
```

Use `application/vnd.triple.<name>` without parameters. Omit `useBinaryFormat`.
Custom calls always use POST, even with `useHttpGet`. Fetch checks the successful
response type before decoding. Configure CORS for cross-origin requests.
The [provider configuration and Java SPI](../dubbo-node/README.md#register-an-http-unary-codec)
describe the peer contract. Keep streaming and gRPC-Web on their built-in media.

### Allow a browser origin

A browser preflights a cross-origin POST with OPTIONS. Configure the exact
page origin (scheme, host and port) on the provider. For a Node adapter, use
`cors.allowedHeaders` and `cors.exposedHeaders` from `@apachedubbo/dubbo` in
the CORS middleware, add any application-specific headers and vary responses
by `Origin`. Handle preflight before RPC routing. Apply the same origin policy
to the actual POST.

For a Java provider with Triple HTTP and CORS support, configure the protocol
before starting Dubbo. Supply the origin of the web page that initiates the request.

```java
CorsConfig cors = protocol.getTripleOrDefault().getRestOrDefault().getCorsOrDefault();
cors.setAllowedOrigins(new String[] {"https://app.example.com"});
cors.setAllowedMethods(new String[] {"POST"});
cors.setAllowedHeaders(new String[] {
    "content-type", "tri-protocol-version", "tri-service-group",
    "tri-service-version", "tri-service-timeout"
});
```

Import `org.apache.dubbo.config.nested.CorsConfig`. The browser must receive
`Access-Control-Allow-Origin` on the preflight and the actual response.
A plain 204 response with only `Allow` is insufficient.
See the [local browser test](../dubbo-node-test/java/browser-cors.mjs) for
separate allowed and denied origins.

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
