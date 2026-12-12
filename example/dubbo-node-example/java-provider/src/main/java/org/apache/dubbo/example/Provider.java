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

package org.apache.dubbo.example;

import org.apache.dubbo.config.ApplicationConfig;
import org.apache.dubbo.config.ProtocolConfig;
import org.apache.dubbo.config.RegistryConfig;
import org.apache.dubbo.config.ServiceConfig;
import org.apache.dubbo.config.bootstrap.DubboBootstrap;

import java.util.Collections;
import java.util.List;

public final class Provider {
    public static void main(String[] args) {
        String registryAddress = System.getenv("DUBBO_JAVA_REGISTRY_URL");
        RegistryConfig registry = new RegistryConfig(registryAddress == null ? "N/A" : registryAddress);
        if (registryAddress != null) {
            registry.setRegisterMode("instance");
            registry.setUsername(System.getenv("DUBBO_REGISTRY_USERNAME"));
            registry.setPassword(System.getenv("DUBBO_REGISTRY_PASSWORD"));
        }

        ApplicationConfig application = new ApplicationConfig("java-example-provider");
        application.setMetadataType("local");
        application.setMetadataServiceProtocol("tri");
        ProtocolConfig protocol = new ProtocolConfig("tri", 50052);
        protocol.setHost("127.0.0.1");
        protocol.setSerialization("hessian2");

        ServiceConfig<GreetingService> service = new ServiceConfig<>();
        service.setInterface(GreetingService.class);
        if ("1".equals(System.getenv("DUBBO_TRIPLE_MEDIA"))) {
            service.setParameters(Collections.singletonMap("tri.content-types",
                    "application/grpc+proto,application/json,application/grpc+json,application/triple+wrapper"));
        }
        service.setGroup("dubbo");
        service.setVersion("1.0.0");
        service.setRef(new GreetingService() {
            @Override
            public String greet(String name) {
                return "Hello, " + name;
            }

            @Override
            public Profile findProfile(long id) {
                return new Profile(id, List.of("dubbo", "hessian2"));
            }
        });

        DubboBootstrap bootstrap = DubboBootstrap.getInstance()
                .application(application).registry(registry).protocol(protocol).service(service);
        bootstrap.start();
        System.out.println("Java Triple provider is listening on port 50052");
        bootstrap.await();
    }
}
