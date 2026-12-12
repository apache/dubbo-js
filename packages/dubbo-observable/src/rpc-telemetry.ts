/*
 * Licensed to the Apache Software Foundation (ASF) under one or more
 * contributor license agreements.  See the NOTICE file distributed with
 * this work for additional information regarding copyright ownership.
 * The ASF licenses this file to You under the Apache License, Version 2.0
 * (the "License"); you may not use this file except in compliance with
 * the License.  You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import {
  context, metrics, propagation, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace
} from "@opentelemetry/api";

interface Operation {
  scope: "call" | "attempt" | "execution";
  service: string;
  method: string;
}

/** Use the application's OpenTelemetry providers without starting another SDK. */
export function createRpcTelemetry() {
  const name = "@apachedubbo/dubbo-node";
  const tracer = trace.getTracer(name);
  const meter = metrics.getMeter(name);
  const duration = meter.createHistogram("dubbo.rpc.duration", { unit: "ms" });
  const count = meter.createCounter("dubbo.rpc.completed");
  return (op: Operation, incoming?: { traceparent?: string; tracestate?: string }) => {
    const server = op.scope === "execution";
    const parent = server ? propagation.extract(ROOT_CONTEXT, incoming ?? {}) : context.active();
    const attributes = {
      "rpc.system": "dubbo", "rpc.service": op.service,
      "rpc.method": op.method, "dubbo.scope": op.scope
    };
    const span = tracer.startSpan(op.service + "/" + op.method, {
      attributes,
      kind: server ? SpanKind.SERVER : op.scope === "call" ? SpanKind.CLIENT : SpanKind.INTERNAL
    }, parent);
    const active = trace.setSpan(parent, span);
    const carrier: Record<string, string> = {};
    if (op.scope === "call") propagation.inject(active, carrier);
    return {
      trace: { traceparent: carrier.traceparent, tracestate: carrier.tracestate },
      run<T>(task: () => T): T { return context.with(active, task); },
      end(result: { code: number; durationMs: number }) {
        const labels = { ...attributes, "dubbo.code": result.code };
        span.setAttribute("dubbo.code", result.code);
        if (result.code) span.setStatus({ code: SpanStatusCode.ERROR });
        span.end();
        count.add(1, labels);
        duration.record(result.durationMs, labels);
      }
    };
  };
}
