/*
 * Licensed to the Apache Software Foundation (ASF) under one
 * or more contributor license agreements. See the NOTICE file
 * distributed with this work for additional information
 * regarding copyright ownership. The ASF licenses this file
 * to you under the Apache License, Version 2.0 (the
 * "License"); you may not use this file except in compliance
 * with the License. You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing,
 * software distributed under the License is distributed on an
 * "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY
 * KIND, either express or implied. See the License for the
 * specific language governing permissions and limitations
 * under the License.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

process.chdir(fileURLToPath(new URL('../', import.meta.url)))
const [command = 'candidate', requested] = process.argv.slice(2)
const registry = 'https://registry.npmjs.org'
const out = 'dist/release'
const read = (file) => JSON.parse(readFileSync(file, 'utf8'))
const workspaces = read('package.json').workspaces.map((dir) => ({
  dir,
  pkg: read(dir + '/package.json')
}))
// Keep runtime dependencies first. A new public workspace needs explicit review.
const packages = [
  'dubbo-observable',
  'dubbo',
  'dubbo-node',
  'dubbo-web',
  'dubbo-express',
  'dubbo-fastify',
  'dubbo-next',
  'protoc-gen-apache-dubbo-es',
  'protoc-gen-apache-dubbo-web'
].map((name) => '@apachedubbo/' + name)
const manifests = new Map(
  workspaces.filter(({ pkg }) => !pkg.private).map((w) => [w.pkg.name, w])
)
assert.deepEqual(new Set(manifests.keys()), new Set(packages))
const version = manifests.get(packages[0]).pkg.version
const semver = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/
assert.match(version, semver)
const tag = 'dubbo3-' + version
if (process.env.GITHUB_REF_TYPE === 'tag') {
  assert.equal(process.env.GITHUB_REF_NAME, tag)
}

if (command === 'set-version') assert.match(requested, semver)
for (const { pkg } of workspaces) {
  if (!pkg.private) {
    if (command === 'set-version') pkg.version = requested
    else assert.equal(pkg.version, version, pkg.name)
  }
  for (const section of [
    'dependencies',
    'peerDependencies',
    'devDependencies'
  ]) {
    for (const name of Object.keys(pkg[section] ?? {})) {
      if (!name.startsWith('@apachedubbo/')) continue
      assert.ok(manifests.has(name), name)
      if (command === 'set-version') pkg[section][name] = requested
      else assert.equal(pkg[section][name], version, pkg.name + ' -> ' + name)
    }
  }
}
if (command === 'set-version') {
  for (const { dir, pkg } of workspaces) {
    writeFileSync(dir + '/package.json', JSON.stringify(pkg, null, 2) + '\n')
  }
}

const run = (bin, args) => execFileSync(bin, args, { stdio: 'inherit' })
// Use the npm CLI shipped with the running Node installation for every step.
const npmCli = join(
  dirname(process.execPath),
  process.platform === 'win32' ? 'node_modules/npm/bin/npm-cli.js' : 'npm'
)
const runNpm = (args, options = { stdio: 'inherit' }) =>
  execFileSync(process.execPath, [npmCli, ...args], options)
const filename = (name) =>
  name.slice(1).replace('/', '-') + '-' + version + '.tgz'
const hash = (file, format) =>
  createHash('sha512')
    .update(readFileSync(out + '/' + file))
    .digest(format)

function build() {
  mkdirSync('dist', { recursive: true })
  mkdirSync(out)
  const source = 'apache-dubbo-js-' + version
  run('git', [
    'archive',
    '--format=zip',
    '--prefix=' + source + '/',
    '-o',
    out + '/' + source + '-src.zip',
    'HEAD'
  ])
  const selectors = packages.map((name) => '--workspace=' + name)
  runNpm(['run', 'clean', ...selectors])
  for (const name of packages) {
    runNpm(['run', 'build', '--workspace=' + name])
    const { dir } = manifests.get(name)
    for (const file of ['LICENSE', 'NOTICE']) {
      copyFileSync(file, dir + '/dist/' + file)
    }
  }
  const packs = JSON.parse(
    runNpm(
      [
        'pack',
        '--ignore-scripts',
        '--json',
        '--pack-destination',
        out,
        ...selectors
      ],
      { encoding: 'utf8' }
    )
  )
  assert.deepEqual(new Set(packs.map((p) => p.name)), new Set(packages))
  for (const pack of packs) {
    assert.equal(pack.filename, filename(pack.name))
    const paths = pack.files.map((f) => f.path)
    const { main, types, bin } = manifests.get(pack.name).pkg
    const entrypoints = bin
      ? Object.values(bin)
      : [main, types, 'dist/esm/index.js']
    for (const file of ['dist/LICENSE', 'dist/NOTICE', ...entrypoints]) {
      assert.ok(
        paths.includes(file.replace(/^\.\//, '')),
        pack.name + ': ' + file
      )
    }
    assert.ok(
      paths.every((file) => !file.includes('.spec.')),
      pack.name
    )
  }
  const sums = readdirSync(out)
    .sort()
    .map((file) => hash(file, 'hex') + '  ' + file)
  writeFileSync(out + '/SHA512SUMS', sums.join('\n') + '\n')
  console.log(sums.join('\n'))
}

// Check every package before the first write. A retry may reuse identical bytes.
async function publish() {
  const pending = []
  const conflicts = []
  for (const name of packages) {
    const file = filename(name)
    const integrity = 'sha512-' + hash(file, 'base64')
    const response = await fetch(registry + '/' + name.replace('/', '%2f'), {
      signal: AbortSignal.timeout(30000)
    })
    if (!response.ok && response.status !== 404) {
      throw new Error(name + ': npm returned ' + response.status)
    }
    const existing = response.ok && (await response.json()).versions[version]
    if (!existing) pending.push(file)
    else if (existing.dist.integrity !== integrity) conflicts.push(name)
    else console.log('Identical package already published:', name)
  }
  assert.equal(
    conflicts.length,
    0,
    'Version already in use: ' + conflicts.join(', ')
  )
  const distTag = version.includes('-') ? 'next' : 'latest'
  if (command === 'check') {
    console.log('Pending for ' + distTag, pending)
    return
  }
  assert.equal(process.env.GITHUB_REPOSITORY, 'apache/dubbo-js')
  assert.equal(process.env.GITHUB_REF, 'refs/tags/' + tag)
  assert.equal(process.env.GITHUB_EVENT_NAME, 'workflow_dispatch')
  assert.equal(process.env.GITHUB_ACTIONS, 'true')
  for (const file of pending) {
    runNpm([
      'publish',
      out + '/' + file,
      '--ignore-scripts',
      '--provenance',
      '--access=public',
      '--tag=' + distTag,
      '--registry=' + registry
    ])
  }
}

if (command === 'candidate') build()
else if (command === 'publish' || command === 'check') await publish()
else if (command !== 'set-version') throw new Error('Unknown release command')
