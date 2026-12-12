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

import { realpathSync } from 'node:fs'
import { register } from 'node:module'

// Resolve all fixture SDK imports from the installed consumer, including when
// the supplied directory is a symlink (for example /tmp on macOS).
const consumer = process.env.DUBBO_TEST_PACKAGE_CONSUMER
if (!consumer) throw new Error('Set DUBBO_TEST_PACKAGE_CONSUMER to the installed project directory')
process.env.DUBBO_TEST_PACKAGE_CONSUMER = realpathSync(consumer)
register('./resolve-installed.mjs', import.meta.url)
