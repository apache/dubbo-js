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

import com.alibaba.nacos.api.NacosFactory;
import com.alibaba.nacos.api.PropertyKeyConst;
import com.alibaba.nacos.api.config.ConfigService;

import org.apache.dubbo.common.Version;
import org.apache.dubbo.common.stream.StreamObserver;
import org.apache.dubbo.config.AbstractInterfaceConfig;
import org.apache.dubbo.config.ApplicationConfig;
import org.apache.dubbo.config.ConfigCenterConfig;
import org.apache.dubbo.config.MetadataReportConfig;
import org.apache.dubbo.config.ModuleConfig;
import org.apache.dubbo.config.ProtocolConfig;
import org.apache.dubbo.config.ProviderConfig;
import org.apache.dubbo.config.ReferenceConfig;
import org.apache.dubbo.config.RegistryConfig;
import org.apache.dubbo.config.ServiceConfig;
import org.apache.dubbo.config.SslConfig;
import org.apache.dubbo.config.bootstrap.DubboBootstrap;
import org.apache.dubbo.rpc.Constants;
import org.apache.dubbo.rpc.RpcContext;
import org.apache.dubbo.rpc.cluster.Merger;

import org.apache.curator.framework.CuratorFramework;
import org.apache.curator.framework.CuratorFrameworkFactory;
import org.apache.curator.retry.RetryOneTime;
import org.apache.curator.test.InstanceSpec;
import org.apache.curator.test.TestingCluster;
import org.apache.curator.test.TestingServer;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.Properties;

public final class DiscoveryMain {
    private static boolean rpcAuth;
    private static boolean customAuth;
    private static final String SERVICE_VERSION = "2.1.0";

    public static void main(String[] args) throws Exception {
        String role = args[0];
        if (role.equals("registry-vectors")) {
            RegistryVectors.run();
            return;
        }
        if (role.equals("affinity-vectors")) {
            ConfiguratorVectors.affinity();
            return;
        }
        if (role.equals("configurator-vectors")) {
            ConfiguratorVectors.run(args);
            return;
        }
        if (role.equals("hash-vectors")) {
            HashVectors.run(args);
            return;
        }
        if (role.equals("limit-vectors")) {
            LimitVectors.run();
            return;
        }
        if (role.equals("zookeeper")) {
            System.setProperty("zookeeper.admin.enableServer", "false");
            System.setProperty("zookeeper.4lw.commands.whitelist", "wchp");
            try (TestingServer server = new TestingServer();
                    BufferedReader commands = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8))) {
                System.out.println("ZOOKEEPER_READY " + server.getConnectString());
                for (String command; (command = commands.readLine()) != null; ) {
                    if (command.equals("stop")) {
                        server.stop();
                        System.out.println("ZOOKEEPER_STOPPED true");
                    } else if (command.equals("restart")) {
                        server.restart();
                        System.out.println("ZOOKEEPER_RESTARTED true");
                    }
                }
            }
            return;
        }
        if (role.equals("zookeeper-ensemble")) {
            runEnsemble();
            return;
        }
        if (role.equals("put-zookeeper-config") || role.equals("delete-zookeeper-config")) {
            writeConfig(args[1], args[2], args[3], role.startsWith("delete-") ? null : args[4]);
            return;
        }
        if (role.equals("nacos-mapping-cas")) {
            publishMapping(args[1], args[2], args[3], args[4]);
            return;
        }
        RegistryConfig registry = new RegistryConfig(args[1]);
        if (args[1].startsWith("nacos:") && System.getenv("DUBBO_NACOS_JAVA_USERNAME") != null) {
            registry.setUsername(System.getenv("DUBBO_NACOS_JAVA_USERNAME"));
            registry.setPassword(System.getenv("DUBBO_NACOS_JAVA_PASSWORD"));
        }
        registry.setRegisterMode("instance");
        String metadataAddress = System.getenv("DUBBO_FIXTURE_METADATA_ADDRESS");
        registry.setUseAsMetadataCenter(metadataAddress == null);
        registry.setUseAsConfigCenter(false);
        ApplicationConfig application = new ApplicationConfig(args[2]);
        application.setMetadataType(args[3]);
        boolean graceful = role.equals("provider-graceful");
        application.setQosEnable(graceful);
        if (graceful) {
            application.setQosPort(Integer.parseInt(args[6]));
            application.setQosAcceptForeignIp(false);
        }
        application.setEnableFileCache(false);
        application.setMetadataServiceProtocol("tri");
        int port = Integer.parseInt(args[4]);
        String group = args[5];
        System.setProperty("dubbo.application.service-discovery.migration", "FORCE_APPLICATION");
        DubboBootstrap bootstrap = DubboBootstrap.getInstance().application(application).registry(registry);
        if (metadataAddress != null) {
            MetadataReportConfig metadataReport = new MetadataReportConfig();
            metadataReport.setAddress(metadataAddress);
            bootstrap.metadataReport(metadataReport);
        }
        customAuth = role.equals("provider-custom") || role.equals("consumer-custom");
        rpcAuth = customAuth || role.equals("provider-basic") || role.equals("consumer-basic");
        if (role.equals("provider-basic") || role.equals("provider-custom")) {
            provide(bootstrap, port, group, null, null, true, null);
        } else if (role.equals("provider")) {
            provide(bootstrap, port, group, args.length > 6 ? args[6] : null, args.length > 7 ? args[7] : null, false, null);
        } else if (role.equals("provider-path")) {
            providePaths(bootstrap, port, group, args[6]);
        } else if (role.equals("consumer-path")) {
            consumePath(bootstrap, group);
        } else if (role.equals("provider-token")) {
            ProviderConfig defaults = new ProviderConfig();
            defaults.setToken(args[6]);
            bootstrap.provider(defaults);
            provide(bootstrap, port, group, null, null, true, null);
        } else if (role.equals("provider-roundrobin")) {
            provide(bootstrap, port, group, null, null, false, "roundrobin");
        } else if (role.equals("provider-policy")) {
            ProviderConfig defaults = new ProviderConfig();
            defaults.setDeprecated(true);
            defaults.setRetries(1);
            bootstrap.provider(defaults);
            provide(bootstrap, port, group, null, null, false, null);
        } else if (role.equals("provider-load-baseline")) {
            ProviderConfig defaults = new ProviderConfig();
            defaults.setWarmup(0);
            bootstrap.provider(defaults);
            provide(bootstrap, port, group, null, null, true, null);
        } else if (graceful) {
            provide(bootstrap, port, group, null, null, false, null);
        } else if (role.equals("consumer") || role.equals("consumer-basic") || role.equals("consumer-custom")) {
            consume(bootstrap, group, "js", null, false);
        } else if (role.equals("consumer-merge")) {
            consume(bootstrap, group, "merged", null, false, false, true);
        } else if (role.equals("consumer-adaptive-feedback")) {
            consume(bootstrap, group, "js", null, false, true);
        } else if (role.equals("consumer-tls")) {
            SslConfig ssl = new SslConfig();
            ssl.setClientTrustCertCollectionPath(args[6]);
            ssl.setClientKeyCertChainPath(args[7]);
            ssl.setClientPrivateKeyPath(args[8]);
            ModuleConfig module = new ModuleConfig();
            module.setCheckReferenceTimeout(9_000L);
            bootstrap.ssl(ssl).module(module);
            consume(bootstrap, group, "js", null, false);
        } else if (role.equals("consumer-live")) {
            consume(bootstrap, group, "js", null, true);
        } else if (role.equals("consumer-route")) {
            ConfigCenterConfig configCenter = new ConfigCenterConfig();
            configCenter.setAddress(args[1]);
            configCenter.setGroup("dubbo");
            bootstrap.configCenter(configCenter);
            consume(bootstrap, group, args[6], args[7], false);
        } else {
            throw new IllegalArgumentException("Unknown role: " + role);
        }
    }

    private static void runEnsemble() throws Exception {
        System.setProperty("zookeeper.admin.enableServer", "false");
        try (TestingCluster cluster = new TestingCluster(3);
                BufferedReader commands = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8))) {
            cluster.start();
            System.out.println("ZOOKEEPER_ENSEMBLE_READY " + cluster.getConnectString());
            for (String command; (command = commands.readLine()) != null && !command.equals("close"); ) {
                int port = Integer.parseInt(command);
                InstanceSpec member = cluster.getInstances().stream()
                        .filter(instance -> instance.getPort() == port)
                        .findFirst()
                        .orElseThrow();
                if (!cluster.killServer(member)) {
                    throw new IllegalStateException("Could not stop ZooKeeper member " + port);
                }
                System.out.println("ZOOKEEPER_MEMBER_STOPPED " + port);
            }
        }
        System.out.println("ZOOKEEPER_ENSEMBLE_CLOSED true");
        // Quorum peer shutdown can leave ZooKeeper sync threads alive in the embedded JVM.
        System.exit(0);
    }

    private static void publishMapping(String address, String key, String content, String md5) throws Exception {
        URI registry = URI.create(address);
        Properties config = new Properties();
        int port = registry.getPort() < 0 ? 8848 : registry.getPort();
        StringBuilder servers = new StringBuilder(registry.getHost()).append(':').append(port);
        if (System.getenv("DUBBO_NACOS_JAVA_USERNAME") != null) {
            config.setProperty(PropertyKeyConst.USERNAME, System.getenv("DUBBO_NACOS_JAVA_USERNAME"));
            config.setProperty(PropertyKeyConst.PASSWORD, System.getenv("DUBBO_NACOS_JAVA_PASSWORD"));
        } else if (registry.getUserInfo() != null) {
            String[] userInfo = registry.getUserInfo().split(":", 2);
            config.setProperty(PropertyKeyConst.USERNAME, userInfo[0]);
            config.setProperty(PropertyKeyConst.PASSWORD, userInfo.length > 1 ? userInfo[1] : "");
        }
        if (registry.getQuery() != null) {
            for (String parameter : registry.getQuery().split("&")) {
                String[] entry = parameter.split("=", 2);
                if (entry.length == 2) {
                    if (entry[0].equals("namespace")) {
                        config.setProperty(PropertyKeyConst.NAMESPACE, entry[1]);
                    } else if (entry[0].equals("backup")) {
                        servers.append(',').append(entry[1]);
                    }
                }
            }
        }
        config.setProperty(PropertyKeyConst.SERVER_ADDR, servers.toString());
        ConfigService client = NacosFactory.createConfigService(config);
        try {
            System.out.println("NACOS_CAS " + client.publishConfigCas(key, "mapping", content, md5));
        } finally {
            client.shutDown();
        }
    }

    private static void writeConfig(String address, String group, String key, String content) throws Exception {
        try (CuratorFramework client = CuratorFrameworkFactory.newClient(
                address.substring("zookeeper://".length()), new RetryOneTime(150))) {
            client.start();
            String path = "/dubbo/config/" + group + "/" + key;
            if (content == null) {
                client.delete().forPath(path);
                return;
            }
            byte[] data = content.getBytes(StandardCharsets.UTF_8);
            if (client.checkExists().forPath(path) == null) {
                client.create().creatingParentsIfNeeded().forPath(path, data);
            } else {
                client.setData().forPath(path, data);
            }
        }
    }

    private static void providePaths(DubboBootstrap bootstrap, int port, String group, String context) {
        ProtocolConfig protocol = new ProtocolConfig("tri", port);
        protocol.setSerialization("hessian2");
        if (!context.isEmpty()) protocol.setContextpath(context);
        ServiceConfig<WireInterop> service = new ServiceConfig<>();
        service.setInterface(WireInterop.class);
        service.setGroup(group);
        service.setVersion(SERVICE_VERSION);
        service.setRef(new DubboWireInteropTriple.WireInteropImplBase() {
            @Override
            public Payload unary(Payload request) {
                return request.toBuilder().setText("wire:" + request.getText()).build();
            }

            @Override
            public void serverStream(Payload request, StreamObserver<Payload> responses) {
                responses.onNext(unary(request));
                responses.onCompleted();
            }
        });
        ServiceConfig<LegacyService> legacy = new ServiceConfig<>();
        legacy.setInterface(LegacyService.class);
        legacy.setGroup(group);
        legacy.setVersion(SERVICE_VERSION);
        legacy.setPath("billing");
        legacy.setRef(new InteropMain.LegacyProvider());
        bootstrap.protocol(protocol).service(service).service(legacy).start();
        try {
            for (ServiceConfig<?> exported : List.of(service, legacy)) {
                exported.getExportedUrls().stream().filter(url -> "tri".equals(url.getProtocol()))
                        .forEach(url -> System.out.println("EXPORTED_PATH " + url.getServiceInterface() + " " + url.getPath()));
            }
            System.out.println("DISCOVERY_READY " + Version.getVersion());
            bootstrap.await();
        } finally {
            bootstrap.stop();
        }
    }

    private static void consumePath(DubboBootstrap bootstrap, String group) {
        ReferenceConfig<WireInterop> reference = new ReferenceConfig<>();
        reference.setInterface(WireInterop.class);
        reference.setGroup(group);
        reference.setVersion(SERVICE_VERSION);
        reference.setProtocol("tri");
        reference.setCheck(true);
        reference.setTimeout(5000);
        reference.setRetries(0);
        try {
            bootstrap.reference(reference).start();
            Payload result = reference.get().unary(Payload.newBuilder().setText("java").build());
            if (!result.getText().equals("js:java")) throw new AssertionError(result);
            System.out.println("DISCOVERY_OK " + Version.getVersion());
        } finally {
            bootstrap.stop();
        }
    }

    private static void provide(DubboBootstrap bootstrap, int port, String group, String certificate, String key,
                                boolean recordLoadExecutions, String loadBalance) {
        ProtocolConfig protocol = new ProtocolConfig("tri", port);
        protocol.setSerialization("hessian2");
        if (certificate != null) {
            protocol.setSslEnabled(true);
            SslConfig ssl = new SslConfig();
            ssl.setServerKeyCertChainPath(certificate);
            ssl.setServerPrivateKeyPath(key);
            bootstrap.ssl(ssl);
        }
        ServiceConfig<TripleInterop> service = new ServiceConfig<>();
        service.setInterface(TripleInterop.class);
        if (rpcAuth) configureAuth(service);
        service.setGroup(group);
        service.setVersion(SERVICE_VERSION);
        if (loadBalance != null) {
            service.setLoadbalance(loadBalance);
            service.setWarmup(0);
        }
        service.setRef(new DubboTripleInteropTriple.TripleInteropImplBase() {
            @Override
            public Payload unary(Payload request) {
                if (recordLoadExecutions) {
                    System.out.println("LOAD_EXECUTED " + request.getText());
                }
                return request.toBuilder().setText("java:" + request.getText()).build();
            }

            @Override
            public void serverStream(Payload request, StreamObserver<Payload> responses) {
                responses.onNext(unary(request));
                try {
                    Thread.sleep(1_250);
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    responses.onError(error);
                    return;
                }
                responses.onNext(unary(request).toBuilder().setCount(request.getCount() + 1).build());
                responses.onCompleted();
            }

            @Override
            public StreamObserver<Payload> bidiStream(StreamObserver<Payload> responses) {
                return new StreamObserver<>() {
                    @Override
                    public void onNext(Payload request) {
                        responses.onNext(unary(request));
                    }

                    @Override
                    public void onError(Throwable error) {
                        responses.onError(error);
                    }

                    @Override
                    public void onCompleted() {
                        responses.onCompleted();
                    }
                };
            }
        });
        ServiceConfig<LegacyService> legacy = new ServiceConfig<>();
        legacy.setInterface(LegacyService.class);
        if (rpcAuth) configureAuth(legacy);
        legacy.setGroup(group);
        legacy.setVersion(SERVICE_VERSION);
        legacy.setRef(new InteropMain.LegacyProvider());
        if (Boolean.getBoolean("interop.codec")) {
            service.setParameters(Map.of("tri.content-types",
                    "application/grpc,application/grpc+json,application/json,application/proto,application/vnd.triple.base64"));
            legacy.setParameters(Map.of("tri.content-types",
                    "application/grpc,application/grpc+json,application/json,application/triple+wrapper,application/triple+hessian2"));
        } else if (Boolean.getBoolean("interop.media")) {
            service.setParameters(Map.of("tri.content-types",
                    "application/grpc,application/grpc+json,application/json,application/proto"));
            legacy.setParameters(Map.of("tri.content-types",
                    "application/grpc,application/grpc+json,application/json,application/triple+wrapper"));
        }
        bootstrap.protocol(protocol).service(service).service(legacy).start();
        if (certificate != null) {
            service.getExportedUrls().stream()
                    .filter(url -> "tri".equals(url.getProtocol()))
                    .findFirst()
                    .ifPresent(url -> System.out.printf("DISCOVERY_ENDPOINT %s %d%n", url.getHost(), url.getPort()));
        }
        System.out.println("DISCOVERY_READY " + Version.getVersion());
        try {
            bootstrap.await();
        } finally {
            bootstrap.stop();
        }
    }

    private static void consume(
            DubboBootstrap bootstrap, String group, String expectedTarget, String tag, boolean interactive)
            throws IOException {
        consume(bootstrap, group, expectedTarget, tag, interactive, false);
    }

    private static void consume(DubboBootstrap bootstrap, String group, String expectedTarget, String tag,
                                boolean interactive, boolean checkAdaptiveFeedback)
            throws IOException {
        consume(bootstrap, group, expectedTarget, tag, interactive, checkAdaptiveFeedback, false);
    }

    public static final class PayloadMerger implements Merger<Payload> {
        @Override
        public Payload merge(Payload... values) {
            if (values.length != 2 || !values[0].equals(values[1])) {
                throw new AssertionError("Expected matching replies from both groups");
            }
            return values[0].toBuilder().setText(values[0].getText().replaceFirst("^js:", "merged:")).build();
        }
    }

    private static void consume(DubboBootstrap bootstrap, String group, String expectedTarget, String tag,
                                boolean interactive, boolean checkAdaptiveFeedback, boolean merge)
            throws IOException {
        ReferenceConfig<TripleInterop> reference = new ReferenceConfig<>();
        reference.setInterface(TripleInterop.class);
        if (rpcAuth) configureAuth(reference);
        reference.setGroup(group);
        reference.setVersion(SERVICE_VERSION);
        reference.setProtocol("tri");
        reference.setCheck(true);
        reference.setTimeout(10_000);
        reference.setRetries(0);
        if (merge) reference.setMerger("fixture");
        if (System.getProperty("interop.type") != null) {
            reference.setParameters(Map.of("tri.content-type",System.getProperty("interop.type"),
                    "tri.http-version",System.getProperty("interop.version","2")));
        }
        try {
            bootstrap.reference(reference).start();
            TripleInterop proxy = reference.get();
            if (interactive) {
                try (BufferedReader commands = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8))) {
                    System.out.println("DISCOVERY_LIVE_READY " + Version.getVersion());
                    for (String text; (text = commands.readLine()) != null && !text.equals("close"); ) {
                        assertUnary(proxy, text, expectedTarget, tag);
                        System.out.println("DISCOVERY_OK_" + text + " " + Version.getVersion());
                    }
                }
                return;
            }
            for (String text : List.of("first", "second")) {
                if (checkAdaptiveFeedback) {
                    RpcContext.getClientAttachment().setAttachment(Constants.ADAPTIVE_LOADBALANCE_ATTACHMENT_KEY, "mem,load");
                }
                assertUnary(proxy, text, expectedTarget, tag);
                if (checkAdaptiveFeedback) {
                    String feedback = RpcContext.getClientResponseContext().getAttachment(Constants.ADAPTIVE_LOADBALANCE_ATTACHMENT_KEY);
                    if (feedback == null || !feedback.matches("curTime:[0-9]+,load:[0-9.]+(?:[Ee][+-]?[0-9]+)?")) {
                        throw new AssertionError("Missing adaptive feedback: " + feedback);
                    }
                }
            }
            System.out.println("DISCOVERY_OK " + Version.getVersion());
        } finally {
            bootstrap.stop();
        }
    }

    private static void configureAuth(AbstractInterfaceConfig config) {
        config.setAuth(true);
        config.setAuthenticator(customAuth ? "fixture" : "basic");
        if (customAuth) return;
        config.setUsername("fixture-user");
        config.setPassword("fixture-pass");
    }

    private static void assertUnary(TripleInterop proxy, String text, String expectedTarget, String tag) {
        Payload request = Payload.newBuilder().setText(text).setCount(9_007_199_254_740_993L).build();
        if (tag != null && !tag.isEmpty()) {
            RpcContext.getClientAttachment().setAttachment("dubbo.tag", tag);
        }
        Payload response = proxy.unary(request);
        if (!response.equals(request.toBuilder().setText(expectedTarget + ":" + text).build())) {
            throw new AssertionError("Unexpected response " + response);
        }
    }
}
