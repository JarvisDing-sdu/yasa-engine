import * as assert from 'assert'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { it } from 'mocha'
import { parsePreparedUnit, prepareGraphUast } from '../../../src/engine/parser/c-family/c-family-ast-builder'
import type { CompilerPreparedUnit } from '../../../src/engine/parser/c-family/compiler-preprocess'
import { declarationsFromTree } from '../../../src/engine/parser/c-family/compiler-declarations'
import { buildSymbolIndex } from '../../../src/engine/parser/c-family/symbol-index'

it('releases expanded source after graph hashing and restores shadowed lines on error', () => {
  const lines = require('../../../src/engine/analyzer/common/source-line')
  const { processParsedAst } = require('../../../src/engine/parser/parser-core')
  const file = '/graph/temporary-worker.c'
  const parse = (code: string) => processParsedAst({
    type: 'CompileUnit', body: [], loc: { start: { line: 1, column: 1 }, end: { line: 2, column: 2 } },
  }, code, { sourcefile: file }, { unit: 'file' }, false, 'graph')._meta.nodehash
  assert.notStrictEqual(parse('a\r\nb'), parse('z\r\nb'))
  assert.strictEqual(lines.getCodeBySourceFile(file), '')
  lines.withTemporaryCode(file, 'outer', () => {
    assert.throws(() => lines.withTemporaryCode(file, 'inner', () => { throw new Error('stop') }), /stop/)
    parse('temporary')
    assert.strictEqual(lines.getCodeBySourceFile(file), 'outer')
  })
  assert.strictEqual(lines.getCodeBySourceFile(file), '')
})

it('hands off a private unbound graph or spills it, with the same bound UAST', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-handoff-'))
  try {
    const raw = 'int x;\n'
    const sourceFile = path.join(directory, 'input.c')
    const tree = { kind: 'TranslationUnitDecl', inner: [{ kind: 'VarDecl', id: 'var1', name: 'x',
      range: { begin: { offset: 0, tokLen: 3 }, end: { offset: 4, tokLen: 1 } },
      loc: { offset: 4, tokLen: 1 }, type: { qualType: 'int' } }] }
    fs.writeFileSync(path.join(directory, 'unit.i'), raw)
    const prepare = async (budget: number, transfer = false, lean = false) => {
      const unit: CompilerPreparedUnit = { directory, text: raw, diagnostics: [], status: 'prepared',
        dependencies: [], artifactHash: '', compilerId: '', metadata: declarationsFromTree(tree),
        sourceMap: [{ generatedStartLine: 1, generatedEndLine: 2, origin: { file: sourceFile, physicalFile: sourceFile, line: 1, system: false } }],
        context: { unitId: 'unit', directory, sourceFile, argv: ['clang', sourceFile], language: 'c',
          profileId: 'profile', entryId: 'entry', domainId: 'domain', standard: null, environment: {} } }
      unit.timings = { dependencySnapshotMs: 0, clangPreprocessMs: 0, astDumpMs: 0, declarationReadMs: 0, totalMs: 0 }
      if (lean) unit.nativeGraphStream = true
      await prepareGraphUast(unit, raw, tree, new Set(), budget, transfer)
      return unit
    }
    const memory = await prepare(Number.MAX_SAFE_INTEGER)
    const spill = path.join(directory, 'unbound-uast.v8')
    assert.ok(memory.unboundUast && !fs.existsSync(spill))
    const other = await prepare(Number.MAX_SAFE_INTEGER)
    assert.ok(other.unboundUast)
    ;(other.unboundUast as any).body[0]._meta.changed = true
    assert.strictEqual((memory.unboundUast as any).body[0]._meta.changed, undefined)
    const disk = await prepare(0)
    assert.ok(!disk.unboundUast && disk.unboundUastFile === spill && fs.existsSync(spill))
    const consume = async (unit: CompilerPreparedUnit, transfer = false) => {
      const parsed = await parsePreparedUnit(unit, buildSymbolIndex([unit]).get('unit')!, 'clang', transfer)
      assert.strictEqual(parsed.status, 'parsed', JSON.stringify(parsed.diagnostics))
      assert.ok(!unit.unboundUast && !unit.unboundUastFile)
      return JSON.parse(fs.readFileSync(path.join(directory, 'uast.json'), 'utf8'))
    }
    const result = await consume(memory)
    assert.deepStrictEqual(await consume(disk), result)
    assert.ok(!fs.existsSync(spill))

    const ordinary = await prepare(0, true)
    const originalSize = fs.statSync(spill).size
    const graph = await consume(ordinary, true)
    const compact = await prepare(0, true, true)
    assert.strictEqual(compact.timings!.spilledUastUnits, 1)
    assert.strictEqual(compact.timings!.spilledUastBytes, fs.statSync(spill).size)
    assert.ok(fs.statSync(spill).size < originalSize)
    assert.deepStrictEqual(await consume(compact, true), graph)
    assert.ok(!fs.existsSync(spill))
    const retained = await prepare(Number.MAX_SAFE_INTEGER, true, true)
    assert.strictEqual(retained.timings!.inMemoryUastUnits, 1)
    assert.strictEqual(retained.timings!.spilledUastUnits, undefined)
    assert.deepStrictEqual(await consume(retained, true), graph)
  } finally { fs.rmSync(directory, { recursive: true, force: true }) }
})
