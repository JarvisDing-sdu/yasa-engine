import * as assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { spawnSync } from 'node:child_process'
import type { CompileEntry } from '../../../src/engine/parser/c-family/build-context'
import { prepareSharedPreambles } from '../../../src/engine/parser/c/raw-clang-preamble'

describe('Clang shared header preamble', () => {
  const plugin = process.env.YASA_TEST_CLANG_PLUGIN
  const compiler = process.env.YASA_TEST_CLANG_COMPILER
  const driver = plugin && path.join(path.dirname(path.resolve(plugin)), 'yasa-clang-driver')
  const withDriver = plugin && compiler && driver && fs.existsSync(driver) ? it : it.skip

  withDriver('reuses a guarded first include across matching commands and detects macro-sensitive headers', async function () {
    this.timeout(20_000)
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-pch-test-')))
    try {
      const shared = path.join(dir, 'common.h')
      const define = (line: string) => fs.writeFileSync(shared, '#ifndef SHARED_H\n#define SHARED_H\n' + line + '\n#endif\n')
      define('enum { HEADER_DEPTH = __INCLUDE_LEVEL__, FIRST = __COUNTER__ };')
      const entries: CompileEntry[] = []
      for (let i = 0; i < 10; ++i) {
        const file = path.join(dir, 'unit' + i + '.c')
        fs.writeFileSync(file, (i === 8 ? '#define FEATURE 4\n' : '/* ordinary license */\n') + '#include "common.h"\n' +
          '_Static_assert(HEADER_DEPTH == 1 && FIRST == 0 && __COUNTER__ == 1, "include context");\n')
        entries.push({ entryId: String(i), directory: dir, sourceFile: file, argv: [compiler!, '-c', file] })
      }
      const prepare = () => prepareSharedPreambles({
        entries, compiler: compiler!, plugin: plugin!, temporary: dir,
        // The last source belongs to a different command group.
        semanticArgs: entry => entry === entries[9] ? ['-DOTHER=1'] : [],
        sourceText: entry => fs.readFileSync(entry.sourceFile, 'utf8'),
      })
      const preambles = await prepare()
      assert.deepEqual([...preambles.keys()], entries.slice(1, 8))
      const depFile = path.join(dir, 'unit.d')
      const invocation = spawnSync(compiler!, [...preambles.get(entries[1])!, '-fsyntax-only', '-MD', '-MF', depFile, entries[1].sourceFile],
        { cwd: dir, encoding: 'utf8' })
      assert.equal(invocation.status, 0, invocation.stderr)
      const dependencies = fs.readFileSync(depFile, 'utf8')
      assert.ok(dependencies.includes(shared))
      assert.ok(dependencies.includes(entries[1].sourceFile))
      assert.ok(!dependencies.includes(entries[0].sourceFile))

      // Token pasting produces a builtin whose expansion depends on the main source.
      define('#define JOIN(A, B) A ## B\nstatic const char *owner = JOIN(__BASE_, FILE__);')
      assert.equal((await prepare()).size, 0)
      fs.writeFileSync(shared, 'int guardless;\n')
      assert.equal((await prepare()).size, 0)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
