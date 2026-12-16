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

import { Code, DubboError } from '@apachedubbo/dubbo'
import { toLong, type JavaTypeSchema } from './java-hessian.js'
import type { JavaInstant } from './java-hessian-values.js'
import {
  bindJavaClient,
  type JavaInterface,
  type JavaUnaryMethod,
  type JavaInterfaceClient
} from './java-interface-client.js'
import type { JavaTransport } from './java-transport.js'
import type { JavaContentType } from './microservice/api-types.js'
import type { CallOptions } from '@apachedubbo/dubbo'
import { fields, invalid } from './microservice/validation.js'

const brand: unique symbol = Symbol('java.schema')
type Seen = WeakMap<object, unknown>
type Convert = (value: unknown, seen: Seen, decode: boolean) => unknown
export interface JavaSchema<T> {
  readonly [brand]?: T
  readonly type: string
  readonly schema: JavaTypeSchema
  readonly convert?: Convert
}
export type JavaInfer<S> = S extends JavaSchema<infer T> ? T : never
type Schema = JavaSchema<unknown>
type Members = Record<string, Schema>
type Model<S extends Members> = { -readonly [K in keyof S]: JavaInfer<S[K]> }
type Tuple<S extends readonly Schema[]> = S extends readonly [infer H, ...infer T extends readonly Schema[]]
  ? [JavaInfer<H>, ...Tuple<T>]
  : S extends readonly []
  ? []
  : JavaInfer<S[number]>[]

function schema<T>(type: string, hint: JavaTypeSchema = type, convert?: Convert): JavaSchema<T> {
  if (!type || /[?#\s/]/.test(type)) invalid('java.type', 'invalid Java class name')
  return { type, schema: hint, convert }
}
function convert(value: unknown, hint: Schema, seen: Seen, decode: boolean): unknown {
  if (typeof value === 'object' && value && seen.has(value)) return seen.get(value)
  return hint.convert ? hint.convert(value, seen, decode) : value
}
const primitives: Record<string, string> = {
  boolean: 'Z',
  byte: 'B',
  char: 'C',
  short: 'S',
  int: 'I',
  long: 'J',
  float: 'F',
  double: 'D'
}
const boxes: Record<string, string> = {
  boolean: 'Boolean',
  char: 'Character',
  byte: 'Byte',
  short: 'Short',
  int: 'Integer',
  long: 'Long',
  float: 'Float',
  double: 'Double'
}
function sequence<T>(kind: 'array' | 'set' | 'list', element: Schema): JavaSchema<T> {
  const name = element.type
  const className =
    kind === 'array'
      ? '[' + (primitives[name] ?? (name.startsWith('[') ? name : 'L' + name + ';'))
      : kind === 'list'
      ? 'java.util.List'
      : 'java.util.Set'
  return schema(className, { kind, className, element: element.schema }, (input, seen, decode) => {
    if (!Array.isArray(input) && !(input instanceof Set)) throw new TypeError('expected a Java collection')
    const output = kind === 'set' ? new Set<unknown>() : ([] as unknown[])
    seen.set(input, output)
    for (const item of input) {
      const next = convert(item, element, seen, decode)
      if (Array.isArray(output)) output.push(next)
      else output.add(next)
    }
    return output
  })
}

type Method<A extends readonly Schema[], R extends Schema> = {
  name?: string
  args: A
  returns: R
}
type Methods = Record<string, Method<readonly Schema[], Schema>>
type Bound<M extends Methods> = {
  [K in keyof M]: JavaUnaryMethod<Tuple<M[K]['args']>, JavaInfer<M[K]['returns']>>
}
export const java = {
  string: () => schema<string>('java.lang.String'),
  boolean: () => schema<boolean>('boolean'),
  byte: () => schema<number>('byte'),
  short: () => schema<number>('short'),
  int: () => schema<number>('int'),
  float: () => schema<number>('float'),
  double: () => schema<number>('double'),
  char: () => schema<string>('char'),
  long: () => schema<bigint>('long', 'long', (input) => toLong(input)),
  bytes: () => schema<Uint8Array>('[B'),
  date: () => schema<Date>('java.util.Date'),
  instant: () => schema<JavaInstant>('java.time.Instant'),
  bigDecimal: () => schema<string>('java.math.BigDecimal'),
  bigInteger: () => schema<bigint>('java.math.BigInteger'),
  void: () => schema<void>('void'),
  boxed<T>(value: JavaSchema<T>) {
    const name = boxes[value.type] ?? invalid('java.boxed', 'expected a primitive')
    return schema<T>('java.lang.' + name, undefined, value.convert)
  },
  nullable<T>(value: JavaSchema<T>): JavaSchema<T | null> {
    const hint = boxes[value.type] ? java.boxed(value) : value
    return schema(hint.type, hint.schema, (v, seen, decode) =>
      v === null ? v : convert(v, hint, seen, decode)
    )
  },
  enum<const K extends string>(className: string, constants: readonly K[]) {
    return schema<K>(className, { kind: 'enum', className }, (input) => {
      if (!constants.includes(input as K)) throw new TypeError('unexpected Java enum constant')
      return input
    })
  },
  list: <T>(value: JavaSchema<T>) => sequence<T[]>('list', value),
  array: <T>(value: JavaSchema<T>) => sequence<T[]>('array', value),
  set: <T>(value: JavaSchema<T>) => sequence<Set<T>>('set', value),
  map<K, V>(key: JavaSchema<K>, value: JavaSchema<V>) {
    return schema<Map<K, V>>(
      'java.util.Map',
      { kind: 'map', key: key.schema, value: value.schema },
      (input, seen, decode) => {
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('expected a Map')
        const entries =
          input instanceof Map
            ? input
            : decode && key.type === 'java.lang.String'
            ? Object.entries(input)
            : undefined
        if (!entries) throw new TypeError('expected a Map')
        const output = new Map()
        seen.set(input, output)
        for (const [k, v] of entries)
          output.set(convert(k, key, seen, decode), convert(v, value, seen, decode))
        return output
      }
    )
  },
  object<const S extends Members>(className: string, members: S): JavaSchema<Model<S>> {
    const entries = Object.entries(members)
    const hints: Record<string, JavaTypeSchema> = Object.create(null)
    for (const [key, value] of entries)
      Object.defineProperty(hints, key, { enumerable: true, get: () => value.schema })
    return schema(className, { kind: 'object', className, fields: hints }, (input, seen, decode) => {
      if (!input || typeof input !== 'object') throw new TypeError('expected a DTO')
      const output: Record<string, unknown> = { ...input }
      seen.set(input, output)
      for (const [key, field] of entries)
        if (Object.prototype.hasOwnProperty.call(output, key))
          output[key] = convert(output[key], field, seen, decode)
      return output
    })
  },
  polymorphic<const S extends Members>(type: string, discriminator: string, variants: S) {
    const entries = Object.entries(variants).map(([key, value]) => {
      const hint = value.schema
      if (typeof hint === 'string' || hint.kind !== 'object')
        invalid('java.variants.' + key, 'expected object schema')
      return [key, hint] as const
    })
    return schema<JavaInfer<S[keyof S]>>(
      type,
      { kind: 'polymorphic', discriminator, variants: Object.fromEntries(entries) },
      (v, seen, decode) => {
        const key = (v as Record<string, string>)[discriminator]
        if (!Object.prototype.hasOwnProperty.call(variants, key)) throw new TypeError('unknown Java subtype')
        return convert(v, variants[key], seen, decode)
      }
    )
  },
  lazy<T>(resolve: () => JavaSchema<T>): JavaSchema<T> {
    let target: JavaSchema<T> | undefined
    const get = () => (target ??= resolve())
    return {
      get type() {
        return get().type
      },
      get schema() {
        return get().schema
      },
      convert: (v, seen, decode) => convert(v, get(), seen, decode)
    }
  },
  custom<T = unknown>(
    type: string,
    options: {
      schema?: JavaTypeSchema
      validate?: (v: T) => void
      encode?: (v: T) => unknown
      decode?: (v: unknown) => T
    } = {}
  ): JavaSchema<T> {
    fields(options, 'java.custom', 'schema validate encode decode')
    return schema(type, options.schema, (input, seen, decode) => {
      const value = decode && options.decode ? options.decode(input) : input
      options.validate?.(value as T)
      const result = !decode && options.encode ? options.encode(value as T) : value
      if (input && typeof input === 'object') seen.set(input, result)
      return result
    })
  },
  method<const A extends readonly Schema[], R extends Schema>(method: Method<A, R>): Method<A, R> {
    fields(method, 'java.method', 'name args returns')
    return method
  }
}

type JavaCall = Omit<CallOptions, 'contentType'> & { contentType?: JavaContentType }
export function defineJavaInterface<const M extends Methods>(name: string, methods: M) {
  if (!name || /[/?#\s]/.test(name)) invalid('java.interface', 'invalid Java interface name')
  const compiled = Object.fromEntries(
    Object.entries(methods).map(([local, spec]) => {
      const path = 'java.methods.' + local
      fields(spec, path, 'name args returns')
      const method = spec.name ?? local
      if (!method || /[/?#\s]/.test(method)) invalid(path + '.name', 'invalid Java method name')
      const { args, returns } = spec
      if (!Array.isArray(args) || args.some((arg) => !arg?.type || arg.type === 'void'))
        invalid(path + '.args', 'expected argument schemas')
      if (!returns?.type) invalid(path + '.returns', 'expected return schema')
      return [
        local,
        {
          method,
          parameterTypes: args.map((arg) => arg.type),
          parameterSchemas: args.map((arg) => arg.schema),
          returnType: returns.type,
          returnSchema: returns.schema,
          encode(values: unknown[]) {
            try {
              return values.map((v, i) => convert(v, args[i], new WeakMap(), false))
            } catch (cause) {
              throw DubboError.from(cause, Code.InvalidArgument)
            }
          },
          decode(value: unknown) {
            try {
              return convert(value, returns, new WeakMap(), true)
            } catch (cause) {
              throw DubboError.from(cause, Code.DataLoss)
            }
          }
        }
      ]
    })
  ) as unknown as Bound<M>
  const service: JavaInterface<Bound<M>> = { name, methods: compiled, open: bindJavaClient }
  return {
    ...service,
    bind(transport: JavaTransport): JavaInterfaceClient<Bound<M>, JavaCall> {
      return transport.bind(service)
    }
  }
}
