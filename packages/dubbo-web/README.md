# @apachedubbo/dubbo-web

Dubbo is a family of libraries for building and consuming APIs on different languages and platforms.
[@apachedubbo/dubbo](https://www.npmjs.com/package/@apachedubbo/dubbo) brings type-safe APIs with Protobuf to
TypeScript.

`@apachedubbo/dubbo-web` provides the following adapters for web browsers, and any other platform that has
the fetch API on board:

### createDubboTransport()

Lets your clients running in the web browser talk to a server with the Dubbo protocol:

```diff
import { createPromiseClient } from "@apachedubbo/dubbo";
+ import { createDubboTransport } from "@apachedubbo/dubbo-web";
import { ElizaService } from "./gen/eliza_dubbo.js";

+ // A transport for clients using the Dubbo protocol with fetch()
+ const transport = createDubboTransport({
+   baseUrl: "https://demo.connect.build",
+ });

const client = createPromiseClient(ElizaService, transport);
const { sentence } = await client.say({ sentence: "I feel happy." });
console.log(sentence) // you said: I feel happy.
```

### createGrpcWebTransport()

Lets your clients running in the web browser talk to a server with the gRPC-web protocol:

```diff
import { createPromiseClient } from "@apachedubbo/dubbo";
+ import { createGrpcWebTransport } from "@apachedubbo/dubbo-web";
import { ElizaService } from "./gen/eliza_dubbo.js";

+ // A transport for clients using the Dubbo protocol with fetch()
+ const transport = createGrpcWebTransport({
+   baseUrl: "https://demo.connect.build",
+ });

const client = createPromiseClient(ElizaService, transport);
const { sentence } = await client.say({ sentence: "I feel happy." });
console.log(sentence) // you said: I feel happy.
```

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
