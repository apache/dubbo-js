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

import { Code, DubboError } from "@apachedubbo/dubbo";
import { EncoderV2 } from "hessian.js";
import { BoundedHessianDecoder, hessianLimits } from "./hessian-limits.js";
import type { HessianDecodeLimits } from "./hessian-options.js";
import {
  decodeJavaValue,
  encodeJavaValue,
  typedValue,
} from "./java-hessian-values.js";

type ObjectSchema = {
  readonly kind: "object";
  readonly className: string;
  readonly fields?: Readonly<Record<string, JavaTypeSchema>>;
};

type PolymorphicSchema = {
  readonly kind: "polymorphic";
  readonly discriminator: string;
  readonly variants: Readonly<Record<string, ObjectSchema>>;
};

/** Describe the values inside a Hessian2 parameter or reply. */
export type JavaTypeSchema =
  | string
  | ObjectSchema
  | PolymorphicSchema
  | {
      readonly kind: "enum";
      readonly className: string;
    }
  | {
      readonly kind: "array";
      readonly className: string;
      readonly element: JavaTypeSchema;
    }
  | {
      readonly kind: "list" | "set";
      readonly element: JavaTypeSchema;
    }
  | {
      readonly kind: "map";
      readonly key: JavaTypeSchema;
      readonly value: JavaTypeSchema;
    };

type Fields = Record<string, unknown>;
type MapEntries = Iterable<readonly [unknown, unknown]>;

// A noncolliding double key stays a number in JS. Remember its wire type so
// passing the same map back can still distinguish an integral double from int.
const doubleMapKeys = new WeakMap<Map<unknown, unknown>, ReadonlySet<number>>();

/** The Wrapper encodes each argument in its own Hessian reference table. */
export function encodeHessian(
  value: unknown,
  parameterType: string,
  schema?: JavaTypeSchema
): Uint8Array {
  try {
    const rootSchema = schema ?? parameterType;
    const hints = collectSchemas(value, rootSchema, getMapEntries);
    const references = new WeakMap<object, object>();

    function normalize(input: unknown, hint?: JavaTypeSchema): unknown {
      if (input === null) return null;
      const reference = isReference(input);
      if (reference) {
        const cached = references.get(input);
        if (cached !== undefined) return cached;
        hint = hints.get(input) ?? hint;
      }
      const type = typeof hint === "string" ? hint : undefined;
      const shape = typeof hint === "string" ? undefined : hint;
      const scalar = encodeJavaValue(type, input);
      if (scalar !== undefined) {
        if (reference) references.set(input, scalar);
        return scalar;
      }
      if (shape?.kind === "enum") {
        if (typeof input !== "string" || input.length === 0) {
          throw new TypeError("expected a Java enum constant name");
        }
        return typedValue(shape.className, { name: input });
      }
      if (isLong(type) || typeof input === "bigint") {
        return typedValue("long", toLong(input).toString());
      }
      if (
        type === "float" ||
        type === "double" ||
        type === "java.lang.Float" ||
        type === "java.lang.Double"
      ) {
        return typedValue("double", input);
      }
      if (input instanceof Uint8Array) return Buffer.from(input);
      if (!reference) return input;

      if (Array.isArray(input) || input instanceof Set) {
        const elements: unknown[] = [];
        const className =
          input instanceof Set || shape?.kind === "set"
            ? "java.util.LinkedHashSet"
            : shape?.kind === "array"
            ? shape.className
            : type?.startsWith("[")
            ? type
            : undefined;
        const output =
          className === undefined
            ? elements
            : typedValue(arrayWireType(className), elements);
        references.set(input, output);
        const element =
          shape && "element" in shape
            ? shape.element
            : className?.startsWith("[")
            ? arrayComponentType(className)
            : undefined;
        for (const item of input as Iterable<unknown>) {
          elements.push(normalize(item, element));
        }
        return output;
      }
      if (input instanceof Map || shape?.kind === "map") {
        const output = new Map<unknown, unknown>();
        const keySchema = shape?.kind === "map" ? shape.key : undefined;
        const doubles =
          input instanceof Map &&
          (keySchema === undefined || keySchema === "java.lang.Object")
            ? doubleMapKeys.get(input)
            : undefined;
        references.set(input, output);
        for (const [key, value] of getMapEntries(input)) {
          const encodedKey =
            typeof key === "number" && doubles?.has(key)
              ? typedValue("double", key)
              : normalize(key, keySchema);
          output.set(
            encodedKey,
            normalize(value, shape?.kind === "map" ? shape.value : undefined)
          );
        }
        return output;
      }

      const tagged = input as Partial<{ $class: string; $: unknown }>;
      if (
        typeof tagged.$class === "string" &&
        Object.prototype.hasOwnProperty.call(tagged, "$")
      ) {
        const output = typedValue(tagged.$class, undefined);
        references.set(input, output);
        output.$ = normalize(tagged.$);
        return output;
      }

      const fields: Fields = Object.create(null) as Fields;
      const objectShape =
        shape?.kind === "polymorphic"
          ? selectVariant(input, shape)[1]
          : shape?.kind === "object"
          ? shape
          : undefined;
      const className =
        objectShape?.className ??
        (type && !type.startsWith("java.") && !type.startsWith("javax.")
          ? type
          : undefined);
      const output =
        className === undefined ? fields : typedValue(className, fields);
      references.set(input, output);
      for (const [name, child] of Object.entries(input)) {
        if (shape?.kind !== "polymorphic" || name !== shape.discriminator) {
          fields[name] = normalize(child, objectShape?.fields?.[name]);
        }
      }
      return output;
    }

    return new HessianEncoder().write(normalize(value, rootSchema)).get();
  } catch (reason) {
    throw new DubboError(
      `cannot encode Java argument of type ${parameterType}`,
      Code.InvalidArgument,
      undefined,
      undefined,
      reason
    );
  }
}

export function decodeHessian(
  bytes: Uint8Array,
  schema?: JavaTypeSchema,
  limits?: HessianDecodeLimits
): unknown {
  const decoder = new HessianDecoder(Buffer.from(bytes), hessianLimits(limits));
  const value = decoder.decode();
  if (schema === undefined) return value;

  const entries = (input: object) =>
    decoder.maps.get(input) ?? getMapEntries(input);
  const hints = collectSchemas(value, schema, entries, decoder.classNames);
  const references = new WeakMap<object, unknown>();

  function restore(input: unknown, hint?: JavaTypeSchema): unknown {
    if (input != null && typeof hint === "string" && isLong(hint)) {
      return toLong(input);
    }
    if (!isReference(input)) return input;
    const cached = references.get(input);
    if (cached !== undefined) return cached;
    hint = hints.get(input) ?? hint;
    const type = typeof hint === "string" ? hint : undefined;
    const shape = typeof hint === "string" ? undefined : hint;
    const scalar = decodeJavaValue(type, input);
    if (scalar !== undefined) {
      references.set(input, scalar);
      return scalar;
    }
    if (shape?.kind === "enum") {
      const name = (input as Fields).name;
      if (
        decoder.classNames.get(input) !== shape.className ||
        typeof name !== "string"
      ) {
        throw new TypeError("expected a Java enum of type " + shape.className);
      }
      references.set(input, name);
      return name;
    }
    const map = decoder.maps.get(input);

    if (shape?.kind === "map") {
      if (!map) throw new TypeError("expected a Hessian map");
      const output = new Map<unknown, unknown>();
      const doubles = doubleMapKeys.get(map);
      if (doubles) doubleMapKeys.set(output, doubles);
      references.set(input, output);
      for (const [key, value] of map) {
        output.set(restore(key, shape.key), restore(value, shape.value));
      }
      return output;
    }
    if (shape?.kind === "set") {
      if (!Array.isArray(input)) throw new TypeError("expected a Hessian set");
      const output = new Set<unknown>();
      references.set(input, output);
      for (const item of input) output.add(restore(item, shape.element));
      return output;
    }

    references.set(input, input);
    if (Array.isArray(input)) {
      const element =
        shape && "element" in shape
          ? shape.element
          : type?.startsWith("[")
          ? arrayComponentType(type)
          : undefined;
      for (let i = 0; i < input.length; i++)
        input[i] = restore(input[i], element);
    } else if (map) {
      const view = input as Fields;
      const items = [...map];
      map.clear();
      for (const [key, child] of items) {
        const value = restore(child);
        map.set(restore(key), value);
        setMapProperty(view, key, value);
      }
    } else {
      const fields = input as Fields;
      const variant =
        shape?.kind === "polymorphic"
          ? selectVariant(input, shape, decoder.classNames)
          : undefined;
      const fieldTypes =
        variant?.[1].fields ??
        (shape?.kind === "object" ? shape.fields : undefined);
      for (const [key, child] of Object.entries(fields)) {
        fields[key] = restore(child, fieldTypes?.[key]);
      }
      if (shape?.kind === "polymorphic" && variant) {
        Object.defineProperty(fields, shape.discriminator, {
          value: variant[0],
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    return input;
  }

  return restore(value, schema);
}

class HessianEncoder extends EncoderV2 {
  private readonly classLayouts = new Map<string, number>();

  override write(value: unknown): this {
    if (
      typeof value === "number" &&
      (Number.isNaN(value) || Object.is(value, -0))
    ) {
      return this.writeDouble(value);
    }
    return super.write(value);
  }

  protected override writeDouble(value: number): this {
    // The compact zero tag only represents positive zero.
    if (Object.is(value, -0)) {
      this.byteBuffer.put(0x44);
      this.byteBuffer.putDouble(value);
      return this;
    }
    return super.writeDouble(value);
  }

  protected override _writeObject(value: { $class: string; $: Fields }): this {
    const fields = Object.keys(value.$);
    // The upstream encoder caches by class name alone. Each field layout needs
    // its own definition. Keep traversal order for shared field values.
    const layout = JSON.stringify([value.$class, fields]);
    let ref = this.classLayouts.get(layout);
    if (ref === undefined) {
      ref = this.classLayouts.size;
      this.classLayouts.set(layout, ref);
      this.byteBuffer.put(0x43); // class definition
      this.writeString(value.$class);
      this.writeInt(fields.length);
      for (const field of fields) this.writeString(field);
    }
    if (ref < 16) {
      this.byteBuffer.put(0x60 + ref);
    } else {
      this.byteBuffer.put(0x4f); // object with a separate class reference
      this.writeInt(ref);
    }
    for (const field of fields) this.write(value.$[field]);
    return this;
  }
}

class HessianDecoder extends BoundedHessianDecoder {
  readonly maps = new WeakMap<object, Map<unknown, unknown>>();
  readonly classNames = new WeakMap<object, string>();

  protected override _addRef(value: object): void {
    super._addRef(value);
    if (
      "$class" in value &&
      typeof value.$class === "string" &&
      "$" in value &&
      isReference(value.$)
    ) {
      this.classNames.set(value.$, value.$class);
    }
  }

  protected override readValue(withType?: boolean): unknown {
    const code = this.byteBuffer.get(this.byteBuffer.position());
    if (code !== 0x55 && code !== 0x57) return super.readValue(withType);

    // hessian.js 2.11 only dispatches fixed-length Hessian2 lists.
    this.byteBuffer.skip(1);
    const type = code === 0x55 ? this.readType() : undefined;
    const items: unknown[] = [];
    const value = type ? typedValue(type, items) : items;
    this._addRef(value);
    let next = this.byteBuffer.get(this.byteBuffer.position());
    while (next !== 0x5a) {
      if (next === undefined) throw new TypeError("unterminated Hessian2 list");
      this.checkSize(items.length + 1);
      items.push(this.read(withType));
      next = this.byteBuffer.get(this.byteBuffer.position());
    }
    this.byteBuffer.skip(1);
    return withType ? value : items;
  }

  override readLong(): bigint {
    return BigInt(super.readLong());
  }

  protected override _readMap(view: Fields): Fields {
    // hessian.js has already registered the view in its reference table.
    let entries = new Map<unknown, unknown>();
    const doubleTags = new Map<unknown, number>();
    const endOfMap = 0x5a;
    let code = this.byteBuffer.get(this.byteBuffer.position());
    let count = 0;
    while (code !== endOfMap) {
      if (code === undefined) throw new TypeError("unterminated Hessian2 map");
      this.checkSize(++count);
      const double =
        code !== undefined && this.BYTE_CODES[code] === "readDouble";
      const key = this.read();
      const value = this.read();
      if (double && typeof key === "number") {
        const tagged = typedValue("double", key);
        doubleTags.set(tagged, key);
        entries.set(tagged, value);
      } else {
        entries.set(key, value);
      }
      setMapProperty(view, key, value);
      code = this.byteBuffer.get(this.byteBuffer.position());
    }
    if (doubleTags.size) {
      const restored = new Map<unknown, unknown>();
      const doubles = new Set<number>();
      for (const [key, value] of entries) {
        const double = doubleTags.get(key);
        if (double !== undefined && !entries.has(double)) {
          restored.set(double, value);
          doubles.add(double);
        } else {
          restored.set(key, value);
        }
      }
      entries = restored;
      if (doubles.size) doubleMapKeys.set(entries, doubles);
    }
    this.maps.set(view, entries);
    this.byteBuffer.skip(1);
    if (!Object.prototype.hasOwnProperty.call(view, "$map")) {
      Object.defineProperty(view, "$map", { value: entries });
    }
    return view;
  }
}

function setMapProperty(view: Fields, key: unknown, value: unknown): void {
  let name = key;
  if (key !== null && typeof key === "object") {
    if ("name" in key) name = key.name;
    else if (
      "$class" in key &&
      key.$class === "double" &&
      "$" in key &&
      typeof key.$ === "number"
    ) {
      name = key.$;
    }
  }
  if (name !== null && (typeof name === "object" || typeof name === "function"))
    return;
  Object.defineProperty(view, String(name), {
    configurable: true,
    enumerable: true,
    writable: true,
    value,
  });
}

// Collect explicit hints before copying so an untyped alias cannot pick the
// representation before a typed reference to the same value is encountered.
function collectSchemas(
  value: unknown,
  schema: JavaTypeSchema,
  entries: (input: object) => MapEntries,
  classNames?: WeakMap<object, string>
): WeakMap<object, JavaTypeSchema> {
  const hints = new WeakMap<object, JavaTypeSchema>();
  const visited = new WeakMap<object, Set<JavaTypeSchema>>();

  function visit(input: unknown, hint: JavaTypeSchema): void {
    if (!isReference(input) || hint === "java.lang.Object") return;
    let seen = visited.get(input);
    if (!seen) {
      seen = new Set();
      visited.set(input, seen);
    }
    if (seen.has(hint)) return;
    seen.add(hint);
    const previous = hints.get(input);
    if (
      previous === undefined ||
      (typeof previous === "string" && typeof hint !== "string") ||
      (typeof previous !== "string" &&
        previous.kind === "object" &&
        typeof hint !== "string" &&
        hint.kind === "polymorphic")
    ) {
      hints.set(input, hint);
    }
    if (typeof hint === "string") {
      const component = hint.startsWith("[") && arrayComponentType(hint);
      if (component && Array.isArray(input)) {
        for (const item of input) visit(item, component);
      }
      return;
    }
    if (hint.kind === "object" || hint.kind === "polymorphic") {
      const fields =
        hint.kind === "object"
          ? hint.fields
          : selectVariant(input, hint, classNames)[1].fields;
      for (const [name, field] of Object.entries(fields ?? {})) {
        visit((input as Fields)[name], field);
      }
    } else if (hint.kind === "map") {
      for (const [key, value] of entries(input)) {
        visit(key, hint.key);
        visit(value, hint.value);
      }
    } else if (
      "element" in hint &&
      (Array.isArray(input) || input instanceof Set)
    ) {
      for (const item of input) visit(item, hint.element);
    }
  }

  visit(value, schema);
  return hints;
}

function isReference(value: unknown): value is object {
  return (
    value !== null &&
    typeof value === "object" &&
    !(
      value instanceof Date ||
      value instanceof Uint8Array ||
      value instanceof Error
    )
  );
}

function getMapEntries(input: object): MapEntries {
  return input instanceof Map ? input : Object.entries(input);
}

function selectVariant(
  input: object,
  schema: PolymorphicSchema,
  classNames?: WeakMap<object, string>
): [string, ObjectSchema] {
  if (classNames) {
    const className = classNames.get(input);
    const match = Object.entries(schema.variants).find(
      ([, variant]) => variant.className === className
    );
    if (match) return match;
    throw new TypeError("unknown Java DTO class " + className);
  }
  const tag = (input as Fields)[schema.discriminator];
  if (
    typeof tag !== "string" ||
    !Object.prototype.hasOwnProperty.call(schema.variants, tag)
  ) {
    throw new TypeError(
      "unknown Java DTO discriminator " + schema.discriminator
    );
  }
  return [tag, schema.variants[tag]];
}

const primitiveArrayComponents: Readonly<Record<string, string>> = {
  Z: "boolean",
  B: "byte",
  C: "char",
  S: "short",
  I: "int",
  J: "long",
  F: "float",
  D: "double",
};

const arrayWireAliases: Readonly<Record<string, string>> = {
  "java.lang.String": "string",
  "java.lang.Object": "object",
  "java.util.Date": "date",
};

function arrayComponentType(type: string): string | undefined {
  const component = type.slice(1);
  if (component.startsWith("[")) return component;
  if (component.startsWith("L") && component.endsWith(";"))
    return component.slice(1, -1);
  return primitiveArrayComponents[component];
}

function arrayWireType(type: string): string {
  if (!type.startsWith("[")) return type;
  const dimensions = type.match(/^\[+/)?.[0] ?? "";
  const component = arrayComponentType("[" + type.slice(dimensions.length));
  if (!component) return type;
  return dimensions + (arrayWireAliases[component] ?? component);
}

function isLong(type: string | undefined): boolean {
  return type === "long" || type === "java.lang.Long";
}

export function toLong(value: unknown): bigint {
  if (typeof value === "string" && !/^-?\d+$/.test(value)) {
    throw new DubboError("invalid Java long", Code.InvalidArgument);
  }
  if (
    typeof value !== "bigint" &&
    typeof value !== "string" &&
    (typeof value !== "number" || !Number.isSafeInteger(value))
  ) {
    throw new DubboError("invalid Java long", Code.InvalidArgument);
  }
  const long = BigInt(value);
  if (long !== BigInt.asIntN(64, long)) {
    throw new DubboError(
      "Java long is outside the signed 64-bit range",
      Code.OutOfRange
    );
  }
  return long;
}
