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
import { isWrapperType } from '@apachedubbo/dubbo/protocol'

export function javaEncoding(options: { encoding?: string; contentType?: string }) {
  const type = options.contentType
  const inferred =
    type === 'application/json'
      ? 'http-json'
      : type === 'application/grpc+json'
      ? 'grpc-json'
      : isWrapperType(type ?? null) || type === 'application/grpc' || type === 'application/grpc+proto'
      ? 'wrapper'
      : undefined
  if (type !== undefined && (!inferred || (options.encoding && options.encoding !== inferred)))
    throw new DubboError('Java encoding conflicts with contentType', Code.InvalidArgument)
  if (inferred) return inferred
  if (options.encoding === 'wrapper' || options.encoding === 'http-json') return options.encoding
  throw new DubboError('unsupported Java interface encoding', Code.InvalidArgument)
}
