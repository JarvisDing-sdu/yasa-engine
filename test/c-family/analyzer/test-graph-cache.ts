import * as assert from 'assert'
import { spawnSync } from 'child_process'
import { createHash } from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { after, before, describe, it } from 'mocha'

const engine = path.resolve(__dirname, '../../..')
const declarations = 'int alpha(void); int bravo(void);\n'
const providers = 'int alpha(void) { return 1; }\nint bravo(void) { return 2; }\n'
const entry = (callee: string) => declarations + `int entry(void) { return ${callee}(); }\n`
const header = (callee: string) => declarations + `#define PICK ${callee}\n`

describe('Clang call graph cache', function () {
  this.timeout(300_000)
  let root: string
  let input: string
  let cache: string

  function write(file: string, source: string) {
    fs.writeFileSync(path.join(input, file), source)
  }

  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-graph-cache-'))
    input = path.join(root, 'input')
    cache = path.join(root, 'cache')
    fs.mkdirSync(input)
    write('pick.h', header('alpha'))
    const sources = {
      'left.c': '#include "pick.h"\nint left(void) { return PICK(); }\n' +
        'int future(void);\nint delayed(void) { return future(); }\n',
      'right.c': '#include "pick.h"\nint right(void) { return PICK(); }\n',
      'entry.c': entry('alpha'),
      'providers.c': providers,
    }
    const commands = Object.entries(sources).map(([name, source]) => {
      write(name, source)
      const file = path.join(input, name)
      return { directory: input, file, arguments: ['clang', '-c', file] }
    })
    const units = commands.map(command => ({
      domainId: 'app',
      entryId: createHash('sha256').update(JSON.stringify([input, command.file, command.arguments])).digest('hex'),
    }))
    fs.writeFileSync(path.join(root, 'compile_commands.json'), JSON.stringify(commands))
    fs.writeFileSync(path.join(root, 'profile.json'), JSON.stringify({ version: 1, profileId: 'cache', units }))
  })

  after(() => fs.rmSync(root, { recursive: true, force: true }))

  function scan(label: string, cached: boolean) {
    const report = path.join(root, `${label}-${cached ? 'cached' : 'serial'}`)
    const child = spawnSync(process.execPath, [
      '--import', 'tsx', 'src/main.ts', '--language', 'c-cpp', '--sourcePath', input,
      '--compileCommands', path.join(root, 'compile_commands.json'), '--buildProfile', path.join(root, 'profile.json'),
      '--astBackend', 'clang', '--nativeExtractor', 'auto', '--callgraphOnly', '--dumpAllCG', '--report', report,
      '--workerCount', cached ? '4' : '1', ...(cached ? ['--cacheDir', cache] : []),
    ], { cwd: engine, encoding: 'utf8', timeout: 120_000 })
    assert.ifError(child.error)
    assert.strictEqual(child.status, 0, `${label}: ${child.stderr}${child.stdout}`)
    const manifest = JSON.parse(fs.readFileSync(path.join(report, 'analysis-manifest.json'), 'utf8'))
    assert.strictEqual(manifest.status, 'complete')
    assert.strictEqual(manifest.units.length, 4)
    assert.ok(manifest.units.every((unit: any) => unit.status === 'analyzed'))
    // Normalize only this run's path, including edge keys. A stale path to
    // an earlier report must survive normalization and fail the comparison.
    const raw = fs.readFileSync(path.join(report, 'callgraph.json'), 'utf8')
    const prefix = JSON.stringify(report).slice(1, -1)
    const result = JSON.parse(raw.split(prefix).join('<REPORT>'), (key, value) =>
      key === 'callSiteNodehash' ? undefined : value
    )
    assert.deepStrictEqual(result.domains.map((domain: any) => domain.domainId), ['app'])
    return { result, metrics: manifest.cache }
  }

  function checkEdit(label: string, expectedHits?: number) {
    const { result, metrics } = scan(label, true)
    assert.strictEqual(metrics.graphHit, false, label)
    if (expectedHits !== undefined) {
      assert.strictEqual(metrics.unitHits, expectedHits, label)
      assert.strictEqual(metrics.unitMisses, 4 - expectedHits, label)
    }
    assert.deepStrictEqual(result, scan(label, false).result, label)
    return result
  }

  function targets(result: any, caller: string): string[] {
    const graph = result.domains[0].graph
    return Object.values<any>(graph.edges)
      .filter(edge => graph.nodes[edge.sourceNodeId]?.funcDef?.name === caller)
      .map(edge => graph.nodes[edge.targetNodeId]?.funcDef)
      .filter(def => def?.name && def.loc?.sourcefile === path.join(input, 'providers.c'))
      .map(def => def.name)
  }

  it('reuses a complete graph, invalidates TU dependencies and rebinds newly defined functions', () => {
    const cold = checkEdit('cold', 0)
    assert.deepStrictEqual(targets(cold, 'entry'), ['alpha'])
    assert.deepStrictEqual(targets(cold, 'left'), ['alpha'])
    assert.deepStrictEqual(targets(cold, 'right'), ['alpha'])
    const hot = scan('hot', true)
    assert.strictEqual(hot.metrics.graphHit, true)
    assert.deepStrictEqual(hot.result, cold)

    // Equal-length edits preserve declaration offsets and exercise content validation.
    write('entry.c', entry('bravo'))
    const body = checkEdit('body', 3)
    assert.deepStrictEqual(targets(body, 'entry'), ['bravo'])
    assert.deepStrictEqual(targets(body, 'left'), ['alpha'])

    write('pick.h', header('bravo'))
    const shared = checkEdit('header', 2)
    assert.deepStrictEqual(targets(shared, 'left'), ['bravo'])
    assert.deepStrictEqual(targets(shared, 'right'), ['bravo'])
    assert.deepStrictEqual(targets(shared, 'delayed'), [])

    // left.c is unchanged. Its reference to future now has a project definition.
    write('providers.c', providers + 'int future(void) { return 3; }\n')
    const rebound = checkEdit('definition')
    assert.deepStrictEqual(targets(rebound, 'delayed'), ['future'])
  })

  it('rebuilds and replaces a damaged graph even when the blob is valid JSON', () => {
    const intact = scan('intact', true).result
    const version = path.join(cache, 'yasa-graph-v1')
    const store = path.join(version, fs.readdirSync(version)[0])
    const current = fs.readFileSync(path.join(store, 'current'), 'utf8')
    const snapshot = JSON.parse(fs.readFileSync(path.join(store, current), 'utf8'))
    fs.writeFileSync(path.join(store, snapshot.graph), '{"domains":[]}')
    assert.deepStrictEqual(checkEdit('rebuild'), intact)
    const repaired = scan('repaired', true)
    assert.strictEqual(repaired.metrics.graphHit, true)
    assert.deepStrictEqual(repaired.result, intact)
  })

  it('rechecks __has_include when a new header was absent from the original dependencies', () => {
    write('entry.c', declarations + '#if __has_include("yasa_optional.h")\n' +
      'int entry(void) { return bravo(); }\n#else\nint entry(void) { return alpha(); }\n#endif\n')
    assert.deepStrictEqual(targets(scan('absent', true).result, 'entry'), ['alpha'])
    // Only the file's existence matters. No previously included file changes.
    write('yasa_optional.h', '/* feature marker */\n')
    assert.deepStrictEqual(targets(checkEdit('present', 3), 'entry'), ['bravo'])
  })
})
