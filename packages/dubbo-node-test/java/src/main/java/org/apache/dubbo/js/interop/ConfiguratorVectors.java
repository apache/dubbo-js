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

package org.apache.dubbo.js.interop;

import org.apache.dubbo.common.URL;
import org.apache.dubbo.common.config.configcenter.ConfigChangeType;
import org.apache.dubbo.common.config.configcenter.ConfigChangedEvent;
import org.apache.dubbo.common.config.configcenter.ConfigurationListener;
import org.apache.dubbo.common.config.configcenter.DynamicConfiguration;
import org.apache.dubbo.common.utils.Holder;
import org.apache.dubbo.rpc.Invoker;
import org.apache.dubbo.rpc.RpcInvocation;
import org.apache.dubbo.rpc.cluster.Configurator;
import org.apache.dubbo.rpc.cluster.configurator.parser.ConfigParser;
import org.apache.dubbo.rpc.cluster.router.state.BitList;
import org.apache.dubbo.rpc.cluster.router.state.StateRouter;

import java.util.ArrayList;
import java.util.List;

/** Exercise the release's parser, ordering and override implementation on a provider or consumer URL. */
final class ConfiguratorVectors {
    static void run(String[] args) {
        URL target = URL.valueOf(args[1]);
        System.out.println("CONFIG_KEY " + DynamicConfiguration.getRuleKey(target));
        for (int index = 2; index < args.length; index++) {
            for (Configurator entry : Configurator.toConfigurators(
                    ConfigParser.parseConfigurators(args[index])).orElseThrow()) {
                target = entry.configure(target);
            }
        }
        System.out.println("CONFIG_VALUES " + String.join(",",
                target.getMethodParameter("Unary", "timeout", "-"),
                target.getMethodParameter("Other", "timeout", "-"),
                target.getMethodParameter("Unary", "retries", "-"),
                target.getMethodParameter("Unary", "weight", "-"),
                target.getParameter("disabled", "-")));
    }

    @SuppressWarnings("unchecked")
    static void affinity() throws ReflectiveOperationException {
        // 3.3.0 has the routing SPI but no affinity implementation.
        var constructor = Class.forName("org.apache.dubbo.rpc.cluster.router.affinity.config.AffinityServiceStateRouter")
                .getConstructor(URL.class);
        List<Invoker<Object>> targets = new ArrayList<>();
        for (int i = 0; i < 4; i++) {
            targets.add(new HashVectors.Target(URL.valueOf("tri://127.0.0.1:" + (50001 + i)
                    + "/example.Service?region=" + (i < 2 ? "east" : "west"))));
        }
        List<String> sizes = new ArrayList<>();
        for (String region : List.of("east", "missing")) {
            URL url = URL.valueOf("consumer://127.0.0.1/example.Service?region=" + region);
            StateRouter<Object> router = (StateRouter<Object>) constructor.newInstance(url);
            try {
                for (int ratio : List.of(0, 50, 51)) {
                    String config = "configVersion: v3.1\nscope: service\nkey: example.Service\n"
                            + "enabled: true\nruntime: true\naffinityAware:\n  key: region\n  ratio: " + ratio;
                    ((ConfigurationListener) router).process(new ConfigChangedEvent(
                            "example.Service::", "dubbo", config, ConfigChangeType.ADDED));
                    RpcInvocation call = new RpcInvocation();
                    call.setMethodName("Unary");
                    sizes.add(String.valueOf(router.route(
                            new BitList<>(targets), url, call, false, new Holder<>()).size()));
                }
            } finally {
                router.stop();
            }
        }
        System.out.println("AFFINITY_SIZES " + String.join(",", sizes));
    }
}
