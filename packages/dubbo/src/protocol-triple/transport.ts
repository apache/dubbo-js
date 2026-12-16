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

import type { HeadersInit } from "../call-options.js";
import type {
  AnyMessage,
  Message,
  MethodInfo,
  PartialMessage,
  ServiceType,
} from "@bufbuild/protobuf";
import { registerTripleCodecs, requireTripleCodec, codecSerializers } from "../protocol/triple-codec.js";
import { MethodIdempotency } from "@bufbuild/protobuf";
import { requestHeaderWithCompression } from "./request-header.js";
import { headerUnaryContentLength, headerUnaryEncoding } from "./headers.js";
import type { CallOptions } from "../call-options.js";
import { resolveTransportFormat, checkContentType, checkUserContentType } from "../protocol/content-type.js";
import { validateResponseWithCompression } from "./validate-response.js";
import { trailerDemux } from "./trailer-mux.js";
import { errorFromJsonBytes } from "./error-json.js";
import { createEndStreamSerialization, endStreamFlag } from "./end-stream.js";
import { transformConnectPostToGetRequest } from "./get-request.js";
import type { CommonTransportOptions } from "../protocol/transport-options.js";
import { Code } from "../code.js";
import { DubboError } from "../dubbo-error.js";
import { appendHeaders } from "../http-headers.js";
import type {
  UnaryResponse,
  UnaryRequest,
  StreamResponse,
  StreamRequest,
} from "../interceptor.js";
import {
  createAsyncIterable,
  pipeTo,
  sinkAllBytes,
  pipe,
  transformNormalizeMessage,
  transformSerializeEnvelope,
  transformCompressEnvelope,
  transformJoinEnvelopes,
  transformSplitEnvelope,
  transformDecompressEnvelope,
  transformParseEnvelope,
} from "../protocol/async-iterable.js";
import { createMethodUrl } from "../protocol/create-method-url.js";
import {
  compressedFlag,
  compressWithSignal,
  decompressWithLimit,
} from "../protocol/compression.js";
import { runUnaryCall, runStreamingCall } from "../protocol/run-call.js";
import { createConsumerCallMetrics } from "../protocol/rpc-metrics.js";
import { createClientSerializationCache } from "../protocol/serialization.js";
import type { Transport } from "../transport.js";
import type { TripleClientServiceOptions } from './client-service-options.js';
/**
 * Create a Transport for the Connect protocol.
 */
export function createTransport(defaults: CommonTransportOptions): Transport {
  const serializers = createClientSerializationCache(defaults);
  const codecs = registerTripleCodecs(defaults.codecs);
  if (defaults.customContentType) requireTripleCodec(codecs, defaults.customContentType);
  const metrics = createConsumerCallMetrics(defaults.metrics, "connect");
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
      serviceOptions?: TripleClientServiceOptions,
      call?: CallOptions
    ): Promise<UnaryResponse<I, O>> {
      const opt = call?.contentType === undefined ? defaults : {
        ...defaults, customContentType: undefined, ...resolveTransportFormat("http", call, defaults.useBinaryFormat),
      };
      const custom = opt.customContentType;
      if (opt.explicitContentType) {
        checkUserContentType("http", header, opt.useBinaryFormat, custom);
      }
      const serialization = custom ? codecSerializers(method, requireTripleCodec(codecs, custom), opt) : serializers(method);
      const headers = requestHeaderWithCompression(
        method.kind, opt.useBinaryFormat, timeoutMs, header, opt.acceptCompression, opt.sendCompression, serviceOptions
      );
      if (custom) headers.set("content-type", custom);
      return await runUnaryCall<I, O>({
        interceptors: opt.interceptors,
        signal,
        timeoutMs,
        req: {
          stream: false,
          service,
          method,
          url: createMethodUrl(opt.baseUrl, service, method),
          init: {},
          header: headers,
          message:
            message instanceof method.I ? message : new method.I(message),
        },
        onComplete: metrics?.(service.typeName, method.name, serviceOptions),
        next: async (req: UnaryRequest<I, O>): Promise<UnaryResponse<I, O>> => {
          if (opt.explicitContentType) {
            checkContentType("http", req.header, opt.useBinaryFormat, "request", custom);
          }
          let requestBody = serialization
            .getI(opt.useBinaryFormat)
            .serialize(req.message);
          if (
            opt.sendCompression &&
            requestBody.byteLength > opt.compressMinBytes
          ) {
            requestBody = await compressWithSignal(
              opt.sendCompression,
              requestBody,
              req.signal
            );
            req.header.set(headerUnaryEncoding, opt.sendCompression.name);
          } else {
            req.header.delete(headerUnaryEncoding);
          }
          const useGet =
            !custom && opt.useHttpGet === true &&
            method.idempotency === MethodIdempotency.NoSideEffects;
          let body: AsyncIterable<Uint8Array> | undefined;
          if (useGet) {
            req = transformConnectPostToGetRequest(
              req,
              requestBody,
              opt.useBinaryFormat
            );
          } else {
            body = createAsyncIterable([requestBody]);
          }
          const universalResponse = await opt.httpClient({
            url: req.url,
            method: req.init.method ?? "POST",
            header: req.header,
            timeoutHeader: "tri-service-timeout",
            signal: req.signal,
            body,
          });
          const { compression, isUnaryError, unaryError } =
            validateResponseWithCompression(
              method.kind,
              opt.acceptCompression,
              universalResponse.status,
              universalResponse.header
            );
          if (opt.explicitContentType && !isUnaryError) {
            checkContentType("http", universalResponse.header, opt.useBinaryFormat, "response", custom);
          }
          const [header, trailer] = trailerDemux(universalResponse.header);
          let responseBody = await pipeTo(
            universalResponse.body,
            sinkAllBytes(
              opt.readMaxBytes,
              universalResponse.header.get(headerUnaryContentLength)
            ),
            { propagateDownStreamError: false }
          );
          if (compression) {
            responseBody = await decompressWithLimit(
              compression,
              responseBody,
              opt.readMaxBytes,
              req.signal
            );
          }
          if (isUnaryError) {
            throw errorFromJsonBytes(
              responseBody,
              appendHeaders(header, trailer),
              unaryError
            );
          }
          return <UnaryResponse<I, O>>{
            stream: false,
            service,
            method,
            header,
            message: serialization
              .getO(opt.useBinaryFormat)
              .parse(responseBody),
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
      const opt = call?.contentType === undefined ? defaults : {
        ...defaults, ...resolveTransportFormat("http", call, defaults.useBinaryFormat),
      };
      if (opt.explicitContentType) {
        throw new DubboError("bare HTTP contentType requires a unary method", Code.InvalidArgument);
      }
      const serialization = serializers(method);
      const endStreamSerialization = createEndStreamSerialization(
        opt.jsonOptions
      );
      return runStreamingCall<I, O>({
        interceptors: opt.interceptors,
        signal,
        timeoutMs,
        req: {
          stream: true,
          service,
          method,
          url: createMethodUrl(opt.baseUrl, service, method),
          init: {
            method: "POST",
            redirect: "error",
            mode: "cors",
          },
          header: requestHeaderWithCompression(
            method.kind,
            opt.useBinaryFormat,
            timeoutMs,
            header,
            opt.acceptCompression,
            opt.sendCompression,
            serviceOptions
          ),
          message: input,
        },
        onComplete: metrics?.(service.typeName, method.name, serviceOptions),
        next: async (req: StreamRequest<I, O>) => {
          const uRes = await opt.httpClient({
            url: req.url,
            method: "POST",
            header: req.header,
            timeoutHeader: "tri-service-timeout",
            signal: req.signal,
            body: pipe(
              req.message,
              transformNormalizeMessage(method.I),
              transformSerializeEnvelope(
                serialization.getI(opt.useBinaryFormat)
              ),
              transformCompressEnvelope(
                opt.sendCompression,
                opt.compressMinBytes,
                req.signal
              ),
              transformJoinEnvelopes(),
              { propagateDownStreamError: true }
            ),
          });
          const { compression } = validateResponseWithCompression(
            method.kind,
            opt.acceptCompression,
            uRes.status,
            uRes.header
          );
          const res: StreamResponse<I, O> = {
            ...req,
            header: uRes.header,
            trailer: new Headers(),
            message: pipe(
              uRes.body,
              transformSplitEnvelope(opt.readMaxBytes, compressedFlag | endStreamFlag),
              transformDecompressEnvelope(
                compression ?? null,
                opt.readMaxBytes,
                req.signal
              ),
              transformParseEnvelope(
                serialization.getO(opt.useBinaryFormat),
                endStreamFlag,
                endStreamSerialization
              ),
              async function* (iterable) {
                let endStreamReceived = false;
                for await (const chunk of iterable) {
                  if (chunk.end) {
                    if (endStreamReceived) {
                      throw new DubboError(
                        "protocol error: received extra EndStreamResponse",
                        Code.InvalidArgument
                      );
                    }
                    endStreamReceived = true;
                    if (chunk.value.error) {
                      throw chunk.value.error;
                    }
                    chunk.value.metadata.forEach((value, key) =>
                      res.trailer.set(key, value)
                    );
                    continue;
                  }
                  if (endStreamReceived) {
                    throw new DubboError(
                      "protocol error: received extra message after EndStreamResponse",
                      Code.InvalidArgument
                    );
                  }
                  yield chunk.value;
                }
                if (!endStreamReceived) {
                  throw new DubboError(
                    "protocol error: missing EndStreamResponse",
                    Code.InvalidArgument
                  );
                }
              },
              { propagateDownStreamError: true }
            ),
          };
          return res;
        },
      });
    },
  };
}
