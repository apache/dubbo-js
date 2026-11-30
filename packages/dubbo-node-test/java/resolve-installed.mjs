/*
 * Licensed to the Apache Software Foundation (ASF) under one or more
 * contributor license agreements. See the NOTICE file distributed with
 * this work for additional information regarding copyright ownership.
 * The ASF licenses this file to You under the Apache License, Version 2.0
 * (the "License"); you may not use this file except in compliance with
 * the License. You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import assert from 'node:assert/strict'
import { join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const fixtureSources = new URL('.', import.meta.url).href
const consumer = process.env.DUBBO_TEST_PACKAGE_CONSUMER
const parentURL = pathToFileURL(join(consumer, 'package.json')).href
const installedModules = pathToFileURL(
  join(consumer, 'node_modules') + sep
).href

export async function resolve(specifier, context, nextResolve) {
  if (!context.parentURL?.startsWith(fixtureSources)) {
    return nextResolve(specifier, context)
  }
  if (specifier === '../../dubbo-node/dist/esm/java-hessian.js') {
    // The wire fixture exercises private codec functions shipped in the tarball.
    specifier = new URL(
      '@apachedubbo/dubbo-node/dist/esm/java-hessian.js',
      installedModules
    ).href
  } else if (
    !/^(?:@apachedubbo\/|@bufbuild\/|@grpc\/grpc-js$)/.test(specifier)
  ) {
    return nextResolve(specifier, context)
  }
  const result = await nextResolve(specifier, { ...context, parentURL })
  assert.ok(result.url.startsWith(installedModules), result.url)
  return result
}
