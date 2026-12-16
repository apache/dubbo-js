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

import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

// Check snippets without copying them into the checkout. Only partial snippets
// receive the surrounding symbols explicitly mentioned on the page.
const repo = fileURLToPath(new URL('../../', import.meta.url))
const website = process.argv[2]
for (const browser of [false, true]) {
  const dir = resolve(repo, browser ? 'example/dubbo-web-example/src' : 'example/dubbo-node-example')
  const pages = browser ? [] : [resolve(repo, 'packages/dubbo-node/README.md')]
  if (website)
    for (const lang of ['en', 'zh-cn']) {
      const tree = resolve(website, 'content', lang, 'overview/mannual', browser ? 'web-sdk' : 'nodejs-sdk')
      const files = readdirSync(tree).filter((file) => file.endsWith('.md'))
      for (const file of files) pages.push(resolve(tree, file))
    }
  const snippets = new Map()
  for (const page of pages) {
    const text = readFileSync(page, 'utf8')
    assert.doesNotMatch(
      text,
      /\b(?:createPromiseClient|createDubboTransport|javaUnary|referenceJava|releaseReference|createJavaInterfaceClient)\b/,
      page
    )
    for (const [_, body] of text.matchAll(/^\`\`\`(?:ts|typescript)\n([\s\S]*?)^\`\`\`/gm)) {
      let source = body
      if (/^(app\.publish|const client = app\.reference|const scope = )/.test(source)) {
        source =
          `
          import {createDubbo} from "@apachedubbo/dubbo-node"
          import {ExampleService} from "./gen/example_dubbo.js"
          const app=createDubbo({name:"example"})
          const provider=app, consumer=app, WireInterop=ExampleService
          const implementation={say:({sentence}:{sentence:string})=>({sentence})}
        ` + source
      }
      snippets.set(resolve(dir, 'check-' + snippets.size + '-' + basename(page) + '.mts'), source)
    }
  }
  if (!snippets.size) continue
  const options = {
    strict: true,
    noEmit: true,
    skipLibCheck: false,
    target: ts.ScriptTarget.ES2022,
    module: browser ? ts.ModuleKind.ESNext : ts.ModuleKind.NodeNext,
    moduleResolution: browser ? ts.ModuleResolutionKind.Bundler : ts.ModuleResolutionKind.NodeNext,
    types: browser ? [] : ['node'],
    lib: browser ? ['lib.es2022.d.ts', 'lib.dom.d.ts'] : ['lib.es2022.d.ts']
  }
  const host = ts.createCompilerHost(options)
  const read = host.readFile.bind(host)
  host.readFile = (path) => snippets.get(path) ?? read(path)
  const program = ts.createProgram([...snippets.keys()], options, host)
  const diagnostics = ts.getPreEmitDiagnostics(program)
  assert.equal(diagnostics.length, 0, ts.formatDiagnostics(diagnostics, host))
  console.log(browser ? 'Web' : 'Node', 'documentation examples compiled:', snippets.size)
}
