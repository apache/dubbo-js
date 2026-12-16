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
import {
  compressedFlag,
  compressWithSignal,
  decompressWithLimit,
} from "./compression.js";
import type { Compression } from "./compression.js";
import { assertReadMaxBytes } from "./limit-io.js";

/**
 * Represents an Enveloped-Message of the Triple protocol.
 * https://cn.dubbo.apache.org/zh-cn/overview/reference/protocols/triple-spec/
 *
 * @private Internal code, does not follow semantic versioning.
 */
export interface EnvelopedMessage {
  /**
   * Envelope-Flags, a set of 8 bitwise flags.
   */
  flags: number;

  /**
   * Raw data of the message that was enveloped.
   */
  data: Uint8Array;
}

const headerSize = 5;
const emptyChunk = new Uint8Array(0);

/**
 * Incrementally decodes envelopes from byte chunks. Drain read() before
 * supplying another chunk.
 * @private Internal code, does not follow semantic versioning.
 */
export class EnvelopeDecoder {
  private readonly header = new Uint8Array(headerSize);
  private readonly headerView = new DataView(this.header.buffer);
  private headerBytes = 0;
  private payloadSize = 0;
  private payloadBytes = 0;
  private payload: Uint8Array | undefined;
  private chunk = emptyChunk;
  private offset = 0;

  constructor(
    private readonly readMaxBytes: number,
    private readonly allowedFlags = 0xff
  ) {}

  addChunk(chunk: Uint8Array): void {
    this.chunk = chunk;
    this.offset = 0;
  }

  read(): EnvelopedMessage | undefined {
    if (this.headerBytes < headerSize) {
      const size = Math.min(
        headerSize - this.headerBytes,
        this.chunk.byteLength - this.offset
      );
      this.copyBytes(this.header, this.headerBytes, size);
      this.headerBytes += size;
      if (this.headerBytes < headerSize) return;
      const flags = this.header[0];
      if ((flags & ~this.allowedFlags) !== 0) {
        throw new DubboError(
          `protocol error: invalid envelope flags 0x${flags.toString(16).padStart(2, "0")}`,
          Code.InvalidArgument
        );
      }
      this.payloadSize = this.headerView.getUint32(1);
      assertReadMaxBytes(this.readMaxBytes, this.payloadSize, true);
    }

    const size = Math.min(
      this.payloadSize - this.payloadBytes,
      this.chunk.byteLength - this.offset
    );
    if (size > 0) {
      const received = this.payloadBytes + size;
      if (this.payload === undefined || this.payload.byteLength < received) {
        // Grow with bytes received so the length field alone cannot reserve a
        // payload, and partial payloads only need amortized linear copying.
        const capacity = Math.min(
          this.payloadSize,
          Math.max(received, (this.payload?.byteLength ?? 0) * 2)
        );
        const data = new Uint8Array(capacity);
        if (this.payload) data.set(this.payload);
        this.payload = data;
      }
      this.copyBytes(this.payload, this.payloadBytes, size);
      this.payloadBytes = received;
    }
    if (this.payloadBytes < this.payloadSize) return;

    const message = {
      flags: this.header[0],
      data: this.payload ?? new Uint8Array(0),
    };
    this.headerBytes = 0;
    this.payloadBytes = 0;
    this.payload = undefined;
    return message;
  }

  incompleteMessage(): string | undefined {
    if (this.headerBytes === 0) return;
    if (this.headerBytes < headerSize) return "protocol error: incomplete envelope";
    return `protocol error: promised ${this.payloadSize} bytes in enveloped message, got ${this.payloadBytes} bytes`;
  }

  private copyBytes(target: Uint8Array, targetOffset: number, size: number): void {
    if (size === 0) return;
    const end = this.offset + size;
    target.set(this.chunk.subarray(this.offset, end), targetOffset);
    if (end === this.chunk.byteLength) {
      this.chunk = emptyChunk;
      this.offset = 0;
    } else {
      this.offset = end;
    }
  }
}

/** Reader subset shared by the DOM and Node Web Streams implementations. */
export interface ReadableBody<T> {
  getReader(): {
    read(): Promise<{ done: false; value: T } | { done: true; value?: T }>;
    cancel(reason?: unknown): Promise<void>;
    releaseLock(): void;
  };
}

/**
 * Create a WHATWG ReadableStream of enveloped messages from a ReadableStream
 * of bytes.
 *
 * Ideally, this would simply be a TransformStream, but ReadableStream.pipeThrough
 * does not have the necessary availability at this time.
 *
 * @private Internal code, does not follow semantic versioning.
 */
export function createEnvelopeReadableStream(
  stream: ReadableBody<Uint8Array>,
  allowedFlags?: number,
  readMaxBytes = 0xffffffff
): ReadableBody<EnvelopedMessage> {
  const decoder = new EnvelopeDecoder(readMaxBytes, allowedFlags);
  let reader: ReturnType<typeof stream.getReader> | undefined =
    stream.getReader();

  return new ReadableStream<EnvelopedMessage>(
    {
      async pull(controller): Promise<void> {
        try {
          while (reader) {
            const message = decoder.read();
            if (message) {
              controller.enqueue(message);
              return;
            }
            const source = reader;
            const result = await source.read();
            if (reader !== source) return;
            if (result.done) {
              reader = undefined;
              source.releaseLock();
              if (decoder.incompleteMessage()) {
                controller.error(
                  new DubboError("premature end of stream", Code.DataLoss)
                );
              } else {
                controller.close();
              }
              return;
            }
            decoder.addChunk(result.value);
          }
        } catch (reason) {
          controller.error(reason);
          void cancelSource(reason).catch(() => undefined);
        }
      },
      cancel: cancelSource,
    },
    { highWaterMark: 0 }
  );

  async function cancelSource(reason: unknown): Promise<void> {
    const source = reader;
    if (!source) return;
    reader = undefined;
    try {
      return source.cancel(reason);
    } finally {
      source.releaseLock();
    }
  }
}

/**
 * Compress an EnvelopedMessage.
 *
 * Raises Internal if an enveloped message is already compressed.
 *
 * @private Internal code, does not follow semantic versioning.
 */
export async function envelopeCompress(
  envelope: EnvelopedMessage,
  compression: Compression | null,
  compressMinBytes: number,
  signal?: AbortSignal
): Promise<EnvelopedMessage> {
  let { flags, data } = envelope;
  if ((flags & compressedFlag) === compressedFlag) {
    throw new DubboError(
      "invalid envelope, already compressed",
      Code.Internal
    );
  }
  if (compression && data.byteLength >= compressMinBytes) {
    data = await compressWithSignal(compression, data, signal);
    flags = flags | compressedFlag;
  }
  return { data, flags };
}

/**
 * Decompress an EnvelopedMessage.
 *
 * Raises InvalidArgument if an envelope is compressed, but compression is null.
 *
 * Raises ResourceExhausted if the decompressed message exceeds readMaxBytes.
 * The envelope reader enforces the wire size limit before decompression.
 *
 * @private Internal code, does not follow semantic versioning.
 */
export async function envelopeDecompress(
  envelope: EnvelopedMessage,
  compression: Compression | null,
  readMaxBytes: number,
  signal?: AbortSignal
): Promise<EnvelopedMessage> {
  let { flags, data } = envelope;
  if ((flags & compressedFlag) === compressedFlag) {
    if (!compression) {
      throw new DubboError(
        "received compressed envelope, but do not know how to decompress",
        Code.InvalidArgument
      );
    }
    data = await decompressWithLimit(compression, data, readMaxBytes, signal);
    flags = flags ^ compressedFlag;
  }
  return { data, flags };
}

/**
 * Encode a single enveloped message.
 *
 * @private Internal code, does not follow semantic versioning.
 */
export function encodeEnvelope(flags: number, data: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(data.length + 5);
  bytes.set(data, 5);
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  v.setUint8(0, flags); // first byte is flags
  v.setUint32(1, data.length); // 4 bytes message length
  return bytes;
}

/**
 * Encode a set of enveloped messages.
 *
 * @private Internal code, does not follow semantic versioning.
 */
export function encodeEnvelopes(...envelopes: EnvelopedMessage[]): Uint8Array {
  const len = envelopes.reduce(
    (previousValue, currentValue) =>
      previousValue + currentValue.data.length + 5,
    0
  );
  const bytes = new Uint8Array(len);
  const v = new DataView(bytes.buffer);
  let offset = 0;
  for (const e of envelopes) {
    v.setUint8(offset, e.flags); // first byte is flags
    v.setUint32(offset + 1, e.data.length); // 4 bytes message length
    bytes.set(e.data, offset + 5);
    offset += e.data.length + 5;
  }
  return bytes;
}
