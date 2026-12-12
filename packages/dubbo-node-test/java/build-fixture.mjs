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
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, delimiter, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { executable } from '../src/helpers/executable.mjs'

const source = fileURLToPath(new URL('.', import.meta.url))

export async function buildJavaFixture(version, runtimeVersion = version) {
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
    const generated = join(directory, 'js')
    await mkdir(generated, { recursive: true })
    await writeFile(join(directory, 'package.json'), '{"type":"module"}')
    execFileSync(
      executable('protoc'),
      [
        '-I',
        'src/main/proto',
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
        'src/main/proto/wire.proto'
      ],
      { cwd: source, stdio: 'inherit' }
    )
    const [{ Payload }, { TripleInterop }, { WireInterop }, libraryFile] = await Promise.all([
      import(pathToFileURL(join(generated, 'interop_pb.js')).href),
      import(pathToFileURL(join(generated, 'interop_dubbo.js')).href),
      import(pathToFileURL(join(generated, 'wire_dubbo.js')).href),
      readFile(join(directory, 'classpath.txt'), 'utf8')
    ])
    const libraries = libraryFile.trim().split(delimiter)
    assert.ok(
      libraries.some((jar) => basename(jar) === `dubbo-${runtimeVersion}.jar`),
      `Dubbo ${runtimeVersion} is missing from the Java fixture classpath`
    )
    const classpath = [join(directory, 'classes'), ...libraries].join(delimiter)
    return { directory, classpath, Payload, TripleInterop, WireInterop }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}
