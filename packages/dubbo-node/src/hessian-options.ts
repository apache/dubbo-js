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

/** Per Wrapper reply. HTTP JSON and Protobuf use their own decoders. */
export interface HessianDecodeLimits {
  /** Nested values, including the root. Default 64, maximum 256. */
  maxDepth?: number
  /** Entries in one list, map or class definition. Default 65536. */
  maxCollectionSize?: number
  /** Objects in the reference table. Also bounds each class and type table. */
  maxReferences?: number
  /** Exact Hessian wire names for typed lists, maps, DTOs and exceptions. */
  allowedTypes?: readonly string[]
}
