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

import { DubboError } from "../dubbo-error.js";
import { Code } from "../code.js";
import { runWithSignal } from "./signals.js";

/**
 * compressedFlag indicates that the data in a EnvelopedMessage is
 * compressed. It has the same meaning in the gRPC-Web, gRPC-HTTP2,
 * and Triple protocols.
 *
 * @private Internal code, does not follow semantic versioning.
 */
export const compressedFlag = 0b00000001;

/**
 * Compression provides methods to compress and decompress data with
 * a certain compression algorithm.
 */
export interface Compression {
  /**
   * The name of the compression algorithm.
   */
  name: string;

  /**
   * Compress a chunk of data. Observe the signal when the codec can stop work.
   */
  compress: (bytes: Uint8Array, signal?: AbortSignal) => Promise<Uint8Array>;

  /**
   * Decompress a chunk of data.
   *
   * Enforce readMaxBytes during decompression and raise Code.ResourceExhausted
   * if the decoded data exceeds it. Observe the signal when the codec can stop work.
   */
  decompress: (
    bytes: Uint8Array,
    readMaxBytes: number,
    signal?: AbortSignal
  ) => Promise<Uint8Array>;
}

/** @private Internal code, does not follow semantic versioning. */
export function compressWithSignal(
  compression: Compression,
  bytes: Uint8Array,
  signal?: AbortSignal
): Promise<Uint8Array> {
  return signal
    ? runWithSignal(signal, () => compression.compress(bytes, signal))
    : compression.compress(bytes);
}

/** @private Internal code, does not follow semantic versioning. */
export async function decompressWithLimit(
  compression: Compression,
  bytes: Uint8Array,
  readMaxBytes: number,
  signal?: AbortSignal
): Promise<Uint8Array> {
  const decoded = await (signal
    ? runWithSignal(signal, () =>
        compression.decompress(bytes, readMaxBytes, signal)
      )
    : compression.decompress(bytes, readMaxBytes));
  if (decoded.byteLength > readMaxBytes) {
    throw new DubboError(
      `message is larger than configured readMaxBytes ${readMaxBytes} after decompression`,
      Code.ResourceExhausted
    );
  }
  return decoded;
}

/**
 * Validates the request encoding and determines the accepted response encoding.
 *
 * Returns the request and response compression to use. If the client requested
 * an encoding that is not available, the returned object contains an error that
 * must be used for the response.
 *
 * @private Internal code, does not follow semantic versioning.
 */
export function compressionNegotiate(
  available: Compression[],
  requested: string | null, // e.g. the value of the Grpc-Encoding header
  accepted: string | null, // e.g. the value of the Grpc-Accept-Encoding header
  headerNameAcceptEncoding: string // e.g. the name of the Grpc-Accept-Encoding header
): {
  request: Compression | null;
  response: Compression | null;
  error?: DubboError;
} {
  let request = null;
  let response = null;
  let error = undefined;
  if (requested !== null && requested !== "identity") {
    const found = available.find((c) => c.name === requested);
    if (found) {
      request = found;
    } else {
      // To comply with https://github.com/grpc/grpc/blob/master/doc/compression.md
      // and the Triple protocol, we return code "unimplemented" and specify
      // acceptable compression(s).
      const acceptable = available.map((c) => c.name).join(",");
      error = new DubboError(
        `unknown compression "${requested}": supported encodings are ${acceptable}`,
        Code.Unimplemented,
        {
          [headerNameAcceptEncoding]: acceptable,
        }
      );
    }
  }
  if (accepted === null || accepted === "") {
    // Support asymmetric compression. This logic follows
    // https://github.com/grpc/grpc/blob/master/doc/compression.md and common
    // sense.
    response = request;
  } else {
    const acceptNames = accepted.split(",").map((n) => n.trim());
    for (const name of acceptNames) {
      const found = available.find((c) => c.name === name);
      if (found) {
        response = found;
        break;
      }
    }
  }
  return { request, response, error };
}
