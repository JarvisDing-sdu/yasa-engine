import * as assert from 'assert'
import { execFileSync, spawnSync } from 'child_process'
import { createHash } from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { describe, it } from 'mocha'
import { graphSelectionMap } from '../../../src/engine/parser/c-family/compiler-preprocess'

const engine = path.resolve(__dirname, '../../..')
const helper = path.resolve(process.env.YASA_NATIVE_TEST_HELPER || process.env.YASA_NATIVE_CLANG_EXTRACTOR ||
  path.join(engine, 'native/clang-extractor/build/yasa-clang-extractor'))
const choice = (name: string) => `extern "C" { int alpha(void); int bravo(void); }
int choose() { return ${name}(); }\n`

describe('Lean native Clang call graphs', function () {
  this.timeout(240_000)

  it('keeps distinct instruction sites and preserves paths in detailed timing mode', () => {
    const Analyzer = require('../../../src/engine/analyzer/common/analyzer')
    const site = (sourcefile: string, line = 1) => ({
      loc: { sourcefile, start: { line, column: 1 }, end: { line, column: 4 } },
    })
    const key = (detailed: boolean) => {
      const worker = { options: { maindir: '/project/', cFamilyLeanGraph: true }, enablePerformanceLogging: detailed }
      return (file: string, line = 1) => Analyzer.prototype.getLocationKey.call(worker, site(file, line), 'CallExpression')
    }
    const summary = key(false)
    const first = summary('/project/lib/a.c')
    assert.notStrictEqual(summary('/project/src/a.c'), first)
    assert.strictEqual(summary('lib/a.c'), first)
    assert.notStrictEqual(summary('/project/lib/a.c', 2), first)
    assert.strictEqual(key(true)('/project/lib/a.c'), 'CallExpression:lib/a.c:1:1:1:4')
  })

  it('keeps large coordinates and different instruction types distinct in the compact summary', () => {
    const Analyzer = require('../../../src/engine/analyzer/common/analyzer')
    const worker = { options: { maindir: '/src/', cFamilyLeanGraph: true }, enablePerformanceLogging: false }
    const key = (line: number, endColumn = 2, type = 'Identifier') =>
      Analyzer.prototype.getLocationKey.call(worker, {
        loc: { sourcefile: '/src/main.c', start: { line, column: 1 }, end: { line, column: endColumn } },
      }, type)
    assert.strictEqual(key(65535).length, 6)
    assert.strictEqual(new Set([key(1), key(1, 3), key(1, 2, 'Literal'), key(65537), key(1, 65538),
      key(65535), key(-1), key(0), key(65536), key(1.5)]).size, 10)
    assert.strictEqual(key(65537), key(65537))
    assert.notStrictEqual(key(0), Analyzer.prototype.getLocationKey.call(worker, {}, 'Identifier'))
  })

  it('merges only adjacent equivalent selection ranges without modifying source locations', () => {
    const main = '/src/main.c'
    const segment = (line: number, file: string, system = false, physicalFile = file) => ({
      generatedStartLine: line, generatedEndLine: line, origin: { file, line: 99, physicalFile, system },
    })
    const segments = [
      segment(1, '<built-in>'), segment(2, '/src/a.h'), segment(3, '/src/b.h'),
      segment(5, '/src/b.h'), segment(6, '<generated>', true, main),
      segment(7, '/usr/include/c.h', true), segment(8, '<command line>'),
    ]
    const original = JSON.stringify(segments)
    const ranges = graphSelectionMap(segments, main)
    assert.deepStrictEqual(ranges.map(r => [r.generatedStartLine, r.generatedEndLine, r.origin.file, r.origin.system]), [
      [1, 1, '', false], [2, 3, 'project', false], [5, 6, 'project', false],
      [7, 7, '', true], [8, 8, '', false],
    ])
    assert.strictEqual(JSON.stringify(segments), original)
  })

  it('skips only passive nested records when interpreting a lean C graph', () => {
    const Analyzer = require('../../../src/engine/analyzer/c-family/c-family-analyzer')
    const record = (...body: any[]) => ({ type: 'ClassDefinition', _meta: { clang: { kind: 'RecordDecl' } }, body })
    const layout = record(record({ type: 'VariableDeclaration', init: null }), { type: 'Noop' })
    const live = [
      record(record({ type: 'VariableDeclaration', init: { type: 'CallExpression' } })),
      record({ type: 'ClassDefinition', _meta: { clang: { kind: 'EnumDecl' } }, body: [] }),
      record({ type: 'Noop', _meta: { goto: 'out' } }),
      record({ type: 'FunctionDefinition' }),
    ]
    const unit = { type: 'CompileUnit', body: [layout, ...live] }
    function interpreted(languageId: string, lean: boolean, graphTransfer = true) {
      const seen: any[] = []
      Analyzer.prototype.processCompileUnit.call({
        languageId, graphTransfer, options: { cFamilyLeanGraph: lean },
        processInstruction(_scope: any, node: any, _state: any, mode?: string) {
          if (!mode) seen.push(node)
        },
      }, {}, unit, {})
      return seen
    }
    assert.deepStrictEqual(interpreted('c', true), live)
    assert.deepStrictEqual(interpreted('c', false), [layout, ...live])
    assert.deepStrictEqual(interpreted('cpp', true), [layout, ...live])
    assert.deepStrictEqual(interpreted('c', true, false), [layout, ...live])
  })

  it('preserves mixed-language edges and cache results without writing native payloads', function () {
    if (!fs.existsSync(helper)) this.skip()
    const { driverPath, streamGraph } = JSON.parse(execFileSync(helper, ['--capabilities'], { encoding: 'utf8' }))
    assert.strictEqual(streamGraph, true, 'Rebuild the native helper with graph streaming support')
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-lean-graph-'))
    const input = path.join(root, 'input')
    const database = path.join(root, 'compile_commands.json')
    const profile = path.join(root, 'profile.json')
    const cache = ['--cacheDir', path.join(root, 'cache')]

    function scan(label: string, ...flags: string[]) {
      const report = path.join(root, label)
      const child = spawnSync(process.execPath, [
        '--import', 'tsx', 'src/main.ts', '--language', 'c-cpp', '--sourcePath', input,
        '--compileCommands', database, '--buildProfile', profile, '--workerCount', '4', '--backendWorkers', '2',
        '--astBackend', 'clang', '--nativeExtractor', 'required', '--nativeExtractorPath', helper,
        '--callgraphOnly', '--dumpAllCG', '--report', report, ...flags,
      ], { cwd: engine, encoding: 'utf8', timeout: 90_000 })
      assert.ifError(child.error)
      assert.strictEqual(child.status, 0, label + '\n' + child.stderr + child.stdout)
      const manifest = JSON.parse(fs.readFileSync(path.join(report, 'analysis-manifest.json'), 'utf8'))
      assert.strictEqual(manifest.units.length, 4)
      if (!manifest.cache?.graphHit) {
        const domains = path.join(report, 'domains')
        const domain = path.join(domains, fs.readdirSync(domains)[0])
        const request = JSON.parse(fs.readFileSync(path.join(domain, 'request.json'), 'utf8'))
        const summary = JSON.parse(fs.readFileSync(path.join(domain, 'report/scan_summary.json'), 'utf8'))
        assert.strictEqual(request.units.length, manifest.units.length)
        for (const unit of request.units) {
          const ast = JSON.parse(fs.readFileSync(unit.astFile, 'utf8'))
          assert.strictEqual(ast.type, 'CompileUnit')
          assert.ok(ast._meta?.clangBackend)
        }
        assert.ok(summary.execCount > 0 && summary.execInstCount > 0, 'expected Engine interpretation')
      }
      for (const unit of manifest.units) {
        assert.strictEqual(unit.frontend.actual, 'native')
        // Cache hits can skip materializing the unit altogether.
        if (!flags.includes('--leanGraph') || manifest.cache?.unitHits) continue
        const dir = path.join(report, 'units', unit.unitId)
        const native = JSON.parse(fs.readFileSync(path.join(dir, 'native/manifest.json'), 'utf8'))
        assert.strictEqual(native.streamGraph, true)
        for (const file of ['source-map.json', 'prepared.json', 'declarations.json', 'native/tree.json', 'native/metadata.json', 'native/constants.json'])
          assert.ok(!fs.existsSync(path.join(dir, file)), file)
        for (const file of ['selection-map.json', 'uast.json', 'project.txt']) assert.ok(fs.statSync(path.join(dir, file)).size > 0, file)
      }
      const raw = fs.readFileSync(path.join(report, 'callgraph.json'), 'utf8')
      const normalized = raw.split(JSON.stringify(report).slice(1, -1)).join('<REPORT>')
      const graph = JSON.parse(normalized, (key, value) => key === 'callSiteNodehash' ? undefined : value)
      const { nodes, edges } = graph.domains[0].graph
      const calls = Object.values<any>(edges).map(e =>
        [nodes[e.sourceNodeId]?.funcDef?.name, nodes[e.targetNodeId]?.funcDef?.name].join('->'))
      assert.ok(calls.includes('invoke->done'), label)
      assert.ok(calls.includes('nested_dispatch->nested_target'), label)
      assert.ok(calls.includes(['edited', 'fresh'].includes(label) ? 'choose->bravo' : 'choose->alpha'), label)
      return { graph, metrics: manifest.cache }
    }

    try {
      fs.mkdirSync(input)
      const commands = Object.entries({
        'values.c': 'int alpha(void) { return 1; } int bravo(void) { return 2; }',
        'choice.cpp': choice('alpha'),
        'dispatch.c': 'enum Choice { START = 6, GO }; struct Foo { unsigned count:4; };\n' +
          'struct Pair { int first; int second; }; union Alias { int left; int right; };\n' +
          'struct Hooks { union Slot { int (*call)(int); unsigned index; } slot; };\n' +
          'int nested_target(int value) { return value + 1; }\n' +
          'int nested_dispatch(void) { struct Hooks h; h.slot.call = nested_target; return h.slot.call(4); }\n' +
          'void invoke(void (*cb)(int)) { struct Foo x = {GO}; struct Pair p = {0, x.count}; ' +
          'union Alias v = {.right = p.second}; cb(v.left); }',
        'use.cpp': 'extern "C" void invoke(void (*)(int)); static void done(int) {} void run() { invoke(done); }',
      }).map(([name, source]) => {
        const file = path.join(input, name)
        fs.writeFileSync(file, source)
        return { directory: input, file, arguments: [driverPath, '-c', file] }
      })
      const units = commands.map(c => ({
        domainId: 'mixed', entryId: createHash('sha256').update(JSON.stringify([input, c.file, c.arguments])).digest('hex'),
      }))
      fs.writeFileSync(database, JSON.stringify(commands))
      fs.writeFileSync(profile, JSON.stringify({ version: 1, profileId: 'lean', units }))

      const ordinary = scan('ordinary').graph
      assert.deepStrictEqual(scan('lean', '--leanGraph').graph, ordinary)
      const cold = scan('cold', '--leanGraph', ...cache)
      assert.strictEqual(cold.metrics.graphHit, false)
      assert.deepStrictEqual(cold.graph, ordinary)
      const hot = scan('hot', '--leanGraph', ...cache)
      assert.strictEqual(hot.metrics.graphHit, true)
      assert.deepStrictEqual(hot.graph, ordinary)
      fs.writeFileSync(path.join(input, 'choice.cpp'), choice('bravo'))
      const edited = scan('edited', '--leanGraph', ...cache)
      assert.strictEqual(edited.metrics.graphHit, false)
      assert.strictEqual(edited.metrics.unitHits, 3)
      assert.notDeepStrictEqual(edited.graph, ordinary)
      assert.deepStrictEqual(edited.graph, scan('fresh').graph)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
