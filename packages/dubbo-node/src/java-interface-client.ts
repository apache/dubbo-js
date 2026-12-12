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

import { MethodKind, proto3, ScalarType, StringValue } from "@bufbuild/protobuf";
import { appendHeaders, Code, DubboError } from "@apachedubbo/dubbo";
import type { CallOptions } from "@apachedubbo/dubbo";
import {
  checkCallSignal,
  isWrapperType,
  wrapperMedia,
  type WrapperContentType,
  createAsyncIterable,
  createCallDeadlineSignal,
  createConsumerCallMetrics,
  createLinkedAbortController,
  createMethodUrl,
  pipeTo,
  runWithSignal,
  sinkAllBytes,
  validateReadWriteMaxBytes,
  type ClientRequestDispatch,
  type CommonTransportOptions,
} from "@apachedubbo/dubbo/protocol";
import {
  codeFromHttpStatus,
  contentTypeUnaryJson,
  requestHeader,
} from "@apachedubbo/dubbo/protocol-triple";
import { isInteger, parse } from "lossless-json";
import { createTripleTransport } from "./grpc-transport.js";
import type { TripleTransportOptions } from "./grpc-transport.js";
import { decodeHessian, encodeHessian, toLong } from "./java-hessian.js";
import type { JavaTypeSchema } from "./java-hessian.js";
import { hessianLimits } from "./hessian-limits.js";
import type { HessianDecodeLimits } from "./hessian-options.js";
import type { NodeTransportOptions } from "./node-transport-options.js";
import { createNodeHttpClient } from "./node-universal-client.js";

declare const javaSignature: unique symbol;

export type JavaUnaryMethod<Args extends readonly unknown[], Result> = {
  readonly method: string;
  /** Java parameter names from Class.getName(), including array descriptors. */
  readonly parameterTypes: { readonly [Index in keyof Args]: string };
  /** Optional Hessian2 value schemas, in the same order as parameterTypes. */
  readonly parameterSchemas?: {
    readonly [Index in keyof Args]?: JavaTypeSchema;
  };
  readonly returnType: string;
  /** Optional Hessian2 reply schema. Use map and set schemas for native collections. */
  readonly returnSchema?: JavaTypeSchema;
  /** Convert the decoded reply to a domain type if additional mapping is needed. */
  readonly decode?: (value: unknown) => Result;
  readonly [javaSignature]?: { args: Args; result: Result };
};

type JavaMethods = Record<string, JavaUnaryMethod<readonly unknown[], unknown>>;

export interface JavaInterface<Methods extends JavaMethods> {
  readonly name: string;
  readonly methods: Methods;
}

export type JavaInterfaceClient<Methods extends JavaMethods, Options extends CallOptions = CallOptions> = {
  [Name in keyof Methods]: Methods[Name] extends JavaUnaryMethod<
    infer Args,
    infer Result
  >
    ? (...args: [...Args, Options?]) => Promise<Result>
    : never;
};

export type JavaInterfaceClientOptions = {
  baseUrl: string;
  group?: string;
  version?: string;
  timeoutMs?: number;
  readMaxBytes?: number;
  writeMaxBytes?: number;
  observableOptions?: CommonTransportOptions["observableOptions"];
  /** @private Observe native transport dispatch for a managed reference. */
  dispatch?: ClientRequestDispatch;
} & (
  | (({ encoding: "http-json"; contentType?: "application/json" }
    | { encoding?: never; contentType: "application/json" }) & {
      nodeOptions?: Extract<
        NodeTransportOptions,
        { httpVersion: "1.1" }
      >["nodeOptions"];
    })
  | (Omit<TripleTransportOptions, "contentType"> & ({
      encoding: "wrapper"; contentType?: WrapperContentType | "application/grpc" | "application/grpc+proto";
    } | {
      encoding?: "wrapper"; contentType: WrapperContentType | "application/grpc" | "application/grpc+proto";
    } | {
      encoding?: "grpc-json"; contentType: "application/grpc+json";
    }) & {
      serialization?: "hessian2";
      hessian?: HessianDecodeLimits;
    })
);

/** Describe a unary Java method and its typed JS call signature. */
export function javaUnary<Args extends readonly unknown[], Result>(
  method: JavaUnaryMethod<Args, Result>
): JavaUnaryMethod<Args, Result> {
  return method;
}

/** Define a Java interface client contract without a Protobuf IDL. */
export function defineJavaInterface<Methods extends JavaMethods>(
  name: string,
  methods: Methods
): JavaInterface<Methods> {
  if (!name || /[/?#\s]/.test(name)) {
    throw new DubboError("invalid Java interface name", Code.InvalidArgument);
  }
  return { name, methods };
}

const RequestWrapper = proto3.makeMessageType(
  "org.apache.dubbo.triple.TripleRequestWrapper",
  [
    { no: 1, name: "serializeType", kind: "scalar", T: ScalarType.STRING },
    {
      no: 2,
      name: "args",
      kind: "scalar",
      T: ScalarType.BYTES,
      repeated: true,
    },
    {
      no: 3,
      name: "argTypes",
      kind: "scalar",
      T: ScalarType.STRING,
      repeated: true,
    },
  ]
);

const ResponseWrapper = proto3.makeMessageType(
  "org.apache.dubbo.triple.TripleResponseWrapper",
  [
    { no: 1, name: "serializeType", kind: "scalar", T: ScalarType.STRING },
    { no: 2, name: "data", kind: "scalar", T: ScalarType.BYTES },
    { no: 3, name: "type", kind: "scalar", T: ScalarType.STRING },
  ]
);

const HESSIAN_WIRE_NAME = "hessian4";
const JAVA_EXCEPTION_HEADER = "tri-exception-code";

/** The gRPC transport frames these strings as JSON values without ProtoJSON quoting. */
class JavaJson extends StringValue {
  override toJsonString() { return this.value; }
  static override fromJsonString(value: string) { return new JavaJson({ value }); }
}

function javaJson(values: unknown[]) {
  return JSON.stringify(values.length === 1 ? values[0] : values,
    (_key: string, value: unknown) => typeof value === "bigint" ? toLong(value).toString() : value);
}

export function javaEncoding(options: { encoding?: string; contentType?: string }) {
  const type = options.contentType;
  const inferred = type === "application/json" ? "http-json"
    : type === "application/grpc+json" ? "grpc-json"
    : isWrapperType(type ?? null) || type === "application/grpc" || type === "application/grpc+proto"
      ? "wrapper" : undefined;
  if (type !== undefined && (!inferred || (options.encoding && options.encoding !== inferred)))
    throw new DubboError("Java encoding conflicts with contentType", Code.InvalidArgument);
  if (inferred) return inferred;
  if (options.encoding === "wrapper" || options.encoding === "http-json") return options.encoding;
  throw new DubboError("unsupported Java interface encoding", Code.InvalidArgument);
}

/** Create a direct Node.js client for a Dubbo Java interface. */
export function createJavaInterfaceClient<Methods extends JavaMethods>(
  service: JavaInterface<Methods>,
  options: JavaInterfaceClientOptions
): JavaInterfaceClient<Methods> {
  javaEncoding(options);
  if (options.encoding === undefined && options.contentType === "application/json")
    return createJavaInterfaceClient(service, { ...options, encoding: "http-json" });
  if (
    options.encoding !== "http-json" &&
    options.serialization !== undefined &&
    options.serialization !== "hessian2"
  ) {
    throw new DubboError(
      "unsupported Java request serialization",
      Code.Unimplemented
    );
  }
  if (options.encoding !== "http-json" && options.hessian) hessianLimits(options.hessian);
  const serviceType = { typeName: service.name, methods: {} };
  const metrics = createConsumerCallMetrics(
    options.observableOptions,
    options.encoding === "http-json" ? "connect" : "grpc"
  );
  const serviceOptions = {
    serviceGroup: options.group,
    serviceVersion: options.version,
    dispatch: options.dispatch,
  };
  const limits = validateReadWriteMaxBytes(
    options.readMaxBytes ?? 4 * 1024 * 1024,
    options.writeMaxBytes ?? 4 * 1024 * 1024,
    0
  );
  const transport =
    options.encoding !== "http-json"
      ? createTripleTransport({
          ...options,
          contentType: undefined,
          observableOptions: undefined,
          readMaxBytes: limits.readMaxBytes,
          writeMaxBytes: limits.writeMaxBytes,
        })
      : undefined;
  const http =
    options.encoding === "http-json"
      ? createNodeHttpClient({
          httpVersion: "1.1",
          nodeOptions: options.nodeOptions,
        })
      : undefined;
  const client = Object.create(null) as Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;
  for (const [name, descriptor] of Object.entries(service.methods)) {
    if (!descriptor.method || /[/?#\s]/.test(descriptor.method)) {
      throw new DubboError("invalid Java method name", Code.InvalidArgument);
    }
    if (
      descriptor.parameterSchemas &&
      descriptor.parameterSchemas.length > descriptor.parameterTypes.length
    ) {
      throw new DubboError(
        "too many Java parameter schemas",
        Code.InvalidArgument
      );
    }
    const method = {
      name: descriptor.method,
      kind: MethodKind.Unary as const,
      I: RequestWrapper,
      O: ResponseWrapper,
    };
    const url = createMethodUrl(options.baseUrl, serviceType, method);
    const invoke = async (...args: unknown[]) => {
      const argumentCount = descriptor.parameterTypes.length;
      if (args.length < argumentCount || args.length > argumentCount + 1) {
        throw new DubboError(
          `expected ${argumentCount} Java arguments`,
          Code.InvalidArgument
        );
      }
      const values = args.slice(0, argumentCount);
      const call = args[argumentCount] as CallOptions | undefined;
      const timeoutMs = call?.timeoutMs ?? options.timeoutMs;
      const deadline = createCallDeadlineSignal(timeoutMs, call?.signal);
      const controller = createLinkedAbortController(call?.signal, deadline?.signal);
      const { signal } = controller;
      try {
        return await runWithSignal(signal, () => exchange(values, call, timeoutMs, signal));
      } finally {
        deadline?.cleanup();
        controller.abort();
      }
    };

    async function exchange(
      values: unknown[],
      call: CallOptions | undefined,
      timeoutMs: number | undefined,
      signal: AbortSignal
    ): Promise<unknown> {
      let value: unknown;
      const requested = call?.contentType ?? options.contentType;
      const mode = requested === undefined ? options.encoding : javaEncoding({ contentType: requested });
      if ((mode === "http-json") !== !!http)
        throw new DubboError("call contentType conflicts with Java HTTP version", Code.InvalidArgument);
      if (transport && mode === "grpc-json") {
        if (Object.values(service.methods).filter(m => m.method === descriptor.method).length > 1)
          throw new DubboError("Java JSON requires a unique method", Code.InvalidArgument);
        const response = await transport.unary(
          serviceType, { ...method, I: JavaJson, O: JavaJson }, signal, timeoutMs, call?.headers,
          { value: javaJson(values) }, serviceOptions, { contentType: "application/grpc+json" }
        );
        checkCallSignal(signal);
        call?.onHeader?.(response.header);
        call?.onTrailer?.(response.trailer);
        try {
          value = parse(response.message.value, null, parseJavaNumber);
        } catch (reason) {
          throw new DubboError("invalid Java JSON reply", Code.DataLoss, undefined, undefined, reason);
        }
        if (descriptor.returnType === "void" && value !== null)
          throw new DubboError("expected null for a Java void reply", Code.DataLoss);
      } else if (transport) {
        const response = await transport.unary(
          serviceType,
          method,
          signal,
          timeoutMs,
          call?.headers,
          {
            serializeType: HESSIAN_WIRE_NAME,
            args: values.map((arg, index) =>
              encodeHessian(
                arg,
                descriptor.parameterTypes[index],
                descriptor.parameterSchemas?.[index]
              )
            ),
            argTypes: [...descriptor.parameterTypes],
          },
          { ...serviceOptions, javaWrapper: wrapperMedia(requested) }
        );
        checkCallSignal(signal);
        call?.onHeader?.(response.header);
        checkCallSignal(signal);
        call?.onTrailer?.(response.trailer);
        checkCallSignal(signal);
        if (
          response.message.serializeType !== HESSIAN_WIRE_NAME &&
          response.message.serializeType !== "hessian2"
        ) {
          throw new DubboError(
            "unsupported Java reply serialization",
            Code.Unimplemented
          );
        }
        const metadata = appendHeaders(response.header, response.trailer);
        const isJavaException = [response.header, response.trailer].some(
          (headers) => {
            const code = headers.get(JAVA_EXCEPTION_HEADER);
            return code !== null && code !== "0";
          }
        );
        try {
          value = decodeHessian(
            response.message.data,
            isJavaException ? undefined : descriptor.returnSchema,
            "hessian" in options ? options.hessian : undefined
          );
        } catch (reason) {
          if (reason instanceof DubboError)
            throw new DubboError(reason.rawMessage, reason.code, metadata, undefined, reason);
          throw new DubboError(
            "invalid Hessian2 reply",
            Code.DataLoss,
            metadata,
            undefined,
            reason
          );
        }
        if (isJavaException) {
          const detail =
            value instanceof Error
              ? value.message
              : (value as { detailMessage?: unknown } | null)?.detailMessage;
          throw new DubboError(
            typeof detail === "string" ? detail : "Java RPC failed",
            Code.Unknown,
            metadata,
            undefined,
            value
          );
        }
      } else if (http) {
        try {
          const header = requestHeader(
            MethodKind.Unary,
            false,
            timeoutMs,
            call?.headers,
            serviceOptions
          );
          // Dubbo decodes a single parameter as the entire HTTP body first.
          const body = new TextEncoder().encode(javaJson(values));
          if (body.length > limits.writeMaxBytes) {
            throw new DubboError(
              "Java request exceeds writeMaxBytes",
              Code.ResourceExhausted
            );
          }
          checkCallSignal(signal);
          const response = await http({
            url,
            method: "POST",
            header,
            timeoutHeader: "tri-service-timeout",
            signal,
            dispatch: options.dispatch,
            body: createAsyncIterable([body]),
          });
          checkCallSignal(signal);
          call?.onHeader?.(response.header);
          checkCallSignal(signal);
          const bytes = await pipeTo(
            response.body,
            sinkAllBytes(
              limits.readMaxBytes,
              response.header.get("content-length")
            ),
            { propagateDownStreamError: false }
          );
          checkCallSignal(signal);
          call?.onTrailer?.(response.trailer);
          checkCallSignal(signal);
          if (response.status < 200 || response.status >= 300) {
            throw new DubboError(
              `HTTP ${response.status}`,
              codeFromHttpStatus(response.status),
              response.header
            );
          }
          if (descriptor.returnType !== "void" || bytes.length > 0) {
            if (
              response.header
                .get("content-type")
                ?.split(";", 1)[0]
                .trim()
                .toLowerCase() !== contentTypeUnaryJson
            ) {
              throw new DubboError("expected a Java JSON reply", Code.DataLoss);
            }
            try {
              value = parse(
                new TextDecoder("utf-8", { fatal: true }).decode(bytes),
                null,
                parseJavaNumber
              );
            } catch (reason) {
              throw new DubboError(
                "invalid Java JSON reply",
                Code.DataLoss,
                undefined,
                undefined,
                reason
              );
            }
          }
        } catch (reason) {
          throw DubboError.from(reason);
        }
      }
      checkCallSignal(signal);
      if (descriptor.returnType === "void") return undefined;
      if (
        value !== null &&
        (descriptor.returnType === "long" ||
          descriptor.returnType === "java.lang.Long")
      ) {
        value = toLong(value);
      }
      return descriptor.decode ? descriptor.decode(value) : value;
    }
    client[name] = metrics ? async (...args) => {
      const complete = metrics(service.name, descriptor.method, serviceOptions);
      try {
        const result = await invoke(...args);
        complete(0);
        return result;
      } catch (reason) {
        complete(DubboError.from(reason).code);
        throw reason;
      }
    } : invoke;
  }
  return client as JavaInterfaceClient<Methods>;
}

function parseJavaNumber(value: string): number | bigint {
  const number = Number(value);
  return isInteger(value) && !Number.isSafeInteger(number)
    ? BigInt(value)
    : number;
}
