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
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import { cors, createPromiseClient } from '@apachedubbo/dubbo'
import { createTripleTransport, dubboNodeAdapter, Http2SessionManager } from '@apachedubbo/dubbo-node'
import { codec } from './codec.mjs'

// This function is bundled together with the generated stub and the actual Web SDK.
// All requests use the browser's own Fetch and CORS implementation.
async function browserMain({ TripleInterop, createPromiseClient, createDubboTransport, createGrpcWebTransport, endpoints, options, type, origin, webTypes }) {
  const calls = []
  const codec = {
    contentType: type,
    serialize: message => new TextEncoder().encode(btoa(String.fromCharCode(...message.toBinary()))),
    parse: (message, bytes) => message.fromBinary(Uint8Array.from(atob(new TextDecoder().decode(bytes)), c => c.charCodeAt(0)))
  }
  for (const [peer, baseUrl] of Object.entries(endpoints)) {
    const http = createDubboTransport({ baseUrl, codecs: [codec], contentType: type })
    const types = [type, 'application/json', 'application/proto']
    if (peer === 'js') types.push(...webTypes)
    for (const contentType of types) {
      const transport = webTypes.includes(contentType) ? createGrpcWebTransport({ baseUrl, contentType }) : http
      const client = createPromiseClient(TripleInterop, transport, options)
      const request = async (denied) => {
        let responseType
        const reply = await client.unary({ text: '跨域', count: 9007199254740993n }, {
          timeoutMs: 5000,
          contentType,
          headers: denied ? { 'x-not-allowed': 'no' } : {},
          onHeader: headers => { responseType = headers.get('content-type')?.split(';')[0] }
        })
        return [peer, responseType, reply.text, String(reply.count)]
      }
      try {
        if (location.origin !== origin) {
          const blocked = await request(false).then(() => false, () => true)
          if (!blocked) throw new Error('unlisted origin received a reply')
          calls.push(peer)
          break
        }
        if (contentType === type) {
          const blocked = await request(true).then(() => false, () => true)
          if (!blocked) throw new Error('disallowed request reached the provider')
        }
        calls.push(await request(false))
      } catch (error) {
        throw new Error(peer + ' ' + contentType + ' ' + error.message)
      }
    }
  }
  return { calls, browser: navigator.userAgent }
}

export async function verifyBrowser({ java, listen, close, freePort, TripleInterop, buildDirectory, options }) {
  const profile = await mkdtemp(join(tmpdir(), 'triple-browser-'))
  const local = port => 'http://127.0.0.1:' + port
  let bundle, browser, provider, manager, timer, deniedUrl
  const webTypes = ['application/grpc-web+proto', 'application/grpc-web+json']
  const reports = []
  function servePage(allowed) {
    let resolve
    reports.push(new Promise(done => { resolve = done }))
    return createServer(async (req, res) => {
      if (req.url === '/result' && req.method === 'POST') {
        let result = ''
        for await (const chunk of req) result += chunk
        res.end()
        resolve(result)
      } else if (req.url === '/client.js') {
        res.writeHead(200, { 'content-type': 'text/javascript' }).end(bundle)
      } else {
        const iframe = allowed ? `<iframe src="${deniedUrl}"></iframe>` : ''
        res.writeHead(200, { 'content-type': 'text/html' }).end(iframe + '<script src="/client.js"></script>')
      }
    })
  }
  const page = servePage(true)
  const denied = servePage(false)
  let nodeCalls = 0
  const preflights = []
  const handler = dubboNodeAdapter({
    codecs: [codec],
    routes: router => router.service(TripleInterop, {
      unary(input) {
        nodeCalls++
        return { text: 'js:' + input.text, count: input.count }
      }
    }, { ...options, contentTypes: ['application/grpc+proto', 'application/json', 'application/proto', codec.contentType, ...webTypes] })
  })
  let origin
  const node = createServer((req, res) => {
    if (req.headers.origin !== origin) return res.writeHead(403).end()
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Vary', 'Origin')
    res.setHeader('Access-Control-Expose-Headers', cors.exposedHeaders.join(','))
    if (req.method === 'OPTIONS') {
      preflights.push(req.headers['access-control-request-headers'])
      res.setHeader('Access-Control-Allow-Methods', cors.allowedMethods.join(','))
      res.setHeader('Access-Control-Allow-Headers', cors.allowedHeaders.join(','))
      res.setHeader('Access-Control-Max-Age', '0')
      return res.writeHead(204).end()
    }
    handler(req, res)
  })
  try {
    origin = local(await listen(page))
    deniedUrl = local(await listen(denied))
    const nodePort = await listen(node)
    const javaPort = await freePort()
    provider = java('provider-cors', javaPort, origin)
    await provider.waitFor('JAVA_READY')
    const endpoints = { js: local(nodePort), java: local(javaPort) }
    const preflight = await fetch(endpoints.java + '/' + TripleInterop.typeName + '/Unary', {
      method: 'OPTIONS',
      headers: {
        origin, 'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type,tri-protocol-version,tri-service-group,tri-service-timeout,tri-service-version'
      }
    })
    assert.equal(preflight.headers.get('access-control-allow-origin'), origin,
      JSON.stringify([preflight.status, Object.fromEntries(preflight.headers), (await preflight.text()).slice(0, 240)]))
    const config = JSON.stringify({ endpoints, options, type: codec.contentType, origin, webTypes })
    const result = await build({
      write: false, bundle: true, platform: 'browser', target: 'es2020',
      stdin: {
        resolveDir: join(buildDirectory, 'js'),
        contents: `
          import { TripleInterop } from './interop_dubbo.js'
          import { createPromiseClient } from '@apachedubbo/dubbo'
          import { createDubboTransport, createGrpcWebTransport } from '@apachedubbo/dubbo-web'
          const send = data => fetch('/result', { method: 'POST', body: JSON.stringify(data) });
          (${browserMain.toString()})({ TripleInterop, createPromiseClient, createDubboTransport, createGrpcWebTransport, ...${config} })
            .then(send, error => send({ error: String(error) }))
        `
      }
    })
    bundle = result.outputFiles[0].contents
    const chrome = process.env.CHROME_BIN || (process.platform === 'darwin'
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome')
    browser = spawn(chrome, [
      '--headless', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
      '--user-data-dir=' + profile, origin
    ], { stdio: 'ignore' })
    const [report, rejected] = await Promise.race([
      Promise.all(reports).then(values => values.map(value => JSON.parse(value))),
      once(browser, 'exit').then(([code]) => { throw new Error('Chrome exited before sending results: ' + code) }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Browser timed out')), 30000) })
    ])
    assert.equal(rejected.error, undefined, rejected.error)
    assert.deepEqual(rejected.calls, ['js', 'java'])
    assert.equal(report.error, undefined, report.error)
    assert.match(report.browser, /Chrome\//)
    assert.deepEqual(report.calls, ['js', 'java'].flatMap(peer =>
      [codec.contentType, 'application/json', 'application/proto', ...(peer === 'js' ? webTypes : [])].map(type =>
        [peer, type, peer + ':跨域', '9007199254740993'])))
    assert.ok(preflights.some(headers => headers.includes('x-not-allowed')))
    assert.ok(preflights.some(headers => headers.includes('tri-service-group') && headers.includes('content-type')))
    assert.equal(nodeCalls, 3 + webTypes.length)
    manager = new Http2SessionManager(endpoints.java)
    const direct = createPromiseClient(TripleInterop, createTripleTransport({ baseUrl: endpoints.java, sessionManager: manager }), options)
    assert.equal((await direct.unary({ text: 'wire-calls' }, { timeoutMs: 5000 })).count, 3n)
  } finally {
    clearTimeout(timer)
    manager?.abort()
    if (browser?.pid && browser.exitCode === null && browser.signalCode === null) {
      const exited = once(browser, 'exit')
      browser.kill()
      await exited
    }
    await provider?.stop()
    await Promise.all([page, denied, node].filter(server => server.listening).map(server => close(server)))
    await rm(profile, { recursive: true, force: true, maxRetries: 4 })
  }
}
