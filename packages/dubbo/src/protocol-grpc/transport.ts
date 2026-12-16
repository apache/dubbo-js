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
import { requestHeaderWithCompression } from "./request-header.js";
import { headerGrpcStatus } from "./headers.js";
import type { CallOptions } from "../call-options.js";
import { wrapperMedia, wrapperHeader, resolveTransportFormat, checkContentType, checkUserContentType } from "../protocol/content-type.js";
import { validateResponseWithCompression } from "./validate-response.js";
import { validateTrailer } from "./validate-trailer.js";
import { Code } from "../code.js";
import { DubboError } from "../dubbo-error.js";
import type {
  UnaryResponse,
  UnaryRequest,
  StreamResponse,
  StreamRequest,
} from "../interceptor.js";
import {
  pipe,
  createAsyncIterable,
  transformSerializeEnvelope,
  transformCompressEnvelope,
  transformJoinEnvelopes,
  pipeTo,
  transformSplitEnvelope,
  transformDecompressEnvelope,
  transformParseEnvelope,
  transformNormalizeMessage,
} from "../protocol/async-iterable.js";
import { createMethodUrl } from "../protocol/create-method-url.js";
import { compressedFlag } from "../protocol/compression.js";
import { runUnaryCall, runStreamingCall } from "../protocol/run-call.js";
import { createConsumerCallMetrics } from "../protocol/rpc-metrics.js";
import { createClientSerializationCache } from "../protocol/serialization.js";
import type { CommonTransportOptions } from "../protocol/transport-options.js";
import type { Transport } from "../transport.js";
import type { TripleClientServiceOptions } from "../protocol-triple/client-service-options.js";

/**
 * Create a Transport for the gRPC protocol.
 */
export function createTransport(defaults: CommonTransportOptions): Transport {
  const serializers = createClientSerializationCache(defaults);
  const metrics = createConsumerCallMetrics(defaults.metrics, "grpc");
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
      input: PartialMessage<I>,
      serviceOptions?: TripleClientServiceOptions,
      call?: CallOptions
    ): Promise<UnaryResponse<I, O>> {
      const opt = call?.contentType === undefined ? defaults : {
        ...defaults, ...resolveTransportFormat("grpc", call, defaults.useBinaryFormat),
      };
      if (opt.explicitContentType) {
        checkUserContentType("grpc", header, opt.useBinaryFormat);
      }
      const serialization = serializers(method);
      const wrapper = serviceOptions?.javaWrapper;
      const requestHeaders = requestHeaderWithCompression(
        opt.useBinaryFormat, timeoutMs, header, opt.acceptCompression, opt.sendCompression, serviceOptions
      );
      if (wrapper) {
        const supplied = new Headers(header).get("content-type");
        if (!opt.useBinaryFormat || (supplied && wrapperMedia(supplied) !== wrapper))
          throw new DubboError("invalid Java Wrapper Content-Type", Code.InvalidArgument);
        requestHeaders.set("content-type", wrapperHeader(wrapper));
      }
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
          header: requestHeaders,
          message: input instanceof method.I ? input : new method.I(input),
        },
        onComplete: metrics?.(service.typeName, method.name, serviceOptions),
        next: async (req: UnaryRequest<I, O>): Promise<UnaryResponse<I, O>> => {
          if (wrapper && wrapperMedia(req.header.get("content-type")) !== wrapper)
            throw new DubboError("unexpected Java Wrapper request Content-Type", Code.InvalidArgument);
          if (opt.explicitContentType) {
            checkContentType("grpc", req.header, opt.useBinaryFormat, "request");
          }
          const uRes = await opt.httpClient({
            url: req.url,
            method: "POST",
            header: req.header,
            timeoutHeader: "grpc-timeout",
            signal: req.signal,
            dispatch: serviceOptions?.dispatch,
            body: pipe(
              createAsyncIterable([req.message]),
              transformSerializeEnvelope(
                serialization.getI(opt.useBinaryFormat)
              ),
              transformCompressEnvelope(
                opt.sendCompression,
                opt.compressMinBytes,
                req.signal
              ),
              transformJoinEnvelopes(),
              {
                propagateDownStreamError: true,
              }
            ),
          });
          const { compression, foundStatus } = validateResponseWithCompression(
            opt.acceptCompression,
            uRes.status,
            uRes.header
          );
          if (opt.explicitContentType && !foundStatus) {
            checkContentType("grpc", uRes.header, opt.useBinaryFormat, "response");
          }
          if (wrapper && !foundStatus && wrapperMedia(uRes.header.get("content-type")) !== wrapper)
            throw new DubboError("unexpected Java Wrapper response Content-Type", Code.DataLoss, uRes.header);
          const message = await pipeTo(
            uRes.body,
            transformSplitEnvelope(opt.readMaxBytes, compressedFlag),
            transformDecompressEnvelope(
              compression ?? null,
              opt.readMaxBytes,
              req.signal
            ),
            transformParseEnvelope<O>(serialization.getO(opt.useBinaryFormat)),
            async (iterable) => {
              let message: O | undefined;
              for await (const chunk of iterable) {
                assertMessageAllowed(foundStatus);
                if (message !== undefined) {
                  throw new DubboError(
                    "protocol error: received extra output message for unary method",
                    Code.InvalidArgument
                  );
                }
                message = chunk;
              }
              return message;
            },
            { propagateDownStreamError: false }
          );
          validateTrailer(uRes.trailer, uRes.header);
          if (message === undefined) {
            throw new DubboError(
              "protocol error: missing output message for unary method",
              Code.InvalidArgument
            );
          }
          return <UnaryResponse<I, O>>{
            stream: false,
            service,
            method,
            header: uRes.header,
            message,
            trailer: uRes.trailer,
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
        ...defaults, ...resolveTransportFormat("grpc", call, defaults.useBinaryFormat),
      };
      if (opt.explicitContentType) {
        checkUserContentType("grpc", header, opt.useBinaryFormat);
      }
      const serialization = serializers(method);
      const record = metrics?.(service.typeName, method.name, serviceOptions);
      const onStreamComplete = serviceOptions?.onStreamComplete;
      return runStreamingCall<I, O>({
        interceptors: opt.interceptors,
        signal,
        timeoutMs,
        req: {
          stream: true,
          service,
          method,
          url: createMethodUrl(opt.baseUrl, service, method),
          init: {},
          header: requestHeaderWithCompression(
            opt.useBinaryFormat,
            timeoutMs,
            header,
            opt.acceptCompression,
            opt.sendCompression,
            serviceOptions
          ),
          message: input,
        },
        onComplete: onStreamComplete
          ? (code, error) => {
              onStreamComplete(code, error);
              record?.(code);
            }
          : record,
        next: async (req: StreamRequest<I, O>, onBodyError) => {
          if (opt.explicitContentType) {
            checkContentType("grpc", req.header, opt.useBinaryFormat, "request");
          }
          const uRes = await opt.httpClient({
            url: req.url,
            method: "POST",
            header: req.header,
            timeoutHeader: "grpc-timeout",
            signal: req.signal,
            dispatch: serviceOptions?.dispatch,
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
          const { compression, foundStatus } = validateResponseWithCompression(
            opt.acceptCompression,
            uRes.status,
            uRes.header
          );
          if (opt.explicitContentType && !foundStatus) {
            checkContentType("grpc", uRes.header, opt.useBinaryFormat, "response");
          }
          if (!foundStatus) {
            uRes.onBodyError?.((error) => {
              // A received gRPC status still goes through protocol validation.
              if (!uRes.trailer.has(headerGrpcStatus)) onBodyError(error);
            });
          }
          const res: StreamResponse<I, O> = {
            ...req,
            header: uRes.header,
            trailer: uRes.trailer,
            message: pipe(
              uRes.body,
              transformSplitEnvelope(opt.readMaxBytes, compressedFlag),
              transformDecompressEnvelope(
                compression ?? null,
                opt.readMaxBytes,
                req.signal
              ),
              transformParseEnvelope(serialization.getO(opt.useBinaryFormat)),
              async function* (iterable) {
                for await (const message of iterable) {
                  assertMessageAllowed(foundStatus);
                  yield message;
                }
                validateTrailer(uRes.trailer, uRes.header);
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

function assertMessageAllowed(foundStatus: boolean): void {
  if (foundStatus) {
    throw new DubboError(
      "protocol error: extra data for trailers-only response",
      Code.InvalidArgument
    );
  }
}
