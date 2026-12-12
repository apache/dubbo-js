/*
 * Licensed to the Apache Software Foundation (ASF) under one or more
 * contributor license agreements.  See the NOTICE file distributed with
 * this work for additional information regarding copyright ownership.
 * The ASF licenses this file to You under the Apache License, Version 2.0
 * (the "License"); you may not use this file except in compliance with
 * the License.  You may obtain a copy of the License at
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

import org.apache.dubbo.remoting.http12.exception.DecodeException;
import org.apache.dubbo.remoting.http12.exception.EncodeException;
import org.apache.dubbo.remoting.http12.message.MediaType;
import org.apache.dubbo.remoting.http12.message.codec.ProtobufCodec;
import org.apache.dubbo.rpc.protocol.tri.TripleCodec;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.Charset;
import java.util.Arrays;
import java.util.Base64;

import com.google.protobuf.Message;

/** Compiled only for the candidate. The release fixtures must not depend on the new SPI. */
public final class Base64Codec implements TripleCodec {
    @Override
    public MediaType mediaType() {
        return new MediaType("application", "vnd.triple.base64");
    }

    @Override
    public void encode(OutputStream output, Object value, Charset charset) {
        try {
            output.write(Base64.getEncoder().encode(((Message) value).toByteArray()));
        } catch (IOException e) {
            throw new EncodeException(e);
        }
    }

    @Override
    public Object decode(InputStream input, Class<?> type, Charset charset) {
        try {
            byte[] wire = input.readAllBytes();
            byte[] bytes = Base64.getDecoder().decode(wire);
            if (!Arrays.equals(wire, Base64.getEncoder().encode(bytes))) {
                throw new IllegalArgumentException("Non-canonical Base64");
            }
            return ProtobufCodec.INSTANCE.decode(new ByteArrayInputStream(bytes), type, charset);
        } catch (IllegalArgumentException | IOException e) {
            throw new DecodeException(e);
        }
    }
}
