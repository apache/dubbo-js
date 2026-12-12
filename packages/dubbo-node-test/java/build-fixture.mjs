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
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, delimiter, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { executable } from '../src/helpers/executable.mjs'

const source = fileURLToPath(new URL('.', import.meta.url))

export const fixtureVersion = process.env.DUBBO_JAVA_VERSION ?? '3.3.7'
export const runtimeVersion = process.env.DUBBO_JAVA_RUNTIME_VERSION || undefined
if (process.env.DUBBO_TEST_TRIPLE_CODECS === '1' && (!runtimeVersion || runtimeVersion === fixtureVersion)) {
  throw new Error('DUBBO_TEST_TRIPLE_CODECS requires DUBBO_JAVA_RUNTIME_VERSION pointing to a separate TripleCodec runtime')
}
export const dubboVersion = (runtimeVersion ?? fixtureVersion).replace(
  /-\d{8}\.\d{6}-\d+$/, '-SNAPSHOT'
)

// Run the same classpath as both suites. A Maven coordinate alone does not
// establish which runtime actually supplied the Triple implementation.
async function verifyRuntime(classpath, runtime, generator, modules, expectedSha256) {
  const output = execFileSync(executable('java'), [
    '-Ddubbo.application.logger=jdk', '-cp', classpath,
    'org.apache.dubbo.js.interop.InteropMain', 'runtime'
  ], { encoding: 'utf8', timeout: 25000 })
  const field = name => {
    const line = output.split(/\r?\n/).find(value => value.startsWith(name + ' '))
    assert.ok(line, `Missing ${name} from JVM: ${output}`)
    return line.slice(name.length + 1)
  }
  const jar = field('TRIPLE_JAR')
  const actual = field('DUBBO_VERSION')
  const hessian = field('HESSIAN_LITE_VERSION')
  assert.equal(basename(field('HESSIAN_JAR')), `hessian-lite-${hessian}.jar`)
  const releases = { '3.3.0': '4.0.3', '3.3.7': '4.0.5' }
  if (runtime in releases) assert.equal(hessian, releases[runtime])
  assert.equal(actual, runtime.replace(/-\d{8}\.\d{6}-\d+$/, '-SNAPSHOT'))
  assert.equal(basename(jar), `dubbo-${runtime}.jar`)
  const sha256 = createHash('sha256').update(await readFile(jar)).digest('hex')
  if (expectedSha256)
    assert.equal(sha256, expectedSha256.toLowerCase(), 'Unexpected Triple jar')
  const sdk = JSON.parse(await readFile(join(modules, '@apachedubbo/dubbo-node/package.json'), 'utf8'))
  let commit = sdk.gitHead ?? process.env.GITHUB_SHA
  if (!commit && !process.env.DUBBO_TEST_PACKAGE_CONSUMER) {
    try {
      commit = execFileSync(executable('git'), ['rev-parse', 'HEAD'], {
        cwd: source, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']
      }).trim()
    } catch {
      commit = 'unknown'
    }
  }
  console.log('Triple interop', JSON.stringify({
    generator, runtime, actual, jar: basename(jar), sha256, hessian,
    sdk: sdk.version, commit: commit ?? 'unknown',
    installed: Boolean(process.env.DUBBO_TEST_PACKAGE_CONSUMER)
  }))
  return hessian
}

export async function buildJavaFixture(version, runtimeVersion = version, expectedSha256 = process.env.DUBBO_JAVA_RUNTIME_SHA256) {
  const consumer = process.env.DUBBO_TEST_PACKAGE_CONSUMER
  const modules = consumer
    ? join(consumer, 'node_modules')
    : join(source, '../node_modules')
  const bins = join(modules, '.bin')
  const cache = join(modules, '.cache')
  await mkdir(cache, { recursive: true })
  const directory = await mkdtemp(join(cache, 'dubbo-java-fixture-'))
  try {
    execFileSync(
      executable('mvn'),
      [
        '-B',
        '-q',
        `-Ddubbo.version=${version}`,
        ...(runtimeVersion === version
          ? []
          : [`-Ddubbo.runtime.version=${runtimeVersion}`]),
        ...(/-\d{8}\.\d{6}-\d+$/.test(runtimeVersion)
          ? ['-Daether.artifactResolver.snapshotNormalization=false']
          : []),
        `-Ddubbo.fixture.buildDirectory=${directory}`,
        'package'
      ],
      { cwd: source, stdio: 'inherit', timeout: 180_000 }
    )
    // Use the same well-known types as the JVM fixture. Minimal protoc installations
    // may not ship the .proto sources under a system include directory.
    const imports = join(directory, 'protoc-dependencies')
    const includePaths = (await readdir(imports, { withFileTypes: true }))
      .filter(entry => entry.isDirectory())
      .map(entry => join(imports, entry.name))
      .sort()
    const generated = join(directory, 'js')
    await mkdir(generated, { recursive: true })
    await writeFile(join(directory, 'package.json'), '{"type":"module"}')
    execFileSync(
      executable('protoc'),
      [
        '-I',
        'src/main/proto',
        ...includePaths.flatMap(path => ['-I', path]),
        `--plugin=protoc-gen-es=${join(bins, 'protoc-gen-es')}`,
        `--plugin=protoc-gen-apache-dubbo-es=${join(
          bins,
          'protoc-gen-apache-dubbo-es'
        )}`,
        `--es_out=${generated}`,
        '--es_opt=target=js,import_extension=.js',
        `--apache-dubbo-es_out=${generated}`,
        '--apache-dubbo-es_opt=target=js,import_extension=.js',
        'src/main/proto/interop.proto',
        'src/main/proto/formats.proto',
        'src/main/proto/wire.proto'
      ],
      { cwd: source, stdio: 'inherit' }
    )
    const [{ Payload }, { TripleInterop }, { WireInterop }, { FormatInterop }, { FormatSample }, libraryFile] = await Promise.all([
      import(pathToFileURL(join(generated, 'interop_pb.js')).href),
      import(pathToFileURL(join(generated, 'interop_dubbo.js')).href),
      import(pathToFileURL(join(generated, 'wire_dubbo.js')).href),
      import(pathToFileURL(join(generated, 'formats_dubbo.js')).href),
      import(pathToFileURL(join(generated, 'formats_pb.js')).href),
      readFile(join(directory, 'classpath.txt'), 'utf8')
    ])
    const libraries = libraryFile.trim().split(delimiter)
    assert.ok(
      libraries.some((jar) => basename(jar) === `dubbo-${runtimeVersion}.jar`),
      `Dubbo ${runtimeVersion} is missing from the Java fixture classpath`
    )
    const classpath = [join(directory, 'classes'), ...libraries].join(delimiter)
    const hessian = await verifyRuntime(classpath, runtimeVersion, version, modules, expectedSha256)
    if (process.env.DUBBO_TEST_TRIPLE_CODECS === '1' && runtimeVersion !== version) {
      const classes = join(directory, 'classes')
      execFileSync(executable('javac'), ['-proc:none', '-cp', classpath, '-d', classes,
        join(source, 'src/codec/Base64Codec.java')], { stdio: 'inherit', timeout: 30000 })
      const spi = join(classes, 'META-INF/dubbo')
      await mkdir(spi, { recursive: true })
      await writeFile(join(spi, 'org.apache.dubbo.rpc.protocol.tri.TripleCodec'),
        'base64=org.apache.dubbo.js.interop.Base64Codec\n')
    }
    return { directory, classpath, Payload, TripleInterop, WireInterop, FormatInterop, FormatSample, hessian }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}
