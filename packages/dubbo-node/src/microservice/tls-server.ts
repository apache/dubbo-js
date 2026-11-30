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

import { createPrivateKey, randomBytes, X509Certificate } from 'node:crypto'
import { createSecureServer } from 'node:http2'
import type { SecureServerOptions } from 'node:http2'
import { createSecureContext } from 'node:tls'
import type { TLSSocket } from 'node:tls'
import { Code, DubboError } from '@apachedubbo/dubbo'
import type { NodeHandlerFn } from '../node-universal-handler.js'

const preface = Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n')

type Pem = string | Buffer

/** Credentials for the listener's default TLS context. */
export type TlsIdentity = { passphrase?: string } & (
  | { key: Pem; cert: Pem; pfx?: never }
  | { pfx: Pem; key?: never; cert?: never }
)

// Dubbo Java can start HTTP/2 over an authenticated TLS connection without ALPN.
export function createTripleSecureServer(options: SecureServerOptions, handler: NodeHandlerFn) {
  const server = createSecureServer(options, handler)
  const pending = new Set<TLSSocket>()
  // Preserve the native HTTP/1.1 and HTTP/2 listener, including its session settings
  // and connection tracking. Detect the preface only when no ALPN was negotiated.
  const listeners = server.rawListeners('secureConnection') as Array<(socket: TLSSocket) => void>
  const accept = (socket: TLSSocket) => {
    for (const listener of listeners) listener.call(server, socket)
  }
  for (const listener of listeners) server.off('secureConnection', listener)
  server.on('secureConnection', (socket: TLSSocket) => {
    if (!server.listening) {
      socket.destroy()
    } else if (socket.alpnProtocol !== false) {
      accept(socket)
    } else {
      pending.add(socket)
      detectProtocol(socket, options.unknownProtocolTimeout ?? 10_000, (http2) => {
        pending.delete(socket)
        if (http2 === undefined || !server.listening) {
          socket.destroy()
          return
        }
        if (http2) socket.alpnProtocol = 'h2'
        accept(socket)
      })
    }
  })
  return {
    server,
    rotateIdentity(identity: TlsIdentity): void {
      const credentials = validateIdentity(identity)
      const next: SecureServerOptions = {
        ...options,
        ...credentials,
        privateKeyIdentifier: undefined,
        privateKeyEngine: undefined,
        ticketKeys: randomBytes(48)
      }
      try {
        // Node copies options into the server before constructing the context.
        createSecureContext(next)
      } catch (cause) {
        throw new DubboError('invalid TLS credentials', Code.InvalidArgument, undefined, undefined, cause)
      }
      server.setSecureContext(next)
    },
    closePending: () => {
      for (const socket of pending) socket.destroy()
    }
  }
}

function validateIdentity(identity: TlsIdentity): Pick<SecureServerOptions, 'key' | 'cert' | 'pfx' | 'passphrase'> {
  const { key, cert, pfx, passphrase } = identity ?? {}
  if (pfx !== undefined) {
    if (pfx?.length && key === undefined && cert === undefined)
      return { key, cert, pfx, passphrase }
  } else if (key?.length && cert?.length) {
    try {
      if (new X509Certificate(cert).checkPrivateKey(createPrivateKey({ key, passphrase })))
        return { key, cert, pfx, passphrase }
    } catch (cause) {
      throw new DubboError('invalid TLS credentials', Code.InvalidArgument, undefined, undefined, cause)
    }
  }
  throw new DubboError('TLS rotation requires a matching certificate and key or a PFX bundle', Code.InvalidArgument)
}

function detectProtocol(
  socket: TLSSocket,
  timeoutMs: number,
  done: (http2?: boolean) => void
): void {
  const bytes = Buffer.allocUnsafe(preface.length)
  let length = 0
  const timer = setTimeout(abandon, timeoutMs).unref()

  function cleanup() {
    clearTimeout(timer)
    socket.off('readable', inspect)
    socket.off('close', abandon)
    socket.off('end', abandon)
    socket.off('error', abandon)
  }

  function abandon() {
    cleanup()
    done()
  }

  function inspect() {
    const size = Math.min(preface.length - length, socket.readableLength)
    if (size === 0) return
    const chunk = socket.read(size) as Buffer | null
    if (!chunk) return
    chunk.copy(bytes, length)
    const next = length + chunk.length
    const http2 = chunk.equals(preface.subarray(length, next))
    length = next
    if (http2 && length < preface.length) return
    cleanup()
    socket.unshift(bytes.subarray(0, length))
    done(http2)
  }

  socket.once('close', abandon)
  socket.once('end', abandon)
  socket.once('error', abandon)
  socket.on('readable', inspect)
}
