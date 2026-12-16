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

import type { DescService } from '@bufbuild/protobuf'
import { localName } from '@bufbuild/protoplugin/ecmascript'

/** Keep wire names intact, including methods which normalize to the same JS name. */
export function* methodNames(service: DescService) {
  // Avoid thenable assimilation and object prototype setters. '$' is legal
  // in JS but cannot occur in a Protobuf identifier.
  const used = new Set(['then', '__proto__', 'constructor'])
  for (const method of service.methods) {
    let key = localName(method)
    while (used.has(key)) key += '$'
    used.add(key)
    yield { method, key }
  }
}
