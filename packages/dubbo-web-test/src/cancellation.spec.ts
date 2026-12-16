// Copyright 2021-2023 Buf Technologies, Inc.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//      http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import type { CallOptions } from "@apachedubbo/dubbo";
import {
  Code,
  DubboError,
  createClient,
} from "@apachedubbo/dubbo";
import { createCallbackClient } from "@apachedubbo/dubbo/callback";
import { describeTransports } from "./helpers/crosstestserver.js";
import { TestService } from "./gen/grpc/testing/test_dubbo.js";

describe("explicit cancellation with AbortController", function () {
  const abort = new AbortController();
  abort.abort();
  const options: Readonly<Omit<CallOptions, "contentType">> = {
    signal: abort.signal,
  };
  describeTransports((transport) => {
    describe("with promise client", () => {
      const client = createClient(TestService, transport());
      it("works for unary method", async () => {
        let caughtError = false;
        try {
          await client.unaryCall({}, options);
        } catch (e) {
          caughtError = true;
          expect(e).toBeInstanceOf(DubboError);
          if (e instanceof DubboError) {
            expect(e.code).toBe(Code.Canceled);
          }
        }
        expect(caughtError).toBeTrue();
      });
      it("works for server-streaming method", async () => {
        let caughtError = false;
        try {
          // eslint-disable-next-line @typescript-eslint/no-unused-vars
          for await (const _res of client.streamingOutputCall({}, options)) {
            //
          }
        } catch (e) {
          caughtError = true;
          expect(e).toBeInstanceOf(DubboError);
          if (e instanceof DubboError) {
            expect(e.code).toBe(Code.Canceled);
          }
        }
        expect(caughtError).toBeTrue();
      });
    });
    describe("with callback client", () => {
      const client = createCallbackClient(TestService, transport());
      it("works for unary method", (done) => {
        client.unaryCall(
          {},
          () => {
            fail("expected callback client to swallow AbortError");
          },
          options
        );
        setTimeout(done, 50);
      });
      it("works for unary method with returned cancel-fn", (done) => {
        const cancelFn = client.unaryCall(
          {},
          () => {
            fail("expected callback client to swallow AbortError");
          },
          options
        );
        cancelFn();
        setTimeout(done, 50);
      });
      it("works for server-streaming method", (done) => {
        client.streamingOutputCall(
          {},
          () => {
            fail("expected call to cancel right away, but got message");
          },
          (error) => {
            expect(error).toBeUndefined();
          },
          options
        );
        setTimeout(done, 50);
      });
      it("works for server-streaming method with returned cancel-fn", (done) => {
        const cancelFn = client.streamingOutputCall(
          {},
          () => {
            fail("expected call to cancel right away, but got message");
          },
          (error) => {
            expect(error).toBeUndefined();
          },
          options
        );
        cancelFn();
        setTimeout(done, 50);
      });
    });
  });
});
