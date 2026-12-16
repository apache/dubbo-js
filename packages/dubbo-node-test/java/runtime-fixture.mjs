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

// White-box fault injection for the normalized runtime. These tests drive
// internal policy snapshots directly, including states the public API rejects.
import { ApplicationRuntime } from '../../dubbo-node/dist/esm/microservice/application.js'
import { Code, DubboError } from '@apachedubbo/dubbo'

const normalized = (_, value) => value

export class RuntimeFixture extends ApplicationRuntime {
  #references = new WeakMap()
  #exports = []

  exportRoute(service, implementation, config) {
    this.#exports.push(super.publish(service, implementation, config))
    return this
  }

  route(service, options = {}) {
    const matches = this.#exports.filter((ref) => {
      const id = ref.identity()
      return (
        id.name === (options.interfaceName ?? service.typeName ?? service.name) &&
        id.group === (options.group ?? service.group) &&
        id.version === (options.version ?? service.version) &&
        (!options.protocol || options.protocol === ref.protocol)
      )
    })
    if (matches.length > 1) throw new DubboError('specify the protocol', Code.InvalidArgument)
    const route = matches[0]?.current()
    if (!route) throw new DubboError('unknown service', Code.NotFound)
    return route
  }

  #track(ref) {
    this.#references.set(ref.client, ref)
    return ref.client
  }

  idl(service, config = {}) {
    return this.#track(this.bindIdl(service, config, normalized))
  }
  java(service, config) {
    return this.#track(this.bindJava(service, config, normalized))
  }
  release(client) {
    const ref = this.#references.get(client)
    if (!ref) return false
    this.#references.delete(client)
    ref.release()
    return true
  }
}
