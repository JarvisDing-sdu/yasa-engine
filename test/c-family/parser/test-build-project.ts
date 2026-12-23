import * as assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, before, describe, it } from 'mocha'
import { readCompilationDatabase } from '../../../src/engine/parser/c-family/compilation-database'
import type { BuildDomain } from '../../../src/engine/parser/c-family/parse-domain'
import { readyUnits } from '../../../src/engine/parser/c-family/unit-stream'

const Parser = require('../../../src/engine/parser/parser')

describe('C build profiles through Parser.parseProject', function () {
  this.timeout(90_000)
  let root: string
  let source: string
  let compileCommands: string
  let buildProfile: string

  before(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-build-project-')))
    source = path.join(root, 'src')
    fs.mkdirSync(source)
    compileCommands = path.join(root, 'compile_commands.json')
    buildProfile = path.join(root, 'profile.json')
    const files = {
      'first.c': 'int answer(void) { return 1; }\n',
      'second.c': 'int answer(void) { return 2; }\n',
      'caller.c': '#include "api.h"\n#if ENABLE_CALL\nint run(void) { return SELECTED(); }\n#endif\n',
    }
    fs.writeFileSync(path.join(source, 'api.h'), '#define SELECTED answer\nint answer(void);\n')
    const commands = Object.entries(files).map(([name, text]) => {
      const file = path.join(source, name)
      fs.writeFileSync(file, text)
      return { directory: source, file, arguments: ['clang', '-DENABLE_CALL=1', '-c', file] }
    })
    fs.writeFileSync(compileCommands, JSON.stringify(commands))
    const [first, second, caller] = await readCompilationDatabase(compileCommands)
    // Reuse the same caller in two programs. Keep each program's definition
    // after its caller even though the database lists the definitions first.
    const units = [
      { domainId: 'two', entryId: caller.entryId },
      { domainId: 'one', entryId: caller.entryId },
      { domainId: 'one', entryId: first.entryId },
      { domainId: 'two', entryId: second.entryId },
    ]
    fs.writeFileSync(buildProfile, JSON.stringify({ version: 1, profileId: 'demo', units }))
  })

  after(() => fs.rmSync(root, { recursive: true, force: true }))

  function options(language: string) {
    return {
      language,
      compileCommands,
      buildProfile,
      reportDir: path.join(root, language),
      workers: 1,
      backendWorkers: 1,
      astBackend: 'clang',
      nativeExtractor: 'off',
    }
  }

  it('preprocesses and binds UASTs per domain before any analyzer runs', async () => {
    const cache = new Map<string, string[]>()
    const request = options('c')
    const project = await Parser.parseProject(source, request, cache)
    assert.equal(project.profileId, 'demo')
    assert.equal(cache.size, 0, 'source lines should be loaded only as modules are read')
    assert.deepEqual(
      project.domains.map((domain: any) => domain.domainId),
      ['two', 'one']
    )
    const keys = new Set<string>()
    for (const domain of project.domains) {
      const functions = []
      for await (const { moduleFile, language, ast } of domain.modules()) {
        assert.equal(language, 'c')
        assert.equal(ast.type, 'CompileUnit')
        assert.ok(cache.has(moduleFile))
        functions.push(...ast.body.filter((node: any) => node.type === 'FunctionDefinition'))
      }
      assert.deepEqual(
        functions.map((fn) => fn._meta.cFamilySymbol.displayName),
        ['run', 'answer']
      )
      const [caller, target] = functions
      const call = caller.body.body[0].argument
      assert.equal(call.type, 'CallExpression')
      assert.equal(call._meta.originalLocation.sourcefile, path.join(source, 'caller.c'))
      assert.equal(call._meta.originalLocation.start.line, 3)
      const provider = domain.domainId === 'one' ? 'first.c' : 'second.c'
      assert.equal(target._meta.originalLocation.sourcefile, path.join(source, provider))
      assert.equal(call.callee._meta.cFamilySymbol.key, target._meta.cFamilySymbol.key)
      assert.equal(call.callee.name, target.id.name)
      keys.add(target.id.name)
    }
    assert.equal(keys.size, 2)
    assert.ok(cache.has(path.join(source, 'api.h')))
    assert.ok(!fs.existsSync(path.join(request.reportDir, 'callgraph.json')))
  })

  it('streams bound units in profile order while binding is still in progress', async function () {
    const helper =
      process.env.YASA_NATIVE_TEST_HELPER ||
      process.env.YASA_NATIVE_CLANG_EXTRACTOR ||
      path.resolve(__dirname, '../../../native/clang-extractor/build/yasa-clang-extractor')
    if (!fs.existsSync(helper)) this.skip()
    const seen = new Map<string, string[]>()
    const parsed = await Parser.parseProject(source, {
      ...options('c'),
      reportDir: path.join(root, 'stream'),
      workers: 4,
      backendWorkers: 4,
      nativeExtractor: 'auto',
      nativeExtractorPath: helper,
      callgraphOnly: true,
      buildHooks: {
        async consume({ domainId, units, stream, ready }: BuildDomain) {
          assert.ok(stream)
          // A fully buffered parser would have completed the Promise already.
          assert.equal(await Promise.race([ready, Promise.resolve('pending')]), 'pending')
          const files: string[] = []
          for await (const unit of readyUnits(units, stream)) {
            assert.ok(fs.existsSync(unit.astFile))
            files.push(unit.moduleFile)
          }
          assert.deepEqual(
            files,
            (await ready).map((row) => row.moduleFile)
          )
          assert.equal(files.length, 2)
          seen.set(domainId, files)
        },
      },
    })
    assert.equal(seen.size, 2)
    for (const domain of parsed.domains) {
      const files: string[] = []
      for await (const unit of domain.modules()) files.push(unit.moduleFile)
      assert.deepEqual(files, seen.get(domain.domainId))
    }
  })

  it('rejects an unknown profile entry instead of scanning the source directory', async () => {
    const request = options('c-cpp')
    request.buildProfile = path.join(root, 'invalid-profile.json')
    const units = [{ domainId: 'missing', entryId: 'missing' }]
    fs.writeFileSync(request.buildProfile, JSON.stringify({ version: 1, profileId: 'invalid', units }))
    await assert.rejects(Parser.parseProject(source, request), /unknown entryId/i)
  })

  it('submits a single build inside CFamilyAnalyzer.preProcess for both link domains', async () => {
    const { initAnalyzer } = require('../../../src/interface/starter')
    const CFamilyAnalyzer = require('../../../src/engine/analyzer/c-family/c-family-analyzer')
    const report = path.join(root, 'sdk')
    const original = Parser.parseProject
    const calls: string[] = []
    Parser.parseProject = (dir: string, opts: any, cache: any) => {
      calls.push('parseProject')
      assert.equal(path.resolve(dir), source)
      assert.equal(opts.compileCommands, compileCommands)
      assert.equal(opts.buildProfile, buildProfile)
      assert.equal(opts.cFamilyUnits, undefined)
      return original(dir, opts, cache)
    }
    try {
      const analyzer = await initAnalyzer(source, [
        '--language=c',
        '--compileCommands',
        compileCommands,
        '--buildProfile',
        buildProfile,
        '--report',
        report,
        '--nativeExtractor=off',
        '--workerCount=1',
        '--cgAlgo=DEFAULT',
        '--dumpAllCG',
      ])
      assert.equal(analyzer.constructor, CFamilyAnalyzer)
      assert.equal(calls.length, 0)
      assert.ok(!fs.existsSync(report))
      // Observe this instance only. Domain workers run in separate processes.
      const preProcess = analyzer.preProcess.bind(analyzer)
      analyzer.preProcess = async (...args: any[]) => {
        calls.push('enter preProcess')
        const result = await preProcess(...args)
        calls.push('leave preProcess')
        return result
      }
      const outcome = await analyzer.analyzeProject(source)
      assert.deepEqual(calls, ['enter preProcess', 'parseProject', 'leave preProcess'])
      assert.equal(outcome.status, 'complete')
      const graph = JSON.parse(fs.readFileSync(path.join(report, 'callgraph.json'), 'utf8'))
      assert.deepEqual(
        Object.values<any>(graph.edges).map((edge) => [
          edge.domainId,
          edge.callSite.loc.start.line,
          graph.nodes[edge.targetNodeId].funcDef.loc.sourcefile,
        ]),
        [
          ['two', 3, path.join(source, 'second.c')],
          ['one', 3, path.join(source, 'first.c')],
        ]
      )
    } finally {
      Parser.parseProject = original
    }
  })
})
