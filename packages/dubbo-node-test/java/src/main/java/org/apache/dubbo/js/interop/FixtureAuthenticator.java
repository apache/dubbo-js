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

import org.apache.dubbo.auth.exception.RpcAuthenticationException;
import org.apache.dubbo.auth.spi.Authenticator;
import org.apache.dubbo.common.URL;
import org.apache.dubbo.rpc.Invocation;

/** A fixed test ticket used only by the cross-language fixture. */
public class FixtureAuthenticator implements Authenticator {
    private static final String HEADER = "x-dubbo-test-ticket";
    private static final String TICKET = "interop-fixture-ticket";

    @Override
    public void sign(Invocation invocation, URL url) {
        invocation.setAttachment(HEADER, TICKET);
    }

    @Override
    public void authenticate(Invocation invocation, URL url) throws RpcAuthenticationException {
        if (!TICKET.equals(invocation.getAttachment(HEADER))) {
            throw new RpcAuthenticationException("Ticket rejected");
        }
    }
}
