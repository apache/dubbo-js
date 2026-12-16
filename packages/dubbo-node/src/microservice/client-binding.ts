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

import { serialize, deserialize } from 'node:v8'
import { Code, DubboError, createClient } from '@apachedubbo/dubbo'
import type { wrapperMedia, registerTripleCodecs } from '@apachedubbo/dubbo/protocol'
import type { CallCompletion, IdlContentType, ClientRequestDispatch } from '@apachedubbo/dubbo/protocol'
import type { Transport } from '@apachedubbo/dubbo'
import { MethodIdempotency } from '@bufbuild/protobuf'
import type { ServiceType } from '@bufbuild/protobuf'
import { Headers as LocalHeaders } from 'headers-polyfill'
import { javaEncoding } from '../java-encoding.js'
import type { CallAdapter } from './policy-options.js'
import { hessianLimits } from '../hessian-options.js'
import type {
  JavaInterface,
  JavaInterfaceClient,
  JavaInterfaceClientOptions,
  JavaUnaryMethod
} from '../java-interface-client.js'
import { adaptiveLoadHeader } from './adaptive-load.js'
import type { Connection } from './connections.js'
import type { ServiceSubscription } from './discovery.js'
import type { ServiceEndpoint } from './metadata.js'
import type {
  DubboCallOptions,
  ReferenceConfig,
  JavaReferenceConfig,
  DubboOptions
} from './runtime-options.js'

export const backgroundRetry = Symbol('failback retry')
export type RetryOptions = DubboCallOptions & { [backgroundRetry]?: { lastOrigin?: string; job?: string } }

export interface Invocation {
  method: string
  wireMethod?: string
  timeoutMs?: number
  signal?: AbortSignal
  options?: DubboCallOptions
  arguments?: readonly unknown[]
  unary: boolean
  snapshotReplay?: () => (options: RetryOptions) => Promise<unknown>
  protobuf?: {
    request(): Uint8Array
    reply(value: unknown, binary: boolean): unknown
    encode(response: unknown): Uint8Array
  }
  hold?: boolean
  declaredIdempotent?: boolean
}

export interface CallAttempt {
  contentType?: IdlContentType
  javaWrapper?: ReturnType<typeof wrapperMedia>
  endpoint: ServiceEndpoint
  path: string
  connection: Connection
  signal: AbortSignal
  timeoutMs: number
  headers: Headers
  dispatch: ClientRequestDispatch
  onStreamComplete?: CallCompletion
  feedback?: AdaptiveResponse
}

export interface RoutedReference {
  release(): void
  ready(options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<void>
  endpoints(): readonly ServiceEndpoint[]
  watch: ServiceSubscription['watch']
  limits?: ReferenceConfig
  invoke<T>(invocation: Invocation, call: (attempt: CallAttempt) => Promise<T>): Promise<T>
}
type RouteFor = (descriptorName: string, options: ReferenceConfig | JavaReferenceConfig) => RoutedReference

export function bindIdl<T extends ServiceType>(
  service: T,
  options: ReferenceConfig,
  adapt: CallAdapter,
  routeFor: RouteFor,
  codecs: ReturnType<typeof registerTripleCodecs>
) {
  const reference = routeFor(service.typeName, options)
  const methodNames = new Map(Object.entries(service.methods).map(([name, method]) => [method.name, name]))
  const transport: Transport = {
    unary: (descriptor, method, signal, timeout, _header, input, _service, call) =>
      reference.invoke(
        {
          method: methodNames.get(method.name) ?? method.name,
          wireMethod: method.name,
          timeoutMs: timeout,
          signal,
          options:
            call && backgroundRetry in call
              ? (call as DubboCallOptions)
              : adapt(methodNames.get(method.name) ?? method.name, call),
          arguments: [input instanceof method.I ? input : new method.I(input)],
          snapshotReplay: () => {
            const bytes = (input instanceof method.I ? input : new method.I(input)).toBinary()
            return (next) =>
              transport.unary(
                descriptor,
                method,
                next.signal,
                next.timeoutMs,
                next.headers,
                method.I.fromBinary(bytes) as typeof input,
                _service,
                next
              )
          },
          unary: true,
          protobuf: {
            request: () => (input instanceof method.I ? input : new method.I(input)).toBinary(),
            reply: (value, binary) => ({
              service: descriptor,
              method,
              stream: false,
              header: new LocalHeaders(),
              trailer: new LocalHeaders(),
              message: binary
                ? method.O.fromBinary(value as Uint8Array)
                : new method.O(value as ConstructorParameters<typeof method.O>[0])
            }),
            encode: (response) => (response as { message: { toBinary(): Uint8Array } }).message.toBinary()
          },
          declaredIdempotent:
            method.idempotency === MethodIdempotency.NoSideEffects ||
            method.idempotency === MethodIdempotency.Idempotent
        },
        ({ endpoint, path, connection, signal, timeoutMs, headers, dispatch, feedback, contentType }) => {
          const routed = {
            ...descriptor,
            typeName: path
          }
          return captureAdaptiveFeedback(
            connection
              .transportFor(contentType, codecs, reference.limits)
              .unary(routed, method, signal, timeoutMs, headers, input, {
                serviceGroup: endpoint.service.group,
                serviceVersion: endpoint.service.version,
                dispatch
              }),
            feedback
          )
        }
      ),
    stream: (descriptor, method, signal, timeout, _header, input, _service, call) =>
      reference.invoke(
        {
          method: methodNames.get(method.name) ?? method.name,
          wireMethod: method.name,
          timeoutMs: timeout,
          signal,
          options:
            call && backgroundRetry in call
              ? (call as DubboCallOptions)
              : adapt(methodNames.get(method.name) ?? method.name, call),
          unary: false,
          hold: true
        },
        ({
          endpoint,
          path,
          connection,
          signal,
          timeoutMs,
          headers,
          dispatch,
          onStreamComplete,
          feedback,
          contentType
        }) => {
          const routed = {
            ...descriptor,
            typeName: path
          }
          return captureAdaptiveFeedback(
            connection
              .transportFor(contentType, undefined, reference.limits)
              .stream(routed, method, signal, timeoutMs, headers, input, {
                serviceGroup: endpoint.service.group,
                serviceVersion: endpoint.service.version,
                dispatch,
                onStreamComplete
              }),
            feedback
          )
        }
      )
  }
  return { ...reference, client: createClient(service, transport) }
}

export function bindJava<M extends Record<string, JavaUnaryMethod<readonly unknown[], unknown>>>(
  service: JavaInterface<M>,
  options: JavaReferenceConfig,
  adapt: CallAdapter,
  routeFor: RouteFor,
  connectionDefaults?: DubboOptions['connection']
) {
  const encoding = javaEncoding(options)
  if (options.httpVersion && (options.httpVersion === '1.1') !== (encoding === 'http-json'))
    throw new DubboError('Java encoding conflicts with httpVersion', Code.InvalidArgument)
  if ('hessian' in options && options.hessian) hessianLimits(options.hessian)
  const reference = routeFor(service.name, { ...options, encoding } as JavaReferenceConfig)
  const client: Record<string, (...args: unknown[]) => Promise<unknown>> = Object.create(null)
  for (const [name, method] of Object.entries(service.methods)) {
    client[name] = async (...args) => {
      const count = method.parameterTypes.length
      if (args.length < count || args.length > count + 1) {
        throw new DubboError(`expected ${count} Java arguments`, Code.InvalidArgument)
      }
      const raw = args[count] as DubboCallOptions | undefined
      const call = raw && backgroundRetry in raw ? raw : adapt(name, raw)
      const values = args.slice(0, count)
      return reference.invoke(
        {
          method: name,
          wireMethod: method.method,
          timeoutMs: call?.timeoutMs,
          signal: call?.signal,
          options: call,
          arguments: values,
          snapshotReplay: () => {
            const bytes = serialize(values)
            return (next) => client[name](...deserialize(bytes), next)
          },
          unary: true
        },
        ({
          endpoint,
          path,
          connection,
          signal,
          timeoutMs,
          headers,
          dispatch,
          feedback,
          javaWrapper,
          contentType
        }) => {
          const common = {
            baseUrl: endpoint.url,
            group: endpoint.service.group,
            version: endpoint.service.version,
            dispatch,
            readMaxBytes: options.readMaxBytes ?? connectionDefaults?.readMaxBytes,
            writeMaxBytes: options.writeMaxBytes ?? connectionDefaults?.writeMaxBytes
          }
          const route = {
            ...service,
            name: path
          }
          let clientOptions: JavaInterfaceClientOptions
          if (encoding === 'http-json') {
            clientOptions = {
              ...common,
              encoding: 'http-json',
              nodeOptions: connection.httpOptions
            }
          } else {
            clientOptions = {
              ...common,
              encoding: 'wrapper',
              contentType: javaWrapper,
              serialization: 'serialization' in options ? options.serialization : undefined,
              hessian: 'hessian' in options ? options.hessian : undefined,
              sessionManager: connection.manager
            }
          }
          const remote = service.open(route, clientOptions)
          const rpc = remote[name] as (...values: unknown[]) => Promise<unknown>
          return rpc(...values, {
            ...call,
            signal,
            headers,
            timeoutMs,
            contentType: javaWrapper ?? contentType,
            ...(feedback && {
              onHeader: (header: Headers) => {
                const received = adaptiveHeaderFeedback(header)
                feedback.read = () => received
                call?.onHeader?.(header)
              },
              onTrailer: (trailer: Headers) => {
                const received = trailer.get(adaptiveLoadHeader)
                if (received !== null) feedback.read = () => received
                call?.onTrailer?.(trailer)
              }
            })
          })
        }
      )
    }
  }
  return { ...reference, client: client as JavaInterfaceClient<M, DubboCallOptions> }
}

export interface AdaptiveResponse {
  read?: () => string | null
}

function adaptiveHeaderFeedback(header: Pick<Headers, 'get'>): string | null {
  return header.get(`trailer-${adaptiveLoadHeader}`) ?? header.get(adaptiveLoadHeader)
}

function captureAdaptiveFeedback<T extends { header: Pick<Headers, 'get'>; trailer: Pick<Headers, 'get'> }>(
  pending: Promise<T>,
  feedback: AdaptiveResponse | undefined
): Promise<T> {
  if (!feedback) return pending
  return pending.then((response) => {
    feedback.read = () => response.trailer.get(adaptiveLoadHeader) ?? adaptiveHeaderFeedback(response.header)
    return response
  })
}
