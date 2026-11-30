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

import type { DubboOptions } from "@apachedubbo/dubbo-node";

export const scope = { group: "dubbo", version: "1.0.0" };
export const registryAddress = process.env.DUBBO_REGISTRY_URL;

export function discoveryOptions(publish = false): Pick<DubboOptions, "registry" | "configCenter"> {
  if (!registryAddress) return {};
  const writer = process.env.DUBBO_NACOS_WRITER_USERNAME;
  return {
    registry: {
      main: {
        address: registryAddress,
        username: process.env.DUBBO_REGISTRY_USERNAME,
        password: process.env.DUBBO_REGISTRY_PASSWORD,
        ...(publish && writer && {
          nacosConfigWriter: {
            username: writer,
            password: process.env.DUBBO_NACOS_WRITER_PASSWORD ?? "",
          },
        }),
      },
    },
    configCenter: process.env.DUBBO_CONFIG_CENTER === "1"
      ? { registry: "main" }
      : undefined,
  };
}
