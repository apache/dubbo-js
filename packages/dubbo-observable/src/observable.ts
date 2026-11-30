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

import { metrics } from "@opentelemetry/api";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import type { MetricReader } from "@opentelemetry/sdk-metrics";
import { core, NodeSDK, resources } from "@opentelemetry/sdk-node";
import type { NodeSDKConfiguration } from "@opentelemetry/sdk-node";

export type ObservableOptions = {
  /**
   * Enable the monitor, default is false.
   */
  enable?: boolean,

  /**
   * Configuration for the monitor. Can see all the configuration options in the
   * [OpenTelemetry docs](https://opentelemetry.io/docs/languages/js/automatic/configuration/).
   */
  configuration?: Partial<NodeSDKConfiguration>
};

/**
 * Observability service management for managing the complete lifecycle of OT services
 */
export class Observable {
  private readonly sdk: NodeSDK;
  private readonly config: Partial<NodeSDKConfiguration>;
  private meterProvider?: MeterProvider;

  constructor(options?: ObservableOptions) {
    this.config = validateOpenTelemetryOption(options);
    const { metricReader, ...config } = this.config;
    this.sdk = new NodeSDK(metricReader ? { ...config, views: undefined } : config);
  }
  start(){
    this.meterProvider = getMetricReaderProvider(this.config);
    if (this.meterProvider) metrics.setGlobalMeterProvider(this.meterProvider);
    this.sdk.start();
  }
  async shutdown(): Promise<void> {
    await Promise.all([this.sdk.shutdown(), this.meterProvider?.shutdown()]);
  }
}

const meterProviders = new WeakMap<MetricReader, MeterProvider>();

/** @private Internal code, does not follow semantic versioning. */
export function getMetricReaderProvider(
  configuration?: ObservableOptions["configuration"]
): MeterProvider | undefined {
  const reader = configuration?.metricReader;
  if (!reader || core.getEnvWithoutDefaults().OTEL_SDK_DISABLED) return;
  const existing = meterProviders.get(reader);
  if (existing) return existing;

  const config = validateOpenTelemetryOption({ configuration });
  let resource = config.resource ?? resources.Resource.empty();
  if (config.autoDetectResources !== false) {
    resource = resource.merge(resources.detectResourcesSync({
      detectors: config.resourceDetectors ?? [
        resources.envDetector, resources.processDetector, resources.hostDetector,
      ],
    }));
  }
  if (config.serviceName !== undefined) {
    resource = resource.merge(new resources.Resource({ "service.name": config.serviceName }));
  }
  const provider = new MeterProvider({ resource, views: config.views, readers: [reader] });
  meterProviders.set(reader, provider);
  return provider;
}

/**
 * Creates a new instance of the Observable.
 */
export function createObservable(options?: ObservableOptions): Observable {
  return new Observable(options)
}

/**
 * Asserts that the options are within sane limits, and returns default values
 * where no value is provided.
 *
 * @param options
 */
export function validateOpenTelemetryOption(options?: ObservableOptions): Partial<NodeSDKConfiguration> {

  return {
    serviceName: options?.configuration?.serviceName ?? "Dubbo",
    ...options?.configuration,
  };
}
