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

import com.google.protobuf.util.JsonFormat;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Arrays;

/** Independent HTTP peer for Node's unframed Triple endpoints. */
final class HttpContentTypeClient {
    private HttpContentTypeClient() {}

    static void verify(int port, String group, String version) throws Exception {
        HttpClient client = HttpClient.newBuilder()
                .version(HttpClient.Version.HTTP_1_1)
                .connectTimeout(Duration.ofSeconds(5))
                .build();
        URI uri = URI.create("http://127.0.0.1:" + port + "/" + TripleInterop.SERVICE_NAME + "/Unary");
        Payload request = Payload.newBuilder().setText("你好").setCount(9007199254740993L).build();
        Payload expected = request.toBuilder().setText("js:" + request.getText()).build();
        for (String type : Arrays.asList("application/json", "application/proto")) {
            boolean json = type.equals("application/json");
            HttpRequest.BodyPublisher body = json
                    ? HttpRequest.BodyPublishers.ofString(JsonFormat.printer().print(request))
                    : HttpRequest.BodyPublishers.ofByteArray(request.toByteArray());
            HttpResponse<byte[]> response = client.send(HttpRequest.newBuilder(uri)
                    .timeout(Duration.ofSeconds(5))
                    .header("content-type", type)
                    .header("tri-service-group", group)
                    .header("tri-service-version", version)
                    .POST(body)
                    .build(), HttpResponse.BodyHandlers.ofByteArray());
            if (response.statusCode() != 200 || !response.headers().firstValue("content-type").orElse("").equals(type)) {
                throw new AssertionError("Unexpected " + type + " response: " + response.statusCode() + response.headers());
            }
            Payload.Builder result = Payload.newBuilder();
            if (json) {
                JsonFormat.parser().merge(new String(response.body(), StandardCharsets.UTF_8), result);
            } else {
                result.mergeFrom(response.body());
            }
            if (!expected.equals(result.build())) {
                throw new AssertionError("Unexpected " + type + " value: " + result);
            }
        }
    }
}
