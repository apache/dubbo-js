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

import {
  ConsumerMeterCollector,
  createObservable,
  getMetricReaderProvider,
} from "@apachedubbo/dubbo-observable";
import type { ObservableOptions } from "@apachedubbo/dubbo-observable";
import { Code } from "../code.js";
import type { TripleClientServiceOptions } from "../protocol-triple/client-service-options.js";
import { codeToString } from "../protocol-triple/code-string.js";

const meterOptions = {
  name: "DubboJS Consumer Metrics Collector",
  version: "v1.0.0",
};
const consumerMeters = new WeakMap<
  NonNullable<ReturnType<typeof getMetricReaderProvider>>,
  ConsumerMeterCollector
>();
let globalConsumerMeter: ConsumerMeterCollector | undefined;
let observableStarted = false;

export function rpcMetricStatus(code: Code | 0): string {
  return code === 0
    ? "OK"
    : codeToString(
        typeof Code[code] === "string" ? code : Code.Unknown
      ).toUpperCase();
}

/** @private Internal code, does not follow semantic versioning. */
export function createConsumerCallMetrics(
  options: ObservableOptions | undefined,
  protocol: "grpc" | "grpc-web" | "connect"
) {
  if (!options?.enable) return undefined;
  const configuration = options.configuration;
  const provider = getMetricReaderProvider(configuration);
  if (!observableStarted) {
    // Tracing and logging keep a process-wide SDK. Consumer readers have
    // their own providers and do not change the process-wide meter provider.
    createObservable(configuration?.metricReader ? {
      ...options,
      configuration: { ...configuration, metricReader: undefined, views: undefined },
    } : options).start();
    observableStarted = true;
  }
  let meter: ConsumerMeterCollector;
  if (provider) {
    meter = consumerMeters.get(provider) ?? new ConsumerMeterCollector(meterOptions, provider);
    consumerMeters.set(provider, meter);
  } else {
    meter = globalConsumerMeter ??= new ConsumerMeterCollector(meterOptions);
  }
  return (service: string, method: string, scope?: TripleClientServiceOptions) => {
    const startedAt = performance.now();
    const attributes = {
      service,
      method,
      serviceVersion: scope?.serviceVersion ?? "",
      serviceGroup: scope?.serviceGroup ?? "",
      protocolVersion: protocol === "connect" ? "1" : "",
      protocol,
    };
    meter.consumerRequest(attributes);
    return (code: Code | 0) => {
      const outcome = { ...attributes, "rpc.status_code": rpcMetricStatus(code) };
      meter.consumerRequestDuration(performance.now() - startedAt, outcome);
      if (code === 0) {
        meter.consumerRequestSucceed(outcome);
      } else {
        meter.consumerRequestFailed(outcome);
      }
    };
  };
}
