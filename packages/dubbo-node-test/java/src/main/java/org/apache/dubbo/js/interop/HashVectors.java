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
import org.apache.dubbo.rpc.Invocation;
import org.apache.dubbo.rpc.Invoker;
import org.apache.dubbo.rpc.Result;
import org.apache.dubbo.rpc.RpcInvocation;
import org.apache.dubbo.rpc.cluster.loadbalance.ConsistentHashLoadBalance;

import java.util.ArrayList;
import java.util.List;

/** Run the actual Dubbo selector against a fixed directory without opening sockets. */
final class HashVectors {
    record Target(URL url) implements Invoker<Object> {
        public Class<Object> getInterface() { return Object.class; }
        public URL getUrl() { return url; }
        public boolean isAvailable() { return true; }
        public void destroy() {}
        public Result invoke(Invocation invocation) { throw new AssertionError(); }
    }

    static void run(String[] args) {
        List<Invoker<Object>> targets = new ArrayList<>();
        for (int i = 1; i < args.length; i++) {
            URL url = URL.valueOf("tri://" + args[i] + "/example.Service"
                    + "?methods=Unary&Unary.hash.nodes=64&Unary.hash.arguments=1,0");
            if (!"1,0".equals(url.getMethodParameter("Unary", "hash.arguments"))) {
                throw new AssertionError(url);
            }
            targets.add(new Target(url));
        }
        ConsistentHashLoadBalance balance = new ConsistentHashLoadBalance();
        RpcInvocation call = new RpcInvocation();
        call.setMethodName("Unary");
        List<String> choices = new ArrayList<>();
        for (int i = 0; i < 32; i++) {
            call.setArguments(new Object[] {i == 0 ? null : Long.MAX_VALUE, "租户-" + i});
            Invoker<Object> selected = balance.select(targets, targets.get(0).getUrl(), call);
            choices.add(String.valueOf(targets.indexOf(selected)));
        }
        System.out.println("HASH_CHOICES " + String.join(",", choices));
    }
}
