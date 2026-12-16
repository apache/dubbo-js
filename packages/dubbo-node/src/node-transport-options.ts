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

import { Code, DubboError, type Transport } from "@apachedubbo/dubbo";
import type { MethodKind } from "@bufbuild/protobuf";
import type {
  GrpcWebContentType,
  IdlContentType,
  CommonTransportOptions,
  UniversalClientFn,
} from "@apachedubbo/dubbo/protocol";
import { validateReadWriteMaxBytes } from "@apachedubbo/dubbo/protocol";
import { compressionBrotli, compressionGzip } from "./compression.js";
import {
  scopedHttpClient,
  type NodeHttp2ClientSessionManager,
} from "./node-universal-client.js";
import {
  Http2SessionManager,
  type Http2SessionOptions,
} from "./http2-session-manager.js";
import * as http2 from "http2";
import * as http from "http";
import * as https from "https";

export type NodeTransport<
  Unary extends IdlContentType | GrpcWebContentType = IdlContentType | GrpcWebContentType,
  Streaming extends IdlContentType | GrpcWebContentType = Unary,
  Kinds extends MethodKind = MethodKind,
> = Transport<Unary, Streaming, Kinds> & { close(): Promise<void> };

/**
 * Options specific to Node.js client transports.
 */
export type NodeTransportOptions = {
  /** Opt in to OpenTelemetry measurements for completed calls. */
  metrics?: CommonTransportOptions["metrics"];
} & (
  | {
      httpVersion: "1.1";
      /**
       * Options passed to the request() call of the Node.js built-in
       * http or https module.
       */
      nodeOptions?:
        | Omit<http.RequestOptions, "signal">
        | Omit<https.RequestOptions, "signal">;
    }
  | ({
      httpVersion: "2";

      /**
       * A manager for the HTTP/2 connection of the transport.
       *
       * Providing this option makes nodeOptions as well as the HTTP/2 session
       * options (pingIntervalMs et cetera) ineffective.
       */
      sessionManager?: NodeHttp2ClientSessionManager;

      /**
       * Options passed to the connect() call of the Node.js built-in
       * http2 module.
       */
      nodeOptions?:
        | http2.ClientSessionOptions
        | http2.SecureClientSessionOptions;
    } & Http2SessionOptions)
);

/**
 * Asserts that the options are within sane limits, and returns default values
 * where no value is provided.
 *
 * @private Internal code, does not follow semantic versioning.
 */
export function validateNodeTransportOptions(
  options: NodeTransportOptions &
    Partial<Omit<CommonTransportOptions, "baseUrl">> &
    Pick<CommonTransportOptions, "baseUrl">
) {
  let owned: Http2SessionManager | undefined;
  const active = new Set<(reason: unknown) => void>();
  let closing: Promise<void> | undefined;
  let client: UniversalClientFn;
  if (options.httpVersion == "2") {
    let sessionManager: NodeHttp2ClientSessionManager;
    if (options.sessionManager) {
      sessionManager = options.sessionManager;
    } else {
      sessionManager = owned = new Http2SessionManager(
        options.baseUrl,
        options,
        options.nodeOptions
      );
    }
    client = scopedHttpClient({
      httpVersion: "2",
      sessionProvider: () => sessionManager,
    }, active);
  } else {
    client = scopedHttpClient({
      httpVersion: "1.1",
      nodeOptions: options.nodeOptions,
    }, active);
  }
  return {
    ...options,
    httpClient(request: Parameters<UniversalClientFn>[0]) {
      if (closing) return Promise.reject(new DubboError("Transport closed", Code.FailedPrecondition));
      return client(request);
    },
    close() {
      if (closing) return closing;
      const reason = new DubboError("Transport closed", Code.Canceled);
      // Let streams flush RST_STREAM before retiring the owned session.
      // Never close a session or agent supplied by the caller.
      closing = owned && active.size > 0
        ? new Promise<void>((resolve) => setImmediate(() => {
            owned?.abort(reason);
            resolve();
          }))
        : Promise.resolve();
      if (active.size === 0) owned?.abort(reason);
      for (const cancel of active) cancel(reason);
      return closing;
    },
    useBinaryFormat: options.useBinaryFormat ?? true,
    interceptors: options.interceptors ?? [],
    sendCompression: options.sendCompression ?? null,
    acceptCompression: options.acceptCompression ?? [
      compressionGzip,
      compressionBrotli,
    ],
    ...validateReadWriteMaxBytes(
      options.readMaxBytes,
      options.writeMaxBytes,
      options.compressMinBytes
    ),
  };
}
