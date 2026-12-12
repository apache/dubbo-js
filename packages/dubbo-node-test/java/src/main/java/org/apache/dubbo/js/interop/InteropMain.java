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

import com.alibaba.com.caucho.hessian.io.Hessian2Input;

import com.google.protobuf.ByteString;
import com.google.protobuf.Timestamp;
import org.apache.dubbo.common.Version;
import org.apache.dubbo.common.constants.CommonConstants;
import org.apache.dubbo.common.stream.StreamObserver;
import org.apache.dubbo.common.utils.JsonUtils;
import org.apache.dubbo.config.ApplicationConfig;
import org.apache.dubbo.config.MethodConfig;
import org.apache.dubbo.config.ProtocolConfig;
import org.apache.dubbo.config.ReferenceConfig;
import org.apache.dubbo.config.RegistryConfig;
import org.apache.dubbo.config.ServiceConfig;
import org.apache.dubbo.config.SslConfig;
import org.apache.dubbo.config.bootstrap.DubboBootstrap;
import org.apache.dubbo.config.nested.CorsConfig;
import org.apache.dubbo.config.nested.RestConfig;
import org.apache.dubbo.config.nested.TripleConfig;
import org.apache.dubbo.remoting.http12.rest.Mapping;
import org.apache.dubbo.rpc.RpcContext;
import org.apache.dubbo.rpc.RpcException;
import org.apache.dubbo.rpc.TriRpcStatus;
import org.apache.dubbo.rpc.protocol.tri.TripleInvoker;

import org.apache.curator.framework.CuratorFramework;
import org.apache.curator.framework.CuratorFrameworkFactory;
import org.apache.curator.retry.RetryOneTime;
import org.apache.curator.test.TestingServer;
import org.apache.zookeeper.KeeperException;

import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

public final class InteropMain {
    private static final String GROUP = "interop";
    private static final String VERSION = "2.1.0";
    private static final String APP = "dubbo-js-interop-provider";
    private static final long LARGE_COUNT = 9_007_199_254_740_993L;

    public static void main(String[] args) throws Exception {
        System.out.println("DUBBO_VERSION " + Version.getVersion());
        if ("runtime".equals(args[0])) {
            System.out.println("TRIPLE_JAR " + Path.of(
                    TripleInvoker.class.getProtectionDomain().getCodeSource().getLocation().toURI()));
            System.out.println("HESSIAN_LITE_VERSION " + Hessian2Input.class.getPackage().getImplementationVersion());
            System.out.println("HESSIAN_JAR " + Path.of(
                    Hessian2Input.class.getProtectionDomain().getCodeSource().getLocation().toURI()));
            return;
        }
        int port = Integer.parseInt(args[1]);
        switch (args[0]) {
            case "http-content-types" -> {
                HttpContentTypeClient.verify(port, GROUP, VERSION);
                System.out.println("JAVA_CONSUMER_OK");
            }
            case "codec-client" -> callCodec(port, args[2], args[3]);
            case "lost-reply" -> loseReply(port, args[2]);
            case "java-peer" -> callJavaPeer(port, args.length > 2 ? args[2] : null,
                    args.length > 3 ? args[3] : "2");
            case "provider" -> provide(port, null, null, null);
            case "provider-cors" -> {
                System.setProperty("interop.codec", "true");
                System.setProperty("interop.origin", args[2]);
                provide(port, null, null, null);
            }
            case "provider-limited" -> provide(port, null, null, 1);
            case "provider-tls" -> provide(port, args[2], args[3], null);
            case "registry" -> register(port);
            case "consumer" -> consume(port, null, null, false);
            case "consumer-tls" -> consume(port, args[2], args[3], false);
            case "consumer-cancel-upload" -> consume(port, null, null, true);
            case "hessian-wire" -> HessianWireFixture.verify(Path.of(args[2]));
            default -> throw new IllegalArgumentException("Unknown mode: " + args[0]);
        }
    }

    private static ApplicationConfig application(String name) {
        ApplicationConfig application = new ApplicationConfig(name);
        application.setQosEnable(false);
        application.setEnableFileCache(false);
        return application;
    }

    private static DubboBootstrap provider(ApplicationConfig app, RegistryConfig registry, int port,
                                           String certificate, String key, Integer maxConcurrentStreams) {
        ProtocolConfig protocol = new ProtocolConfig("tri", port);
        protocol.setHost("127.0.0.1");
        protocol.setSerialization("hessian2");
        String origin = System.getProperty("interop.origin");
        if (origin != null) {
            CorsConfig cors = new CorsConfig();
            cors.setAllowedOrigins(new String[] {origin});
            cors.setAllowedMethods(new String[] {"POST"});
            cors.setAllowedHeaders(new String[] {
                "content-type", "tri-protocol-version", "tri-service-group", "tri-service-version", "tri-service-timeout"
            });
            cors.setMaxAge(0L);
            RestConfig rest = new RestConfig();
            rest.setCors(cors);
            protocol.getTripleOrDefault().setRest(rest);
        }
        if (maxConcurrentStreams != null) {
            TripleConfig triple = new TripleConfig();
            triple.setMaxConcurrentStreams(maxConcurrentStreams);
            protocol.setTriple(triple);
        }
        DubboBootstrap bootstrap = DubboBootstrap.getInstance().application(app).registry(registry)
                .protocol(protocol)
                .service(service(TripleInterop.class, new IdlProvider()))
                .service(service(LegacyService.class, new LegacyProvider()))
                .service(service(HessianTypesService.class, new HessianTypesService.Provider()));
        if (Boolean.getBoolean("interop.http.provider")) {
            bootstrap.service(service(FormatInterop.class, new DubboFormatInteropTriple.FormatInteropImplBase() {
                @Override
                public FormatSample echo(FormatSample request) {
                    return request;
                }
            }));
        }
        if (certificate != null) {
            protocol.setSslEnabled(true);
            SslConfig ssl = new SslConfig();
            ssl.setServerKeyCertChainPath(certificate);
            ssl.setServerPrivateKeyPath(key);
            bootstrap.ssl(ssl);
        }
        return bootstrap.start();
    }

    private static void provide(int port, String certificate, String key, Integer maxConcurrentStreams) {
        DubboBootstrap bootstrap = provider(application(APP), new RegistryConfig("N/A"), port,
                certificate, key, maxConcurrentStreams);
        System.out.println("HESSIAN_LITE_VERSION " + Hessian2Input.class.getPackage().getImplementationVersion());
        System.out.println("JAVA_PROTOBUF " + Base64.getEncoder().encodeToString(payload("hello", LARGE_COUNT).toByteArray()));
        System.out.println("JAVA_READY");
        bootstrap.await();
    }

    private static void register(int port) throws Exception {
        System.setProperty("zookeeper.admin.enableServer", "false");
        try (TestingServer server = new TestingServer();
                CuratorFramework reader = CuratorFrameworkFactory.newClient(server.getConnectString(), new RetryOneTime(100))) {
            reader.start();
            RegistryConfig registry = new RegistryConfig("zookeeper://" + server.getConnectString());
            registry.setRegisterMode("instance");
            registry.setUseAsMetadataCenter(true);
            ApplicationConfig app = application(APP);
            app.setMetadataType("remote");
            DubboBootstrap bootstrap = provider(app, registry, port, null, null, null);
            try {
                String instancePath = "/services/" + APP;
                List<String> instances = reader.getChildren().forPath(instancePath);
                assertEqual(1, instances.size());
                String path = instancePath + "/" + instances.get(0);
                String record = readNode(reader, path);
                Map<?, ?> instance = JsonUtils.toJavaObject(record, Map.class);
                Map<?, ?> metadata = (Map<?, ?>) ((Map<?, ?>) instance.get("payload")).get("metadata");
                System.out.println("JAVA_INSTANCE_PATH " + path);
                System.out.println("JAVA_INSTANCE_RECORD " + record);
                System.out.println("JAVA_METADATA "
                        + readNode(reader, "/dubbo/metadata/" + APP + "/" + metadata.get("dubbo.metadata.revision")));
                System.out.println("JAVA_MAPPING " + readNode(reader, "/dubbo/mapping/" + TripleInterop.class.getName()));
                System.out.println("JAVA_LEGACY_MAPPING " + readNode(reader, "/dubbo/mapping/" + LegacyService.class.getName()));
                System.out.println("JAVA_REGISTRY_OK");
            } finally {
                bootstrap.stop();
            }
        }
    }

    private static String readNode(CuratorFramework client, String path) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
        for (;;) {
            try {
                return new String(client.getData().forPath(path), StandardCharsets.UTF_8);
            } catch (KeeperException.NoNodeException missing) {
                if (System.nanoTime() >= deadline) {
                    throw missing;
                }
                Thread.sleep(50);
            }
        }
    }

    private static <T> ServiceConfig<T> service(Class<T> type, T implementation) {
        ServiceConfig<T> config = new ServiceConfig<>();
        config.setInterface(type);
        config.setGroup(GROUP);
        config.setVersion(VERSION);
        config.setRef(implementation);
        if (type == LegacyService.class && Boolean.getBoolean("interop.codec")) {
            config.setParameters(Map.of("tri.content-types",
                    "application/grpc+proto,application/grpc+json,application/json,application/triple+wrapper,application/triple+hessian2"));
        } else if (type == TripleInterop.class && Boolean.getBoolean("interop.codec")) {
            config.setParameters(Map.of("tri.content-types",
                    "application/grpc+proto,application/grpc+json,application/json,application/proto,application/vnd.triple.base64"));
        } else if (type == LegacyService.class && Boolean.getBoolean("interop.wrapper.provider")) {
            config.setParameters(Map.of("tri.content-types","application/grpc+proto,application/grpc+json,application/json,application/triple+wrapper"));
        } else if ((type == TripleInterop.class || type == FormatInterop.class) && Boolean.getBoolean("interop.http.provider")) {
            // The same fixture is compiled with release generators which predate these setters.
            try {
                config.getClass().getMethod("setContentTypes", String[].class).invoke(config,
                        (Object) new String[]{"application/grpc+proto", "application/grpc+json", "application/json", "application/proto"});
            } catch (ReflectiveOperationException e) {
                throw new IllegalStateException("Runtime does not support ServiceConfig.contentTypes", e);
            }
        } else if (type == TripleInterop.class && Boolean.getBoolean("interop.grpc.json.provider")) {
            config.setParameters(Map.of("tri.content-types", "application/grpc+proto,application/grpc+json"));
        }
        return config;
    }

    private static <T> ReferenceConfig<T> javaPeer(Class<T> type, int port) {
        ReferenceConfig<T> reference = new ReferenceConfig<>();
        reference.setInterface(type);
        reference.setUrl("tri://127.0.0.1:" + port);
        reference.setGroup(GROUP);
        reference.setVersion(VERSION);
        reference.setTimeout(5000);
        reference.setRetries(0);
        return reference;
    }

    private static void callCodec(int port, String type, String version) {
        ReferenceConfig<TripleInterop> reference = javaPeer(TripleInterop.class, port);
        reference.setUrl("tri://[::1]:" + port);
        reference.setParameters(Map.of("tri.content-type", type, "tri.http-version", version));
        DubboBootstrap bootstrap = DubboBootstrap.getInstance().application(application("codec-client"))
                .registry(new RegistryConfig("N/A")).reference(reference);
        bootstrap.start();
        try {
            for (String text : List.of("hello", "互通")) {
                assertEqual(payload("js:" + text, LARGE_COUNT), reference.get().unary(payload(text, LARGE_COUNT)));
            }
            System.out.println("JAVA_CONSUMER_OK");
        } finally {
            bootstrap.stop();
        }
    }

    private static void loseReply(int port, String type) {
        ReferenceConfig<TripleInterop> reference = javaPeer(TripleInterop.class, port);
        reference.setUrl("tri://[::1]:" + port);
        reference.setParameters(Map.of("tri.content-type", type, "tri.http-version", "2"));
        DubboBootstrap bootstrap = DubboBootstrap.getInstance().application(application("lost-reply"))
                .registry(new RegistryConfig("N/A")).reference(reference);
        bootstrap.start();
        try {
            reference.get().unary(payload("lost-reply", LARGE_COUNT));
            throw new AssertionError("Expected the relay to drop the reply");
        } catch (RpcException expected) {
            System.out.println("JAVA_CONSUMER_OK");
        } finally {
            bootstrap.stop();
        }
    }

    private static void callJavaPeer(int port, String type, String version) throws Exception {
        ReferenceConfig<TripleInterop> idl = javaPeer(TripleInterop.class, port);
        ReferenceConfig<LegacyService> legacy = javaPeer(LegacyService.class, port);
        if ("application/triple+wrapper".equals(type) || "application/triple+hessian2".equals(type) || "java-json".equals(type)) {
            legacy.setParameters(Map.of("tri.content-type", "java-json".equals(type) ? "application/grpc+json" : type));
        } else if (type != null) {
            idl.setParameters(Map.of("tri.content-type", type, "tri.http-version", version));
        }
        DubboBootstrap bootstrap = DubboBootstrap.getInstance().application(application("java-peer"))
                .registry(new RegistryConfig("N/A")).reference(idl).reference(legacy);
        bootstrap.start();
        try {
            assertEqual(payload("java:peer", LARGE_COUNT), idl.get().unary(payload("peer", LARGE_COUNT)));
            assertEqual("Ada:3", legacy.get().describe("Ada", 3));
            if ("java-json".equals(type)) {
                assertEqual(LARGE_COUNT, legacy.get().echoLong(LARGE_COUNT));
                assertEqual(List.of("a","b"), legacy.get().echoList(List.of("a","b")));
                legacy.get().ping();
            }
            System.out.println("JAVA_CONSUMER_OK");
        } finally {
            bootstrap.stop();
        }
    }

    private static void consume(int port, String certificate, String key, boolean cancelUpload) throws Exception {
        ReferenceConfig<TripleInterop> reference = new ReferenceConfig<>();
        reference.setInterface(TripleInterop.class);
        reference.setGroup(GROUP);
        reference.setVersion(VERSION);
        reference.setUrl("tri://[::1]:" + port + (certificate == null ? "" : "?ssl-enabled=true"));
        String format = System.getProperty("interop.http.format");
        if (format != null) {
            reference.getClass().getMethod("setContentType", String.class).invoke(reference, format);
            reference.setParameters(Map.of("tri.http-version", System.getProperty("interop.http.version", "2")));
        } else if (Boolean.getBoolean("interop.grpc.json.consumer")) {
            reference.setParameters(Map.of("tri.content-type", "application/grpc+json"));
        }
        reference.setTimeout(5000);
        reference.setRetries(0);
        DubboBootstrap bootstrap = DubboBootstrap.getInstance().application(application("dubbo-js-interop-consumer"))
                .registry(new RegistryConfig("N/A")).reference(reference);
        ReferenceConfig<FormatInterop> samples = null;
        if (format != null) {
            samples = new ReferenceConfig<>();
            samples.setInterface(FormatInterop.class);
            samples.setGroup(GROUP);
            samples.setVersion(VERSION);
            samples.setUrl(reference.getUrl());
            samples.setRetries(0);
            samples.setTimeout(5000);
            samples.getClass().getMethod("setContentType", String.class).invoke(samples, "application/grpc+proto");
            MethodConfig method = new MethodConfig();
            method.setName("echo");
            method.getClass().getMethod("setContentType", String.class).invoke(method, format);
            samples.setMethods(List.of(method));
            samples.setParameters(reference.getParameters());
            bootstrap.reference(samples);
        }
        if (certificate != null) {
            SslConfig ssl = new SslConfig();
            ssl.setClientKeyCertChainPath(certificate);
            ssl.setClientPrivateKeyPath(key);
            ssl.setClientTrustCertCollectionPath(certificate);
            bootstrap.ssl(ssl);
        }
        bootstrap.start();
        try {
            TripleInterop client = reference.get();
            if (format != null) {
                for (String text : List.of("你好", "again")) {
                    assertEqual(payload("js:" + text, LARGE_COUNT), client.unary(payload(text, LARGE_COUNT)));
                }
                for (String text : List.of("wrong-type", "wrong-status", "missing-type")) {
                    try {
                        client.unary(payload(text, LARGE_COUNT));
                        throw new AssertionError("Accepted invalid HTTP response " + text);
                    } catch (RuntimeException expected) {
                        // The server counts all requests so a format retry cannot go unnoticed.
                    }
                }
                assertEqual(payload("js:recovered", LARGE_COUNT), client.unary(payload("recovered", LARGE_COUNT)));
                FormatSample sample = FormatSample.newBuilder()
                        .setId(LARGE_COUNT).setState(FormatSample.State.READY)
                        .setData(ByteString.copyFrom(new byte[]{0, 1, -1}))
                        .setTime(Timestamp.newBuilder().setSeconds(1700000000).setNanos(123456789))
                        .build();
                assertEqual(sample, samples.get().echo(sample));
                System.out.println("JAVA_CONSUMER_OK");
                return;
            }
            if (cancelUpload) {
                Collector replies = new Collector();
                StreamObserver<Payload> input = client.bidiStream(replies);
                input.onNext(payload("before-upload-cancel", LARGE_COUNT));
                assertEqual(payload("js:before-upload-cancel", LARGE_COUNT), replies.awaitFirst());
                input.onError(new IllegalStateException("cancel upload from Java"));
                assertEqual(payload("js:after-upload-cancel", LARGE_COUNT),
                        client.unary(payload("after-upload-cancel", LARGE_COUNT)));
                System.out.println("JAVA_CONSUMER_OK");
                return;
            }
            Payload request = payload("hello", LARGE_COUNT);
            assertEqual(payload("js:hello", LARGE_COUNT), client.unary(request));

            StringBuilder largeText = new StringBuilder();
            for (int index = 0; index < 150_000; index++) {
                largeText.append(index).append('/');
            }
            Payload largeReply = client.unary(payload(largeText.toString(), LARGE_COUNT));
            assertEqual(true, largeReply.getText().equals("js:" + largeText));
            assertEqual(LARGE_COUNT, largeReply.getCount());

            Collector server = new Collector();
            client.serverStream(request, server);
            assertEqual(List.of(payload("js:hello", LARGE_COUNT), payload("js:hello", LARGE_COUNT + 1)), server.await());

            Collector clientStream = new Collector();
            StreamObserver<Payload> uploads = client.clientStream(clientStream);
            uploads.onNext(payload("first", 10));
            uploads.onNext(payload("second", 20));
            uploads.onCompleted();
            assertEqual(List.of(payload("js:first,second", 30)), clientStream.await());

            Collector bidi = new Collector();
            StreamObserver<Payload> conversation = client.bidiStream(bidi);
            conversation.onNext(payload("one", 1));
            assertEqual(payload("js:one", 1), bidi.awaitFirst());
            conversation.onNext(payload("two", 2));
            conversation.onCompleted();
            assertEqual(List.of(payload("js:one", 1), payload("js:two", 2)), bidi.await());
            System.out.println("JAVA_CONSUMER_OK");
        } finally {
            bootstrap.stop();
        }
    }

    private static Payload payload(String text, long count) {
        return Payload.newBuilder().setText(text).setCount(count).build();
    }

    private static void assertEqual(Object expected, Object actual) {
        if (!expected.equals(actual)) {
            throw new AssertionError("Expected " + expected + " but got " + actual);
        }
    }

    private static final class Collector implements StreamObserver<Payload> {
        private final List<Payload> messages = new ArrayList<>();
        private final CompletableFuture<Payload> first = new CompletableFuture<>();
        private final CompletableFuture<List<Payload>> completion = new CompletableFuture<>();

        @Override
        public void onNext(Payload value) {
            messages.add(value);
            first.complete(value);
        }

        @Override
        public void onError(Throwable error) {
            first.completeExceptionally(error);
            completion.completeExceptionally(error);
        }

        @Override
        public void onCompleted() {
            completion.complete(messages);
        }

        List<Payload> await() throws Exception {
            return completion.get(5, TimeUnit.SECONDS);
        }

        Payload awaitFirst() throws Exception {
            return first.get(5, TimeUnit.SECONDS);
        }
    }

    private static final class IdlProvider extends DubboTripleInteropTriple.TripleInteropImplBase {
        private final AtomicInteger calls = new AtomicInteger();

        // The generated async unary overload otherwise shares the HTTP/1.1 mapping.
        @Override
        @Mapping(enabled = false)
        public void unary(Payload request, StreamObserver<Payload> response) {
            super.unary(request, response);
        }

        @Override
        public Payload unary(Payload request) {
            if ("wire-calls".equals(request.getText())) {
                return payload("java:wire-calls", calls.get());
            }
            calls.incrementAndGet();
            if ("wire-deadline".equals(request.getText())) {
                Object timeout = RpcContext.getServiceContext().getInvocation().get(CommonConstants.TIMEOUT_KEY);
                return payload("java:wire-deadline", timeout instanceof Number budget ? budget.longValue() : -1);
            }
            if ("reject".equals(request.getText())) {
                throw TriRpcStatus.fromCode(TriRpcStatus.Code.INVALID_ARGUMENT)
                        .withDescription("Rejected by Java").asException();
            }
            if ("slow".equals(request.getText())) {
                try {
                    Thread.sleep(250);
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(error);
                }
            }
            return payload("java:" + request.getText(), request.getCount());
        }

        @Override
        public void serverStream(Payload request, StreamObserver<Payload> responses) {
            responses.onNext(unary(request));
            if ("late-stream-error".equals(request.getText())) {
                responses.onError(TriRpcStatus.fromCode(TriRpcStatus.Code.RESOURCE_EXHAUSTED)
                        .withDescription("Java rejected the second message").asException());
                return;
            }
            responses.onNext(payload("java:" + request.getText(), request.getCount() + 1));
            responses.onCompleted();
        }

        @Override
        public StreamObserver<Payload> clientStream(StreamObserver<Payload> responses) {
            return new StreamObserver<>() {
                private final List<String> texts = new ArrayList<>();
                private long total;

                @Override
                public void onNext(Payload request) {
                    texts.add(request.getText());
                    total += request.getCount();
                }

                @Override
                public void onError(Throwable error) {
                    responses.onError(error);
                }

                @Override
                public void onCompleted() {
                    responses.onNext(payload("java:" + String.join(",", texts), total));
                    responses.onCompleted();
                }
            };
        }

        @Override
        public StreamObserver<Payload> bidiStream(StreamObserver<Payload> responses) {
            return new StreamObserver<>() {
                private boolean responseCompleted;

                @Override
                public void onNext(Payload request) {
                    responses.onNext(unary(request));
                    if ("complete-after-one".equals(request.getText())) {
                        onCompleted();
                    }
                }

                @Override
                public void onError(Throwable error) {
                    if (!responseCompleted) {
                        responses.onError(error);
                    }
                }

                @Override
                public void onCompleted() {
                    if (!responseCompleted) {
                        responseCompleted = true;
                        responses.onCompleted();
                    }
                }
            };
        }
    }

    public static final class LegacyProvider implements LegacyService {
        @Override
        public String describe(String name, int count) {
            return name + ":" + count;
        }

        @Override
        public String identify(String value) {
            return "string:" + value;
        }

        @Override
        public String identify(long value) {
            return "long:" + value;
        }

        @Override
        public long echoLong(long value) {
            return value;
        }

        @Override
        public User echoUser(User user) {
            return user;
        }

        @Override
        public List<String> echoList(List<String> names) {
            return names;
        }

        @Override
        public Map<String, String> echoMap(Map<String, String> labels) {
            return labels;
        }

        @Override
        public int[] echoInts(int[] values) {
            return values;
        }

        @Override
        public String[] echoStrings(String[] values) {
            return values;
        }

        @Override
        public String profileTypes(Profile profile) {
            return typeOf(profile.owner) + "," + typeOf(profile.extension);
        }

        @Override
        public Profile javaProfile() {
            User user = new User();
            user.setId(LARGE_COUNT);
            user.setName("Ada");

            Profile profile = new Profile();
            profile.owner = user;
            profile.extension = user;
            profile.users = new ArrayList<>(List.of(user));
            profile.groups = new LinkedHashMap<>();
            profile.groups.put("group", profile.users);
            profile.members = new LinkedHashSet<>(profile.users);
            return profile;
        }

        @Override
        public Profile echoProfile(Profile profile) {
            return profile;
        }

        @Override
        public String listElementType(List<User> users) {
            return typeOf(((List<?>) users).get(0));
        }

        @Override
        public String groupedElementType(Map<String, List<User>> groups) {
            return listElementType(groups.get("group"));
        }

        @Override
        public List<User> echoUsers(List<User> users) {
            return users;
        }

        @Override
        public String setElementType(Set<User> users) {
            return users.isEmpty() ? "empty" : typeOf(((Set<?>) users).iterator().next());
        }

        @Override
        public Set<User> echoSet(Set<User> users) {
            return users;
        }

        @Override
        public String mapKeyTypes(Map<Object, String> values) {
            return values.size() + ":" + values.get(1) + ":" + values.get("1");
        }

        @Override
        public Map<Object, String> javaMixedKeys() {
            Map<Object, String> values = new LinkedHashMap<>();
            values.put(1, "number");
            values.put("1", "string");
            return values;
        }

        @Override
        public Map<Object, String> javaNumericKeys() {
            Map<Object, String> values = new LinkedHashMap<>();
            values.put("1", "string-1");
            values.put(1L, "long-1");
            values.put(1, "int-1");
            values.put(1.0, "double-1");
            values.put(2.0, "double-2");
            values.put(2, "int-2");
            values.put(3.0, "double-3");
            return values;
        }

        @Override
        public boolean hasNumericKeys(Map<Object, String> values) {
            return javaNumericKeys().equals(values);
        }

        @Override
        public Map<Object, String> echoAnyMap(Map<Object, String> values) {
            return values;
        }

        @Override
        public String linkShape(Link link) {
            return (link == link.next) + ":" + (link.next == link.alias);
        }

        @Override
        public Link javaLink() {
            Link link = new Link();
            link.name = "root";
            link.next = link;
            link.alias = link;
            return link;
        }

        @Override
        public List<Object> javaCyclicCollections() {
            List<Object> list = new ArrayList<>();
            Map<String, Object> map = new LinkedHashMap<>();
            list.add(list);
            list.add(map);
            map.put("self", map);
            map.put("list", list);
            return list;
        }

        @Override
        public Map<String, Object> echoGraph(Map<String, Object> graph) {
            return graph;
        }

        @Override
        public String fail() throws BusinessFailure {
            throw new BusinessFailure("Hessian business failure", new IllegalArgumentException("invalid input"));
        }

        @Override
        public Exception exceptionAsValue() {
            return new IllegalStateException("a return value");
        }

        private static String typeOf(Object value) {
            if (value == null) return "null";
            if (value instanceof Map) return "Map";
            return value.getClass().getSimpleName();
        }

        @Override
        public void ping() {}
    }
}
