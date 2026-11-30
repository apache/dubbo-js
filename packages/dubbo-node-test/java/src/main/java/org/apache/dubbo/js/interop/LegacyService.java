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

import java.io.Serializable;
import java.util.List;
import java.util.Map;
import java.util.Set;

public interface LegacyService {
    String describe(String name, int count);

    String identify(String value);

    String identify(long value);

    long echoLong(long value);

    User echoUser(User user);

    List<String> echoList(List<String> names);

    Map<String, String> echoMap(Map<String, String> labels);

    int[] echoInts(int[] values);

    String[] echoStrings(String[] values);

    String profileTypes(Profile profile);

    Profile javaProfile();

    Profile echoProfile(Profile profile);

    String listElementType(List<User> users);

    List<User> echoUsers(List<User> users);

    String groupedElementType(Map<String, List<User>> groups);

    String setElementType(Set<User> users);

    Set<User> echoSet(Set<User> users);

    String mapKeyTypes(Map<Object, String> values);

    Map<Object, String> javaMixedKeys();

    Map<Object, String> javaNumericKeys();

    boolean hasNumericKeys(Map<Object, String> values);

    Map<Object, String> echoAnyMap(Map<Object, String> values);

    String linkShape(Link link);

    Link javaLink();

    List<Object> javaCyclicCollections();

    Map<String, Object> echoGraph(Map<String, Object> graph);

    String fail() throws BusinessFailure;

    Exception exceptionAsValue();

    void ping();

    class BusinessFailure extends Exception {
        private static final long serialVersionUID = 1L;

        public BusinessFailure(String message, Throwable cause) {
            super(message, cause);
        }
    }

    class Profile implements Serializable {
        private static final long serialVersionUID = 1L;

        public User owner;
        public Object extension;
        public List<User> users;
        public Map<String, List<User>> groups;
        public Set<User> members;
    }

    class Link implements Serializable {
        private static final long serialVersionUID = 1L;

        public String name;
        public Link next;
        public Link alias;
    }

    class User implements Serializable {
        private static final long serialVersionUID = 1L;

        private long id;
        private String name;

        public long getId() {
            return id;
        }

        public void setId(long id) {
            this.id = id;
        }

        public String getName() {
            return name;
        }

        public void setName(String name) {
            this.name = name;
        }
    }
}
