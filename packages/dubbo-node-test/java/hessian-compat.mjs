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

import { defineJavaInterface, java, createJavaTransport } from "@apachedubbo/dubbo-node/java";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createClient, Code, DubboError } from "@apachedubbo/dubbo";
import {
  createDubbo,
} from "@apachedubbo/dubbo-node";

const serviceName = "org.apache.dubbo.js.interop.LegacyService";
const profileType = `${serviceName}$Profile`;
const userType = `${serviceName}$User`;
const linkType = `${serviceName}$Link`;
const stringType = "java.lang.String";
const objectType = "java.lang.Object";
const listType = "java.util.List";
const mapType = "java.util.Map";
const setType = "java.util.Set";
const timeoutMs = 5_000;
const user = { id: 9_007_199_254_740_993n, name: "Ada" };

const userSchema = {
  kind: "object",
  className: userType,
  fields: { id: "long", name: stringType },
};
const usersSchema = { kind: "list", element: userSchema };
const groupsSchema = { kind: "map", key: stringType, value: usersSchema };
const membersSchema = { kind: "set", element: userSchema };
const profileSchema = {
  kind: "object",
  className: profileType,
  fields: {
    extension: userSchema,
    groups: groupsSchema,
    members: membersSchema,
  },
};
const keysSchema = { kind: "map", key: objectType, value: stringType };
const graphSchema = { kind: "map", key: stringType, value: objectType };

const linkFields = { name: stringType };
const linkSchema = { kind: "object", className: linkType, fields: linkFields };
linkFields.next = linkSchema;
linkFields.alias = linkSchema;

const service = defineJavaInterface(serviceName, {
  identifyLong: unary("identify", ["long"], stringType),
  identifyString: unary("identify", [stringType], stringType),
  echoUser: unary("echoUser", [userType], userType, [userSchema], userSchema),
  profileTypes: unary("profileTypes", [profileType], stringType, [
    profileSchema,
  ]),
  profileTypesLegacy: unary("profileTypes", [profileType], stringType),
  javaProfile: unary("javaProfile", [], profileType, [], profileSchema),
  javaProfileLegacy: unary("javaProfile", [], profileType),
  echoProfile: unary(
    "echoProfile",
    [profileType],
    profileType,
    [profileSchema],
    profileSchema
  ),
  listElementType: unary("listElementType", [listType], stringType, [
    usersSchema,
  ]),
  echoUsers: unary("echoUsers", [listType], listType, [usersSchema]),
  echoUsersLegacy: unary("echoUsers", [listType], listType),
  groupedElementType: unary("groupedElementType", [mapType], stringType, [
    groupsSchema,
  ]),
  setElementType: unary("setElementType", [setType], stringType, [
    membersSchema,
  ]),
  echoSet: unary("echoSet", [setType], setType, [membersSchema], membersSchema),
  mapKeyTypes: unary("mapKeyTypes", [mapType], stringType),
  javaMixedKeys: unary("javaMixedKeys", [], mapType, [], keysSchema),
  javaMixedKeysLegacy: unary("javaMixedKeys", [], mapType),
  javaNumericKeys: unary("javaNumericKeys", [], mapType, [], keysSchema),
  javaNumericKeysLegacy: unary("javaNumericKeys", [], mapType),
  javaNumericKeysObject: unary("javaNumericKeys", [], mapType, [], objectType),
  hasNumericKeys: unary("hasNumericKeys", [mapType], "boolean", [keysSchema]),
  echoAnyMap: unary("echoAnyMap", [mapType], mapType, [keysSchema], keysSchema),
  linkShape: unary("linkShape", [linkType], stringType),
  linkShapeWithSchema: unary("linkShape", [linkType], stringType, [linkSchema]),
  javaLink: unary("javaLink", [], linkType),
  javaCyclicCollections: unary("javaCyclicCollections", [], listType),
  echoGraph: unary("echoGraph", [mapType], mapType, [graphSchema], graphSchema),
  fail: unary("fail", [], stringType, [], "long"),
  exceptionAsValue: unary("exceptionAsValue", [], "java.lang.Exception"),
});

export function registerHessianCompatibilityTests(getConnection) {
  const client = (hessian) =>
    createClient(service, createJavaTransport({
      ...getConnection(),

      hessian,
      timeoutMs,
    }));

  if (process.env.DUBBO_TEST_TRIPLE_MEDIA === "1") {
    test("Content-Type: explicit Wrapper preserves aliases, cyclic graphs, exceptions and limits", async () => {
      const options = { ...getConnection(), contentType: "application/triple+wrapper", timeoutMs };
      const sdk = createClient(service, createJavaTransport(options));
      const strict = createClient(service, createJavaTransport({
        ...options, hessian: { allowedTypes: [userType] },
      }));
      assertProfile(await sdk.javaProfile());
      const graph = new Map();
      graph.set("self", graph);
      const value = await sdk.echoGraph(graph);
      assert.equal(value.get("self"), value);
      const link = await sdk.javaLink();
      assert.equal(link.next, link);
      assert.equal(link.alias, link);
      await assert.rejects(strict.javaLink(), { code: Code.PermissionDenied });
      await assert.rejects(sdk.fail(), error =>
        error.code === Code.Unknown && error.metadata.has("tri-exception-code") &&
        error.rawMessage === "Hessian business failure"
      );
      assert.deepEqual(await strict.echoUser(user), user);
    });
  }

  test("Hessian2 checks class names on Java replies, aliases and exceptions before conversion", async () => {
    const strict = client({ allowedTypes: [userType, linkType] });
    assert.deepEqual(await strict.echoUser({ ...user, futureField: "ignored" }), user);
    const link = await strict.javaLink();
    assert.equal(link.next, link);
    assert.equal(link.alias, link);
    await assert.rejects(strict.javaProfile(), { code: Code.PermissionDenied });
    await assert.rejects(strict.fail(), (error) =>
      error.code === Code.PermissionDenied && error.metadata.has("tri-exception-code")
    );
    assert.equal(await strict.identifyLong(user.id), "long:" + user.id);
    assert.equal(await strict.identifyString(String(user.id)), "string:" + user.id);
    await assert.rejects(client({ maxDepth: 1 }).javaProfile(), { code: Code.ResourceExhausted });
    await assert.rejects(client({ maxReferences: 1 }).javaProfile(), { code: Code.ResourceExhausted });
    await assert.rejects(client({ maxCollectionSize: 1 }).echoUsers([user, user]), {
      code: Code.ResourceExhausted,
    });
    assertProfile(await client().javaProfile());
  });

  test("Java overloads keep distinct JS policies and recursive schema identities", async () => {
    const { baseUrl, group, version } = getConnection()
    const app = createDubbo({name:"java-schema"})
    const policies = []
    const node = java.object(linkType, {
      name:java.string(), next:java.lazy(() => java.nullable(node)), alias:java.lazy(() => java.nullable(node))
    })
    const dto = java.object(userType, {id:java.long(),name:java.string()})
    const contract = defineJavaInterface(serviceName, {
      byId: java.method({name:"identify",args:[java.long()],returns:java.string()}),
      byName: java.method({name:"identify",args:[java.string()],returns:java.string()}),
      javaLink: java.method({args:[],returns:node}),
      linkShape: java.method({args:[node],returns:java.string()}),
      echoUsers: java.method({args:[java.list(dto)],returns:java.list(dto)}),
      echoSet: java.method({args:[java.set(dto)],returns:java.set(dto)}),
      echoAnyMap: java.method({args:[java.map(java.string(),java.string())],returns:java.map(java.string(),java.string())})
    })
    try {
      const ref = app.createReference(contract, {
        target:{url:baseUrl},group,version,timeoutMs:1700,
        diagnostics:{onPolicy: policy => policies.push(policy.timeoutMs)},
        methods:{byId:{timeoutMs:350}, byName:{timeoutMs:490}}
      })
      await app.start()
      await ref.ready({timeoutMs})
      const sdk = ref.client
      assert.equal(await sdk.byId(user.id), "long:"+user.id)
      assert.equal(await sdk.byName(user.name),"string:"+user.name)
      assert.deepEqual(policies.map(p=>[p.value,p.source]),[[350,"method"],[490,"method"]])
      await assert.rejects(sdk.byId(),{code:Code.InvalidArgument})
      const graph = await sdk.javaLink()
      assert.equal(graph.next,graph)
      assert.equal(graph.alias,graph)
      assert.equal(typeof await sdk.linkShape(graph),"string")
      assert.deepEqual(await sdk.echoUsers([user]),[user])
      assert.deepEqual(await sdk.echoSet(new Set([user])),new Set([user]))
      const map = new Map([["one","1"]])
      assert.deepEqual(await sdk.echoAnyMap(map),map)
    } finally { await app.close() }
  })

  test("Hessian2 managed references enforce independent decode budgets on one connection", async () => {
    const app = createDubbo({ name: "hessian-budget-consumer" });
    const { baseUrl: url, group, version } = getConnection();
    const params = { target:{url}, group, version };
    try {
      await app.start();
      const strict = app.reference(service, { ...params, transport: { hessian: { allowedTypes: [] } } });
      const normal = app.reference(service, params);
      await assert.rejects(strict.echoUser(user), { code: Code.PermissionDenied });
      assert.deepEqual(await normal.echoUser(user), user);
      assert.equal(await strict.identifyString("plain"), "string:plain");
      assert.equal(app.connectionStatus().length, 1);
      assert.equal(app.connectionStatus()[0].consecutiveFailures, 0);
    } finally {
      await app.close();
    }
  });

  test("Hessian2 resolves the Java class of nested DTOs from optional schemas", async () => {
    const sdk = client();
    const dto = { owner: user, extension: { ...user } };
    assert.equal(await sdk.profileTypes(dto), "User,User");
    assert.equal(await sdk.profileTypesLegacy(dto), "User,Map");
    assert.equal(
      await sdk.profileTypesLegacy({
        ...dto,
        extension: { $class: userType, $: user },
      }),
      "User,User"
    );
    assert.equal(
      await sdk.profileTypesLegacy({ owner: user, extension: user }),
      "User,User"
    );
  });

  test("Hessian2 restores typed nested collections and preserves aliases across fields", async () => {
    const sdk = client();
    const fromJava = await sdk.javaProfile();
    assertProfile(fromJava);

    const legacy = await sdk.javaProfileLegacy();
    assert.deepEqual(legacy.groups.group, [user]);
    assert.deepEqual(legacy.members, [user]);

    const users = [user];
    const profile = {
      owner: user,
      extension: user,
      users,
      groups: new Map([["group", users]]),
      members: new Set([user]),
    };
    assertProfile(await sdk.echoProfile(profile));
  });

  test("Hessian2 sends DTO elements in generic list, map and set parameters", async () => {
    const sdk = client();
    assert.equal(await sdk.listElementType([user]), "User");
    assert.equal(await sdk.groupedElementType({ group: [user] }), "User");
    assert.equal(await sdk.setElementType(new Set([user])), "User");
    assert.equal(await sdk.setElementType(new Set()), "empty");
    assert.deepEqual(await sdk.echoSet(new Set([user])), new Set([user]));
    assert.deepEqual(await sdk.echoSet([user, user]), new Set([user]));
  });

  test("Hessian2 preserves optional fields across instances of the same DTO class", async () => {
    const sdk = client();
    const idOnly = { id: 11n };
    const nameOnly = { name: "Grace" };
    const complete = { name: "Ada", id: 12n };
    const items = [idOnly, nameOnly, complete, idOnly];
    const expected = [
      { id: 11n, name: null },
      { id: 0n, name: "Grace" },
      { id: 12n, name: "Ada" },
      { id: 11n, name: null },
    ];
    const typed = await sdk.echoUsers(items);
    assert.deepEqual(typed, expected);
    assert.equal(typed[0], typed[3]);

    const tagged = items
      .slice(0, 3)
      .map((value) => ({ $class: userType, $: value }));
    assert.deepEqual(await sdk.echoUsersLegacy(tagged), expected.slice(0, 3));
  });

  test("Hessian2 preserves distinct Map keys in both directions", async () => {
    const sdk = client();
    const mixedKeys = new Map([
      [1, "number"],
      ["1", "string"],
    ]);
    assert.equal(await sdk.mapKeyTypes(mixedKeys), "2:number:string");
    assert.deepEqual(await sdk.javaMixedKeys(), mixedKeys);

    const legacy = await sdk.javaMixedKeysLegacy();
    assert.deepEqual(legacy, { 1: "string" });
    assert.deepEqual(legacy.$map, mixedKeys);
    const complexKeys = new Map([
      ...mixedKeys,
      [1n, "long"],
      ["$map", "ordinary key"],
      ["__proto__", "also an ordinary key"],
    ]);
    const typedKey = { $class: userType, $: user };
    assert.deepEqual(
      await sdk.echoAnyMap(new Map([...complexKeys, [typedKey, "DTO key"]])),
      new Map([...complexKeys, [user, "DTO key"]])
    );
  });

  test("Hessian2 preserves Java Integer, Double and Long Map keys with equal values", async () => {
    const sdk = client();
    const keys = await sdk.javaNumericKeys();
    assert.ok(keys instanceof Map);
    assert.equal(keys.size, 7);
    assert.equal(keys.get(1), "int-1");
    assert.equal(keys.get(2), "int-2");
    assert.equal(keys.get(3), "double-3");
    assert.equal(keys.get(1n), "long-1");
    assert.equal(keys.get("1"), "string-1");
    assert.deepEqual(
      [...keys].filter(([key]) => typeof key === "object"),
      [
        [{ $class: "double", $: 1 }, "double-1"],
        [{ $class: "double", $: 2 }, "double-2"],
      ]
    );
    assert.equal(await sdk.hasNumericKeys(keys), true);

    const legacy = await sdk.javaNumericKeysLegacy();
    const view = { 1: "double-1", 2: "int-2", 3: "double-3" };
    assert.deepEqual(legacy, view);
    assert.deepEqual(legacy.$map, keys);
    assert.equal(await sdk.hasNumericKeys(legacy.$map), true);

    const object = await sdk.javaNumericKeysObject();
    assert.deepEqual(object, view);
    assert.deepEqual(object.$map, keys);
  });

  test("Hessian2 preserves shared references and cyclic DTOs on requests", async () => {
    const sdk = client();
    const child = { name: "child" };
    assert.equal(
      await sdk.linkShape({ name: "root", next: child, alias: child }),
      "false:true"
    );

    const cycle = { name: "root" };
    cycle.next = cycle;
    cycle.alias = cycle;
    assert.equal(await sdk.linkShape(cycle), "true:true");
    assert.equal(await sdk.linkShapeWithSchema(cycle), "true:true");

    const link = await sdk.javaLink();
    assert.equal(link.name, "root");
    assert.equal(link.next, link);
    assert.equal(link.alias, link);
  });

  test("Hessian2 preserves cyclic list and Map references across a round trip", async () => {
    const sdk = client();
    const graph = new Map();
    const list = [];
    list.push(list, graph);
    graph.set("self", graph);
    graph.set("list", list);
    const roundTrip = await sdk.echoGraph(graph);
    assert.equal(roundTrip.get("self"), roundTrip);
    const received = roundTrip.get("list");
    assert.equal(received[0], received);
    assert.equal(received[1], roundTrip);

    const legacy = await sdk.javaCyclicCollections();
    assert.equal(legacy[0], legacy);
    assert.equal(legacy[1].self, legacy[1]);
    assert.equal(legacy[1].list, legacy);
  });

  test("Hessian2 rejects Java exceptions and preserves exceptions returned as values", async () => {
    const sdk = client();
    await assert.rejects(sdk.fail(), (error) => {
      assert.ok(error instanceof DubboError);
      assert.equal(error.code, Code.Unknown);
      assert.equal(error.rawMessage, "Hessian business failure");
      assert.ok(error.metadata.has("tri-exception-code"));
      assert.equal(error.cause.cause.message, "invalid input");
      return true;
    });

    const value = await sdk.exceptionAsValue();
    assert.ok(value instanceof Error);
    assert.equal(value.name, "java.lang.IllegalStateException");
    assert.equal(value.message, "a return value");
  });
}

function assertProfile(profile) {
  assert.deepEqual(profile.owner, user);
  assert.equal(profile.extension, profile.owner);
  assert.equal(profile.users[0], profile.owner);
  assert.equal(profile.groups.get("group"), profile.users);
  assert.equal(profile.members.size, 1);
  assert.ok(profile.members.has(profile.owner));
}

function unary(
  method,
  parameterTypes,
  returnType,
  parameterSchemas,
  returnSchema
) {
  return java.method({
    name: method,
    args: parameterTypes.map((type,i) => java.custom(type,{schema:parameterSchemas?.[i]})),
    returns: java.custom(returnType,{schema:returnSchema})
  });
}
