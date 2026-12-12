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
import org.apache.dubbo.rpc.AppResponse;
import org.apache.dubbo.rpc.Invocation;
import org.apache.dubbo.rpc.Invoker;
import org.apache.dubbo.rpc.Result;
import org.apache.dubbo.rpc.RpcContext;
import org.apache.dubbo.rpc.RpcInvocation;
import org.apache.dubbo.rpc.cluster.ClusterInvoker;
import org.apache.dubbo.rpc.cluster.Directory;
import org.apache.dubbo.rpc.cluster.directory.StaticDirectory;
import org.apache.dubbo.rpc.cluster.loadbalance.RandomLoadBalance;
import org.apache.dubbo.rpc.cluster.support.registry.ZoneAwareClusterInvoker;

import java.util.ArrayList;
import java.util.List;

/** Real multi-registry strategy over two controlled cluster invokers. */
final class RegistryVectors {
    private record Registry(String zone, boolean preferred, int weight, boolean available) implements ClusterInvoker<Object> {
        public Class<Object> getInterface() { return Object.class; }
        public URL getUrl() { return URL.valueOf("consumer://127.0.0.1/example.Service"); }
        public URL getRegistryUrl() {
            return URL.valueOf("registry://127.0.0.1/org.apache.dubbo.registry.RegistryService"
                    + "?zone=" + zone + "&preferred=" + preferred + "&weight=" + weight);
        }
        public boolean isAvailable() { return available; }
        public boolean isDestroyed() { return false; }
        public Directory<Object> getDirectory() { return null; }
        public void destroy() {}
        public Result invoke(Invocation invocation) { return new AppResponse(zone); }
    }

    private static String choose(boolean preferred, boolean available, String zone, boolean force) {
        List<Invoker<Object>> targets = new ArrayList<>();
        targets.add(new Registry("east", preferred, 0, available));
        targets.add(new Registry("west", false, 100, true));
        var directory = new StaticDirectory<>(targets.get(0).getUrl(), targets);
        var selector = new ZoneAwareClusterInvoker<>(directory);
        RpcInvocation call = new RpcInvocation();
        call.setMethodName("Unary");
        var context = RpcContext.getClientAttachment();
        context.setAttachment("registry_zone", zone);
        context.setAttachment("registry_zone_force", String.valueOf(force));
        try {
            return (String) selector.doInvoke(call, targets, new RandomLoadBalance()).getValue();
        } catch (IllegalStateException error) {
            if (!force || !error.getMessage().contains("No registry instance in zone")) throw error;
            return "unavailable";
        } finally {
            context.removeAttachment("registry_zone");
            context.removeAttachment("registry_zone_force");
            selector.destroy();
        }
    }

    static void run() {
        System.out.println("REGISTRY_CHOICES " + String.join(",",
                choose(true, true, "west", true), choose(true, false, "west", true),
                choose(false, true, "east", true), choose(false, true, "missing", true),
                choose(false, true, "missing", false), choose(false, true, "", false)));
    }
}
