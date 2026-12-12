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

/** Relative to the Triple origin. The method is appended by the transport. */
export function isServicePath(path: string): boolean {
  return path.split('/').every(segment =>
    segment !== '.' && segment !== '..' && /^[\w.$-]+$/.test(segment))
}

export function serviceInterface(name: string): string {
  if (!isServicePath(name) || name.includes('/'))
    throw new DubboError('invalid Triple interface name', Code.InvalidArgument)
  return name
}

export function servicePath(path: string, context?: string): string {
  const value = path.replace(/^\//, '')
  const prefix = context?.replace(/^\/|\/$/g, '')
  if (!isServicePath(value) || (prefix && !isServicePath(prefix)) || context === '//')
    throw new DubboError('invalid Triple service path', Code.InvalidArgument)
  return prefix ? prefix + '/' + value : value
}

/** Dubbo Java's default REST mapping and TriplePathResolver do not use the same path. */
export function javaServicePath(
  name: string, path: string, encoding: 'wrapper' | 'http-json' | 'grpc-json'
): string {
  if (!path || path === name) return name
  if (encoding === 'http-json')
    return path.endsWith('/' + name) ? path : path + '/' + name
  // Java 3.3.0 and 3.3.7 only register a POJO's custom wire key with a context.
  // Never probe paths by replaying a potentially non-idempotent request.
  return path.includes('/') ? path : name
}
