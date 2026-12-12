// Licensed to the Apache Software Foundation (ASF) under one or more
// contributor license agreements. See the NOTICE file distributed with
// this work for additional information regarding copyright ownership.
// The ASF licenses this file to You under the Apache License, Version 2.0
// (the "License"); you may not use this file except in compliance with
// the License. You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

declare module "hessian.js" {
  export class EncoderV2 {
    protected byteBuffer: {
      put(byte: number): void;
      putDouble(value: number): void;
    };
    protected _writeObject(value: {
      $class: string;
      $: Record<string, unknown>;
    }): this;
    protected writeDouble(value: number): this;
    protected writeInt(value: number): this;
    protected writeString(value: string): this;
    write(value: unknown): this;
    get(): Buffer;
  }

  export class DecoderV2 {
    constructor(bytes: Buffer);
    protected readonly BYTE_CODES: Readonly<Partial<Record<number, string>>>;
    protected byteBuffer: {
      get(position: number): number | undefined;
      position(): number;
      skip(bytes: number): void;
    };
    protected _addRef(value: object): void;
    protected readonly classes: Array<{ name: string; fields: string[] }>;
    protected readonly types: string[];
    protected readonly refId: number;
    protected readRefId(): number;
    protected _readFixedLengthItems(length: number, list: unknown[], withType?: boolean): void;
    protected _readUTF8String(length?: number): string;
    protected _readMap(view: Record<string, unknown>): Record<string, unknown>;
    protected readType(): string;
    read(withType?: boolean): unknown;
    readString(): string;
    readBytes(): Buffer;
    readInt(): number;
    readLong(): number | string | bigint;
  }
}
