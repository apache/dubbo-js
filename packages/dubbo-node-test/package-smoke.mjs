/*
 * Licensed to the Apache Software Foundation (ASF) under one or more
 * contributor license agreements. See the NOTICE file distributed with
 * this work for additional information regarding copyright ownership.
 * The ASF licenses this file to You under the Apache License, Version 2.0
 * (the "License"); you may not use this file except in compliance with
 * the License. You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { executable } from './src/helpers/executable.mjs'

const require = createRequire(import.meta.url)
const root = fileURLToPath(new URL('../../', import.meta.url))
const javaFixture = fileURLToPath(new URL('java/', import.meta.url))
const entries = {
  '@apachedubbo/dubbo': ['createClient', 'createDubboRouter'],
  '@apachedubbo/dubbo-node': [
    'createDubbo',
    'accessLog',
    'createTripleTransport',
    'createHttpTransport',
    'defineMiddleware',
    'DubboConfigError',
    'DubboStateError'
  ],
  '@apachedubbo/dubbo-web': ['createTripleTransport', 'createGrpcWebTransport'],
  '@apachedubbo/dubbo-observable': ['createObservable', 'createRpcTelemetry', 'createRpcMetrics'],
  '@apachedubbo/dubbo-express': ['expressDubboMiddleware'],
  '@apachedubbo/dubbo-fastify': ['fastifyDubboPlugin'],
  '@apachedubbo/dubbo-next': ['nextJsApiRouter']
}
const paths = {
  '@apachedubbo/dubbo/callback': ['createCallbackClient'],
  '@apachedubbo/dubbo-node/java': ['createJavaTransport', 'defineJavaInterface'],
  '@apachedubbo/dubbo-node/nacos': ['nacos'],
  '@apachedubbo/dubbo-node/zookeeper': ['zookeeper']
}
const generators = ['protoc-gen-apache-dubbo-es', 'protoc-gen-apache-dubbo-web']
const names = [...Object.keys(entries), ...generators.map((name) => '@apachedubbo/' + name)]

const consumer = await realpath(await mkdtemp(join(tmpdir(), 'dubbo-packed-consumer-')))
const tarballs = join(consumer, 'tarballs')
const modules = join(consumer, 'node_modules')
try {
  await mkdir(tarballs)
  const packs = JSON.parse(
    execFileSync(
      executable('npm'),
      [
        'pack',
        '--json',
        '--ignore-scripts',
        '--pack-destination',
        tarballs,
        ...names.map((name) => '--workspace=' + name)
      ],
      { cwd: root, encoding: 'utf8' }
    )
  )
  assert.equal(packs.length, names.length)
  assert.deepEqual(new Set(packs.map((pack) => pack.name)), new Set(names))
  for (const pack of packs) {
    if (process.env.DUBBO_RELEASE_DIR) {
      const candidate = await readFile(join(process.env.DUBBO_RELEASE_DIR, pack.filename))
      const installed = await readFile(join(tarballs, pack.filename))
      assert.ok(candidate.equals(installed), pack.name)
    }
    assert.ok(
      pack.files.every(({ path }) => !/\.spec\./.test(path)),
      pack.name + ' contains compiled tests'
    )
  }
  await writeFile(
    join(consumer, 'package.json'),
    JSON.stringify({
      private: true,
      type: 'module',
      dependencies: {
        ...Object.fromEntries(packs.map((pack) => [pack.name, 'file:tarballs/' + pack.filename])),
        express: require('express/package.json').version,
        fastify: require('fastify/package.json').version,
        '@types/node': require('@types/node/package.json').version,
        '@bufbuild/protoc-gen-es': require('@bufbuild/protoc-gen-es/package.json').version,
        '@grpc/grpc-js': require('@grpc/grpc-js/package.json').version
      }
    })
  )
  execFileSync(
    executable('npm'),
    ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline'],
    { cwd: consumer, stdio: 'inherit', timeout: 600_000 }
  )

  execFileSync(process.execPath, [join(root, 'packages/dubbo-node-test/type-contracts.mjs'), consumer], {
    cwd: consumer,
    stdio: 'inherit'
  })
  execFileSync(process.execPath, [join(root, 'packages/dubbo-node-test/frameworks.mjs'), consumer], {
    cwd: consumer,
    stdio: 'inherit'
  })
  const modulePrefix = JSON.stringify(modules + '/')
  const smoke = `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    const node = require('@apachedubbo/dubbo-node');
    const loaded = Object.keys(require.cache);
    assert.equal(node.DubboApplication, undefined);
    assert.ok(!loaded.some(file => /hessian[.]js|node-zookeeper-client|opentelemetry|dubbo-observable/.test(file)));
    console.log('Installed Node root loaded',loaded.length,'files');
    for (const [name, symbols] of Object.entries(${JSON.stringify({ ...entries, ...paths })})) {
      assert.ok(require.resolve(name).startsWith(${modulePrefix}), name);
      for (const lib of [await import(name), require(name)]) {
        for (const symbol of symbols) assert.equal(typeof lib[symbol], 'function', name + ':' + symbol);
      }
    }
  `
  execFileSync(process.execPath, ['--input-type=module', '-e', smoke], {
    cwd: consumer,
    stdio: 'inherit'
  })
  console.log('Installed package exports load through ESM and CommonJS')

  const bin = join(modules, '.bin')
  const generated = join(consumer, 'generated')
  await mkdir(generated)
  const plugins = [
    ['es', 'protoc-gen-es'],
    ['apache-dubbo-es', generators[0]],
    ['apache-dubbo-web', generators[1]]
  ]
  const commonjs = join(consumer, 'commonjs')
  await mkdir(commonjs)
  await writeFile(join(commonjs, 'package.json'), JSON.stringify({ type: 'commonjs' }))
  for (const directory of [generated, commonjs]) {
    execFileSync(
      executable('protoc'),
      [
        '-I',
        'src/main/proto',
        ...plugins.flatMap(([option, command]) => [
          '--plugin=protoc-gen-' + option + '=' + join(bin, command),
          '--' + option + '_out=' + directory,
          '--' + option + '_opt=target=ts,import_extension=.js'
        ]),
        'src/main/proto/interop.proto'
      ],
      { cwd: javaFixture, stdio: 'inherit' }
    )
  }
  const generatedSource = async (name) =>
    (await readFile(join(generated, name), 'utf8'))
      .split('\n')
      .filter((line) => !line.startsWith('//'))
      .join('\n')
  assert.equal(await generatedSource('interop_dubbo.ts'), await generatedSource('interop_dubboweb.ts'))
  const golden = join(consumer, 'golden')
  await mkdir(golden)
  await writeFile(
    join(golden, 'names.proto'),
    `
    syntax = "proto3";
    package sdk;
    message Text { string value = 1; }
    service Greeter {
      rpc Say (Text) returns (Text);
      rpc say (Text) returns (Text);
      rpc Then (Text) returns (Text);
      rpc Constructor (Text) returns (Text);
      rpc Close (Text) returns (Text);
      rpc get_by_id (Text) returns (Text);
      rpc Watch (Text) returns (stream Text);
      rpc Upload (stream Text) returns (Text);
      rpc Chat (stream Text) returns (stream Text);
    }
  `
  )
  await writeFile(join(golden, 'empty.proto'), 'syntax = "proto3"; message Empty {}')
  execFileSync(
    executable('protoc'),
    [
      '-I',
      '.',
      ...plugins.flatMap(([option, command]) => [
        '--plugin=protoc-gen-' + option + '=' + join(bin, command),
        '--' + option + '_out=.',
        '--' + option + '_opt=target=js+dts,import_extension=.js'
      ]),
      'names.proto',
      'empty.proto'
    ],
    { cwd: golden, stdio: 'inherit' }
  )
  for (const suffix of ['dubbo', 'dubboweb']) {
    await assert.rejects(readFile(join(golden, 'empty_' + suffix + '.js')), { code: 'ENOENT' })
    const { Greeter } = await import(pathToFileURL(join(golden, 'names_' + suffix + '.js')))
    const methods = Object.entries(Greeter.methods)
    assert.deepEqual(
      methods.map(([, method]) => method.name),
      ['Say', 'say', 'Then', 'Constructor', 'Close', 'get_by_id', 'Watch', 'Upload', 'Chat']
    )
    assert.equal(Greeter.methods.then, undefined)
    assert.equal(Greeter.methods.close.name, 'Close')
    const declaration = await readFile(join(golden, 'names_' + suffix + '.d.ts'), 'utf8')
    for (const [key] of methods) assert.ok(declaration.includes('readonly ' + key + ':'))
  }
  const typeImports = Object.entries(entries)
    .map(
      ([name, symbols]) =>
        'import { ' +
        symbols
          .map((symbol) =>
            name.endsWith('dubbo-web') && symbol === 'createTripleTransport'
              ? 'createTripleTransport as createWebTransport'
              : symbol
          )
          .join(', ') +
        ' } from ' +
        JSON.stringify(name)
    )
    .join('\n')
  const typeSmoke =
    typeImports +
    `
import type { MetricReader } from "@opentelemetry/sdk-metrics"
import type { CallOptions, TripleCodec } from "@apachedubbo/dubbo"
import type { HessianDecodeLimits } from "@apachedubbo/dubbo-node/java"
import type { ReferenceOptions, ServiceHandle, TlsIdentity } from "@apachedubbo/dubbo-node"
declare const metricReader: MetricReader
declare const identity: TlsIdentity
createObservable({ configuration: { metricReader } })
const codec: TripleCodec = {
  contentType: "application/vnd.triple.sample",
  serialize: message => message.toBinary(),
  parse: (type, bytes) => type.fromBinary(bytes)
}
createWebTransport({ baseUrl: "https://example.com", contentType: codec.contentType, codecs: [codec] })
const hessian: CallOptions = { contentType: "application/triple+hessian2" }
const once: CallOptions = { contentType: "application/grpc-web+json" }
import type { TripleInterop } from "./generated/interop_dubbo.js"
const reference: ReferenceOptions<typeof TripleInterop> = {
  methods: { unary: { contentType: "application/grpc+json", idempotent: true, cache: { ttlMs: 100, partition: () => "public" } } },
  startup:{mode:"subscribe",timeoutMs:1500}, connection:{tls:{minVersion:"TLSv1.3"},poolSize:2}
}
createTripleTransport({ baseUrl: "https://example.com", contentType: "application/grpc+json" })
createWebTransport({ baseUrl: "https://example.com", contentType: "application/json" })
createGrpcWebTransport({ baseUrl: "https://example.com", contentType: "application/grpc-web+proto" })
const limits: HessianDecodeLimits = { maxDepth: 32, allowedTypes: ["shop.Order"] }
const app = createDubbo({
  name: "package-smoke", codecs: [codec],
  listeners: { tri: { maxConnections: 200, accept: ["application/json", "application/grpc"], limits: { maxConcurrentStreams: 4 } } },
  observers: [createRpcTelemetry(), accessLog(entry => void entry.durationMs)]
})
const handle: ServiceHandle | undefined = app.getService({ name: "shop.Order" })
app.rotateTlsIdentity(identity)
app.rotateClientTls({ ca: [] }, { drainTimeoutMs: 2000 })
`
  await Promise.all(
    ['consumer.mts', 'consumer.cts'].map((file) =>
      writeFile(
        join(consumer, file),
        file.endsWith('.cts') ? typeSmoke.replace('./generated/', './commonjs/') : typeSmoke
      )
    )
  )
  execFileSync(
    process.execPath,
    [
      require.resolve('typescript/bin/tsc'),
      '--noEmit',
      '--strict',
      '--skipLibCheck',
      '--target',
      'ES2020',
      '--module',
      'NodeNext',
      'consumer.mts',
      'consumer.cts',
      'generated/interop_dubbo.ts',
      'generated/interop_dubboweb.ts'
    ],
    { cwd: consumer, stdio: 'inherit' }
  )
  console.log('Installed ESM, CommonJS, and generated Protobuf declarations type-check')

  const browser = await build({
    absWorkingDir: consumer,
    stdin: {
      resolveDir: consumer,
      contents: `
        export { createClient } from '@apachedubbo/dubbo'
        export { createTripleTransport, createGrpcWebTransport } from '@apachedubbo/dubbo-web'
      `
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    write: false,
    metafile: true
  })
  const inputs = Object.keys(browser.metafile.inputs)
  assert.ok(!inputs.some((path) => /opentelemetry|dubbo-observable/.test(path)))
  assert.ok(inputs.every((path) => !/sdk-node|grpc-js/.test(path)))
  console.log('Installed Web packages bundle without Node or telemetry')

  const registerLoader = new URL('java/register-installed.mjs', import.meta.url).href
  execFileSync(process.execPath, ['--import', registerLoader, '--test', join(javaFixture, 'interop.mjs')], {
    cwd: consumer,
    env: { ...process.env, DUBBO_TEST_PACKAGE_CONSUMER: consumer },
    stdio: 'inherit'
  })
} finally {
  await rm(consumer, { recursive: true, force: true })
}
