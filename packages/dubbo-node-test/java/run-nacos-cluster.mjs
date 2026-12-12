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
import { execFile, execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, openSync } from 'node:fs'
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile
} from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { executable } from '../src/helpers/executable.mjs'

const run = promisify(execFile)
const root = fileURLToPath(new URL('../../../', import.meta.url))
const host = '127.0.0.1'
const namespace = 'dubbo-interop'
const users = ['nacos', 'runtime', 'writer', 'java']
const credentials = Object.fromEntries(
  users.map((user) => [user, randomBytes(20).toString('hex')])
)
const databasePassword = randomBytes(20).toString('hex')
const tokenSecret = randomBytes(48).toString('base64')
const serverIdentity = randomBytes(20).toString('hex')
const secrets = [
  ...Object.values(credentials),
  databasePassword,
  tokenSecret,
  serverIdentity
]
const abort = new AbortController()
const processes = []

function startProcess(command, args, options) {
  const child = spawn(command, args, { ...options, detached: true })
  let failure
  let stopped = false
  child.once('error', (error) => (failure = error))
  const exit = new Promise((resolve) => {
    child.once('close', (code, signal) => {
      stopped = true
      resolve({ code, signal, failure })
    })
  })
  const terminate = (signal) => {
    if (!child.pid || stopped) return
    try {
      process.kill(-child.pid, signal)
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
  }
  const managed = {
    exit,
    async stop() {
      terminate('SIGTERM')
      const timer = setTimeout(() => terminate('SIGKILL'), 4000).unref()
      try {
        await exit
      } finally {
        clearTimeout(timer)
      }
    }
  }
  processes.push(managed)
  return managed
}

async function until(description, work, timeoutMs = 50_000) {
  const deadline = Date.now() + timeoutMs
  let cause
  do {
    abort.signal.throwIfAborted()
    try {
      return await work()
    } catch (error) {
      cause = error
    }
    await delay(500, undefined, { signal: abort.signal })
  } while (Date.now() < deadline)
  throw new Error(description + ' did not become ready', { cause })
}

async function checkPort(port) {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  await new Promise((resolve) => server.close(resolve))
}

function origin(port) {
  return `http://${host}:${port}/nacos/v3`
}

async function api(port, path, { method = 'GET', params, token } = {}) {
  const url = new URL(origin(port) + path)
  if (method !== 'POST' && params) url.search = new URLSearchParams(params)
  const response = await fetch(url, {
    method,
    headers: token ? { accessToken: token } : undefined,
    body: method === 'POST' ? new URLSearchParams(params) : undefined,
    signal: AbortSignal.timeout(2500)
  })
  const result = await response.json().catch(() => ({}))
  if (!response.ok || (typeof result.code === 'number' && result.code !== 0))
    throw new Error(
      `${method} ${path} via ${port} returned HTTP ${
        response.status
      }, Nacos code ${result.code ?? 'unknown'}`
    )
  return result
}

async function login(port, username) {
  const { accessToken } = await api(port, '/auth/user/login', {
    method: 'POST',
    params: { username, password: credentials[username] }
  })
  assert.ok(accessToken, `Missing Nacos token for ${username} via ${port}`)
  return accessToken
}

async function provisionAccounts(ports) {
  const [primary] = ports
  const post = (path, params, token) =>
    api(primary, path, { method: 'POST', params, token })
  await post('/auth/user/admin', { password: credentials.nacos })
  const admin = await until('Nacos admin login', () => login(primary, 'nacos'))
  await post(
    '/admin/core/namespace',
    { namespaceId: namespace, namespaceName: namespace },
    admin
  )
  for (const [username, access] of [
    ['runtime', 'r'],
    ['writer', 'w'],
    ['java', 'rw']
  ]) {
    const role = 'DUBBO_' + username
    await post(
      '/auth/user',
      { username, password: credentials[username] },
      admin
    )
    await post('/auth/role', { role, username }, admin)
    if (username !== 'writer') {
      for (const group of ['DEFAULT_GROUP', 'LEFT', 'RIGHT']) {
        await post(
          '/auth/permission',
          {
            role,
            resource: `${namespace}:${group}:naming/*`,
            action: 'rw'
          },
          admin
        )
      }
    }
    await post(
      '/auth/permission',
      {
        role,
        resource: `${namespace}:*:config/*`,
        action: access
      },
      admin
    )
  }
  await Promise.all(
    ports.map((port) =>
      until(`Scoped credentials on Nacos ${port}`, async () => {
        const token = await login(port, 'runtime')
        await api(port, '/client/ns/instance/list', {
          params: { namespaceId: namespace, serviceName: 'startup-probe' },
          token
        })
      })
    )
  )
}

async function waitForNamingReplication(ports) {
  const [primary] = ports
  const token = await login(primary, 'runtime')
  const path = '/client/ns/instance'
  const service = {
    serviceName: 'dubbo-interop-bootstrap-probe',
    namespaceId: namespace,
    groupName: 'DEFAULT_GROUP'
  }
  const instance = {
    ...service,
    ip: host,
    port: '50001',
    clusterName: 'DEFAULT',
    ephemeral: 'true'
  }
  async function present(port) {
    const { data } = await api(port, path + '/list', { params: service, token })
    assert.ok(Array.isArray(data), `Missing Naming snapshot on Nacos ${port}`)
    return data.some(({ ip, port }) => ip === host && port === Number(instance.port))
  }
  // HTTP readiness can succeed before peers have loaded their Naming snapshots.
  try {
    await until('Nacos Naming replication', async () => {
      await api(primary, path, { method: 'POST', params: instance, token })
      assert.ok((await Promise.all(ports.map(present))).every(Boolean))
    })
  } finally {
    await api(primary, path, { method: 'DELETE', params: instance, token })
  }
}

async function startMember(directory, home, port, peers, databasePort) {
  const member = join(directory, String(port))
  const conf = join(member, 'conf')
  await mkdir(conf, { recursive: true })
  await writeFile(join(conf, 'cluster.conf'), peers.join('\n') + '\n')
  await writeFile(
    join(conf, 'application.properties'),
    [
      'spring.sql.init.platform=postgresql',
      'db.num=1',
      `db.url.0=jdbc:postgresql://${host}:${databasePort}/nacoslab?connectTimeout=2&socketTimeout=4`,
      'db.user=nacoslab',
      'db.password=' + databasePassword,
      'db.pool.config.driverClassName=org.postgresql.Driver',
      'db.pool.config.connectionTestQuery=SELECT 1',
      'db.pool.config.maximumPoolSize=12',
      'db.pool.config.minimumIdle=2',
      'nacos.core.auth.enabled=true',
      'nacos.core.auth.admin.enabled=true',
      'nacos.core.auth.plugin.nacos.token.secret.key=' + tokenSecret,
      'nacos.core.auth.server.identity.key=dubbo-js-test',
      'nacos.core.auth.server.identity.value=' + serverIdentity
    ].join('\n') + '\n',
    { mode: 0o600 }
  )
  const log = join(member, 'boot.log')
  const fd = openSync(log, 'w')
  try {
    return {
      log,
      port,
      ...startProcess(
        'java',
        [
          '-Xms180m',
          '-Xmx440m',
          '-XX:ActiveProcessorCount=4',
          '--add-opens=java.base/java.lang=ALL-UNNAMED',
          '--add-opens=java.base/java.lang.reflect=ALL-UNNAMED',
          '--add-opens=java.base/java.util=ALL-UNNAMED',
          '-Dnacos.standalone=false',
          '-Dnacos.deployment.type=merged',
          '-Dnacos.server.ip=' + host,
          '-Dnacos.inetutils.ip-address=' + host,
          '-Dnacos.remote.grpc.listen.ip=' + host,
          '-Dserver.address=' + host,
          '-Dnacos.home=' + member,
          '-Dloader.path=' + join(home, 'plugins'),
          '-Dnacos.server.main.port=' + port,
          '-Dnacos.console.port=' + (port + 200),
          '-jar',
          join(home, 'target', 'nacos-server.jar'),
          '--spring.config.additional-location=' +
            pathToFileURL(conf + '/').href,
          '--logging.config=' + join(home, 'conf', 'nacos-logback.xml')
        ],
        { cwd: member, stdio: ['ignore', fd, fd] }
      )
    }
  } finally {
    closeSync(fd)
  }
}

function testEnvironment(peers) {
  const [primary, ...backups] = peers
  const address = `nacos://${primary}?namespace=${namespace}&backup=${backups.join(
    ','
  )}`
  const env = {
    ...process.env,
    DUBBO_NACOS_ADDRESS: address + '&nacosApiVersion=v3',
    DUBBO_NACOS_JAVA_ADDRESS: address
  }
  delete env.DUBBO_ZOOKEEPER_ADDRESS
  if (!env.DUBBO_JAVA_RUNTIME_VERSION) delete env.DUBBO_JAVA_RUNTIME_VERSION
  for (const [prefix, user] of [
    ['ADMIN', 'nacos'],
    ['RUNTIME', 'runtime'],
    ['WRITER', 'writer'],
    ['JAVA', 'java']
  ]) {
    env[`DUBBO_NACOS_${prefix}_USERNAME`] = user
    env[`DUBBO_NACOS_${prefix}_PASSWORD`] = credentials[user]
  }
  return env
}

async function main() {
  const nacosHome = process.env.DUBBO_NACOS_HOME
  assert.ok(
    nacosHome,
    'Set DUBBO_NACOS_HOME to an extracted Nacos 3.2.x distribution'
  )
  const home = resolve(nacosHome)
  await access(join(home, 'target', 'nacos-server.jar'))
  const schema = await readFile(join(home, 'conf', 'pg-schema.sql'), 'utf8')
  // Nacos 3.2.0 seeds the administrator role without a user. Let the API
  // initialize the administrator with fresh credentials for this fixture.
  const bootstrapSchema = `${schema}
DELETE FROM "roles" WHERE "username" = 'nacos' AND "role" = 'ROLE_ADMIN';
`
  const base = Number(process.env.DUBBO_NACOS_FIXTURE_PORT ?? 19010)
  assert.ok(
    Number.isInteger(base) && base > 1024 && base + 1021 < 65536,
    'Invalid DUBBO_NACOS_FIXTURE_PORT'
  )
  const ports = [base, base + 10, base + 20]
  const peers = ports.map((port) => `${host}:${port}`)
  await Promise.all(
    ports
      .flatMap((port) => [port, port + 200, port + 1000, port + 1001])
      .map(checkPort)
  )

  const directory = await mkdtemp(join(tmpdir(), 'dubbo-js-nacos-'))
  const databaseId = join(directory, 'postgres.cid')
  const members = []
  let database
  try {
    const started = await run(
      'docker',
      [
        'run',
        '--rm',
        '--detach',
        '--name',
        basename(directory),
        '--cidfile',
        databaseId,
        '-e',
        'POSTGRES_DB=nacoslab',
        '-e',
        'POSTGRES_USER=nacoslab',
        '-e',
        'POSTGRES_PASSWORD',
        '-p',
        `${host}::5432`,
        process.env.DUBBO_NACOS_POSTGRES_IMAGE || 'postgres:16-alpine'
      ],
      {
        env: { ...process.env, POSTGRES_PASSWORD: databasePassword },
        timeout: 120_000
      }
    )
    database = started.stdout.trim()
    const binding = await run('docker', ['port', database, '5432/tcp'])
    const databasePort = Number(binding.stdout.trim().split(':').at(-1))
    assert.ok(Number.isInteger(databasePort) && databasePort > 0)
    await until('PostgreSQL', () =>
      run(
        'docker',
        [
          'exec',
          database,
          'pg_isready',
          '-h',
          host,
          '-U',
          'nacoslab',
          '-d',
          'nacoslab'
        ],
        { timeout: 3000 }
      )
    )
    execFileSync(
      executable('docker'),
      [
        'exec',
        '-i',
        database,
        'psql',
        '-v',
        'ON_ERROR_STOP=1',
        '-U',
        'nacoslab',
        '-d',
        'nacoslab'
      ],
      { input: bootstrapSchema, timeout: 30_000 }
    )

    for (const port of ports)
      members.push(
        await startMember(directory, home, port, peers, databasePort)
      )
    await Promise.all(
      members.map(({ port, exit }) =>
        Promise.race([
          until(`Nacos member ${port}`, () =>
            api(port, '/admin/core/state/readiness')
          ),
          exit.then(({ code, signal, failure }) => {
            throw (
              failure ??
              new Error(`Nacos member ${port} exited with ${signal ?? code}`)
            )
          })
        ])
      )
    )
    await provisionAccounts(ports)
    await waitForNamingReplication(ports)
    console.log('Authenticated Nacos cluster is ready')
    const args = process.argv.slice(2)
    const test = args.length
      ? startProcess(
          process.execPath,
          ['--test', ...args, 'packages/dubbo-node-test/java/discovery.mjs'],
          {
            cwd: root,
            env: testEnvironment(peers),
            stdio: 'inherit'
          }
        )
      : startProcess(
          'npm',
          ['run', 'test:interop', '--workspace=@apachedubbo/dubbo-node-test'],
          {
            cwd: root,
            env: testEnvironment(peers),
            stdio: 'inherit'
          }
        )
    const stopTest = () => void test.stop()
    abort.signal.addEventListener('abort', stopTest, { once: true })
    try {
      if (abort.signal.aborted) stopTest()
      const { code, signal, failure } = await test.exit
      if (failure) throw failure
      assert.equal(code, 0, `Dubbo interop test exited with ${signal ?? code}`)
    } finally {
      abort.signal.removeEventListener('abort', stopTest)
    }
  } catch (error) {
    for (const { log } of members) {
      const output = await readFile(log, 'utf8').catch(() => '')
      let tail = output.split('\n').slice(-35).join('\n')
      for (const secret of secrets) tail = tail.replaceAll(secret, '[redacted]')
      if (tail) console.error(log + '\n' + tail)
    }
    throw error
  } finally {
    abort.abort()
    try {
      await Promise.all(processes.map((member) => member.stop()))
    } finally {
      try {
        database ??= (await readFile(databaseId, 'utf8').catch(() => '')).trim()
        if (database)
          await run('docker', ['stop', database], { timeout: 20_000 })
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    }
  }
}

process.once('SIGINT', () => abort.abort(new Error('Interrupted by SIGINT')))
process.once('SIGTERM', () => abort.abort(new Error('Interrupted by SIGTERM')))
await main()
