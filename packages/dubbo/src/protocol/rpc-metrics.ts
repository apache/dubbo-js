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

import type { Code } from "../code.js";
import type { TripleClientServiceOptions } from "../protocol-triple/client-service-options.js";

/** A local metrics sink. No telemetry SDK is required by a transport. */
export type RpcMetrics = (operation: {
  scope: "call" | "execution";
  service: string;
  method: string;
  serviceVersion: string;
  serviceGroup: string;
  protocolVersion: string;
  protocol: string;
}) => ((outcome: { code: number; durationMs: number }) => void) | void;

export function measureRpc(metrics: RpcMetrics, operation: Parameters<RpcMetrics>[0]) {
  const startedAt = performance.now();
  try {
    const end = metrics(operation);
    return (code: Code | 0) => {
      try {
        if (end) void Promise.resolve(end({ code, durationMs: performance.now() - startedAt })).catch(() => undefined);
      } catch { /* An observer cannot change the outcome. */ }
    };
  } catch { return () => undefined; }
}

export function createConsumerCallMetrics(
  metrics: RpcMetrics | undefined,
  protocol: "grpc" | "grpc-web" | "connect"
) {
  if (!metrics) return undefined;
  return (service: string, method: string, scope?: TripleClientServiceOptions) =>
    measureRpc(metrics, {
      scope: "call", service, method, protocol,
      serviceVersion: scope?.serviceVersion ?? "",
      serviceGroup: scope?.serviceGroup ?? "",
      protocolVersion: protocol === "connect" ? "1" : "",
    });
}
