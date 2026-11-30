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
import { MetricReader } from "@opentelemetry/sdk-metrics";
import { createObservable, getMetricReaderProvider } from "./observable-browser.js";
import { ConsumerMeterCollector, ProviderMeterCollector } from "./meter-collector.js";

class ManualMetricReader extends MetricReader {
  protected onForceFlush(): Promise<void> {
    return Promise.resolve();
  }

  protected onShutdown(): Promise<void> {
    return Promise.resolve();
  }
}

describe("browser observability", () => {
  it("reuses the scoped provider without replacing the global provider", async () => {
    const globalReader = new ManualMetricReader();
    const scopedReader = new ManualMetricReader();
    const observable = createObservable({ configuration: { metricReader: globalReader } });
    try {
      observable.start();
      const globalProvider = metrics.getMeterProvider();
      const provider = getMetricReaderProvider({ metricReader: scopedReader });
      expect(provider).toBeDefined();
      expect(getMetricReaderProvider({ metricReader: scopedReader })).toBe(provider);
      expect(metrics.getMeterProvider()).toBe(globalProvider);
      new ConsumerMeterCollector(undefined, provider).consumerRequest({ service: "scoped" });

      const { resourceMetrics } = await scopedReader.collect();
      const counter = resourceMetrics.scopeMetrics
        .flatMap(({ metrics }) => metrics)
        .find(({ descriptor }) => descriptor.name === "dubbo_consumer_requests_total");
      expect(counter?.dataPoints[0].attributes.service).toBe("scoped");
      expect((await globalReader.collect()).resourceMetrics.scopeMetrics).toEqual([]);
    } finally {
      await Promise.all([observable.shutdown(), scopedReader.shutdown()]);
      metrics.disable();
    }
  });

  it("collects metrics with the supplied reader", async () => {
    const metricReader = new ManualMetricReader();
    const observable = createObservable({ configuration: { metricReader } });
    try {
      observable.start();
      metrics.getMeter("test").createCounter("test.counter").add(7);
      const { resourceMetrics } = await metricReader.collect();
      const [scope] = resourceMetrics.scopeMetrics;
      expect(scope.metrics[0].dataPoints[0].value).toBe(7);
    } finally {
      await observable.shutdown();
      metrics.disable();
    }
  });

  it("exports RPC duration as a histogram grouped by stable status", async () => {
    const metricReader = new ManualMetricReader();
    const observable = createObservable({ configuration: { metricReader } });
    try {
      observable.start();
      const provider = new ProviderMeterCollector();
      provider.providerRequestDuration(12, { "rpc.status_code": "OK" });
      provider.providerRequestDuration(120, {
        "rpc.status_code": "DEADLINE_EXCEEDED",
      });
      provider.providerRequestDuration(130, {
        "rpc.status_code": "DEADLINE_EXCEEDED",
      });
      const { resourceMetrics } = await metricReader.collect();
      const metric = resourceMetrics.scopeMetrics
        .flatMap((scope) => scope.metrics)
        .find(
          (metric) => metric.descriptor.name === "dubbo_provider_request_duration"
        );
      expect(metric?.descriptor.unit).toBe("ms");
      expect(metric?.dataPoints).toEqual(
        jasmine.arrayWithExactContents([
          jasmine.objectContaining({
            attributes: { "rpc.status_code": "OK" },
            value: jasmine.objectContaining({ count: 1, sum: 12 }),
          }),
          jasmine.objectContaining({
            attributes: { "rpc.status_code": "DEADLINE_EXCEEDED" },
            value: jasmine.objectContaining({ count: 2, sum: 250 }),
          }),
        ])
      );
    } finally {
      await observable.shutdown();
      metrics.disable();
    }
  });

});
