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
  BinaryReadOptions,
  BinaryWriteOptions,
  JsonReadOptions,
  JsonWriteOptions,
  MethodInfo,
  ServiceType
} from '@bufbuild/protobuf'
import { MethodKind } from '@bufbuild/protobuf'
import type { MethodImplSpec, ServiceImplSpec } from '../implementation.js'
import type {
  UniversalHandlerFn,
  UniversalServerRequest,
  UniversalServerResponse,
} from './universal.js'
import { uResponseMethodNotAllowed, uResponseUnsupportedMediaType, uResponseVersionNotSupported } from './universal.js'
import type { ContentTypeMatcher } from './content-type-matcher.js'
import type { TripleCodec } from "./triple-codec.js";
import { isCustomType, acceptsResponse, methodContentTypes, normalizeContentType, unary, type ProviderContentType } from "./content-type.js";
import { contentTypeMatcher } from './content-type-matcher.js'
import type { Compression } from './compression.js'
import type { ProtocolHandlerFactory } from './protocol-handler-factory.js'
import { validateReadWriteMaxBytes } from './limit-io.js'
import { DubboError } from '../dubbo-error.js'
import { Code } from '../code.js'
import type { ObservableOptions } from '@apachedubbo/dubbo-observable'
import { ProviderMeterCollector } from '@apachedubbo/dubbo-observable'
import type { ExpandHandler } from '../protocol-triple/expand-handler.js'
import { codeFromHttpStatus } from '../protocol-triple/http-status.js'
import { rpcMetricStatus } from './rpc-metrics.js'

/**
 * Common options for handlers.
 *
 * @private Internal code, does not follow semantic versioning.
 */
export interface UniversalHandlerOptions {
  /** Restrict this route to an explicit set of wire formats. */
  contentTypes?: readonly ProviderContentType[];
  codecs?: readonly TripleCodec[];
  /**
   * Compression algorithms available to a server for decompressing request
   * messages, and for compressing response messages.
   */
  acceptCompression: Compression[];

  /**
   * Sets a minimum size threshold for compression: Messages that are smaller
   * than the configured minimum are sent uncompressed.
   *
   * The default value is 1 kibibyte, because the CPU cost of compressing very
   * small messages usually isn't worth the small reduction in network I/O.
   */
  compressMinBytes: number;

  /**
   * Limits the performance impact of pathologically large messages sent by the
   * client. Limits apply to each individual message, not to the stream as a
   * whole.
   *
   * The default limit is the maximum supported value of ~4GiB.
   */
  readMaxBytes: number;

  /** Total wire bytes of a request body across all messages, including envelope prefixes. */
  maxBodySize?: number;
  /** Total wire bytes of response messages, excluding terminal status and trailers. */
  maxResponseBodySize?: number;
  /** Additional per-message limit applied while decompressing compressed requests. */
  maxDecompressedMessageSize?: number;

  /**
   * Prevents sending messages too large for the client to handle.
   *
   * The default limit is the maximum supported value of ~4GiB.
   */
  writeMaxBytes: number;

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
   * The maximum value for timeouts that clients may specify.
   * If a clients requests a timeout that is greater than maxTimeoutMs,
   * the server responds with the error code InvalidArgument.
   */
  maxTimeoutMs: number;

  /** Server-side deadline for callers that omit the timeout header. */
  defaultTimeoutMs?: number;

  /**
   * To shut down servers gracefully, this option takes an AbortSignal.
   * If this signal is aborted, all signals in handler contexts will be aborted
   * as well. This gives implementations a chance to wrap up work before the
   * server process is killed.
   * Abort this signal with a DubboError to send a message and code to
   * clients.
   */
  shutdownSignal?: AbortSignal;

  /**
   * Require requests using the Dubbo protocol to include the header
   * TRI-Protocol-Version. This ensures that HTTP proxies and other
   * code inspecting traffic can easily identify Dubbo RPC requests,
   * even if they use a common Content-Type like application/json.
   *
   * If a Dubbo request does not include the TRI-Protocol-Version
   * header, an error with code invalid_argument (HTTP 400) is returned.
   * This option has no effect if the client uses the gRPC or the gRPC-web
   * protocol.
   */
  requireConnectProtocolHeader: boolean;

  /**
   * Configurations for the observable.
   * @default {
   *   enable: false
   * }
   */
  observableOptions?: ObservableOptions;
}

/**
 * An HTTP handler for one specific RPC - a procedure typically defined in
 * protobuf.
 */
export interface UniversalHandler extends UniversalHandlerFn {
  /**
   * The name of the protocols this handler implements.
   */
  protocolNames: string[];

  /**
   * Information about the related protobuf service.
   */
  service: ServiceType;

  /**
   * Information about the method of the protobuf service.
   */
  method: MethodInfo;

  /**
   * The request path of the procedure, without any prefixes.
   * For example, "/something/foo.FooService/Bar" for the method
   * "Bar" of the service "foo.FooService".
   */
  requestPath: string;

  /**
   * The HTTP request methods this procedure allows. For example, "POST".
   */
  allowedMethods: string[];

  /**
   * A matcher for Content-Type header values that this procedure supports.
   */
  supportedContentType: ContentTypeMatcher;
}

/**
 * Asserts that the options are within sane limits, and returns default values
 * where no value is provided.
 *
 * Note that this function does not set default values for `acceptCompression`.
 *
 * @private Internal code, does not follow semantic versioning.
 */
export function validateUniversalHandlerOptions(
  opt: Partial<UniversalHandlerOptions> | undefined
): UniversalHandlerOptions {
  opt ??= {};
  const limits: Partial<UniversalHandlerOptions> = {};
  for (const key of ["maxBodySize", "maxResponseBodySize", "maxDecompressedMessageSize"] as const) {
    const value = opt[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value <= 0 || value > 0xffffffff)
      throw new DubboError(`invalid ${key}`, Code.InvalidArgument);
    limits[key] = value;
  }
  const acceptCompression = opt.acceptCompression
    ? [...opt.acceptCompression]
    : [];
  const requireConnectProtocolHeader =
    opt.requireConnectProtocolHeader ?? false;
  const maxTimeoutMs = opt.maxTimeoutMs ?? Number.MAX_SAFE_INTEGER;
  return {
    acceptCompression,
    ...limits,
    ...validateReadWriteMaxBytes(
      opt.readMaxBytes,
      opt.writeMaxBytes,
      opt.compressMinBytes
    ),
    ...(opt.codecs === undefined ? {} : { codecs: opt.codecs }),
    ...(opt.contentTypes === undefined ? {} : { contentTypes: opt.contentTypes }),
    jsonOptions: opt.jsonOptions,
    binaryOptions: opt.binaryOptions,
    maxTimeoutMs,
    ...(opt.defaultTimeoutMs === undefined
      ? {}
      : { defaultTimeoutMs: opt.defaultTimeoutMs }),
    shutdownSignal: opt.shutdownSignal,
    requireConnectProtocolHeader
  };
}

/**
 * For the given service implementation, return a universal handler for each
 * RPC. The handler serves the given protocols.
 *
 * At least one protocol is required.
 *
 * @private Internal code, does not follow semantic versioning.
 */
export function createUniversalServiceHandlers(
  spec: ServiceImplSpec,
  protocols: ProtocolHandlerFactory[],
  contentTypes?: readonly ProviderContentType[]
): UniversalHandler[] {
  return Object.entries(spec.methods).map(([, implSpec]) =>
    createUniversalMethodHandler(implSpec, protocols, contentTypes)
  );
}

/**
 * Return a universal handler for the given RPC implementation.
 * The handler serves the given protocols.
 *
 * At least one protocol is required.
 *
 * @private Internal code, does not follow semantic versioning.
 */
export function createUniversalMethodHandler(
  spec: MethodImplSpec,
  protocols: ProtocolHandlerFactory[],
  contentTypes?: readonly ProviderContentType[]
): UniversalHandler {
  return negotiateProtocol(protocols.map((f) => f(spec)), contentTypes);
}

/**
 * Create a universal handler that negotiates the protocol.
 *
 * This functions takes one or more handlers - all for the same RPC, but for
 * different protocols - and returns a single handler that looks at the
 * Content-Type header and the HTTP verb of the incoming request to select
 * the appropriate protocol-specific handler.
 *
 * Raises an error if no protocol handlers were provided, or if they do not
 * handle exactly the same RPC.
 *
 * @private Internal code, does not follow semantic versioning.
 */
export function negotiateProtocol(
  protocolHandlers: UniversalHandler[],
  contentTypes?: readonly ProviderContentType[]
): UniversalHandler {
  if (protocolHandlers.length == 0) {
    throw new DubboError("at least one protocol is required", Code.Internal);
  }
  const service = protocolHandlers[0].service;
  const method = protocolHandlers[0].method;
  const requestPath = protocolHandlers[0].requestPath;

  // Create a new metrics collector for service provider.
  const meterCollector = new ProviderMeterCollector({
    name: "DubboJS Provider Metrics Collector",
    version: "v1.0.0"
  });
  if (
    protocolHandlers.some((h) => h.service !== service || h.method !== method)
  ) {
    throw new DubboError(
      "cannot negotiate protocol for different RPCs",
      Code.Internal
    );
  }
  if (protocolHandlers.some((h) => h.requestPath !== requestPath)) {
    throw new DubboError(
      "cannot negotiate protocol for different requestPaths",
      Code.Internal
    );
  }
  const allowed = methodContentTypes(contentTypes, method.kind === MethodKind.Unary);
  if (allowed && !allowed.some(type => protocolHandlers.some(h => h.supportedContentType(type))))
    throw new DubboError("no enabled protocol supports contentTypes", Code.InvalidArgument);

  async function protocolNegotiatingHandler(
    request: UniversalServerRequest
  ): Promise<UniversalServerResponse> {
    const startedAt = performance.now();
    const contentType = request.header.get("Content-Type") ?? "";
    const type = allowed && normalizeContentType(request.method === "GET"
      ? "application/" + new URL(request.url).searchParams.get("encoding")
      : contentType);
    const matchingMethod = protocolHandlers.filter((h) =>
      h.allowedMethods.includes(request.method)
    );
    const selected =
      matchingMethod.length === 1 && contentType === ""
        ? matchingMethod[0]
        : matchingMethod.find((h) => h.supportedContentType(contentType));
    const attributes = {
      service: service.typeName,
      method: method.name,
      serviceVersion: handler.serviceVersion ?? "",
      serviceGroup: handler.serviceGroup ?? "",
      protocolVersion:
        request.header.get("tri-protocol-version") === "1" ? "1" : "",
      protocol: selected?.protocolNames[0] ?? "unknown",
    };
    meterCollector.providerRequest(attributes);

    let completed = false;
    function record(code: Code | 0) {
      if (completed) return;
      completed = true;
      const outcome = { ...attributes, "rpc.status_code": rpcMetricStatus(code) };
      meterCollector.providerRequestDuration(
        performance.now() - startedAt,
        outcome
      );
      if (code === 0) {
        meterCollector.providerRequestSucceed(outcome);
      } else {
        meterCollector.providerRequestFailed(outcome);
      }
    }

    let response: UniversalServerResponse;
    try {
      if (
        method.kind === MethodKind.BiDiStreaming &&
        request.httpVersion.startsWith("1.")
      ) {
        response = {
          ...uResponseVersionNotSupported,
          // Clients that expect full-duplex connections can hang on HTTP/1.1.
          header: new Headers({ Connection: "close" }),
        };
      } else if (matchingMethod.length === 0) {
        response = uResponseMethodNotAllowed;
      } else if (!selected || (allowed && (!type || !allowed.includes(type)))) {
        response = uResponseUnsupportedMediaType;
      } else if (type && (unary.test(type) || isCustomType(type)) && !acceptsResponse(request.header.get("accept"), type)) {
        response = { status: 406 };
      } else {
        response = await selected(request);
      }
    } catch (reason) {
      record(DubboError.from(reason, Code.Internal).code);
      throw reason;
    }

    return {
      ...response,
      onComplete(deliveryError) {
        if (completed) return;
        record(
          deliveryError ?? response.getRpcStatus?.() ??
          (response.status >= 400 ? codeFromHttpStatus(response.status) : 0)
        );
        response.onComplete?.(deliveryError);
      },
    };
  }

  const handler: UniversalHandler & Partial<ExpandHandler> = Object.assign(protocolNegotiatingHandler, {
    service,
    method,
    requestPath,
    supportedContentType: contentTypeMatcher(
      ...protocolHandlers.map((h) => h.supportedContentType)
    ),
    protocolNames: protocolHandlers
      .flatMap((h) => h.protocolNames)
      .filter((value, index, array) => array.indexOf(value) === index),
    allowedMethods: protocolHandlers
      .flatMap((h) => h.allowedMethods)
      .filter((value, index, array) => array.indexOf(value) === index),
  });
  return handler;
}
