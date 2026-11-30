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

import { createDubboRouter, createPromiseClient } from "@apachedubbo/dubbo";
import { createFetchHandler } from "@apachedubbo/dubbo/protocol";
import { createDubboTransport } from "@apachedubbo/dubbo-web";
import { ElizaService } from "../gen/buf/connect/demo/eliza/v1/eliza_dubbo.js";

describe("eliza on a local Dubbo service", () => {
  const router = createDubboRouter();
  router.service(ElizaService, {
    say: ({ sentence }) => ({ sentence: `You said: ${sentence}` }),
    async *introduce({ name }) {
      yield { sentence: `Hello, ${name}.` };
      yield { sentence: "I am Eliza." };
      yield { sentence: "Tell me something about yourself." };
      yield { sentence: "I am listening." };
    },
  });
  const handlers = new Map(
    router.handlers.map((handler) => [handler.requestPath, createFetchHandler(handler)])
  );
  const client = createPromiseClient(
    ElizaService,
    createDubboTransport({
      baseUrl: "https://eliza.example",
      fetch: async (input, init) => {
        const request = new Request(input, init);
        const handler = handlers.get(new URL(request.url).pathname);
        return handler ? handler(request) : new Response(null, { status: 404 });
      },
    })
  );

  it("say()", async () => {
    const response = await client.say({ sentence: "I feel happy." });
    expect(response.sentence).toBe("You said: I feel happy.");
  });

  it("introduce()", async () => {
    const sentences: string[] = [];
    for await (const response of client.introduce({ name: "Browser" })) {
      sentences.push(response.sentence);
    }
    expect(sentences).toEqual([
      "Hello, Browser.",
      "I am Eliza.",
      "Tell me something about yourself.",
      "I am listening.",
    ]);
  });
});
