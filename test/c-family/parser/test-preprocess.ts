import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as assert from 'assert'
import { execFileSync } from 'child_process'
import { readCompilationDatabase } from '../../../src/engine/parser/c-family/compilation-database'
import { selectBuildContexts } from '../../../src/engine/parser/c-family/build-selection'
import { DependencyDigestCache, preprocessUnit } from '../../../src/engine/parser/c-family/compiler-preprocess'
import { NativeExtractorSession } from '../../../src/engine/parser/c-family/native-extractor'
import { mapOrigin, projectText, RawCoordinates } from '../../../src/engine/parser/c-family/source-map'

describe('real compiler preprocessing and library declarations', function () {
  this.timeout(120_000)
  it('uses the consumed buffers once, replays incomplete snapshots and rejects changed inputs', async function () {
    const helper = process.env.YASA_NATIVE_TEST_HELPER
    if (!helper || process.platform === 'win32') this.skip()
    const { driverPath } = JSON.parse(execFileSync(helper, ['--capabilities'], { encoding: 'utf8' }))
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa snapshot '))
    const native = new NativeExtractorSession('auto', helper, [], true, undefined, true, true)
    try {
      const source = path.join(root, 'main.c'), header = path.join(root, 'value.h')
      const probe = path.join(root, 'probe.h')
      fs.writeFileSync(header, '#define VALUE 7\n')
      fs.writeFileSync(probe, 'only the presence of this file matters\n')
      fs.writeFileSync(source, '#include "value.h"\n#if __has_include("probe.h")\nint get(void) { return VALUE; }\n#endif\n')
      const db = path.join(root, 'compile_commands.json')
      fs.writeFileSync(db, JSON.stringify([{ directory: root, file: source, arguments: [driverPath, '-c', source] }]))
      const entries = await readCompilationDatabase(db)
      const [context] = selectBuildContexts(entries, { version: 1, profileId: 'one',
        units: [{ entryId: entries[0].entryId, domainId: 'app' }] })
      const prepare = (name: string) => preprocessUnit(context, path.join(root, name),
        undefined, undefined, async () => {}, undefined, native)
      const fast = await prepare('first')
      assert.strictEqual(fast.status, 'prepared', JSON.stringify(fast.diagnostics))
      assert.strictEqual(fast.timings?.singlePassUnits, 1)
      assert.strictEqual(fast.timings?.residentDriverJobs, 1)
      assert.ok(fast.dependencies.some(d => d.file === header))
      assert.ok(!fs.existsSync(path.join(fast.directory, 'dependencies-before.d')))
      const preprocess = native.preprocess.bind(native)
      let fault = 'incomplete'
      native.preprocess = async (driver, args, ctx, env, frame) => {
        const diagnostics = await preprocess(driver, args, ctx, env, frame)
        if (frame) {
          if (fault === 'incomplete') frame.splice(0, frame.length, Buffer.from('[]'))
          if (fault === 'conflict') frame.splice(0, frame.length, Buffer.from('{"inputChanged":true}'))
          if (fault === 'edit') {
            const time = fs.statSync(header).mtime
            fs.writeFileSync(header, '#define VALUE 8\n')
            fs.utimesSync(header, time, time)
          }
        }
        return diagnostics
      }
      const retry = await prepare('retry')
      assert.strictEqual(retry.timings?.snapshotReplayUnits, 1)
      assert.strictEqual(retry.timings?.residentDriverJobs, 3)
      assert.strictEqual(retry.artifactHash, fast.artifactHash)
      for (fault of ['conflict', 'edit']) {
        const result = await prepare(fault)
        assert.strictEqual(result.status, 'failed')
        assert.strictEqual(result.frontend?.actual, 'failed')
        assert.match(result.diagnostics[0].message, /Input dependencies changed/)
      }
    } finally {
      await native.close()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('rechecks shared header contents across changed macros and same-size edits', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-shared-header-'))
    try {
      const file = path.join(root, 'main.c'), header = path.join(root, 'shared.h')
      fs.writeFileSync(file, '#include "shared.h"\n')
      const contents = (name: string) => `#if MODE\nint ${name}(void);\n#else\nint slow(void);\n#endif\n`
      fs.writeFileSync(header, contents('fast'))
      const database = path.join(root, 'compile_commands.json')
      fs.writeFileSync(database, JSON.stringify([0, 1].map(mode => ({
        directory: root, file, arguments: ['clang', '-DMODE=' + mode, '-c', file],
      }))))
      const entries = await readCompilationDatabase(database)
      const contexts = selectBuildContexts(entries, { version: 1, profileId: 'test', units: entries.map(e => ({ entryId: e.entryId, domainId: 'app' })) })
      const cache = new DependencyDigestCache()
      const prepare = async (index: number) => {
        const unit = await preprocessUnit(contexts[index], path.join(root, 'out'), undefined, cache)
        assert.strictEqual(unit.status, 'prepared', JSON.stringify(unit.diagnostics))
        return unit
      }
      const slow = await prepare(0), fast = await prepare(1)
      assert.ok(slow.text.includes('int slow(void)') && !slow.text.includes('int fast(void)'))
      assert.ok(fast.text.includes('int fast(void)') && !fast.text.includes('int slow(void)'))
      const modified = fs.statSync(header).mtime
      fs.writeFileSync(header, contents('next'))
      fs.utimesSync(header, modified, modified)
      const next = await prepare(1)
      assert.ok(next.text.includes('int next(void)'))
      const digest = (unit: typeof fast) => unit.dependencies.find(dependency => dependency.file === header)!.sha256
      assert.strictEqual(digest(slow), digest(fast))
      assert.notStrictEqual(digest(fast), digest(next))
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('keeps project header bodies and compiler-resolved libc aliases', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-compiler-'))
    fs.writeFileSync(path.join(root, 'api.h'), '#ifdef __cplusplus\nnamespace N { using ::system; }\n#else\nstatic inline int helper(void) { return 2; }\n#endif\n')
    fs.writeFileSync(path.join(root, 'main.cpp'), '#include <cstdlib>\n#include <api.h>\nint main() { return N::system(std::getenv("X")); }\n')
    fs.writeFileSync(path.join(root, 'main.c'), '#include <stdlib.h>\n#include <api.h>\nint main(void) { return helper(); }\n')
    const db = path.join(root, 'compile_commands.json')
    fs.writeFileSync(db, JSON.stringify(['main.cpp', 'main.c'].map(file => ({
      directory: root, file, arguments: ['clang', '-I', root, '-c', file],
    }))))
    const entries = await readCompilationDatabase(db)
    const contexts = selectBuildContexts(entries, { version: 1, profileId: 'test', units: entries.map(e => ({ entryId: e.entryId, domainId: e.sourceFile })) })
    const cpp = await preprocessUnit(contexts[0], path.join(root, 'out'))
    assert.strictEqual(cpp.status, 'prepared', JSON.stringify(cpp.diagnostics))
    const text = projectText(cpp.text, cpp.sourceMap, contexts[0].sourceFile)
    assert.ok(text.includes('namespace N'))
    const api = cpp.metadata!.declarations.filter(d => ['system', 'getenv'].includes(d.name))
    assert.ok(api.some(d => d.name === 'system' && d.mangledName))
    assert.ok(api.some(d => d.name === 'getenv' && d.mangledName))
    assert.strictEqual(cpp.metadata!.references.filter(r => ['getenv', 'system'].includes(r.name)).length, 2)
    const positions = new RawCoordinates(fs.readFileSync(path.join(cpp.directory, 'unit.ii'), 'utf8'))
    const system = api.find(d => d.name === 'system')!
    assert.ok(mapOrigin(cpp.sourceMap, positions.location(system.offset).line)!.system)
    assert.ok(cpp.dependencies.some(d => path.basename(d.file) === 'api.h' && !d.system))
    const c = await preprocessUnit(contexts[1], path.join(root, 'out'))
    assert.strictEqual(c.status, 'prepared', JSON.stringify(c.diagnostics))
    assert.ok(projectText(c.text, c.sourceMap, contexts[1].sourceFile).includes('helper'))
  })

  it('fails a missing generated header instead of returning a zero-finding success', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-missing-header-'))
    fs.writeFileSync(path.join(root, 'main.c'), '#include "generated.h"\nint main(void) { return 0; }\n')
    const db = path.join(root, 'compile_commands.json')
    fs.writeFileSync(db, JSON.stringify([{ directory: root, file: 'main.c', arguments: ['clang', '-c', 'main.c'] }]))
    const entries = await readCompilationDatabase(db)
    const [context] = selectBuildContexts(entries, { version: 1, profileId: 'missing', units: [{ entryId: entries[0].entryId, domainId: 'app' }] })
    const unit = await preprocessUnit(context, path.join(root, 'out'))
    assert.strictEqual(unit.status, 'failed')
    assert.ok(unit.diagnostics.length)
  })
})
