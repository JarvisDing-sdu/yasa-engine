import * as assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'mocha'
import { readCompilationDatabase } from '../../../src/engine/parser/c-family/compilation-database'
import { analyzerLanguage, defaultAnalyzer, scanTarget } from '../../../src/interface/analyzer-registry'

describe('Project selection through the Engine analyzer registry', () => {
  it('keeps standalone C and C++ alongside the other language defaults', () => {
    for (const [language, name] of [
      ['javascript', 'JavaScriptAnalyzer'],
      ['java', 'JavaAnalyzer'],
      ['python', 'PythonAnalyzer'],
      ['golang', 'GoAnalyzer'],
      ['php', 'PhpAnalyzer'],
      ['c', 'CAnalyzer'],
      ['cpp', 'CppAnalyzer'],
    ]) {
      assert.equal(defaultAnalyzer(language), name)
      assert.equal(analyzerLanguage(name), language)
      assert.equal(scanTarget(['--language', language]).project, undefined)
    }
    assert.equal(analyzerLanguage('EggAnalyzer'), 'javascript')
    assert.equal(analyzerLanguage('SpringAnalyzer'), 'java')
    assert.equal(defaultAnalyzer('not-a-language'), undefined)
  })

  it('selects CFamilyAnalyzer for builds without re-entering project mode in a worker', () => {
    for (const language of ['c', 'cpp', 'c-cpp']) {
      const target = scanTarget([
        '--language=' + language,
        '--compileCommands=db.json',
        '--buildProfile',
        'profile.json',
      ])
      assert.equal(target.project?.name, 'CFamilyAnalyzer')
      assert.equal(target.compilerDump, false)
    }
    const worker = scanTarget(['--language', 'cpp', '--analyzer', 'CFamilyAnalyzer', '--cgAlgo', 'SUMMARY'])
    assert.equal(worker.project, undefined)
    const ordinary = scanTarget(['--language=c-cpp', '--language', 'c', '--', '--buildProfile=ignored.json'])
    assert.equal(ordinary.selectedLanguage, 'c')
    assert.equal(ordinary.project, undefined)
    assert.equal(scanTarget(['--language=c', '--cCompileCommands=db.json', '--dumpAST']).compilerDump, true)
  })
})

describe('Registered project dispatch', function () {
  this.timeout(60_000)
  let root: string
  let source: string
  let report: string

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-project-registry-')))
    source = path.join(root, 'src')
    report = path.join(root, 'report')
    fs.mkdirSync(source)
  })

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

  async function buildArguments() {
    const file = path.join(source, 'main.c')
    fs.writeFileSync(file, 'int leaf(void) { return 1; }\nint main(void) { return leaf(); }\n')
    const database = path.join(root, 'compile_commands.json')
    const profile = path.join(root, 'profile.json')
    fs.writeFileSync(database, JSON.stringify([{ directory: source, file, arguments: ['clang', '-c', file] }]))
    const [{ entryId }] = await readCompilationDatabase(database)
    fs.writeFileSync(profile, JSON.stringify({ version: 1, profileId: 'sdk', units: [{ entryId, domainId: 'app' }] }))
    return [
      '--language=c',
      '--analyzer=CFamilyAnalyzer',
      '--compileCommands',
      database,
      '--buildProfile',
      profile,
      '--nativeExtractor=off',
      '--report',
      report,
      '--dumpAllCG',
    ]
  }

  it('initializes the real CFamilyAnalyzer lazily and leaves the host configuration unchanged', async () => {
    const { initAnalyzer } = require('../../../src/interface/starter')
    const CFamilyAnalyzer = require('../../../src/engine/analyzer/c-family/c-family-analyzer')
    const { getGlobalAnalyzer } = require('../../../src/engine/analyzer/common/source-line')
    const { getGlobalASTManager, getGlobalSymbolTable } = require('../../../src/util/global-registry')
    const config = require('../../../src/config')
    const hostConfig = () => [
      config.language,
      config.analyzer,
      config.maindir,
      config.reportDir,
      config.single,
      config.cgAlgo,
    ]
    const previous = hostConfig()
    const hostAnalyzer = getGlobalAnalyzer()
    const symbols = getGlobalSymbolTable()
    const astManager = getGlobalASTManager()
    const assertHostUnchanged = () => {
      assert.deepEqual(hostConfig(), previous)
      assert.equal(getGlobalAnalyzer(), hostAnalyzer)
      assert.equal(getGlobalSymbolTable(), symbols)
      assert.equal(getGlobalASTManager(), astManager)
    }
    const args = await buildArguments()
    assert.equal(scanTarget(args).project?.name, 'CFamilyAnalyzer')
    const analyzer = await initAnalyzer(source, args)
    assert.equal(analyzer.constructor, CFamilyAnalyzer)
    assertHostUnchanged()
    assert.ok(!fs.existsSync(report))
    const outcome = await analyzer.analyzeProject(source)
    assert.equal(outcome.status, 'complete')
    assertHostUnchanged()
    const manifest = JSON.parse(fs.readFileSync(outcome.manifestPath, 'utf8'))
    assert.equal(manifest.cgAlgo, 'DEFAULT')
    assert.deepEqual(
      manifest.domains.map((domain: any) => domain.domainId),
      ['app']
    )
    const graph = JSON.parse(fs.readFileSync(path.join(report, 'callgraph.json'), 'utf8'))
    assert.deepEqual(
      Object.values<any>(graph.edges).map((edge) => [
        graph.nodes[edge.sourceNodeId].funcDef.name,
        graph.nodes[edge.targetNodeId].funcDef.name,
      ]),
      [['main', 'leaf']]
    )
  })

  it('accepts the old CLI name and runs once despite single-file state in the host process', async () => {
    const { execute } = require('../../../src/interface/starter')
    const config = require('../../../src/config')
    const args = (await buildArguments()).filter((arg) => !arg.startsWith('--analyzer='))
    args.push('--analyzer', 'CFamilyProjectAnalyzer')
    assert.equal(scanTarget(args).project?.name, 'CFamilyAnalyzer')
    const saved = { single: config.single, maindir: config.maindir, reportDir: config.reportDir }
    const exitCode = process.exitCode
    const printed: string[] = []
    try {
      config.single = true
      config.maindir = path.join(root, 'unrelated.js')
      config.reportDir = path.join(root, 'other-report')
      const result = await execute(source, args, (text: string) => printed.push(text), true)
      assert.equal(result.status, 'complete')
      assert.deepEqual(
        printed.map((text) => JSON.parse(text)),
        [result]
      )
      assert.equal(process.exitCode, 0)
      assert.equal(config.single, true)
      assert.equal(config.maindir, path.join(root, 'unrelated.js'))
      assert.ok(!fs.existsSync(config.reportDir))
      assert.ok(fs.existsSync(path.join(report, 'callgraph.json')))
    } finally {
      Object.assign(config, saved)
      process.exitCode = exitCode
    }
  })

  it('protects the report when the old CLI name is used without build inputs', async () => {
    const { initAnalyzer } = require('../../../src/interface/starter')
    fs.mkdirSync(report)
    const existing = path.join(report, 'findings.json')
    fs.writeFileSync(existing, 'previous scan')
    await assert.rejects(
      initAnalyzer(source, ['--language=c', '--analyzer=CFamilyProjectAnalyzer', '--report', report]),
      /--compileCommands/
    )
    assert.equal(fs.readFileSync(existing, 'utf8'), 'previous scan')
  })

  it('rejects build inputs with no language before ordinary report cleanup', async () => {
    const { initAnalyzer } = require('../../../src/interface/starter')
    fs.mkdirSync(report)
    const existing = path.join(report, 'callgraph.json')
    fs.writeFileSync(existing, 'preserve existing report')
    await assert.rejects(
      initAnalyzer(source, ['--compileCommands=db.json', '--buildProfile=profile.json', '--report', report]),
      /--language/
    )
    assert.equal(fs.readFileSync(existing, 'utf8'), 'preserve existing report')
  })

  it('runs a normal JavaScript project without compiler options or a build manifest', () => {
    const file = path.join(source, 'app.js')
    fs.writeFileSync(file, 'function leaf() { return 1 }\nfunction run() { return leaf() }\nrun()\n')
    // Use a separate CLI process so ordinary Engine globals cannot leak into SDK fixtures.
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        'src/main.ts',
        '--sourcePath',
        source,
        '--language=javascript',
        '--dumpAllCG',
        '--checkerIds=callgraph',
        '--report',
        report,
      ],
      { cwd: path.resolve(__dirname, '../../..'), encoding: 'utf8', timeout: 30_000 }
    )
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr + result.stdout)
    assert.ok(!fs.existsSync(path.join(report, 'analysis-manifest.json')))
    const graph = JSON.parse(fs.readFileSync(path.join(report, 'callgraph.json'), 'utf8'))
    assert.ok(Object.values<any>(graph.nodes).some((node) => node.funcDef?.loc?.sourcefile === file))
  })
})
