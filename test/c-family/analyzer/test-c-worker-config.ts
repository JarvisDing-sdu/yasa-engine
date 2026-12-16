import * as assert from 'assert'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { describe, it } from 'mocha'

const Config = require('../../../src/config')
const Parser = require('../../../src/engine/parser/parser')

describe('C worker preprocessor configuration', function () {
  this.timeout(30000)

  it('selects the same configured C branch in every worker-parsed file', async function () {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-c-worker-config-'))
    const project = path.join(temp, 'project')
    const sources = path.join(project, 'src')
    const includes = path.join(temp, 'includes')
    fs.mkdirSync(sources, { recursive: true })
    fs.mkdirSync(includes)
    fs.writeFileSync(path.join(project, 'root-flags.h'), '#define ROOT_MAGIC 1\n')
    fs.writeFileSync(path.join(includes, 'extra.h'), '#define HEADER_MAGIC 1\n')
    // Twelve C files exceed the real parser's ten-file worker threshold.
    for (let i = 0; i < 12; i++) {
      fs.writeFileSync(path.join(sources, `unit_${i}.c`), `
#include <extra.h>
#include "root-flags.h"
#if defined(CLI_FEATURE) && !defined(CLI_OFF) && defined(__APPLE__) && MODE == 2 && HEADER_MAGIC && ROOT_MAGIC
int selected_${i}(void) { return 1; }
#else
int wrong_${i}(void) { return 0; }
#endif
`)
    }
    const previous = {
      cPreprocessor: Config.cPreprocessor,
      maindir: Config.maindir,
      maindirPrefix: Config.maindirPrefix,
      workerCount: Config.workerCount,
    }
    Config.cPreprocessor = {
      defines: { CLI_FEATURE: '1', CLI_OFF: '1', MODE: '2' },
      undefines: ['CLI_OFF'],
      target: 'macos',
      unknownMacros: 'undefined',
      includeDirs: [includes],
    }
    Config.maindir = project
    Config.maindirPrefix = project
    Config.workerCount = 1
    try {
      const result = await Parser.parseProject(project, { language: 'c' })
      const names: string[] = []
      const seen = new WeakSet<object>()
      const visit = (value: any): void => {
        if (!value || typeof value !== 'object' || seen.has(value)) return
        seen.add(value)
        if (value.type === 'FunctionDefinition') names.push(value.name)
        for (const [key, child] of Object.entries(value)) {
          if (key !== 'parent') visit(child)
        }
      }
      visit(result)
      assert.deepStrictEqual(names.sort(), [
        'selected_0', 'selected_1', 'selected_10', 'selected_11',
        'selected_2', 'selected_3', 'selected_4', 'selected_5',
        'selected_6', 'selected_7', 'selected_8', 'selected_9',
      ])
    } finally {
      Object.assign(Config, previous)
      fs.rmSync(temp, { recursive: true, force: true })
    }
  })
})

describe('parallel parser recovery', function () {
  this.timeout(10000)

  it('keeps JSON worker and cached hash registration in depth-first order', function () {
    const { processParsedAst } = require('../../../src/engine/parser/parser-core')
    const registry = require('../../../src/util/global-registry')
    const previous = registry.getGlobalASTManager()
    const sourcefile = 'unit.c'
    const loc = { sourcefile, start: { line: 1, column: 1 }, end: { line: 1, column: 2 } }
    const leaf = (name: string) => ({ type: 'Identifier', name, loc, _meta: { nodehash: 'collision' } })
    const tree = {
      type: 'CompilationUnit', name: 'root', loc,
      _meta: {
        nodehash: 'root', annotations: [leaf('annotation')], decorators: [leaf('decorator')], ignored: leaf('hidden'),
      },
      body: [{ ...leaf('first'), loc: { ...loc, extension: leaf('extended-location') } }, leaf('last')],
    }
    try {
      const parse = (ast: any, mode?: 'restore') => {
        const order: string[] = []
        const hashes = new Map<string, any>()
        registry.setGlobalASTManager({
          register(node: any) {
            order.push(node.name)
            hashes.set(node._meta.nodehash, node)
          },
        })
        processParsedAst(ast, null, { sourcefile }, { unit: 'file', needsSourcefile: true }, true, mode)
        assert.strictEqual(hashes.get('collision'), ast.body[ast.body.length - 1])
        return order
      }
      const expected = ['root', 'annotation', 'decorator', 'first', 'extended-location', 'last']
      assert.deepStrictEqual(parse(JSON.parse(JSON.stringify(tree)), 'restore'), expected)
      // The generic input can contain cycles and aliases that JSON IPC cannot.
      const cached: any = JSON.parse(JSON.stringify(tree))
      cached.body.push(cached.body[1])
      cached.extraReference = cached
      assert.deepStrictEqual(parse(cached), expected)
    } finally {
      registry.setGlobalASTManager(previous)
    }
  })

  it('preserves worker hashes, parents, metadata and registration order when handed an in-memory Clang tree', function () {
    const { processParsedAst, processLocalClangWorkerAst } = require('../../../src/engine/parser/parser-core')
    const { serialize, deserialize } = require('node:v8')
    const sourceLine = require('../../../src/engine/analyzer/common/source-line')
    const registry = require('../../../src/util/global-registry')
    const manager = registry.getGlobalASTManager()
    const previousAnalyzer = sourceLine.getGlobalAnalyzer()
    sourceLine.setGlobalAnalyzer({ sourceCodeCache: new Map() })
    const file = 'aliased.c'
    sourceLine.storeCode(file, 'int main(void) {return 1;}')
    const loc = { sourcefile: file, start: { line: 1, column: 1 }, end: { line: 1, column: 26 } }
    const optional = { unknown: undefined, vector: [null, undefined, -0, NaN] }
    const position = { column: -0, line: Number.POSITIVE_INFINITY }
    const plainLoc = { end: position, sourcefile: file, start: position }
    const originalLocation = { physicalFile: file, start: { line: Number.NaN }, sourcefile: file }
    const extension = { first: optional, second: optional, loc: plainLoc, originalLocation, again: originalLocation }
    const leaf = { type: 'Identifier', name: 'x', loc, _meta: { extension, another: extension } }
    const shared = { type: 'FunctionDefinition', body: [leaf], loc }
    const varDecl = (name: string) => ({ type: 'VariableDeclaration', loc, id: { type: 'Identifier', name, loc }, init: shared })
    const extendedLoc = { ...loc, start: { ...loc.start, macro: { type: 'Identifier', name: 'MACRO' } } }
    const ast = { type: 'CompileUnit', loc: extendedLoc, body: [varDecl('first'), varDecl('last'), leaf] }
    const config = { unit: 'file', needsSourcefile: true }
    const options = { sourcefile: file }
    const observe = (run: () => any) => {
      const sequence: string[] = []
      registry.setGlobalASTManager({ register(node: any) { sequence.push(node._meta.nodehash) } })
      const result = run()
      assert.match(result.loc.start.macro._meta.nodehash, /^[0-9a-f]{32}$/)
      assert.ok(sequence.includes(result.loc.start.macro._meta.nodehash))
      assert.strictEqual(result.body[0].init.parent, result.body[0])
      assert.strictEqual(result.body[1].init.parent, result.body[1])
      assert.strictEqual(result.body[0].init.body[0].parent, result.body[0].init)
      assert.strictEqual(result.body[1].init.body[0].parent, result.body[1].init)
      assert.strictEqual(result.body[2].parent, result)
      const metadata = result.body[0].init.body[0]._meta
      assert.deepStrictEqual(Object.keys(metadata.extension.loc), ['end', 'sourcefile', 'start'])
      assert.deepStrictEqual(Object.keys(metadata.extension.loc.start), ['column', 'line'])
      assert.deepStrictEqual(metadata.extension.loc.start, { column: 0, line: null })
      assert.notStrictEqual(metadata.extension.loc.start, metadata.extension.loc.end)
      assert.deepStrictEqual(metadata.extension.originalLocation.start, { line: null })
      assert.notStrictEqual(metadata.extension.originalLocation.start, metadata.extension.again.start)
      assert.notStrictEqual(metadata.extension.first, metadata.extension.second)
      assert.notStrictEqual(metadata.extension.second, metadata.another.second)
      return { sequence, result }
    }
    try {
      const expected = observe(() => {
        const detached = processParsedAst(deserialize(serialize(ast)), null, options, config, false, 'serialize')
        return processParsedAst(JSON.parse(JSON.stringify(detached)), null, options, config, true, 'restore')
      })
      const direct = observe(() => processLocalClangWorkerAst(ast, file))
      assert.deepStrictEqual(direct, expected)
    } finally {
      sourceLine.setGlobalAnalyzer(previousAnalyzer)
      registry.setGlobalASTManager(manager)
    }
  })

  it('registers files in input order and completes the queue when workers exit', async function () {
    const childProcess = require('child_process')
    const registry = require('../../../src/util/global-registry')
    const cParser = require('../../../src/engine/parser/c/c-ast-builder')
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-c-worker-recovery-'))
    const originalFork = childProcess.fork
    const originalParse = cParser.parseSingleFile
    const originalManager = registry.getGlobalASTManager()
    const previousCount = Config.workerCount
    for (let i = 0; i < 12; i++) {
      fs.writeFileSync(path.join(project, `unit_${i}.c`),
        `#define TWICE(x) ((x) + (x))\nint test_${i}(void) { return TWICE(${i}); }\n`)
    }

    try {
      let reference: string | undefined
      for (const failures of ['none', 'first', 'all']) {
        const registered = new Set<string>()
        const hashes = new Set<string>()
        let collisions = 0
        const retried: string[] = []
        registry.setGlobalASTManager({
          has: (hash: string) => hashes.has(hash),
          register(node: any) {
            if (hashes.has(node._meta.nodehash)) collisions++
            hashes.add(node._meta.nodehash)
            registered.add(node.loc.sourcefile)
          },
        })
        cParser.parseSingleFile = (code: string, opts: any) => {
          retried.push(opts.sourcefile)
          return originalParse(code, opts)
        }
        let firstWorker: any
        childProcess.fork = (...args: any[]) => {
          const child = originalFork(...args)
          if (failures === 'all') {
            child.once('spawn', () => child.kill())
          } else if (failures === 'first' && !firstWorker) {
            // Let another worker finish before failing the first file.
            firstWorker = child
            child.send = () => true
          } else if (failures === 'first' && firstWorker.connected) {
            child.once('message', () => firstWorker.kill())
          }
          return child
        }
        Config.workerCount = failures === 'first' ? 2 : 1
        const result = await Parser.parseProject(project, { language: 'c' })
        const files = Object.keys(result)
        assert.strictEqual(files.length, 12)
        assert.ok(collisions > 0, 'the macro expansion must exercise duplicate locations')
        assert.deepStrictEqual([...registered], files)
        const ast = JSON.stringify(result, (key, value) => key === 'parent' ? undefined : value)
        if (reference === undefined) reference = ast
        else assert.strictEqual(ast, reference)
        assert.deepStrictEqual(retried, failures === 'all' ? files : failures === 'first' ? [files[0]] : [])
      }
    } finally {
      childProcess.fork = originalFork
      cParser.parseSingleFile = originalParse
      registry.setGlobalASTManager(originalManager)
      Config.workerCount = previousCount
      fs.rmSync(project, { recursive: true, force: true })
    }
  })
})

describe('raw C analyzer compatibility API', function () {
  this.timeout(30000)

  it('analyzes configured Clang ASTs with one worker and cleans up after success and compiler errors', function () {
    const { spawnSync } = require('node:child_process') as typeof import('node:child_process')
    if (spawnSync('clang', ['--version']).status !== 0) this.skip()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-cli-clang-test-'))
    const input = path.join(dir, 'src')
    const temporary = path.join(dir, 'temporary')
    const database = path.join(dir, 'compile_commands.json')
    const main = path.join(input, 'main.c')
    const run = (report: string, workers = 1) => spawnSync(process.execPath, [
      '--import', 'tsx', '-e', "require('./src/interface/starter').execute(null,process.argv.slice(1)).catch(e=>{console.error(e);process.exitCode=1})", '--', '--language', 'c', '--sourcePath', input,
      '--cAstBackend', 'clang', '--cCompileCommands', database, '--workerCount', String(workers),
      '--ruleConfigFile', 'resource/example-rule-config/rule_config_c.json',
      '--checkerIds', 'callgraph', '--dumpAllCG', '--report', report,
    ], {
      cwd: path.resolve(__dirname, '../../..'), encoding: 'utf8',
      env: { ...process.env, TMPDIR: temporary, TMP: temporary, TEMP: temporary },
    })
    const checkCleanup = () => assert.deepStrictEqual(fs.readdirSync(temporary).filter(name => name.startsWith('yasa-raw-clang-')), [])
    try {
      fs.mkdirSync(input)
      fs.mkdirSync(temporary)
      // Exceed the parser worker threshold and supply enough TUs to compile two concurrently.
      for (let i = 0; i < 9; i++) fs.writeFileSync(path.join(input, i + '.h'), '/* header */\n')
      fs.writeFileSync(path.join(input, '0.h'), '#ifdef CONFIGURED\nstatic int in_header(void) { return 3; }\n#endif\n')
      fs.writeFileSync(path.join(input, '8.h'), '')
      const fragment = path.join(input, 'fragment.c')
      const inactive = path.join(input, 'inactive.c')
      fs.writeFileSync(fragment, 'int in_fragment(void) { return 1; }\n')
      fs.writeFileSync(inactive, '#if 0\nint inactive(void) { return 7; }\n#endif\n')
      fs.writeFileSync(main, '#include "0.h"\n#include "fragment.c"\n#include "inactive.c"\nint main(void) { return in_header() + in_fragment(); }\n')
      const optional = path.join(input, 'optional.c')
      fs.writeFileSync(optional, 'int unbuilt(void) { return 4; }\n')
      const entry = { directory: input, file: main, arguments: ['clang', '-DCONFIGURED', '-c', main] }
      const more = ['other_1', 'other_2'].map(name => {
        const file = path.join(input, name + '.c')
        fs.writeFileSync(file, `int ${name}(void) { return 5; }\n`)
        return { directory: input, file, arguments: ['clang', '-c', file] }
      })
      fs.writeFileSync(database, JSON.stringify([entry, entry, ...more]))
      const success = path.join(dir, 'success')
      const ok = run(success)
      assert.strictEqual(ok.status, 0, ok.stdout + ok.stderr)
      const log = ok.stdout.split('\n').find(line => line.startsWith('RAW_CLANG '))
      const stats = JSON.parse(log!.slice('RAW_CLANG '.length)).stats
      assert.strictEqual(stats.units, 3)
      assert.deepStrictEqual(stats.sourceFilesWithoutCompileCommands.sort(), [fragment, inactive, optional].sort())
      assert.deepStrictEqual(stats.skippedSourceFiles, [optional])
      const summary = JSON.parse(fs.readFileSync(path.join(success, 'scan_summary.json'), 'utf8'))
      assert.strictEqual(summary.fileCount, 14)
      const graph = JSON.parse(fs.readFileSync(path.join(success, 'callgraph.json'), 'utf8'))
      const callsHeader = Object.values(graph.edges).some((edge: any) =>
        graph.nodes[edge.sourceNodeId]?.funcDef?.name === 'main' && graph.nodes[edge.targetNodeId]?.funcDef?.name === 'in_header')
      assert.ok(callsHeader)
      assert.ok(Object.values(graph.nodes).some((node: any) => node.funcDef?.name === 'in_fragment'))
      assert.ok(!Object.values(graph.nodes).some((node: any) => node.funcDef?.name === 'unbuilt'))
      checkCleanup()

      const parallel = path.join(dir, 'parallel')
      const twoWorkers = run(parallel, 2)
      assert.strictEqual(twoWorkers.status, 0, twoWorkers.stdout + twoWorkers.stderr)
      const baseline = JSON.parse(fs.readFileSync(path.join(parallel, 'callgraph.json'), 'utf8'))
      const sites = (cg: any) => ({
        nodes: Object.entries(cg.nodes).map(([id, n]: [string, any]) => [id, n.funcDef?.name, n.funcDef?.loc]),
        edges: Object.values(cg.edges).map((e: any) => [e.sourceNodeId, e.targetNodeId, e.callSite?.loc]),
      })
      assert.deepStrictEqual(sites(graph), sites(baseline))
      checkCleanup()

      fs.writeFileSync(main, '#error compilation must fail\n')
      const failed = path.join(dir, 'failure')
      const result = run(failed)
      assert.ok(result.status !== null && result.status > 0, result.stderr)
      assert.ok(!fs.existsSync(path.join(failed, 'callgraph.json')))
      checkCleanup()

      fs.writeFileSync(database, '[]')
      const unmatched = path.join(dir, 'unmatched')
      const missing = run(unmatched)
      assert.ok(missing.status !== null && missing.status > 0, missing.stderr)
      assert.match(missing.stdout + missing.stderr, /No C translation units/)
      assert.ok(!fs.existsSync(path.join(unmatched, 'callgraph.json')))
      checkCleanup()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
