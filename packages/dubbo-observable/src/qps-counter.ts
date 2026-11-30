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

export class QpsCounter {
  private current?: { second: number; count: number };
  private previous?: { second: number; count: number };

  private currentSecond(): number {
    return Math.floor(Date.now() / 1000);
  }

  /** Return the count for the last completed second. */
  getQps(): number {
    const second = this.currentSecond() - 1;
    if (this.current?.second === second) return this.current.count;
    if (this.previous?.second === second) return this.previous.count;
    return 0;
  }

  increment(): void {
    const second = this.currentSecond();
    if (this.current?.second === second) {
      this.current.count++;
      return;
    }
    this.previous = this.current;
    this.current = { second, count: 1 };
  }
}
