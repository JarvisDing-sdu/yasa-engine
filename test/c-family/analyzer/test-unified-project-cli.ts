import * as assert from 'assert'
import { execFileSync, spawnSync } from 'child_process'
import { createHash } from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { after, before, describe, it } from 'mocha'

const engine = path.resolve(__dirname, '../../..')
const helper = path.resolve(
  process.env.YASA_NATIVE_TEST_HELPER ||
    process.env.YASA_NATIVE_CLANG_EXTRACTOR ||
    path.join(engine, 'native/clang-extractor/build/yasa-clang-extractor')
)

describe('C project CLI through the shared analyzer interface', function () {
  this.timeout(120_000)
  let root: string
  let input: string
  let driver: string
  const native = fs.existsSync(helper)

  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-unified-project-'))
    input = path.join(root, 'src')
    fs.mkdirSync(input)
    driver = native ? JSON.parse(execFileSync(helper, ['--capabilities'], { encoding: 'utf8' })).driverPath : 'clang'
    const sources = {
      'run.c': 'int answer(void);\nint run(void) { int (*fn)(void) = answer; return fn(); }\n',
      'answer.c': 'int answer(void) { return 42; }\n',
    }
    const commands = Object.entries(sources).map(([name, source]) => {
      const file = path.join(input, name)
      fs.writeFileSync(file, source)
      return { directory: input, file, arguments: [driver, '-c', file] }
    })
    const units = commands.map(c => ({
      domainId: 'app',
      entryId: createHash('sha256').update(JSON.stringify([input, c.file, c.arguments])).digest('hex'),
    }))
    fs.writeFileSync(path.join(root, 'compile_commands.json'), JSON.stringify(commands))
    fs.writeFileSync(path.join(root, 'profile.json'), JSON.stringify({ version: 1, profileId: 'demo', units }))
  })

  after(() => fs.rmSync(root, { recursive: true, force: true }))

  function invoke(report: string, language: string, flags: string[]) {
    const child = spawnSync(process.execPath, [
      '--import', 'tsx', 'src/main.ts', '--language', language, '--sourcePath', input,
      '--compileCommands', path.join(root, 'compile_commands.json'), '--buildProfile', path.join(root, 'profile.json'),
      '--report', report, '--workerCount', '1', ...(native ? ['--nativeExtractorPath', helper] : []),
      ...flags,
    ], { cwd: engine, encoding: 'utf8', timeout: 90_000 })
    assert.ifError(child.error)
    assert.strictEqual(child.signal, null)
    return { status: child.status, log: child.stdout + child.stderr }
  }

  const cases = [
    { label: 'DEFAULT', language: 'c', flags: ['--dumpAllCG', '--checkerIds', 'callgraph', '--cgAlgo', 'DEFAULT'] },
    { label: 'SUMMARY', language: 'c', flags: ['--dumpAllCG', '--cgAlgo', 'SUMMARY'] },
    { label: 'mixed-SUMMARY', language: 'c-cpp', flags: ['--dumpAllCG', '--cgAlgo=SUMMARY'] },
    { label: 'legacy', language: 'c-cpp', flags: ['--callgraphOnly', '--leanGraph', '--functionSummaries'] },
  ]
  for (const { label, language, flags } of cases) {
    it(`resolves the same cross-unit callback with ${label}`, function () {
      if (label !== 'DEFAULT' && !native) this.skip()
      const report = path.join(root, label)
      const result = invoke(report, language, flags)
      assert.strictEqual(result.status, 0, result.log)
      const manifest = JSON.parse(fs.readFileSync(path.join(report, 'analysis-manifest.json'), 'utf8'))
      assert.strictEqual(manifest.status, 'complete')
      assert.strictEqual(manifest.cgAlgo, label === 'DEFAULT' ? 'DEFAULT' : 'SUMMARY')
      assert.strictEqual(manifest.graphFormat, label === 'legacy' ? 'domains' : 'standard')
      const scan = JSON.parse(fs.readFileSync(path.join(report, 'scan_summary.json'), 'utf8'))
      assert.strictEqual(scan.cgAlgorithm, manifest.cgAlgo)
      assert.strictEqual(scan.dumpAllCG, true)
      if (label === 'DEFAULT') assert.ok(!manifest.domains[0].functionSummaries)
      else {
        assert.strictEqual(manifest.leanGraph, true)
        assert.strictEqual(manifest.domains[0].functionSummaries.functions, 2)
      }
      const output = JSON.parse(fs.readFileSync(path.join(report, 'callgraph.json'), 'utf8'))
      if (label === 'legacy') assert.strictEqual(output.domains[0].domainId, 'app')
      const graph = label === 'legacy' ? output.domains[0].graph : output
      const calls = Object.values<any>(graph.edges).map(edge => [
        graph.nodes[edge.sourceNodeId].funcDef.name,
        edge.callSite.loc.sourcefile,
        edge.callSite.loc.start.line,
        graph.nodes[edge.targetNodeId].funcDef.loc.sourcefile,
        graph.nodes[edge.targetNodeId].funcDef.name,
      ])
      assert.deepStrictEqual(calls, [['run', path.join(input, 'run.c'), 2, path.join(input, 'answer.c'), 'answer']])
    })
  }

  it('accepts SDK initialization and keeps the parent Engine configuration isolated', async () => {
    const { initAnalyzer } = require('../../../src/interface/starter')
    const config = require('../../../src/config')
    const previous = [config.language, config.analyzer, config.reportDir, config.cgAlgo, config.dumpAllCG]
    const report = path.join(root, 'sdk')
    const analyzer = await initAnalyzer(input, [
      '--language=c', '--compileCommands', path.join(root, 'compile_commands.json'),
      '--buildProfile', path.join(root, 'profile.json'), '--report', report,
      '--cgAlgo=DEFAULT', '--dumpAllCG', '--checkerIds=callgraph',
    ])
    assert.ok(!fs.existsSync(report))
    const outcome = await analyzer.analyzeProject(input)
    assert.strictEqual(outcome.status, 'complete')
    assert.deepStrictEqual([config.language, config.analyzer, config.reportDir, config.cgAlgo, config.dumpAllCG], previous)
    const graph = JSON.parse(fs.readFileSync(path.join(report, 'callgraph.json'), 'utf8'))
    assert.strictEqual(Object.keys(graph.edges).length, 1)
  })

  it('reuses a legacy graph cache with the standard output contract', function () {
    if (!native) this.skip()
    const cache = path.join(root, 'cache')
    for (const lang of ['c-cpp', 'c']) {
      const report = path.join(root, 'cache-' + lang)
      const result = invoke(report, lang, ['--cacheDir', cache, '--callgraphOnly'])
      assert.strictEqual(result.status, 0, result.log)
      const graph = JSON.parse(fs.readFileSync(path.join(report, 'callgraph.json'), 'utf8'))
      const manifest = JSON.parse(fs.readFileSync(path.join(report, 'analysis-manifest.json'), 'utf8'))
      if (lang === 'c') {
        assert.strictEqual(manifest.cache.graphHit, true)
        assert.strictEqual(Object.keys(graph.edges).length, 1)
      } else {
        assert.strictEqual(manifest.cache.stored, true)
        assert.strictEqual(graph.domains.length, 1)
      }
    }
  })

  it('exports the same build profile through the common AST options', () => {
    const report = path.join(root, 'trees')
    const result = invoke(report, 'c', ['--dumpAllAST', '--workerCount=0'])
    assert.strictEqual(result.status, 0, result.log)
    const manifest = JSON.parse(fs.readFileSync(path.join(report, 'manifest.json'), 'utf8'))
    assert.strictEqual(manifest.astBackend, 'clang')
    assert.strictEqual(manifest.profileId, 'demo')
    assert.strictEqual(manifest.completed, 2)
  })

  it('keeps entry-point graphs separate from full graphs and accepts C++ projects', () => {
    const dir = fs.mkdtempSync(path.join(root, 'cpp-'))
    const file = path.join(dir, 'main.cpp')
    fs.writeFileSync(file, [
      'int answer() { return 42; }',
      'int unused() { return answer(); }',
      'int main() { return answer(); }',
    ].join('\n'))
    const args = [driver, '-c', file]
    const entryId = createHash('sha256').update(JSON.stringify([dir, file, args])).digest('hex')
    const db = path.join(dir, 'db.json')
    const profile = path.join(dir, 'profile.json')
    fs.writeFileSync(db, JSON.stringify([{ directory: dir, file, arguments: args }]))
    fs.writeFileSync(profile, JSON.stringify({ version: 1, profileId: 'cpp', units: [{ domainId: 'app', entryId }] }))
    for (const flag of ['--dumpCG', '--dumpAllCG']) {
      const report = path.join(root, 'cpp' + flag)
      const result = invoke(report, 'cpp', [
        '--sourcePath', dir, '--compileCommands', db, '--buildProfile', profile,
        flag, '--checkerIds', 'callgraph', '--cgAlgo', 'DEFAULT',
      ])
      assert.strictEqual(result.status, 0, result.log)
      const graph = JSON.parse(fs.readFileSync(path.join(report, 'callgraph.json'), 'utf8'))
      const callers = Object.values<any>(graph.edges).map(edge => graph.nodes[edge.sourceNodeId].funcDef.name)
      assert.ok(callers.includes('main'), JSON.stringify(callers))
      assert.strictEqual(callers.includes('unused'), flag === '--dumpAllCG', JSON.stringify(callers))
    }
  })

  it('uses a configured entry without requiring a main function', () => {
    const report = path.join(root, 'custom')
    const rules = path.join(root, 'rules.json')
    fs.writeFileSync(rules, JSON.stringify([{
      checkerIds: ['callgraph'],
      entrypoints: [{ functionName: 'run', filePath: 'run.c' }],
    }]))
    const result = invoke(report, 'c', [
      '--dumpCG', '--entrypointMode', 'ONLY_CUSTOM', '--ruleConfigFile', rules, '--checkerIds', 'callgraph',
    ])
    assert.strictEqual(result.status, 0, result.log)
    const graph = JSON.parse(fs.readFileSync(path.join(report, 'callgraph.json'), 'utf8'))
    assert.strictEqual(Object.keys(graph.edges).length, 1)
    const edge = Object.values<any>(graph.edges)[0]
    assert.strictEqual(graph.nodes[edge.targetNodeId].funcDef.name, 'answer')
  })

  it('allows the output contract to be chosen independently from the algorithm', () => {
    const report = path.join(root, 'domains')
    const result = invoke(report, 'c', ['--dumpAllCG', '--cgAlgo', 'DEFAULT', '--graphFormat', 'domains'])
    assert.strictEqual(result.status, 0, result.log)
    const output = JSON.parse(fs.readFileSync(path.join(report, 'callgraph.json'), 'utf8'))
    assert.strictEqual(output.domains[0].domainId, 'app')
    assert.strictEqual(Object.keys(output.domains[0].graph.edges).length, 1)
  })

  it('rejects conflicting and unsupported algorithms explicitly', () => {
    const conflict = invoke(path.join(root, 'conflict'), 'c', ['--dumpAllCG', '--cgAlgo', 'DEFAULT', '--functionSummaries'])
    assert.notStrictEqual(conflict.status, 0)
    assert.match(conflict.log, /functionSummaries/)
    assert.match(conflict.log, /cgAlgo|DEFAULT/)
    const cha = invoke(path.join(root, 'cha'), 'c', ['--dumpAllCG', '--cgAlgo', 'CHA'])
    assert.notStrictEqual(cha.status, 0)
    assert.match(cha.log, /CHA/)
  })

  it('preserves an existing report when initializing a project', () => {
    const report = path.join(root, 'existing')
    fs.mkdirSync(report)
    const previous = path.join(report, 'callgraph.json')
    fs.writeFileSync(previous, 'previous report')
    const result = invoke(report, 'c', ['--dumpAllCG', '--checkerIds', 'callgraph', '--cgAlgo', 'DEFAULT'])
    assert.notStrictEqual(result.status, 0)
    assert.match(result.log, /empty/i)
    const invalid = invoke(report, 'javascript', ['--dumpAllCG'])
    assert.notStrictEqual(invalid.status, 0)
    assert.match(invalid.log, /--language/)
    assert.deepStrictEqual(fs.readdirSync(report), ['callgraph.json'])
    assert.strictEqual(fs.readFileSync(previous, 'utf8'), 'previous report')
  })
})
