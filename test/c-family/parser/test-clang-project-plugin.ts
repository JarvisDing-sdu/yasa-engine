import * as assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { prepareRawClangProject } from '../../../src/engine/parser/c/raw-clang-project'
import { openClangProjectDriver } from '../../../src/engine/parser/c/clang-project-stream'

// Clang allocates fresh addresses per process. Canonicalize by first appearance
// so a reference to the wrong declaration still differs from its baseline.
function canonicalIds(ast: unknown): unknown {
  const ids = new Map<string, number>()
  return JSON.parse(JSON.stringify(ast, (_key, value) => {
    if (typeof value !== 'string' || !/^0x[\da-f]+$/i.test(value)) return value
    if (!ids.has(value)) ids.set(value, ids.size)
    return 'clang-id-' + ids.get(value)
  }))
}

describe('Clang project AST plugin', () => {
  const plugin = process.env.YASA_TEST_CLANG_PLUGIN
  const compiler = process.env.YASA_TEST_CLANG_COMPILER || 'clang'
  const withPlugin = plugin ? it : it.skip

  withPlugin('sends compact statement points only to readers that request them', () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-clang-range-test-')))
    try {
      const file = path.join(directory, 'macro.c')
      const allow = path.join(directory, 'files')
      const raw = '#define VALUE(x) ((x) + 1)\nint plus(int x) { return VALUE(x); }\n'
      const expansion = raw.indexOf('VALUE(x);')
      fs.writeFileSync(file, raw)
      fs.writeFileSync(allow, file + '\0')
      const flags = ['-load', plugin!, '-add-plugin', 'yasa-project-ast', '-plugin-arg-yasa-project-ast', allow]
      for (const compact of [false, true]) {
        const env: NodeJS.ProcessEnv = { ...process.env, YASA_CLANG_LAYOUT_STATE: '1', YASA_CLANG_NESTED_LAYOUTS: '1' }
        if (compact) env.YASA_CLANG_COMPACT_RANGES = '1'
        else delete env.YASA_CLANG_COMPACT_RANGES
        const result = execFileSync(compiler, ['-fsyntax-only', ...flags.flatMap(flag => ['-Xclang', flag]), file],
          { env, encoding: 'utf8' })
        const [header, [, fn]] = result.trimEnd().split('\n').map(line => JSON.parse(line))
        assert.equal(header.version, compact ? 4 : 3)
        const body = fn.inner.find((node: any) => node.kind === 'CompoundStmt')
        const macro = body.inner[0].inner[0]
        assert.equal(macro.kind, 'ParenExpr')
        if (compact) {
          assert.equal(macro.range.begin, expansion)
          assert.deepEqual(macro.range.end, [expansion, 'VALUE'.length, 1])
          assert.deepEqual(body.range.end, [raw.indexOf('}'), 1])
        } else {
          assert.deepEqual(macro.range.end, { expansionLoc: { offset: expansion, tokLen: 'VALUE'.length } })
          assert.deepEqual(body.range.end, { offset: raw.indexOf('}'), tokLen: 1 })
        }
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  withPlugin('updates the resident header index after appends, replacements and truncation', async function () {
    const driver = openClangProjectDriver(compiler, plugin!, process.env)
    if (!driver) return this.skip()
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-clang-index-test-')))
    try {
      const file = path.join(directory, 'index.c')
      const allow = path.join(directory, 'files')
      const seen = path.join(directory, 'seen')
      fs.writeFileSync(file, 'int first; int second;\n')
      fs.writeFileSync(allow, file + '\0')
      fs.writeFileSync(seen, '')
      const options = ['-load', plugin!, '-add-plugin', 'yasa-project-ast',
        '-plugin-arg-yasa-project-ast', allow, '-plugin-arg-yasa-project-ast', seen]
      const args = ['-fsyntax-only', ...options.flatMap(value => ['-Xclang', value]), file]
      const keys: string[] = []
      const initial = await driver.compile(args, directory, node => {
        keys.push(JSON.stringify([file, node.kind, node.name, node.loc.offset, node.range.begin.offset, node.range.end.offset]))
      })
      assert.equal(initial.result.skipped, 0)
      assert.equal(keys.length, 2)
      const compile = async () => {
        const names: string[] = []
        const { result } = await driver.compile(args, directory, node => names.push(node.name))
        return [result.skipped, names]
      }
      fs.writeFileSync(seen, keys[0] + '\n')
      assert.deepEqual(await compile(), [1, ['second']])
      fs.appendFileSync(seen, keys[1] + '\n')
      assert.deepEqual(await compile(), [2, []])
      fs.writeFileSync(seen, keys[1] + '\n')
      assert.deepEqual(await compile(), [1, ['first']])
      fs.truncateSync(seen, 0)
      assert.deepEqual(await compile(), [0, ['first', 'second']])
    } finally {
      await driver.close(false)
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  withPlugin('preserves full ASTs across macro configurations and ordered parallel units', async function () {
    this.timeout(20_000)
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-clang-plugin-test-')))
    try {
      const header = path.join(directory, 'shared.h')
      fs.writeFileSync(header, `#define NEGATE(x) -(x)
enum { ZERO, NEGATIVE = NEGATE(CONFIG), IMPLICIT };
enum : unsigned long long { LARGE = 9007199254740993ULL, NEXT_LARGE };
typedef int (*Callback)(int);
/** Dispatches a callback.
 *  The callback receives the current result code.
 */
struct Dispatch { Callback run; int code; };
struct Nested { struct { int n; } inner; enum { CHILD = CONFIG + 9 } tag; };
int target(int);
`)
      const later = path.join(directory, 'late.h')
      fs.writeFileSync(later, `enum Late { LATE = CONFIG * 2, AFTER_LATE };
struct Pair { int first; int second; };
struct Outer { struct { int member; } embedded; enum { NESTED = CONFIG + 20 } tag; };
struct WithForward { struct Forward *ptr; struct Named { int x; int y; } named; struct { int a; int b; } anonymous; };
`)
      const files = ['first.c', 'second.c', 'third.c', 'fourth.c'].map(file => path.join(directory, file))
      for (const [index, file] of files.entries()) {
        fs.writeFileSync(file, `#include "shared.h"
unsigned long long use_${index}(void) {
  struct Dispatch dispatch = { target, IMPLICIT };
  struct Nested nested = { { NEGATIVE }, CHILD };
  return dispatch.run(dispatch.code + nested.inner.n + nested.tag) + NEXT_LARGE;
}
`)
      }
      for (let index = 1; index < files.length; index++) fs.appendFileSync(files[index], `
#include "late.h"
int late_${index}(void) {
  struct Pair pair = { LATE, AFTER_LATE };
  struct Outer outer = { { LATE }, NESTED };
  struct Named named = { 12, 13 };
  struct WithForward nested = { 0, { 1, 2 }, { 3, 4 } };
  return pair.first + pair.second + outer.embedded.member + outer.tag + named.y + nested.anonymous.b;
}
`)
      // Including the final macro token in physical spelling would incorrectly
      // turn this unsupported expansion into a spelled-out builtin call.
      fs.appendFileSync(files[0], '#define __builtin_types_compatible_p(T,U) __builtin_types_compatible_p(T,U)\nint check(void) { return __builtin_types_compatible_p(long,int); }\n')
      // The backedge takes its start and end from two different statements.
      // A member name takes both coordinates from the enclosing expression's end.
      fs.appendFileSync(files[0], `#define MEMBER(ptr) ((ptr)->code)
int countdown(struct Dispatch *ptr) {
again:
  --MEMBER(ptr);
  if (MEMBER(ptr) > 0) goto again;
  return MEMBER(ptr);
}
`)
      const entries = files.map((sourceFile, index) => ({
        entryId: String(index), directory, sourceFile,
        argv: [compiler, '-std=gnu2x', '-DCONFIG=' + (index + 3), '-c', sourceFile],
      }))
      const run = async (library?: string, workers = 1) => {
        const asts = new Map<string, unknown>()
        const stats = await prepareRawClangProject({
          entries, files: [header, later, ...files], compiler, plugin: library, workers,
          writeAst(file, ast) { asts.set(file, canonicalIds(ast)) },
        })
        return { asts, stats }
      }
      const baseline = await run()
      const optimized = await run(plugin)
      const parallel = await run(plugin, 2)
      assert.equal(parallel.stats.uniqueDeclarations, optimized.stats.uniqueDeclarations)
      assert.equal(parallel.stats.repeatedHeaderDeclarations, optimized.stats.repeatedHeaderDeclarations)
      assert.deepEqual(parallel.stats.unsupported, optimized.stats.unsupported)
      assert.deepEqual(parallel.asts, optimized.asts)
      assert.ok(optimized.stats.nativeSkipped >= 2) // Typedef and function prototype.
      assert.ok(optimized.stats.nativeCompactLayouts >= 3) // Two enums and the dispatch table.
      assert.equal(optimized.stats.uniqueDeclarations, baseline.stats.uniqueDeclarations)
      assert.deepEqual(optimized.stats.unsupported, baseline.stats.unsupported)
      assert.deepEqual(optimized.asts, baseline.asts)
      // Equality alone also passes if all readers lose the same names.
      for (const file of files.slice(1)) {
        const nested: Record<string, unknown> = {}
        JSON.stringify(optimized.asts.get(file), (_k, n) => {
          if (n?.type === 'ObjectProperty' && ['embedded', 'named', 'anonymous'].includes(n.key?.name))
            nested[n.key.name] = n.value.properties.map((p: any) => [p.key.name, p.value.value])
          return n
        })
        const late = (files.indexOf(file) + 3) * 2
        assert.deepEqual(nested, { embedded: [['member', late]], named: [['x', 1], ['y', 2]], anonymous: [['a', 3], ['b', 4]] })
      }
      assert.match(JSON.stringify(optimized.asts.get(files[0])), /"clangStructuredBackedge":"again"/)
      const metadata = (file: string) => (optimized.asts.get(file) as any)._meta.clangBackend
      assert.equal(metadata(files[0]).unsupported.TypeTraitExpr, 1)
      assert.equal(metadata(files[0]).status, 'partial')
      assert.equal(metadata(files[1]).status, 'converted')
      assert.ok(metadata(header).unsupported.FullComment > 0)
      // All enum references must resolve using the second TU's local IDs and macros.
      const enumReferences: unknown[] = []
      JSON.stringify(optimized.asts.get(files[1]), (_key, node) => {
        if (node?.type === 'Literal' && node._meta?.clang?.kind === 'DeclRefExpr') enumReferences.push(node.value)
        return node
      })
      assert.deepEqual(enumReferences, [-3, -4, 13, '9007199254740994', 8, 9, 8, 24])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})
