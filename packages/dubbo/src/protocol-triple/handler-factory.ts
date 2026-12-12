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

import type { JsonValue, MethodInfo } from "@bufbuild/protobuf";
import {
  Message,
  MethodIdempotency,
  MethodKind,
  protoBase64,
} from "@bufbuild/protobuf";
import { Code } from "../code.js";
import { DubboError } from "../dubbo-error.js";
import type { MethodImplSpec } from "../implementation.js";
import { createHandlerContext } from "../implementation.js";
import {
  contentTypeStreamJson,
  contentTypeStreamProto,
  contentTypeStreamRegExp,
  contentTypeUnaryJson,
  contentTypeUnaryProto,
  contentTypeUnaryRegExp,
  parseContentType,
  parseEncodingQuery,
} from "./content-type.js";
import type { EndStreamResponse } from "./end-stream.js";
import { createEndStreamSerialization, endStreamFlag } from "./end-stream.js";
import { errorToJsonBytes } from "./error-json.js";
import {
  headerContentType,
  headerStreamAcceptEncoding,
  headerStreamEncoding,
  headerTimeout,
  headerUnaryAcceptEncoding,
  headerUnaryContentLength,
  headerUnaryEncoding,
} from "./headers.js";
import { codeToHttpStatus } from "./http-status.js";
import { parseTimeout } from "./parse-timeout.js";
import {
  paramBase64,
  paramCompression,
  paramEncoding,
  paramMessage,
} from "./query-params.js";
import { trailerMux } from "./trailer-mux.js";
import {
  requireProtocolVersionHeader,
  requireProtocolVersionParam,
} from "./version.js";
import {
  type Compression,
  compressedFlag,
  compressionNegotiate,
  compressWithSignal,
  decompressWithLimit,
} from "../protocol/compression.js";
import {
  type MethodSerializationLookup,
  type Serialization,
  createMethodSerializationLookup,
} from "../protocol/serialization.js";
import {
  type UniversalHandlerOptions,
  validateUniversalHandlerOptions,
} from "../protocol/universal-handler.js";
import {
  type UniversalHandlerFn,
  type UniversalServerRequest,
  type UniversalServerResponse,
  assertByteStreamRequest,
  uResponseMethodNotAllowed,
  uResponseOk,
  uResponseUnsupportedMediaType,
} from "../protocol/universal.js";
import {
  createAsyncIterable,
  pipe,
  readAllBytes,
  transformCatchFinally,
  transformCompressEnvelope,
  transformDecompressEnvelope,
  transformJoinEnvelopes,
  transformParseEnvelope,
  transformPrepend,
  transformSerializeEnvelope,
  transformSplitEnvelope,
  untilFirst,
} from "../protocol/async-iterable.js";
import { customMedia, customType, isCustomType, type CustomContentType } from "../protocol/content-type.js";
import { codecSerializers, registerTripleCodecs, requireTripleCodec } from "../protocol/triple-codec.js";
import { contentTypeMatcher } from "../protocol/content-type-matcher.js";
import { createMethodUrl } from "../protocol/create-method-url.js";
import {
  getSignalDeadline,
  iterateWithSignal,
  runWithSignal,
} from "../protocol/signals.js";
import type { EnvelopedMessage } from "../protocol/envelope.js";
import {
  invokeUnaryImplementation,
  transformInvokeImplementation,
} from "../protocol/invoke-implementation.js";
import type { ProtocolHandlerFactory } from "../protocol/protocol-handler-factory.js";

const protocolName = "connect";
const methodPost = "POST";
const methodGet = "GET";

/**
 * Create a factory that creates Connect handlers.
 */
export function createHandlerFactory(
  options: Partial<UniversalHandlerOptions>
): ProtocolHandlerFactory {
  const opt = validateUniversalHandlerOptions(options);
  const codecs = registerTripleCodecs(opt.codecs);
  const customTypes = opt.contentTypes?.filter(isCustomType) ?? [];
  for (const type of customTypes) requireTripleCodec(codecs, type);
  const endStreamSerialization = createEndStreamSerialization(opt.jsonOptions);

  function fact(spec: MethodImplSpec) {
    let h: UniversalHandlerFn;
    let contentTypeRegExp: RegExp;
    const serialization = createMethodSerializationLookup(
      spec.method,
      opt.binaryOptions,
      opt.jsonOptions,
      opt
    );
    switch (spec.kind) {
      case MethodKind.Unary:
        contentTypeRegExp = contentTypeUnaryRegExp;
        h = createUnaryHandler(opt, spec, serialization, new Map(customTypes.map(type =>
          [type, codecSerializers(spec.method, requireTripleCodec(codecs, type), opt)])));
        break;
      default:
        contentTypeRegExp = contentTypeStreamRegExp;
        h = createStreamHandler(
          opt,
          spec,
          serialization,
          endStreamSerialization
        );
        break;
    }
    const allowedMethods = [methodPost];
    if (spec.method.idempotency === MethodIdempotency.NoSideEffects) {
      allowedMethods.push(methodGet);
    }
    return Object.assign(h, {
      protocolNames: [protocolName],
      supportedContentType: spec.kind === MethodKind.Unary && customTypes.length
        ? contentTypeMatcher(contentTypeRegExp, customMedia) : contentTypeMatcher(contentTypeRegExp),
      allowedMethods,
      requestPath: createMethodUrl("/", spec.service, spec.method),
      service: spec.service,
      method: spec.method,
    });
  }

  fact.protocolName = protocolName;
  return fact;
}

function createUnaryHandler<I extends Message<I>, O extends Message<O>>(
  opt: UniversalHandlerOptions,
  spec: MethodImplSpec<I, O> & { kind: MethodKind.Unary },
  serialization: MethodSerializationLookup<I, O>,
  extensions: ReadonlyMap<CustomContentType, MethodSerializationLookup<I, O>>
) {
  return async function handle(
    req: UniversalServerRequest
  ): Promise<UniversalServerResponse> {
    const isGet = req.method == methodGet;
    if (isGet && spec.method.idempotency != MethodIdempotency.NoSideEffects) {
      return uResponseMethodNotAllowed;
    }
    const queryParams = new URL(req.url).searchParams;
    const compressionRequested = isGet
      ? queryParams.get(paramCompression)
      : req.header.get(headerUnaryEncoding);
    const custom = customType(req.header.get(headerContentType));
    const codec = custom && extensions.get(custom);
    if (custom && (isGet || !codec)) return uResponseUnsupportedMediaType;
    const type = custom ? { binary: true, stream: false } : isGet
      ? parseEncodingQuery(queryParams.get(paramEncoding))
      : parseContentType(req.header.get(headerContentType));
    if (type == undefined || type.stream) {
      return uResponseUnsupportedMediaType;
    }
    const timeout = parseTimeout(
      req.header.get(headerTimeout),
      opt.maxTimeoutMs
    );
    const context = createHandlerContext({
      ...spec,
      requestMethod: req.method,
      protocolName,
      timeoutMs: timeout.timeoutMs ?? opt.defaultTimeoutMs,
      shutdownSignal: opt.shutdownSignal,
      requestSignal: req.signal,
      requestHeader: req.header,
      responseHeader: {
        [headerContentType]: custom ?? (type.binary ? contentTypeUnaryProto : contentTypeUnaryJson),
      },
    });
    const compression = compressionNegotiate(
      opt.acceptCompression,
      compressionRequested,
      req.header.get(headerUnaryAcceptEncoding),
      headerUnaryAcceptEncoding
    );
    let status = uResponseOk.status;
    let rpcStatus: Code | 0 = 0;
    let body: Uint8Array;
    try {
      if (opt.requireConnectProtocolHeader) {
        if (isGet) {
          requireProtocolVersionParam(queryParams);
        } else {
          requireProtocolVersionHeader(req.header);
        }
      }
      // raise compression error to serialize it as a error response
      if (compression.error) {
        throw compression.error;
      }
      // raise timeout parsing error to serialize it as a trailer status
      if (timeout.error) {
        throw timeout.error;
      }
      const reqBody = await runWithSignal(context.signal, () =>
        isGet
          ? readUnaryMessageFromQuery(
              opt,
              compression.request,
              queryParams,
              context.signal
            )
          : readUnaryMessageFromBody(
              opt,
              compression.request,
              req,
              context.signal
            )
      );
      const input = parseUnaryMessage(
        spec.method,
        type.binary,
        codec || serialization,
        reqBody
      );
      const output = await invokeUnaryImplementation(spec, context, input);
      body = (codec || serialization).getO(type.binary).serialize(output);
      if (custom) context.responseHeader.set(headerContentType, custom);
      const compressed = body.byteLength >= opt.compressMinBytes;
      if (compression.response && compressed) {
        body = await compressWithSignal(
          compression.response,
          body,
          context.signal
        );
      }
      if (opt.maxResponseBodySize !== undefined && body.byteLength > opt.maxResponseBodySize) {
        throw new DubboError("response exceeds maxResponseBodySize", Code.ResourceExhausted);
      }
      if (compression.response && compressed) {
        context.responseHeader.set(headerUnaryEncoding, compression.response.name);
      }
    } catch (e) {
      let error: DubboError | undefined;
      if (e instanceof DubboError) {
        error = e;
      } else {
        error = new DubboError(
          "internal error",
          Code.Internal,
          undefined,
          undefined,
          e
        );
      }
      rpcStatus = error.code;
      status = codeToHttpStatus(rpcStatus);
      context.responseHeader.set(headerContentType, contentTypeUnaryJson);
      error.metadata.forEach((value, key) => {
        context.responseHeader.set(key, value);
      });
      body = errorToJsonBytes(error, opt.jsonOptions);
    } finally {
      context.abort();
    }
    const header = trailerMux(context.responseHeader, context.responseTrailer);
    header.set(headerUnaryContentLength, body.byteLength.toString(10));
    return {
      status,
      body: createAsyncIterable([body]),
      header,
      writeDeadline: getSignalDeadline(context.signal),
      getRpcStatus: () => rpcStatus,
    };
  };
}

async function readUnaryMessageFromBody(
  opt: UniversalHandlerOptions,
  compression: Compression | null,
  request: UniversalServerRequest,
  signal: AbortSignal
): Promise<Uint8Array | JsonValue> {
  const body = request.body;
  if (
    typeof body == "object" &&
    body !== null &&
    Symbol.asyncIterator in body
  ) {
    let reqBytes = await readAllBytes(
      iterateWithSignal(() => body, signal),
      Math.min(opt.readMaxBytes, opt.maxBodySize ?? Infinity),
      request.header.get(headerUnaryContentLength)
    );
    if (compression) {
      reqBytes = await decompressWithLimit(
        compression,
        reqBytes,
        Math.min(opt.readMaxBytes, opt.maxDecompressedMessageSize ?? Infinity),
        signal
      );
    }
    return reqBytes;
  }
  return body;
}

async function readUnaryMessageFromQuery(
  opt: UniversalHandlerOptions,
  compression: Compression | null,
  queryParams: URLSearchParams,
  signal: AbortSignal
): Promise<Uint8Array> {
  const base64 = queryParams.get(paramBase64);
  const message = queryParams.get(paramMessage) ?? "";
  let decoded: Uint8Array;
  if (base64 === "1") {
    decoded = protoBase64.dec(message);
  } else {
    decoded = new TextEncoder().encode(message);
  }
  if (compression) {
    decoded = await decompressWithLimit(
      compression,
      decoded,
      Math.min(opt.readMaxBytes, opt.maxDecompressedMessageSize ?? Infinity),
      signal
    );
  }
  return decoded;
}

function parseUnaryMessage<I extends Message<I>, O extends Message<O>>(
  method: MethodInfo<I, O>,
  useBinaryFormat: boolean,
  serialization: MethodSerializationLookup<I, O>,
  input: Uint8Array | JsonValue
): I {
  if (input instanceof Uint8Array) {
    return serialization.getI(useBinaryFormat).parse(input);
  }
  if (useBinaryFormat) {
    throw new DubboError(
      "received parsed JSON request body, but content-type indicates binary format",
      Code.Internal
    );
  }
  try {
    return method.I.fromJson(input);
  } catch (e) {
    throw DubboError.from(e, Code.InvalidArgument);
  }
}

function createStreamHandler<I extends Message<I>, O extends Message<O>>(
  opt: UniversalHandlerOptions,
  spec: MethodImplSpec<I, O>,
  serialization: MethodSerializationLookup<I, O>,
  endStreamSerialization: Serialization<EndStreamResponse>
) {
  return async function handle(
    req: UniversalServerRequest
  ): Promise<UniversalServerResponse> {
    assertByteStreamRequest(req);
    const type = parseContentType(req.header.get(headerContentType));
    if (type == undefined || !type.stream) {
      return uResponseUnsupportedMediaType;
    }
    if (req.method !== methodPost) {
      return uResponseMethodNotAllowed;
    }
    const timeout = parseTimeout(
      req.header.get(headerTimeout),
      opt.maxTimeoutMs
    );
    const context = createHandlerContext({
      ...spec,
      requestMethod: req.method,
      protocolName,
      timeoutMs: timeout.timeoutMs ?? opt.defaultTimeoutMs,
      shutdownSignal: opt.shutdownSignal,
      requestSignal: req.signal,
      requestHeader: req.header,
      responseHeader: {
        [headerContentType]: type.binary
          ? contentTypeStreamProto
          : contentTypeStreamJson,
      },
    });
    const compression = compressionNegotiate(
      opt.acceptCompression,
      req.header.get(headerStreamEncoding),
      req.header.get(headerStreamAcceptEncoding),
      headerStreamAcceptEncoding
    );
    if (compression.response) {
      context.responseHeader.set(
        headerStreamEncoding,
        compression.response.name
      );
    }
    let rpcStatus: Code | 0 = 0;
    const outputIt = pipe(
      req.body,
      transformPrepend<Uint8Array>(() => {
        if (opt.requireConnectProtocolHeader) {
          requireProtocolVersionHeader(req.header);
        }
        // raise compression error to serialize it as the end stream response
        if (compression.error) throw compression.error;
        // raise timeout parsing error to serialize it as a trailer status
        if (timeout.error) throw timeout.error;
        return undefined;
      }),
      transformSplitEnvelope(
        opt.readMaxBytes, compressedFlag | endStreamFlag,
        opt.maxBodySize, req.header.get("Content-Length")
      ),
      transformDecompressEnvelope(
        compression.request,
        Math.min(opt.readMaxBytes, opt.maxDecompressedMessageSize ?? Infinity),
        context.signal
      ),
      transformParseEnvelope(
        serialization.getI(type.binary),
        endStreamFlag
        // if we set `null` here, an end-stream-message in the request
        // raises an error, but we want to be lenient
      ),
      transformInvokeImplementation<I, O>(spec, context),
      transformSerializeEnvelope(serialization.getO(type.binary)),
      transformCompressEnvelope(
        compression.response,
        opt.compressMinBytes,
        context.signal,
        opt.maxResponseBodySize
      ),
      // Emit the end-stream response even if the compressor failed or timed out.
      transformCatchFinally<EnvelopedMessage>((e) => {
        context.abort();
        const end: EndStreamResponse = {
          metadata: context.responseTrailer,
        };
        if (e instanceof DubboError) {
          end.error = e;
        } else if (e !== undefined) {
          end.error = new DubboError(
            "internal error",
            Code.Internal,
            undefined,
            undefined,
            e
          );
        }
        rpcStatus = end.error?.code ?? 0;
        return {
          flags: endStreamFlag,
          data: endStreamSerialization.serialize(end),
        };
      }),
      transformJoinEnvelopes()
    );
    return {
      ...uResponseOk,
      // We wait for the first response body bytes before resolving, so that
      // implementations have a chance to add headers before an adapter commits
      // them to the wire.
      body: await untilFirst(outputIt),
      header: context.responseHeader,
      writeDeadline: getSignalDeadline(context.signal),
      getRpcStatus: () => rpcStatus,
    };
  };
}
