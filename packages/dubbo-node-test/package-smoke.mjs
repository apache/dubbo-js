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
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile
} from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { executable } from './src/helpers/executable.mjs'

const require = createRequire(import.meta.url)
const root = fileURLToPath(new URL('../../', import.meta.url))
const javaFixture = fileURLToPath(new URL('java/', import.meta.url))
const entries = {
  '@apachedubbo/dubbo': ['createPromiseClient', 'createDubboRouter'],
  '@apachedubbo/dubbo-node': [
    'createDubbo',
    'accessLog',
    'createTripleTransport',
    'createJavaInterfaceClient'
  ],
  '@apachedubbo/dubbo-web': ['createDubboTransport', 'createGrpcWebTransport'],
  '@apachedubbo/dubbo-observable': ['createObservable', 'createRpcTelemetry'],
  '@apachedubbo/dubbo-express': ['expressDubboMiddleware'],
  '@apachedubbo/dubbo-fastify': ['fastifyDubboPlugin'],
  '@apachedubbo/dubbo-next': ['nextJsApiRouter']
}
const generators = ['protoc-gen-apache-dubbo-es', 'protoc-gen-apache-dubbo-web']
const names = [
  ...Object.keys(entries),
  ...generators.map((name) => '@apachedubbo/' + name)
]

const consumer = await realpath(
  await mkdtemp(join(tmpdir(), 'dubbo-packed-consumer-'))
)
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
      const candidate = await readFile(
        join(process.env.DUBBO_RELEASE_DIR, pack.filename)
      )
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
        ...Object.fromEntries(
          packs.map((pack) => [pack.name, 'file:tarballs/' + pack.filename])
        ),
        '@bufbuild/protoc-gen-es':
          require('@bufbuild/protoc-gen-es/package.json').version,
        '@grpc/grpc-js': require('@grpc/grpc-js/package.json').version
      }
    })
  )
  execFileSync(
    executable('npm'),
    [
      'install',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--prefer-offline'
    ],
    { cwd: consumer, stdio: 'inherit', timeout: 600_000 }
  )

  const modulePrefix = JSON.stringify(modules + '/')
  const smoke = `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    for (const [name, symbols] of Object.entries(${JSON.stringify(entries)})) {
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
  execFileSync(
    executable('protoc'),
    [
      '-I',
      'src/main/proto',
      ...plugins.flatMap(([option, command]) => [
        '--plugin=protoc-gen-' + option + '=' + join(bin, command),
        '--' + option + '_out=' + generated,
        '--' + option + '_opt=target=ts,import_extension=.js'
      ]),
      'src/main/proto/interop.proto'
    ],
    { cwd: javaFixture, stdio: 'inherit' }
  )
  const typeImports = Object.entries(entries)
    .map(
      ([name, symbols]) =>
        'import { ' + symbols.join(', ') + ' } from ' + JSON.stringify(name)
    )
    .join('\n')
  const typeSmoke =
    typeImports +
    `
import type { MetricReader } from "@opentelemetry/sdk-metrics"
import type { CallOptions, TripleCodec } from "@apachedubbo/dubbo"
import type { HessianDecodeLimits, ReferenceConfig, ServiceHandle, TlsIdentity } from "@apachedubbo/dubbo-node"
declare const metricReader: MetricReader
declare const identity: TlsIdentity
createObservable({ configuration: { metricReader } })
const codec: TripleCodec = {
  contentType: "application/vnd.triple.sample",
  serialize: message => message.toBinary(),
  parse: (type, bytes) => type.fromBinary(bytes)
}
createDubboTransport({ baseUrl: "https://example.com", contentType: codec.contentType, codecs: [codec] })
const hessian: CallOptions = { contentType: "application/triple+hessian2" }
const once: CallOptions = { contentType: "application/grpc-web+json" }
const http: ReferenceConfig = { httpVersion: "1.1", contentType: "application/proto" }
const reference: ReferenceConfig = {
  contentType: "application/grpc+proto", methods: { greet: { contentType: "application/grpc+json" } },
  init: true, lazy: true, checkTimeoutMs: 1500, tls: { minVersion: "TLSv1.3" },
  connections: 2, cache: { ttlMs: 100, partition: () => "public" }
}
createTripleTransport({ baseUrl: "https://example.com", contentType: "application/grpc+json" })
createDubboTransport({ baseUrl: "https://example.com", contentType: "application/json" })
createGrpcWebTransport({ baseUrl: "https://example.com", contentType: "application/grpc-web+proto" })
const limits: HessianDecodeLimits = { maxDepth: 32, allowedTypes: ["shop.Order"] }
const app = createDubbo({
  application: { name: "package-smoke" }, reference, codecs: [codec],
  protocol: { tri: { accepts: 200, contentTypes: ["application/json", "application/grpc"], triple: { maxConcurrentStreams: 4 } } },
  rpcObservers: [createRpcTelemetry(), accessLog(entry => void entry.durationMs)]
})
const handle: ServiceHandle = app.service({ name: "shop.Order" })
app.rotateTlsIdentity(identity)
app.rotateClientTls({ ca: [] }, { drainTimeoutMs: 2000 })
`
  await Promise.all(
    ['consumer.mts', 'consumer.cts'].map((file) =>
      writeFile(join(consumer, file), typeSmoke)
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
  console.log(
    'Installed ESM, CommonJS, and generated Protobuf declarations type-check'
  )

  const browser = await build({
    absWorkingDir: consumer,
    stdin: {
      resolveDir: consumer,
      contents: `
        export { createPromiseClient } from '@apachedubbo/dubbo'
        export { createDubboTransport, createGrpcWebTransport } from '@apachedubbo/dubbo-web'
      `
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    write: false,
    metafile: true
  })
  const inputs = Object.keys(browser.metafile.inputs)
  assert.ok(inputs.some((path) => path.endsWith('/observable-browser.js')))
  assert.ok(inputs.every((path) => !/sdk-node|grpc-js/.test(path)))
  console.log(
    'Installed Web packages bundle with the browser telemetry entry point'
  )

  const registerLoader = new URL('java/register-installed.mjs', import.meta.url)
    .href
  execFileSync(
    process.execPath,
    ['--import', registerLoader, '--test', join(javaFixture, 'interop.mjs')],
    {
      cwd: consumer,
      env: { ...process.env, DUBBO_TEST_PACKAGE_CONSUMER: consumer },
      stdio: 'inherit'
    }
  )
} finally {
  await rm(consumer, { recursive: true, force: true })
}
