/*
 * Licensed to the Apache Software Foundation (ASF) under one or more
 * contributor license agreements. See the NOTICE file distributed with
 * this work for additional information regarding copyright ownership.
 * The ASF licenses this file to You under the Apache License, Version 2.0
 * (the "License"); you may not use this file except in compliance with
 * the License. You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { metrics } from "@opentelemetry/api";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import type { MetricReader } from "@opentelemetry/sdk-metrics";
import type { ObservableOptions } from "./observable.js";

export class Observable {
  private readonly provider?: MeterProvider;

  constructor(options?: ObservableOptions) {
    this.provider = getMetricReaderProvider(options?.configuration);
  }

  start(): void {
    if (this.provider) metrics.setGlobalMeterProvider(this.provider);
  }

  shutdown(): Promise<void> | undefined {
    return this.provider?.shutdown();
  }
}

export function createObservable(options?: ObservableOptions): Observable {
  return new Observable(options);
}

const meterProviders = new WeakMap<MetricReader, MeterProvider>();

/** @private Internal code, does not follow semantic versioning. */
export function getMetricReaderProvider(
  configuration?: ObservableOptions["configuration"]
): MeterProvider | undefined {
  const reader = configuration?.metricReader;
  if (!reader) return;
  const existing = meterProviders.get(reader);
  if (existing) return existing;
  const provider = new MeterProvider({
    resource: configuration.resource,
    views: configuration.views,
    readers: [reader],
  });
  meterProviders.set(reader, provider);
  return provider;
}
