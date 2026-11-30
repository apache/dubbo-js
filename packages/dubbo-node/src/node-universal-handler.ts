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

import type * as http from "http";
import type * as http2 from "http2";
import { constants as http2Constants } from "http2";
import type * as stream from "stream";
import type { JsonValue } from "@bufbuild/protobuf";
import { Code, DubboError } from "@apachedubbo/dubbo";
import type {
  UniversalServerRequest,
  UniversalServerResponse,
} from "@apachedubbo/dubbo/protocol";
import { abortWithReason, createDeadlineSignal } from "@apachedubbo/dubbo/protocol";
import {
  nodeHeaderToWebHeader,
  webHeaderToNodeHeaders,
} from "./node-universal-header.js";
import {
  dubboErrorFromH2ResetCode,
  dubboErrorFromNodeReason,
} from "./node-error.js";

/**
 * NodeHandlerFn is compatible with http.RequestListener and its equivalent
 * for http2.
 */
export type NodeHandlerFn = (
  request: NodeServerRequest,
  response: NodeServerResponse
) => void;

/**
 * A Node.js server request from the http, https, or the http2 module.
 */
export type NodeServerRequest = http.IncomingMessage | http2.Http2ServerRequest;

/**
 * A Node.js server response from the http, https, or the http2 module.
 * Note that we are taking the liberty to patch the type of write() so
 * that they are compatible with each other.
 */
export type NodeServerResponse = (
  | Omit<http.ServerResponse, "write">
  | Omit<http2.Http2ServerResponse, "write">
) & {
  write(
    chunk: string | Uint8Array,
    callback?: (err: Error | null | undefined) => void
  ): boolean;
  write(
    chunk: string | Uint8Array,
    encoding: BufferEncoding,
    callback?: (err: Error | null | undefined) => void
  ): boolean;
};

/**
 * Converts a Node.js server request to a UniversalServerRequest.
 * The response supplies the lifetime of an HTTP/1.1 call after request EOF.
 * This function helps to implement adapters to server frameworks running
 * on Node.js. Please be careful using this function in your own code, as we
 * may have to make changes to it in the future.
 */
export function universalRequestFromNodeRequest(
  nodeRequest: NodeServerRequest,
  parsedJsonBody: JsonValue | undefined,
  nodeResponse?: NodeServerResponse
): UniversalServerRequest {
  const encrypted =
    "encrypted" in nodeRequest.socket && nodeRequest.socket.encrypted;
  const protocol = encrypted ? "https" : "http";
  const authority =
    "authority" in nodeRequest
      ? nodeRequest.authority
      : nodeRequest.headers.host;
  if (authority === undefined) {
    throw new DubboError(
      "unable to determine request authority from Node.js server request",
      Code.InvalidArgument
    );
  }
  let url: string;
  try {
    url = new URL(
      nodeRequest.url ?? "",
      `${protocol}://${authority}`
    ).toString();
  } catch (error) {
    throw new DubboError(
      "invalid request URL",
      Code.InvalidArgument,
      undefined,
      undefined,
      error
    );
  }
  const body =
    parsedJsonBody !== undefined
      ? parsedJsonBody
      : asyncIterableFromNodeServerRequest(nodeRequest);
  const abortController = new AbortController();
  if ("stream" in nodeRequest) {
    // HTTP/2 has error codes we want to honor
    nodeRequest.once("close", () => {
      abortWithReason(abortController, dubboErrorFromH2ResetCode(nodeRequest.stream.rstCode));
    });
  } else {
    // HTTP/1.1 does not have error codes, but Node.js has ECONNRESET
    // IncomingMessage closes at request EOF, which can precede the response.
    const lifetime = nodeResponse ?? nodeRequest;
    const onH1Error = (e: Error) => {
      nodeRequest.off("error", onH1Error);
      lifetime.off("close", onH1Close);
      abortWithReason(abortController, dubboErrorFromNodeReason(e));
    };
    const onH1Close = () => {
      nodeRequest.off("error", onH1Error);
      abortWithReason(
        abortController,
        nodeRequest.errored
          ? dubboErrorFromNodeReason(nodeRequest.errored)
          : undefined
      );
    };
    nodeRequest.once("error", onH1Error);
    lifetime.once("close", onH1Close);
  }
  return {
    httpVersion: nodeRequest.httpVersion,
    method: nodeRequest.method ?? "",
    url,
    header: nodeHeaderToWebHeader(nodeRequest.headers),
    body,
    signal: abortController.signal,
  };
}

/**
 * Writes a UniversalServerResponse to a Node.js server response.
 * This function helps to implement adapters to server frameworks running
 * on Node.js. Please be careful using this function in your own code, as we
 * may have to make changes to it in the future.
 */
export async function universalResponseToNodeResponse(
  universalResponse: UniversalServerResponse,
  nodeResponse: NodeServerResponse
): Promise<void> {
  try {
    if (universalResponse.body !== undefined) {
      for await (const chunk of universalResponse.body) {
        // we deliberately send headers *in* this loop, not before,
        // because we have to give the implementation a chance to
        // set response headers
        if (!nodeResponse.headersSent) {
          writeResponseHeaders(nodeResponse, universalResponse);
        }
        await writeResponse(nodeResponse, universalResponse.writeDeadline, chunk);
        if (
          "flush" in nodeResponse &&
          typeof nodeResponse.flush == "function"
        ) {
          // The npm package "compression" is an express middleware that is widely used,
          // for example in next.js. It uses the npm package "compressible" to determine
          // whether to apply compression to a response. Unfortunately, "compressible"
          // matches every mime type that ends with "+json", causing our server-streaming
          // RPCs to be buffered.
          // The package modifies the response object, and adds a flush() method, which
          // flushes the underlying gzip or deflate stream from the Node.js zlib module.
          // The method is added here:
          // https://github.com/expressjs/compression/blob/ad5113b98cafe1382a0ece30bb4673707ac59ce7/index.js#L70
          nodeResponse.flush();
        }
      }
    }
    if (!nodeResponse.headersSent) {
      writeResponseHeaders(nodeResponse, universalResponse);
    }
    if (universalResponse.trailer) {
      nodeResponse.addTrailers(
        webHeaderToNodeHeaders(universalResponse.trailer)
      );
    }
    await writeResponse(nodeResponse, universalResponse.writeDeadline);
  } catch (e) {
    const error = dubboErrorFromNodeReason(e);
    universalResponse.onComplete?.(
      error.code === Code.Aborted ? Code.Canceled : error.code
    );
    throw error;
  }
  universalResponse.onComplete?.();
}

function asyncIterableFromNodeServerRequest(
  request: NodeServerRequest
): AsyncIterable<Uint8Array> {
  // Stopping a body read must leave the response writable for the final status.
  if (typeof request.iterator === "function") {
    return request.iterator({
      destroyOnReturn: false,
    }) as AsyncIterable<Uint8Array>;
  }
  // Node 16.0 predates Readable.iterator(). Do not forward the default
  // iterator's return(), which would destroy the request and its socket.
  return {
    [Symbol.asyncIterator]() {
      const iterator = request[Symbol.asyncIterator]() as AsyncIterator<Uint8Array>;
      return { next: () => iterator.next() };
    },
  };
}

function writeResponseHeaders(
  response: NodeServerResponse,
  universalResponse: UniversalServerResponse
) {
  let headers = webHeaderToNodeHeaders(universalResponse.header);
  if (!("stream" in response) && response.req?.complete === false) {
    // Finish writing the response before closing a connection with a body
    // still on the wire.
    headers = { ...headers, connection: "close" };
  }
  response.writeHead(universalResponse.status, headers);
}

function writeResponse(
  response: NodeServerResponse,
  deadline: number | undefined,
  data?: Uint8Array
): Promise<void> {
  const writable: stream.Writable =
    "stream" in response ? response.stream : response;
  const ending = data === undefined;
  const event = ending ? "finish" : "drain";
  const source = ending ? writable : response;
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let writeTimeout: ReturnType<typeof createDeadlineSignal> | undefined;
    if (writable.errored) return fail(writable.errored);
    if (ending && writable.writableFinished) return complete();
    if (writable.destroyed || (!ending && response.writableEnded)) {
      return closed();
    }
    writable.once("error", fail);
    writable.once("close", closed);
    source.once(event, complete);
    try {
      if (ending) {
        // Express compression does not support a callback passed to end().
        response.end();
      } else if (
        response.write(data, "binary", (error) => {
          if (error && !settled) {
            // The callback can precede the corresponding error event.
            writable.once("error", () => undefined);
            if (writable.destroyed) closed(error);
            else fail(error);
          }
        })
      ) {
        complete();
      }
      if (!settled && deadline !== undefined) {
        // Try to flush a terminal status even when the handler has already
        // timed out. Only cancel once the native write remains pending.
        writeTimeout = createDeadlineSignal(
          Math.max(1, deadline - performance.now())
        );
        writeTimeout.signal.addEventListener("abort", expire, { once: true });
      }
    } catch (error) {
      fail(error);
    }

    function cleanup() {
      settled = true;
      writeTimeout?.cleanup();
      writeTimeout?.signal.removeEventListener("abort", expire);
      writable.off("error", fail);
      writable.off("close", closed);
      source.off(event, complete);
    }

    function expire() {
      fail(new DubboError("response write deadline expired", Code.DeadlineExceeded));
      if ("stream" in response) {
        response.stream.close(http2Constants.NGHTTP2_CANCEL);
      } else {
        response.destroy();
      }
    }

    function closed(cause?: unknown) {
      fail(
        new DubboError(
          "response closed before completion",
          Code.Aborted,
          undefined,
          undefined,
          cause
        )
      );
    }

    function fail(error: unknown) {
      cleanup();
      reject(error);
    }

    function complete() {
      cleanup();
      resolve();
    }
  });
}
