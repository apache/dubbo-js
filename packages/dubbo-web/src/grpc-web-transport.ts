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

import type { MethodKind } from "@bufbuild/protobuf";
import type {
  AnyMessage,
  BinaryReadOptions,
  BinaryWriteOptions,
  JsonReadOptions,
  JsonWriteOptions,
  MethodInfo,
  PartialMessage,
  ServiceType,
} from "@bufbuild/protobuf";
import { Message } from "@bufbuild/protobuf";
import { Code, DubboError } from "@apachedubbo/dubbo";
import type {
  Interceptor,
  StreamResponse,
  Transport,
  UnaryRequest,
  UnaryResponse,
} from "@apachedubbo/dubbo";
import {
  checkContentType,
  checkUserContentType,
  resolveTransportFormat,
  type GrpcWebContentType,
  createClientMethodSerializers,
  createConsumerCallMetrics,
  type CommonTransportOptions,
  createMethodUrl,
  encodeEnvelope,
  requestHeadersWithTimeout,
  runStreamingCall,
  runUnaryCall,
  validateReadWriteMaxBytes,
} from "@apachedubbo/dubbo/protocol";
import {
  parseContentType,
  requestHeader,
  trailerFlag,
  trailerParse,
  validateResponse,
  validateTrailer,
} from "@apachedubbo/dubbo/protocol-grpc-web";
import type { CallOptions } from "@apachedubbo/dubbo";
import type { TripleClientServiceOptions } from "@apachedubbo/dubbo/protocol-triple";
import { assertFetchApi } from "./assert-fetch-api.js";
import {
  createServerStreamingCodec,
  openFetchEnvelopeReader,
  validateFetchResponse,
} from "./fetch-body.js";

/**
 * Options used to configure the gRPC-web transport.
 *
 * See createGrpcWebTransport().
 */
export interface GrpcWebTransportOptions {
  /** Opt in to OpenTelemetry measurements for completed calls. */
  metrics?: CommonTransportOptions["metrics"];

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
   * By default, clients use the binary format for gRPC-web, because
   * not all gRPC-web implementations support JSON.
   */
  useBinaryFormat?: boolean;

  /** Explicit gRPC-Web message format. */
  contentType?: GrpcWebContentType;

  /**
   * Interceptors that should be applied to all calls running through
   * this transport. See the Interceptor type for details.
   */
  interceptors?: Interceptor[];

  /**
   * Controls what the fetch client will do with credentials, such as
   * Cookies. The default value is "same-origin". For reference, see
   * https://fetch.spec.whatwg.org/#concept-request-credentials-mode
   */
  credentials?: RequestCredentials;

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
   * Maximum payload size of each response frame, including trailers.
   * Defaults to 2^32-1 bytes.
   */
  readMaxBytes?: number;

  /**
   * Maximum serialized request message size before framing.
   * Defaults to 2^32-1 bytes.
   */
  writeMaxBytes?: number;

  /**
   * Optional override of the fetch implementation used by the transport.
   */
  fetch?: typeof globalThis.fetch;
}

/**
 * Create a Transport for the gRPC-web protocol. The protocol encodes
 * trailers in the response body and makes unary and server-streaming
 * methods available to web browsers. It uses the fetch API to make
 * HTTP requests.
 *
 * Note that this transport does not implement the grpc-web-text format,
 * which applies base64 encoding to the request and response bodies to
 * support reading streaming responses from an XMLHttpRequest.
 */
export function createGrpcWebTransport(
  options: GrpcWebTransportOptions
): Transport<GrpcWebContentType, GrpcWebContentType, MethodKind.Unary | MethodKind.ServerStreaming> {
  assertFetchApi();
  const metrics = createConsumerCallMetrics(options.metrics, "grpc-web");
  const defaults = resolveTransportFormat(
    "grpc-web", options, true
  );
  const fetch = options.fetch ?? globalThis.fetch;
  const limits = validateReadWriteMaxBytes(
    options.readMaxBytes,
    options.writeMaxBytes,
    undefined
  );
  function validateResponseHeaders(status: number, headers: Headers, useBinaryFormat: boolean) {
    const result = validateResponse(status, headers);
    if (result.foundStatus) return result;

    const contentType = headers.get("content-type");
    const format = parseContentType(contentType);
    if (!format || format.text || format.binary !== useBinaryFormat) {
      throw new DubboError(
        `unexpected gRPC-Web response Content-Type: ${contentType ?? "(missing)"}`,
        Code.InvalidArgument,
        headers
      );
    }
    return result;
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
      header: Headers,
      message: PartialMessage<I>,
      serviceOptions?: TripleClientServiceOptions,
      call?: CallOptions
    ): Promise<UnaryResponse<I, O>> {
      const { useBinaryFormat, explicitContentType } = call?.contentType === undefined
        ? defaults : resolveTransportFormat("grpc-web", call, defaults.useBinaryFormat);
      if (explicitContentType) checkUserContentType("grpc-web", header, useBinaryFormat);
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
          header: requestHeader(useBinaryFormat, timeoutMs, header, serviceOptions),
          message: normalize(message),
        },
        onComplete: metrics?.(service.typeName, method.name, serviceOptions),
        next: async (req: UnaryRequest<I, O>): Promise<UnaryResponse<I, O>> => {
          if (explicitContentType) {
            checkContentType("grpc-web", req.header, useBinaryFormat, "request");
          }
          const body = encodeEnvelope(0, serialize(req.message));
          const response = await fetch(req.url, {
            ...req.init,
            headers: requestHeadersWithTimeout(req.header, "grpc-timeout", req.signal),
            signal: req.signal,
            body,
          });
          const { foundStatus } = validateFetchResponse(
            response,
            req.signal,
            (status, headers) => validateResponseHeaders(status, headers, useBinaryFormat)
          );
          if (!response.body) {
            throw "missing response body";
          }
          const { reader, close } = openFetchEnvelopeReader(
            response.body,
            req.signal,
            trailerFlag,
            limits.readMaxBytes
          );
          let trailer: Headers | undefined;
          let message: O | undefined;
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (foundStatus) {
                throw new DubboError(
                  "protocol error: extra data for trailers-only response",
                  Code.InvalidArgument
                );
              }
              const { flags, data } = value;
              if (flags === trailerFlag) {
                if (trailer !== undefined) {
                  throw "extra trailer";
                }
                // An error response may carry trailers as its only frame.
                trailer = trailerParse(data);
                continue;
              }
              if (trailer !== undefined) {
                throw new DubboError(
                  "protocol error: received extra message after trailer",
                  Code.InvalidArgument
                );
              }
              if (message !== undefined) {
                throw "extra message";
              }
              message = parse(data);
            }
          } finally {
            close();
          }
          if (trailer === undefined) {
            throw "missing trailer";
          }
          validateTrailer(trailer);
          if (message === undefined) {
            throw "missing message";
          }
          return <UnaryResponse<I, O>>{
            stream: false,
            header: response.headers,
            message,
            trailer,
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
      serviceOptions?: TripleClientServiceOptions,
      call?: CallOptions
    ): Promise<StreamResponse<I, O>> {
      const { useBinaryFormat, explicitContentType } = call?.contentType === undefined
        ? defaults : resolveTransportFormat("grpc-web", call, defaults.useBinaryFormat);
      if (explicitContentType) checkUserContentType("grpc-web", header, useBinaryFormat);
      const codec = createServerStreamingCodec(method, useBinaryFormat, options, limits);

      async function* parseResponseBody(
        { reader, close }: ReturnType<typeof openFetchEnvelopeReader>,
        foundStatus: boolean,
        trailerTarget: Headers
      ) {
        let trailerReceived = false;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            // A grpc-status in headers means trailers-only, even for status 0.
            if (foundStatus) {
              throw "extra data for trailers-only";
            }
            const { flags, data } = value;
            if ((flags & trailerFlag) === trailerFlag) {
              if (trailerReceived) {
                throw "extra trailer";
              }
              trailerReceived = true;
              const trailer = trailerParse(data);
              validateTrailer(trailer);
              trailer.forEach((value, key) => trailerTarget.set(key, value));
              continue;
            }
            if (trailerReceived) {
              throw "extra message";
            }
            yield codec.parse(data);
          }
        } finally {
          close();
        }
        if (!foundStatus && !trailerReceived) {
          throw "missing trailer";
        }
      }

      return await runStreamingCall<I, O>({
        interceptors: options.interceptors,
        signal,
        timeoutMs,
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
          header: requestHeader(useBinaryFormat, timeoutMs, header, serviceOptions),
          message: input,
        },
        onComplete: metrics?.(service.typeName, method.name, serviceOptions),
        next: async (req) => {
          if (explicitContentType) {
            checkContentType("grpc-web", req.header, useBinaryFormat, "request");
          }
          const body = await codec.encodeRequest(req.message);
          const fRes = await fetch(req.url, {
            ...req.init,
            headers: requestHeadersWithTimeout(req.header, "grpc-timeout", req.signal),
            signal: req.signal,
            body,
          });
          const { foundStatus } = validateFetchResponse(
            fRes,
            req.signal,
            (status, headers) => validateResponseHeaders(status, headers, useBinaryFormat)
          );
          if (!fRes.body) {
            throw "missing response body";
          }
          const trailer = new Headers();
          const reader = openFetchEnvelopeReader(
            fRes.body,
            req.signal,
            trailerFlag,
            limits.readMaxBytes
          );
          const res: StreamResponse<I, O> = {
            ...req,
            header: fRes.headers,
            trailer,
            message: parseResponseBody(reader, foundStatus, trailer),
          };
          return res;
        },
      });
    },
  };
}
