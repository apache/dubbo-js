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

/** Errors in the local SDK configuration never include option values. */
export class DubboConfigError extends Error {
  readonly code = 'DUBBO_CONFIG'
  override readonly name = 'DubboConfigError'
  constructor(readonly path: string, message: string, readonly cause?: unknown, readonly source = 'local') {
    super(path + ': ' + message)
  }
}

export class DubboStateError extends Error {
  readonly code = 'DUBBO_STATE'
  override readonly name = 'DubboStateError'
  readonly source = 'lifecycle'
  constructor(readonly path: string, message: string, readonly cause?: unknown) {
    super(path + ': ' + message)
  }
}

export function invalid(path: string, message: string): never {
  throw new DubboConfigError(path, message)
}

export function fields(value: unknown, path: string, keys: string) {
  if (value === undefined) return
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(path, 'expected options')
  const allowed = keys.split(' ')
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) invalid(path ? path + '.' + key : key, 'unknown option')
  }
}

export function oneOf(value: unknown, path: string, choices: string) {
  if (value !== undefined && (typeof value !== 'string' || !choices.split(' ').includes(value)))
    invalid(path, 'expected ' + choices.split(' ').join(' or '))
}

export function integer(value: unknown, path: string, min = 0, max = 2147483647) {
  if (
    value !== undefined &&
    (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
  )
    invalid(path, 'expected an integer from ' + min + ' to ' + max)
}

export function checked<T>(path: string, action: () => T): T {
  try {
    return action()
  } catch (cause) {
    if (cause instanceof DubboConfigError || cause instanceof DubboStateError) throw cause
    throw new DubboConfigError(path, 'invalid configuration', cause)
  }
}

export function flag(value: unknown, path: string) {
  if (value !== undefined && typeof value !== 'boolean') invalid(path, 'expected a boolean')
}

export function callback(value: unknown, path: string) {
  if (value !== undefined && typeof value !== 'function') invalid(path, 'expected a function')
}

export function dictionary(value: unknown, path: string) {
  if (value === undefined) return
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(path, 'expected a named object')
  for (const [key, item] of Object.entries(value)) {
    if (!key.trim() || item === undefined || item === null)
      invalid(path + '.' + key, 'expected a named entry')
  }
}

export function map<T, U>(
  record: Readonly<Record<string, T>> | undefined,
  transform: (value: T, key: string) => U
) {
  if (record === undefined) return
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, transform(value, key)]))
}
