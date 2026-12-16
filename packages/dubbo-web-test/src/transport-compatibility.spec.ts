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

import { Code, createClient } from "@apachedubbo/dubbo";
import { encodeEnvelopes } from "@apachedubbo/dubbo/protocol";
import { trailerFlag, trailerSerialize } from "@apachedubbo/dubbo/protocol-grpc-web";
import { createTripleTransport, createGrpcWebTransport } from "@apachedubbo/dubbo-web";
import { TestService } from "./gen/grpc/testing/test_dubbo.js";

const grpcWebResponse = encodeEnvelopes(
  { flags: 0, data: new Uint8Array() },
  { flags: trailerFlag, data: trailerSerialize(new Headers({ "grpc-status": "0" })) }
);

describe("gRPC-Web service scope and response headers", () => {
  it("applies typed group and version to unary and streaming calls", async () => {
    const requests: Headers[] = [];
    const transport = createGrpcWebTransport({
      baseUrl: "https://test.example",
      fetch: async (_url, init) => {
        requests.push(new Headers(init?.headers));
        return new Response(grpcWebResponse, {
          headers: { "content-type": "application/grpc-web" },
        });
      },
    });
    const client = createClient(TestService, transport, {
      serviceGroup: "internal",
      serviceVersion: "2.1.0",
    });
    await client.unaryCall({}, { headers: { "tri-service-group": "overridden" } });
    for await (const response of client.streamingOutputCall({})) {
      expect(response).toBeDefined();
    }
    await createClient(TestService, transport).unaryCall({}, {
      headers: { "tri-service-version": "manual" },
    });
    expect(requests.map((headers) => [
      headers.get("tri-service-group"),
      headers.get("tri-service-version"),
    ])).toEqual([
      ["internal", "2.1.0"],
      ["internal", "2.1.0"],
      [null, "manual"],
    ]);
  });

  for (const contentType of [undefined, "text/html", "application/grpc-web-text", "application/grpc-web+json"]) {
    it(`rejects framed binary responses with Content-Type ${contentType ?? "(missing)"}`, async () => {
      const cancel = jasmine.createSpy("cancel");
      const headers = new Headers();
      if (contentType) headers.set("content-type", contentType);
      const client = createClient(TestService, createGrpcWebTransport({
        baseUrl: "https://test.example",
        fetch: async () => new Response(new ReadableStream({
          start(controller) { controller.enqueue(grpcWebResponse); },
          cancel,
        }), { headers }),
      }));
      const error = jasmine.objectContaining({
        code: Code.InvalidArgument,
        rawMessage: jasmine.stringMatching(/unexpected gRPC-Web response Content-Type/),
      });
      await expectAsync(client.unaryCall({})).toBeRejectedWith(error);
      await expectAsync(
        client.streamingOutputCall({})[Symbol.asyncIterator]().next()
      ).toBeRejectedWith(error);
      expect(cancel).toHaveBeenCalledTimes(2);
    });
  }

  it("preserves header-only RPC errors and non-success HTTP status without a media type", async () => {
    const transport = createGrpcWebTransport({
      baseUrl: "https://test.example",
      fetch: async () => new Response(null, {
        headers: { "grpc-status": String(Code.PermissionDenied), "grpc-message": "denied" },
      }),
    });
    const client = createClient(TestService, transport);
    await expectAsync(client.unaryCall({})).toBeRejectedWith(
      jasmine.objectContaining({ code: Code.PermissionDenied, rawMessage: "denied" })
    );

    const gateway = createClient(TestService, createGrpcWebTransport({
      baseUrl: "https://test.example",
      fetch: async () => new Response("unavailable", { status: 503 }),
    }));
    await expectAsync(
      gateway.streamingOutputCall({})[Symbol.asyncIterator]().next()
    ).toBeRejectedWith(jasmine.objectContaining({ code: Code.Unavailable }));
  });
});

describe("unsupported browser RPC kinds", () => {
  for (const [protocol, create] of [
    ["Triple", createTripleTransport],
    ["gRPC-Web", createGrpcWebTransport],
  ] as const) {
    it(`${protocol} reports Unimplemented without consuming input or calling Fetch`, async () => {
      const next = jasmine.createSpy("next");
      const requests = { [Symbol.asyncIterator]: () => ({ next }) };
      const fetch = jasmine.createSpy<typeof globalThis.fetch>("fetch");
      const client = createClient(TestService, create({
        baseUrl: "https://test.example",
        fetch,
      }));
      const error = jasmine.objectContaining({ code: Code.Unimplemented });
      // @ts-expect-error Deliberately bypass the Fetch method restriction.
      await expectAsync(client.streamingInputCall(requests)).toBeRejectedWith(error);
      // @ts-expect-error Deliberately bypass the Fetch method restriction.
      await expectAsync(client.fullDuplexCall(requests)[Symbol.asyncIterator]().next())
        .toBeRejectedWith(error);
      expect(next).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    });
  }
});
