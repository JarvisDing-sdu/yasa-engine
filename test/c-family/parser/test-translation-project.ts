import * as assert from 'assert'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'mocha'
import type { BoundUnit, TranslationProject } from '../../../src/engine/parser/c-family/translation-project'

const Parser = require('../../../src/engine/parser/parser')
const Analyzer = require('../../../src/engine/analyzer/c-family/c-family-analyzer')

const json = JSON.stringify({
  type: 'CompileUnit',
  body: [{ type: 'Identifier', name: 'f', loc: { sourcefile: 'input.c' }, _meta: { nodehash: 'bound-f' } }],
})
const projected: BoundUnit = { moduleFile: 'part.c', language: 'c', graphTransfer: true, projected: json }

describe('Compiler-bound C/C++ projects through Parser.parseProject', () => {
  it('keeps the standalone C and C++ parsers usable without a build profile', async () => {
    for (const language of ['c', 'cpp']) {
      await Parser.ensureInitialized(language)
      const file = `standalone.${language}`
      const cache = new Map([[file, ['int f(void) { return 1; }']]])
      const ast = Parser.parseSingleFile(file, { language }, cache)
      assert.strictEqual(ast.type, 'CompileUnit')
      assert.ok(ast.body.some((node: any) => node.type === 'FunctionDefinition'))
    }
  })

  it('rejects a missing project instead of scanning unrelated source files', async () => {
    await assert.rejects(Parser.parseProject('.', { language: 'c-cpp' }), /Missing prepared C-family units/)
  })

  it('rejects an unconfigured worker before falling back to a C++ directory scan', async () => {
    const analyzer = Object.assign(Object.create(Analyzer.prototype), {
      options: { language: 'cpp' },
      sourceCodeCache: new Map(),
    })
    const original = Parser.parseProject
    Parser.parseProject = () => assert.fail('worker attempted a standalone directory scan')
    try {
      await assert.rejects(analyzer.preProcess('src'), /Missing prepared C-family units/)
    } finally {
      Parser.parseProject = original
    }
  })

  it('preserves bound identities, source ranges, cache sharing and language per unit', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-translation-'))
    try {
      const header = path.join(dir, 'header.h')
      const astFile = path.join(dir, 'unit.json')
      const projectTextFile = path.join(dir, 'unit.txt')
      const first: BoundUnit = {
        moduleFile: 'a.c',
        language: 'c',
        dependencies: [{ file: header }],
        astFile,
        projectTextFile,
        graphTransfer: false,
      }
      const second: BoundUnit = { ...first, moduleFile: 'b.cpp', language: 'cpp', graphTransfer: true }
      const cache = new Map<string, string[]>()
      const parsed: TranslationProject = await Parser.parseProject(
        dir,
        { language: 'c-cpp', cFamilyUnits: [first, second] },
        cache
      )
      assert.strictEqual(parsed.unitCount, 2)
      assert.strictEqual(parsed.cOnly, false)
      assert.strictEqual(cache.size, 0)
      fs.writeFileSync(header, 'extern int f;')
      fs.writeFileSync(projectTextFile, 'a\nb')
      fs.writeFileSync(astFile, json)
      const seen: string[] = []
      const modules = parsed.modules({
        project(tree, file, raw) {
          seen.push(file)
          assert.strictEqual(raw, json)
          assert.strictEqual(tree.body[0].parent, undefined)
        },
        visit(node) {
          if (node.type === 'Identifier') {
            seen.push(node._meta.nodehash)
            assert.strictEqual(node.parent.type, 'CompileUnit')
          }
        },
      })
      const a = (await modules.next()).value!
      assert.strictEqual(a.language, 'c')
      assert.strictEqual(a.ast.body[0].loc.sourcefile, 'input.c')
      assert.strictEqual(a.ast.body[0].parent, a.ast)
      assert.deepStrictEqual(seen, [])
      fs.unlinkSync(header)
      const b = (await modules.next()).value!
      assert.strictEqual(b.language, 'cpp')
      assert.strictEqual(b.ast.body[0].loc.sourcefile, 'b.cpp')
      assert.deepStrictEqual(seen, ['b.cpp', 'bound-f'])
      assert.deepStrictEqual(cache.get(header), ['extern int f;'])
      assert.deepStrictEqual(cache.get('a.c'), ['a', 'b'])
      assert.deepStrictEqual(cache.get('b.cpp'), ['a', 'b'])
      assert.strictEqual((await modules.next()).done, true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('consumes projections on demand and propagates stream failure without re-reading files', async () => {
    let second = false
    async function* publish() {
      yield projected
      second = true
      throw new Error('Incomplete UAST stream')
    }
    const parsed: TranslationProject = await Parser.parseProject('.', {
      language: 'c-cpp',
      cFamilyUnits: [projected],
      cFamilyReadyUnits: publish(),
    })
    const stream = parsed.modules()
    const item = (await stream.next()).value!
    assert.strictEqual(item.ast.body[0].loc.sourcefile, 'part.c')
    assert.strictEqual(second, false)
    await assert.rejects(stream.next(), /Incomplete UAST stream/)
    assert.strictEqual(second, true)
  })

  it('does not compile a second time if a worker inherits the original build paths', async () => {
    const parsed: TranslationProject = await Parser.parseProject('.', {
      language: 'c',
      compileCommands: 'should-not-read.json',
      buildProfile: 'should-not-read.json',
      cFamilyUnits: [projected],
    })
    assert.strictEqual((await parsed.modules().next()).value!.moduleFile, projected.moduleFile)
  })

  it('closes a producer if module processing stops early', async () => {
    let closed = false
    async function* publish() {
      try {
        yield projected
        assert.fail('pulled another unit after cancellation')
      } finally {
        closed = true
      }
    }
    const parsed: TranslationProject = await Parser.parseProject('.', {
      language: 'c-cpp',
      cFamilyUnits: [{ moduleFile: 'part.c', language: 'c' }],
      cFamilyReadyUnits: publish(),
    })
    assert.strictEqual(parsed.cOnly, true)
    const stream = parsed.modules()
    await stream.next()
    await stream.return(undefined)
    assert.strictEqual(closed, true)
  })

  it('consumes bound worker input without re-entering the project parser', async () => {
    const original = Parser.parseProject
    const analyzer = Object.assign(Object.create(Analyzer.prototype), {
      options: { language: 'cpp', cFamilyUnits: [projected] },
      sourceCodeCache: new Map(),
      topScope: { context: { funcs: {} } },
      callbacks: { localStaticMethods: new Map() },
      methodBodies: new Map(),
      unitLanguage: new Map(),
    })
    const files: string[] = []
    Parser.parseProject = () => assert.fail('worker attempted to parse the project again')
    analyzer.processModule = (tree: any, file: string) => {
      assert.strictEqual(analyzer.languageId, 'c')
      assert.strictEqual(tree.body[0]._meta.nodehash, 'bound-f')
      files.push(file)
    }
    try {
      await analyzer.preProcess('src')
      assert.deepStrictEqual(files, ['part.c'])
      assert.strictEqual(analyzer.options.language, 'cpp')
    } finally {
      Parser.parseProject = original
    }
  })
})
