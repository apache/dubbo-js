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

import java.io.Serializable;
import java.math.BigDecimal;
import java.math.BigInteger;
import java.time.Instant;

public interface HessianTypesService {
    Status echoStatus(Status value);
    BigDecimal echoDecimal(BigDecimal value);
    BigInteger echoInteger(BigInteger value);
    Instant echoInstant(Instant value);
    int[][] echoInts(int[][] value);
    Values echoValues(Values value);
    Values javaValues();

    enum Status { READY, PAUSED }

    interface Entry extends Serializable {}

    class Limit implements Entry {
        private static final long serialVersionUID = 1L;

        public BigDecimal threshold;
        public Entry next;
    }

    class Schedule implements Entry {
        private static final long serialVersionUID = 1L;

        public Instant startsAt;
        public BigInteger repetitions;
    }

    class Values implements Serializable {
        private static final long serialVersionUID = 1L;

        public Status status;
        public BigDecimal decimal;
        public BigInteger integer;
        public Instant instant;
        public long[][] longs;
        public String[][][] names;
        public BigDecimal[][] decimals;
        public Entry[][] entries;
        public Limit concrete;
        public Entry primary;
        public Entry secondary;
    }

    final class Provider implements HessianTypesService {
        @Override
        public Status echoStatus(Status value) {
            return value;
        }

        @Override
        public BigDecimal echoDecimal(BigDecimal value) {
            // Compare scale as well as value when checking the JS request.
            if (value != null && !new BigDecimal("-12345678901234567890.001200").equals(value)) {
                throw new IllegalArgumentException("unexpected decimal " + value);
            }
            return value;
        }

        @Override
        public BigInteger echoInteger(BigInteger value) {
            return value;
        }

        @Override
        public Instant echoInstant(Instant value) {
            return value;
        }

        @Override
        public int[][] echoInts(int[][] value) {
            return value;
        }

        @Override
        public Values echoValues(Values value) {
            if (!(value.primary instanceof Limit) || !(value.secondary instanceof Schedule)) {
                throw new IllegalArgumentException("expected both concrete Entry classes");
            }
            if (value.concrete != value.primary || value.entries[0][0] != value.primary
                    || value.entries[0][1] != value.secondary) {
                throw new IllegalArgumentException("expected shared Entry instances");
            }
            return value;
        }

        @Override
        public Values javaValues() {
            Values value = new Values();
            value.status = Status.READY;
            value.decimal = new BigDecimal("1.20E+22");
            value.integer = new BigInteger("-12345678901234567890123456789");
            value.instant = Instant.ofEpochSecond(-123, 987654321);
            value.longs = new long[][] {{Long.MIN_VALUE, Long.MAX_VALUE}, {}, null};
            value.names = new String[][][] {{{"A", "界"}, null}, {}};
            value.decimals = new BigDecimal[][] {{new BigDecimal("0.0000")}, null};

            Limit limit = new Limit();
            limit.threshold = new BigDecimal("34.00");
            limit.next = limit;
            Schedule schedule = new Schedule();
            schedule.startsAt = Instant.ofEpochSecond(1704067200, 123);
            schedule.repetitions = BigInteger.ONE.shiftLeft(100);
            value.concrete = limit;
            value.primary = limit;
            value.secondary = schedule;
            value.entries = new Entry[][] {{limit, schedule}, {}, null};
            return value;
        }
    }
}
