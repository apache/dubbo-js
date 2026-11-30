// Licensed to the Apache Software Foundation (ASF) under one or more
// contributor license agreements.  See the NOTICE file distributed with
// this work for additional information regarding copyright ownership.
// The ASF licenses this file to You under the Apache License, Version 2.0
// (the "License"); you may not use this file except in compliance with
// the License.  You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { Code } from "../code.js";
import { DubboError } from "../dubbo-error.js";
import { parseTimeout as parseGrpcTimeout } from "../protocol-grpc/parse-timeout.js";
import { parseTimeout as parseTripleTimeout } from "../protocol-triple/parse-timeout.js";
import { getAbortSignalReason, getSignalDeadline } from "./signals.js";

export type RequestTimeoutHeader = "grpc-timeout" | "tri-service-timeout";

/** Format a relative timeout using the protocol's wire limits. */
export function formatRequestTimeout(
  header: RequestTimeoutHeader,
  timeoutMs: number
): string {
  const milliseconds = Math.max(0, Math.ceil(timeoutMs));
  if (header === "tri-service-timeout") {
    return String(Math.min(milliseconds, 9_999_999_999));
  }
  const max = 99_999_999;
  if (milliseconds <= max) return `${milliseconds}m`;
  const seconds = Math.ceil(milliseconds / 1_000);
  if (seconds <= max) return `${seconds}S`;
  const minutes = Math.ceil(milliseconds / 60_000);
  if (minutes <= max) return `${minutes}M`;
  return `${Math.min(Math.ceil(milliseconds / 3_600_000), max)}H`;
}

/** Capture the upstream deadline and evaluate it again when sending headers. */
export function prepareRequestTimeout(
  header: RequestTimeoutHeader,
  signal: AbortSignal | undefined,
  current: string | null
): (() => string) | undefined {
  const deadline = getSignalDeadline(signal);
  if (deadline === undefined) return;
  const parse =
    header === "grpc-timeout" ? parseGrpcTimeout : parseTripleTimeout;
  const supplied = parse(current, Infinity);
  const wireDeadline =
    supplied.timeoutMs === undefined
      ? deadline
      : Math.min(deadline, performance.now() + supplied.timeoutMs);
  return () => {
    if (signal?.aborted) throw getAbortSignalReason(signal);
    const remaining = wireDeadline - performance.now();
    if (remaining <= 0) {
      throw new DubboError("the operation timed out", Code.DeadlineExceeded);
    }
    // Preserve an invalid user-supplied value for normal protocol validation.
    return supplied.error && current !== null
      ? current
      : formatRequestTimeout(header, remaining);
  };
}

/** Refresh the wire timeout without changing the caller's headers. */
export function requestHeadersWithTimeout(
  headers: Headers,
  header: RequestTimeoutHeader | undefined,
  signal: AbortSignal | undefined
): Headers {
  if (header === undefined) return headers;
  const timeout = prepareRequestTimeout(header, signal, headers.get(header));
  if (timeout === undefined) return headers;
  const result = new Headers(headers);
  result.set(header, timeout());
  return result;
}
