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
import org.apache.dubbo.rpc.Filter;
import org.apache.dubbo.rpc.Invocation;
import org.apache.dubbo.rpc.Invoker;
import org.apache.dubbo.rpc.Result;
import org.apache.dubbo.rpc.RpcException;
import org.apache.dubbo.rpc.RpcInvocation;
import org.apache.dubbo.rpc.RpcStatus;
import org.apache.dubbo.rpc.filter.ActiveLimitFilter;
import org.apache.dubbo.rpc.filter.ExecuteLimitFilter;

/** Defer the real filter's completion callbacks to keep selected invocations in flight. */
final class LimitVectors {
    private record Target(URL url) implements Invoker<Object> {
        public Class<Object> getInterface() { return Object.class; }
        public URL getUrl() { return url; }
        public boolean isAvailable() { return true; }
        public void destroy() {}
        public Result invoke(Invocation invocation) { return new AppResponse(); }
    }

    private record Pending(Filter.Listener listener, Target target, RpcInvocation call, Result result) {
        void complete() { listener.onResponse(result, target, call); }
        void fail() { listener.onError(new IllegalStateException("test"), target, call); }
    }

    private static Target target(String key, int port, String group) {
        return new Target(URL.valueOf("tri://127.0.0.1:" + port + "/example.Service"
                + "?methods=Unary,ServerStream,Free&timeout=20&group=" + group
                + "&" + key + "=1&Unary." + key + "=2&Free." + key + "=0"));
    }

    private static Pending start(Filter filter, Target target, String method) {
        RpcInvocation call = new RpcInvocation();
        call.setMethodName(method);
        Result result = filter.invoke(target, call);
        return new Pending((Filter.Listener) filter, target, call, result);
    }

    private static void expectLimit(Filter filter, Target target, String method) {
        try {
            start(filter, target, method);
        } catch (RpcException error) {
            if (error.isLimitExceed()) return;
            throw error;
        }
        throw new AssertionError("expected " + method + " to be limited");
    }

    private static int count(Target target, String method) {
        return RpcStatus.getStatus(target.url(), method).getActive();
    }

    private static String run(Filter filter, String key) {
        Target first = target(key, 50001, "a");
        Target second = target(key, 50002, "a");
        Pending one = start(filter, first, "Unary");
        Pending two = start(filter, target(key, 50001, "a"), "Unary");
        expectLimit(filter, first, "Unary");
        Pending stream = start(filter, first, "ServerStream");
        expectLimit(filter, first, "ServerStream");
        Pending other = start(filter, second, "Unary");
        Pending free = start(filter, first, "Free");
        Pending another = start(filter, first, "Free");
        String counts = count(first, "Unary") + "," + count(first, "ServerStream") + ","
                + count(second, "Unary") + "," + count(first, "Free") + ","
                + count(target(key, 50001, "b"), "Unary");
        one.fail();
        start(filter, first, "Unary").complete();
        two.complete();
        stream.complete();
        other.complete();
        free.complete();
        another.complete();
        return counts + "," + RpcStatus.getStatus(first.url()).getActive()
                + "," + RpcStatus.getStatus(second.url()).getActive();
    }

    static void run() {
        System.out.println("LIMIT_COUNTS " + run(new ActiveLimitFilter(), "actives")
                + "/" + run(new ExecuteLimitFilter(), "executes"));
    }
}
