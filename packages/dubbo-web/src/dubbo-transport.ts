// Copyright 2021-2023 Buf Technologies, Inc.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//      http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import type {
  AnyMessage,
  BinaryReadOptions,
  BinaryWriteOptions,
  JsonReadOptions,
  JsonValue,
  JsonWriteOptions,
  MethodInfo,
  PartialMessage,
  ServiceType,
} from "@bufbuild/protobuf";
import { Message, MethodIdempotency, MethodKind } from "@bufbuild/protobuf";
import type {
  Interceptor,
  StreamResponse,
  Transport,
  UnaryRequest,
  UnaryResponse,
} from "@apachedubbo/dubbo";
import { appendHeaders, Code, DubboError } from "@apachedubbo/dubbo";
import {
  createClientMethodSerializers,
  createConsumerCallMetrics,
  type CommonTransportOptions,
  createMethodUrl,
  getJsonOptions,
  encodeEnvelope,
  readAllBytes,
  requestHeadersWithTimeout,
  runStreamingCall,
  runUnaryCall,
  validateReadWriteMaxBytes,
} from "@apachedubbo/dubbo/protocol";
import {
  endStreamFlag,
  endStreamFromJson,
  errorFromJson,
  requestHeader,
  trailerDemux,
  transformConnectPostToGetRequest,
  validateResponse,
} from "@apachedubbo/dubbo/protocol-triple";
import { assertFetchApi } from "./assert-fetch-api.js";
import {
  iterateFetchBody,
  openFetchEnvelopeReader,
  validateFetchResponse,
} from "./fetch-body.js";
import type { TripleClientServiceOptions } from '@apachedubbo/dubbo/protocol-triple';

/**
 * Options used to configure the Dubbo transport.
 *
 * See createDubboTransport().
 */
export interface DubboTransportOptions {
  /** Opt in to OpenTelemetry measurements for completed calls. */
  observableOptions?: CommonTransportOptions["observableOptions"];

  /**
   * Base URI for all HTTP requests.
   *
   * Requests will be made to <baseUrl>/<package>.<service>/method
   *
   * Example: `baseUrl: "https://example.com/my-api"`
   *
   * This will make a `POST /my-api/my_package.MyService/Foo` to
   * `example.com` via HTTPS.
   *
   * If your API is served from the same domain as your site, use
   * `baseUrl: window.location.origin` or simply "/".
   */
  baseUrl: string;

  /**
   * By default, dubbo-web clients use the JSON format.
   */
  useBinaryFormat?: boolean;

  /**
   * Controls what the fetch client will do with credentials, such as
   * Cookies. The default value is "same-origin". For reference, see
   * https://fetch.spec.whatwg.org/#concept-request-credentials-mode
   */
  credentials?: RequestCredentials;

  /**
   * Interceptors that should be applied to all calls running through
   * this transport. See the Interceptor type for details.
   */
  interceptors?: Interceptor[];

  /**
   * Options for the JSON format.
   * By default, unknown fields are ignored.
   */
  jsonOptions?: Partial<JsonReadOptions & JsonWriteOptions>;

  /**
   * Options for the binary wire format.
   */
  binaryOptions?: Partial<BinaryReadOptions & BinaryWriteOptions>;

  /**
   * Maximum decoded response body size for unary calls, and maximum payload
   * size of each streaming frame (including EndStreamResponse). When omitted,
   * frames may be up to 2^32-1 bytes and native Fetch buffers unary responses.
   */
  readMaxBytes?: number;

  /**
   * Maximum serialized request message size, before framing or GET encoding.
   * Defaults to 2^32-1 bytes.
   */
  writeMaxBytes?: number;

  /**
   * Optional override of the fetch implementation used by the transport.
   */
  fetch?: typeof globalThis.fetch;

  /**
   * Controls whether or not Dubbo GET requests should be used when
   * available, on side-effect free methods. Defaults to false.
   */
  useHttpGet?: boolean;
}

/**
 * Create a Transport for the Dubbo protocol, which makes unary and
 * server-streaming methods available to web browsers. It uses the fetch
 * API to make HTTP requests.
 */
export function createDubboTransport(
  options: DubboTransportOptions
): Transport {
  assertFetchApi();
  const metrics = createConsumerCallMetrics(options.observableOptions, "connect");
  const useBinaryFormat = options.useBinaryFormat ?? false;
  const fetch = options.fetch ?? globalThis.fetch;
  const boundUnaryResponse = options.readMaxBytes !== undefined;
  const limits = validateReadWriteMaxBytes(
    options.readMaxBytes,
    options.writeMaxBytes,
    undefined
  );

  function readBody(response: Response, signal: AbortSignal): Promise<Uint8Array> {
    // Fetch exposes decoded bytes, so the wire Content-Length is not a hint.
    return readAllBytes(
      iterateFetchBody(response.body, signal),
      limits.readMaxBytes
    );
  }

  async function readJson(
    response: Response,
    signal: AbortSignal,
    useBodyReader: boolean
  ): Promise<JsonValue> {
    if (useBodyReader) {
      const bytes = await readBody(response, signal);
      return JSON.parse(new TextDecoder().decode(bytes)) as JsonValue;
    }
    return (await response.json()) as JsonValue;
  }

  return {
    async unary<
      I extends Message<I> = AnyMessage,
      O extends Message<O> = AnyMessage
    >(
      service: ServiceType,
      method: MethodInfo<I, O>,
      signal: AbortSignal | undefined,
      timeoutMs: number | undefined,
      header: HeadersInit | undefined,
      message: PartialMessage<I>,
      serviceOptions?: TripleClientServiceOptions
    ): Promise<UnaryResponse<I, O>> {
      // Native Fetch connects a pending body read to the request signal.
      // With a custom implementation, manage the reader when the call can end early.
      const useBodyReader =
        boundUnaryResponse ||
        (options.fetch !== undefined &&
          (signal !== undefined ||
            timeoutMs !== undefined ||
            Boolean(options.interceptors?.length)));
      const { normalize, serialize, parse } = createClientMethodSerializers(
        method,
        useBinaryFormat,
        options.jsonOptions,
        options.binaryOptions,
        limits
      );
      return await runUnaryCall<I, O>({
        interceptors: options.interceptors,
        signal,
        timeoutMs,
        req: {
          stream: false,
          service,
          method,
          url: createMethodUrl(options.baseUrl, service, method),
          init: {
            method: "POST",
            credentials: options.credentials ?? "same-origin",
            redirect: "error",
            mode: "cors",
          },
          header: requestHeader(
            method.kind,
            useBinaryFormat,
            timeoutMs,
            header,
            serviceOptions
          ),
          message: normalize(message),
        },
        onComplete: metrics?.(service.typeName, method.name, serviceOptions),
        next: async (req: UnaryRequest<I, O>): Promise<UnaryResponse<I, O>> => {
          const useGet =
            options.useHttpGet === true &&
            method.idempotency === MethodIdempotency.NoSideEffects;
          let body: BodyInit | null = null;
          if (useGet) {
            req = transformConnectPostToGetRequest(
              req,
              serialize(req.message),
              useBinaryFormat
            );
          } else {
            body = serialize(req.message);
          }
          const response = await fetch(req.url, {
            ...req.init,
            headers: requestHeadersWithTimeout(req.header, "tri-service-timeout", req.signal),
            signal: req.signal,
            body,
          });
          const { isUnaryError, unaryError } = validateFetchResponse(
            response,
            req.signal,
            (status, headers) => validateResponse(method.kind, status, headers)
          );
          if (isUnaryError) {
            throw errorFromJson(
              await readJson(response, req.signal, useBodyReader),
              appendHeaders(...trailerDemux(response.headers)),
              unaryError
            );
          }
          const [demuxedHeader, demuxedTrailer] = trailerDemux(
            response.headers
          );

          return <UnaryResponse<I, O>>{
            stream: false,
            service,
            method,
            header: demuxedHeader,
            message: useBinaryFormat
              ? parse(
                  useBodyReader
                    ? await readBody(response, req.signal)
                    : new Uint8Array(await response.arrayBuffer())
                )
              : method.O.fromJson(
                  await readJson(response, req.signal, useBodyReader),
                  getJsonOptions(options.jsonOptions)
                ),
            trailer: demuxedTrailer,
          };
        },
      });
    },

    async stream<
      I extends Message<I> = AnyMessage,
      O extends Message<O> = AnyMessage
    >(
      service: ServiceType,
      method: MethodInfo<I, O>,
      signal: AbortSignal | undefined,
      timeoutMs: number | undefined,
      header: HeadersInit | undefined,
      input: AsyncIterable<I>,
      serviceOptions?: TripleClientServiceOptions
    ): Promise<StreamResponse<I, O>> {
      if (method.kind !== MethodKind.ServerStreaming) {
        throw new DubboError(
          "the browser transport supports only unary and server-streaming RPCs",
          Code.Unimplemented
        );
      }
      const { serialize, parse } = createClientMethodSerializers(
        method,
        useBinaryFormat,
        options.jsonOptions,
        options.binaryOptions,
        limits
      );

      async function* parseResponseBody(
        { reader, close }: ReturnType<typeof openFetchEnvelopeReader>,
        trailerTarget: Headers
      ) {
        let endStreamReceived = false;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const { flags, data } = value;
            if (endStreamReceived) {
              throw new DubboError(
                "protocol error: received extra data after EndStreamResponse",
                Code.InvalidArgument
              );
            }
            if ((flags & endStreamFlag) === endStreamFlag) {
              endStreamReceived = true;
              const endStream = endStreamFromJson(data);
              if (endStream.error) {
                throw endStream.error;
              }
              endStream.metadata.forEach((value, key) =>
                trailerTarget.set(key, value)
              );
              continue;
            }
            yield parse(data);
          }
        } finally {
          close();
        }
        if (!endStreamReceived) {
          throw "missing EndStreamResponse";
        }
      }

      async function createRequestBody(
        input: AsyncIterable<I>
      ): Promise<Uint8Array> {
        const r = await input[Symbol.asyncIterator]().next();
        if (r.done == true) {
          throw "missing request message";
        }
        return encodeEnvelope(0, serialize(r.value));
      }
      return await runStreamingCall<I, O>({
        interceptors: options.interceptors,
        timeoutMs,
        signal,
        req: {
          stream: true,
          service,
          method,
          url: createMethodUrl(options.baseUrl, service, method),
          init: {
            method: "POST",
            credentials: options.credentials ?? "same-origin",
            redirect: "error",
            mode: "cors",
          },
          header: requestHeader(
            method.kind,
            useBinaryFormat,
            timeoutMs,
            header,
            serviceOptions
          ),
          message: input,
        },
        onComplete: metrics?.(service.typeName, method.name, serviceOptions),
        next: async (req) => {
          const body = await createRequestBody(req.message);
          const fRes = await fetch(req.url, {
            ...req.init,
            headers: requestHeadersWithTimeout(req.header, "tri-service-timeout", req.signal),
            signal: req.signal,
            body,
          });
          validateFetchResponse(
            fRes,
            req.signal,
            (status, headers) =>
              validateResponse(method.kind, status, headers)
          );
          if (fRes.body === null) {
            throw "missing response body";
          }
          const trailer = new Headers();
          const reader = openFetchEnvelopeReader(
            fRes.body,
            req.signal,
            endStreamFlag,
            limits.readMaxBytes
          );
          const res: StreamResponse<I, O> = {
            ...req,
            header: fRes.headers,
            trailer,
            message: parseResponseBody(reader, trailer),
          };
          return res;
        },
      });
    },
  };
}
