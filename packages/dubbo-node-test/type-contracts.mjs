// Licensed to the Apache Software Foundation (ASF) under one or more
// contributor license agreements. See the NOTICE file distributed with
// this work for additional information regarding copyright ownership.
// The ASF licenses this file to You under the Apache License, Version 2.0
// (the "License"); you may not use this file except in compliance with
// the License. You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import workspaceTS from 'typescript'

// Check the same consumer programs against workspace and packed declarations.
// No tsconfig inheritance, path aliases, ambient test globals or skipLibCheck.
const root = process.argv[2] ?? fileURLToPath(new URL('.', import.meta.url))
const ts = process.env.DUBBO_TEST_TYPESCRIPT
  ? createRequire(import.meta.url)(resolve(process.env.DUBBO_TEST_TYPESCRIPT))
  : workspaceTS
const service = `
import { MethodKind, StringValue } from "@bufbuild/protobuf"
import { createClient } from "@apachedubbo/dubbo"
const service = {
  typeName: "example.Greeter",
  methods: {
    say: { name: "Say", kind: MethodKind.Unary, I: StringValue, O: StringValue },
    watch: { name: "Watch", kind: MethodKind.ServerStreaming, I: StringValue, O: StringValue },
    upload: { name: "Upload", kind: MethodKind.ClientStreaming, I: StringValue, O: StringValue },
    chat: { name: "Chat", kind: MethodKind.BiDiStreaming, I: StringValue, O: StringValue },
  },
} as const
declare const requests: AsyncIterable<{value: string}>
`
const nodeProgram =
  service +
  `
import { createTripleTransport, createHttpTransport } from "@apachedubbo/dubbo-node"
import { createCallbackClient } from "@apachedubbo/dubbo/callback"
const transport = createTripleTransport({ baseUrl: "http://localhost:50051" })
const client = createClient(service, transport)
client.say({value: "ok"}, {headers: { "x-test": "ok" }, signal: new AbortController().signal })
  .then(reply => reply.value.toUpperCase())
client.upload(requests).then(reply => reply.value.toUpperCase())
const stream: AsyncIterable<StringValue> = client.chat(requests, {contentType: "application/grpc+json"})
createCallbackClient(service, transport)
transport.close().then(() => {})
// @ts-expect-error - the request must match the generated message
client.say({ value: 1 })
// @ts-expect-error - Wrapper is not an IDL format
client.say({}, {contentType: "application/triple+wrapper"})
// @ts-expect-error - this transport sends framed gRPC messages
client.watch({}, {contentType: "application/json"})
const http = createClient(service, createHttpTransport({baseUrl:"http://localhost", httpVersion:"1.1"}))
http.say({}, {contentType:"application/json"})
const json = createClient(service, createHttpTransport({baseUrl:"http://localhost", httpVersion:"1.1", contentType:"application/json"}))
// @ts-expect-error - explicit JSON is bare
json.watch({})
// @ts-expect-error - bare HTTP format cannot be used for streaming
http.watch({}, {contentType: "application/proto"})
`
const managedProgram =
  nodeProgram +
  `
import { createDubbo, type ReferenceOptions, defineMiddleware } from "@apachedubbo/dubbo-node"
import { nacos } from "@apachedubbo/dubbo-node/nacos"
import { zookeeper } from "@apachedubbo/dubbo-node/zookeeper"
import { createJavaTransport, defineJavaInterface, java, type JavaInfer, type JavaSchema } from "@apachedubbo/dubbo-node/java"
const app = createDubbo({
  name: "shop",
  registries: { primary: nacos({address:"localhost:8848", apiVersion:"v3"}), backup: zookeeper("localhost:2181") },
  middleware: [defineMiddleware(async (ctx, next) => { ctx.onFinish(code => { console.log(code) }); await next() })]
})
const dynamic = createDubbo({name:"dynamic", registries:{
  main: zookeeper("localhost:2181"),
  ...(Math.random() > 0.5 && {secondary: nacos("localhost:8848")})
}})
dynamic.reference(service, {target:{registries:["main"]}})
app.reference(service, {target: {registries:["primary"]}})
// @ts-expect-error - registry names come from the bound app
app.reference(service, {target: {registries:["missing"]}})
const config = {
  timeoutMs: 1700,
  methods: {
    say: {
      timeoutMs: 350,
      idempotent: true,
      validate(request) { if (!request.value) throw Error("empty") },
      loadBalance: { strategy: "consistentHash", key: request => request.value },
      cache: { ttlMs: 500, partition: request => request.value },
      fallback: (error, request) => ({ value: request.value + error.message }),
      cluster: { strategy:"mergeable", merge: results => ({value:results.map(r => r.value).join()}) },
    },
    watch: {timeoutMs: 600}
  }
} satisfies ReferenceOptions<typeof service>
const managed = app.reference(service, config)
managed.say({value:"hi"}, {policy: {idempotent:false}, routing: {tag:"v1"}})
app.publish(service, {say(req) { return {value:req.value} }}, {partial:true})
// @ts-expect-error - missing methods require partial
app.publish(service, {say() { return {} }})
// @ts-expect-error - no unknown methods in JS config
app.reference(service, {methods:{sya:{timeoutMs:350}}})
// @ts-expect-error - only the local name works
app.reference(service, {methods:{Say:{timeoutMs:350}}})
// @ts-expect-error - stream policy
app.reference(service, {methods:{watch:{cache:false}}})
// @ts-expect-error - use middleware for asynchronous validation
app.reference(service, {methods:{say:{validate:async () => {}}}})
// @ts-expect-error - failfast cannot dispatch in parallel
app.reference(service, {methods:{say:{cluster:{strategy:"failfast",parallelism:2}}}})
// @ts-expect-error - direct and discovery targets are exclusive
app.reference(service, {target:{url:"http://localhost",registries:["primary"]}})
// @ts-expect-error - IDL cannot use Wrapper
app.reference(service, {contentType:"application/triple+wrapper"})
// @ts-expect-error - reply value must be a string
app.reference(service, {methods:{say:{fallback: () => ({value:1})}}})
// @ts-expect-error - call options cannot grant permission to retry
managed.say({}, {policy:{idempotent:true}})
// @ts-expect-error - ZooKeeper has no Nacos API
zookeeper({address:"localhost", apiVersion:"v3"})
// @ts-expect-error - legacy config was removed
createDubbo({application:{name:"shop"}})
const Profile = java.object("example.Profile", {id:java.long(), name:java.string(), groups:java.list(java.string())})
interface Link { next: Link | null }
const link: JavaSchema<Link> = java.object("example.Link",{next:java.lazy(() => java.nullable(link))})
const Users = defineJavaInterface("example.Users", {
  getById: java.method({name:"find", args:[java.long()], returns: Profile}),
  getByName: java.method({name:"find", args:[java.string()], returns: Profile}),
  save: java.method({args:[link,java.int()],returns:java.void()}),
})
const users = app.reference(Users, {methods:{getById:{
  validate([id]) { id.toString(10) },
  loadBalance: {strategy:"consistentHash", key: ([id]) => id.toString(10)},
  cluster: {strategy:"failback", acknowledge: () => ({id:0n, name:"n", groups:[]})}
}}})
const user:Promise<JavaInfer<typeof Profile>> = users.getById(9007199254740993n)
const saved:Promise<void> = users.save({next:null}, 5)
const direct = createClient(Users, createJavaTransport({baseUrl:"http://localhost"}))
direct.getByName("Ken").then(p => p.groups.map(name => name.trim()))
// @ts-expect-error - avoid lossy long conversion
users.getById(9007199254740993)
// @ts-expect-error - Java method alias
app.reference(Users, {methods:{find:{timeoutMs:1000}}})
// @ts-expect-error - no independent encoding axis
app.reference(Users, {encoding:"wrapper"})
// @ts-expect-error - Java failback requires a typed response
app.reference(Users, {methods:{getByName:{cluster:{strategy:"failback"}}}})
// @ts-expect-error - wrong acknowledgement type
app.reference(Users, {methods:{getById:{cluster:{strategy:"failback",acknowledge:()=>1}}}})
`
const browserProgram =
  service +
  `
import { createTripleTransport, createGrpcWebTransport } from "@apachedubbo/dubbo-web"
const web = createClient(service, createTripleTransport({baseUrl: "/rpc"}))
web.say({value:"hi"}, {contentType: "application/json"})
const stream: AsyncIterable<StringValue> = web.watch({})
const bare = createClient(service, createTripleTransport({baseUrl:"/rpc", contentType:"application/json"}))
// @ts-expect-error - explicit JSON is bare
bare.watch({})
// @ts-expect-error - fetch cannot send a request stream
web.chat(requests)
// @ts-expect-error - fetch cannot send a request stream
web.upload(requests)
// @ts-expect-error - HTTP cannot send Java Wrapper payloads
web.say({}, {contentType: "application/triple+hessian2"})
const grpc = createClient(service, createGrpcWebTransport({baseUrl: "/rpc"}))
grpc.say({}, {contentType:"application/grpc-web+json"})
// @ts-expect-error - this is gRPC-Web, not native gRPC
grpc.say({}, {contentType:"application/grpc+proto"})
// @ts-expect-error - no client-streaming for gRPC-Web on fetch
grpc.upload(requests)
`

function compile(name, source, browser = false) {
  const started = performance.now()
  const file = resolve(root, name)
  const options = {
    checkJs: name.endsWith('.mjs'),
    allowJs: name.endsWith('.mjs'),
    noEmit: true,
    strict: true,
    skipLibCheck: false,
    target: ts.ScriptTarget.ES2022,
    module: browser ? ts.ModuleKind.ESNext : ts.ModuleKind.NodeNext,
    moduleResolution: browser ? ts.ModuleResolutionKind.Bundler : ts.ModuleResolutionKind.NodeNext,
    types: browser ? [] : ['node'],
    lib: browser ? ['lib.es2022.d.ts', 'lib.dom.d.ts'] : ['lib.es2022.d.ts']
  }
  const host = ts.createCompilerHost(options)
  const read = host.readFile.bind(host)
  host.getCurrentDirectory = () => root
  host.readFile = (path) => (path === file ? source : read(path))
  const program = ts.createProgram([file], options, host)
  const errors = ts.getPreEmitDiagnostics(program)
  assert.equal(errors.length, 0, ts.formatDiagnostics(errors, host))
  console.log(
    'Type contract passed',
    name,
    'TS',
    ts.version,
    'instantiations',
    program.getInstantiationCount(),
    'ms',
    Math.round(performance.now() - started),
    'heapMiB',
    Math.round(process.memoryUsage().heapUsed / 1048576)
  )
}

compile('consumer.mts', managedProgram)
compile('consumer.cts', managedProgram)
compile('browser.ts', browserProgram, true)

// Force the checker to expand the last key of a wide service and traverse
// nested DTOs. A small hand-written service can hide excessive instantiation.
const many = Array.from(
  { length: 500 },
  (_, index) => `op${index}: { ...service.methods.say, name: "Op${index}" }`
).join(',\n')
let nested = 'java.string()'
for (let i = 0; i < 14; i++) nested = `java.object("example.Level${i}", {child: ${nested}})`
compile(
  'large.mts',
  service +
    `
import { createDubbo } from "@apachedubbo/dubbo-node"
import { java, type JavaInfer } from "@apachedubbo/dubbo-node/java"
const large = { typeName: "example.Large", methods: { ${many} } } as const
const app = createDubbo({name:"large"})
const proxy = app.reference(large, {methods: {op499: {validate: req => { req.value.toUpperCase() }}}})
const result: Promise<StringValue> = proxy.op499({value:"ok"})
// @ts-expect-error - keys must stay literal even on wide services
proxy.op500({})
const tree = ${nested}
declare const rootNode: JavaInfer<typeof tree>
const leaf: string = rootNode${'.child'.repeat(14)}
// @ts-expect-error - do not erase the inner schema's type
const wrong: number = rootNode${'.child'.repeat(14)}
`
)

compile(
  'consumer.mjs',
  `
import { createClient } from "@apachedubbo/dubbo"
import { createDubbo, createTripleTransport } from "@apachedubbo/dubbo-node"
import { MethodKind, StringValue } from "@bufbuild/protobuf"
const svc = /** @type {const} */ ({ typeName:"js.Greeter", methods:{
  say:{name:"Say",kind:MethodKind.Unary,I:StringValue,O:StringValue}
}})
const app = createDubbo({ name:"js" })
const greeter = app.reference(svc,{ methods:{ say:{timeoutMs:200} } })
greeter.say({value:"hello"}).then(reply => reply.value.toUpperCase())
// @ts-expect-error - unknown option in plain JS
app.reference(svc,{ methods:{ sya:{timeoutMs:200} } })
const direct = createClient(svc, createTripleTransport({baseUrl:"http://localhost"}))
direct.say({}).then(reply => reply.value.toUpperCase())
`
)

// Ask the language service the same questions the editor asks, including
// object-key completion inside a generic method configuration.
function completions() {
  const file = resolve(root, 'suggestions.mts')
  const source =
    managedProgram +
    `
app.reference(service, {methods:{/*methods*/}})
app.reference(service, {methods:{say:{cluster:{strategy:"failover",/*policy*/}}}})
app.reference(service, {target:{registries:["/*names*/"]}})
client.say({}, {contentType:"/*media*/"})
`
  const language = ts.createLanguageService({
    ...ts.sys,
    // System exposes a boolean, but LanguageServiceHost calls a method.
    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
    getCurrentDirectory: () => root,
    getScriptVersion: () => '1',
    getScriptFileNames: () => [file],
    getCompilationSettings: () => ({
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      target: ts.ScriptTarget.ES2022,
      strict: true,
      types: ['node'],
      lib: ['lib.es2022.d.ts']
    }),
    getDefaultLibFileName: ts.getDefaultLibFilePath,
    getScriptSnapshot(path) {
      const text = path === file ? source : ts.sys.readFile(path)
      return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text)
    }
  })
  try {
    for (const [marker, include, exclude] of [
      ['methods', ['say', 'watch', 'chat', 'upload'], ['Say', 'sya']],
      ['policy', ['retries', 'backoffMs'], ['parallelism', 'merge']],
      ['names', ['primary', 'backup'], ['missing']],
      ['media', ['application/grpc+json'], ['application/json', 'application/triple+wrapper']]
    ]) {
      const results = language.getCompletionsAtPosition(file, source.indexOf('/*' + marker + '*/'), {})
      const names = results?.entries.map((entry) => entry.name) ?? []
      for (const key of include) assert.ok(names.includes(key), marker + ' should suggest ' + key)
      for (const key of exclude) assert.ok(!names.includes(key), marker + ' should omit ' + key)
    }
    console.log('TypeScript completion contracts passed')
  } finally {
    language.dispose()
  }
}
completions()
