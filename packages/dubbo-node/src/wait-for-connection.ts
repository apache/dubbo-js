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

import { getAbortSignalReason } from "@apachedubbo/dubbo/protocol";

type ConnectionResult = { success: true } | { success: false; reason: unknown };
type Waiter = (result: ConnectionResult) => void;
const connectionWaiters = new WeakMap<Promise<unknown>, Set<Waiter>>();

/** A canceled caller can detach even if the shared connection is still pending. */
export function waitForConnection(
  operation: Promise<unknown>,
  signal: AbortSignal
): Promise<void> {
  if (signal.aborted) return Promise.reject(getAbortSignalReason(signal));
  const waiters = connectionWaiters.get(operation) ?? observeConnection(operation);
  return new Promise((resolve, reject) => {
    const complete: Waiter = (result) => {
      signal.removeEventListener("abort", cancel);
      waiters.delete(complete);
      if (result.success) resolve();
      else reject(result.reason);
    };
    const cancel = () => complete({ success: false, reason: getAbortSignalReason(signal) });
    waiters.add(complete);
    signal.addEventListener("abort", cancel, { once: true });
  });
}

function observeConnection(operation: Promise<unknown>): Set<Waiter> {
  const waiters = new Set<Waiter>();
  connectionWaiters.set(operation, waiters);
  const complete = (result: ConnectionResult) => {
    connectionWaiters.delete(operation);
    for (const waiter of waiters) waiter(result);
  };
  void operation.then(
    () => complete({ success: true }),
    (reason: unknown) => complete({ success: false, reason })
  );
  return waiters;
}
