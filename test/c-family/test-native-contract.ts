import * as assert from 'assert'
import { createHash } from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { spawnSync } from 'child_process'

const engine = path.resolve(__dirname, '../..')
const driver = process.env.YASA_NATIVE_TEST_CLANGXX
const helper = process.env.YASA_NATIVE_TEST_HELPER
const nativeSuite = driver && helper ? describe : describe.skip

// This lane requires a matching SDK and real executable. The fallback tests run independently.
nativeSuite('native LibTooling semantic contract', function () {
  this.timeout(120_000)
  let root: string
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-native-contract-')) })
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

  function scan(files: Record<string, string>, mode: 'auto' | 'required' | 'off') {
    const input = path.join(root, 'input')
    fs.mkdirSync(input, { recursive: true })
    const units = []
    const commands = []
    for (const [name, source] of Object.entries(files)) {
      const filename = path.join(input, name)
      fs.mkdirSync(path.dirname(filename), { recursive: true })
      fs.writeFileSync(filename, source)
      const argv = [driver!, '-std=c++17', '-c', filename]
      const entryId = createHash('sha256').update(JSON.stringify([input, filename, argv])).digest('hex')
      units.push({ entryId, domainId: 'app' })
      commands.push({ directory: input, file: filename, arguments: argv })
    }
    const db = path.join(root, 'compile_commands.json')
    const profile = path.join(root, 'profile.json')
    fs.writeFileSync(db, JSON.stringify(commands))
    fs.writeFileSync(profile, JSON.stringify({ version: 1, profileId: 'native-contract', units }))
    const report = path.join(root, mode)
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', input,
      '--language', 'c-cpp', '--astBackend', 'clang', '--nativeExtractor', mode, '--nativeExtractorPath', helper!,
      '--compileCommands', db, '--buildProfile', profile, '--callgraphOnly', '--dumpAllCG', '--report', report],
    { cwd: engine, encoding: 'utf8', timeout: 90_000 })
    assert.ifError(child.error)
    const read = (name: string) => JSON.parse(fs.readFileSync(path.join(report, name), 'utf8'))
    const manifest = read('analysis-manifest.json')
    return { manifest, graph: read('callgraph.json').domains[0]?.graph, code: child.status, log: child.stdout + child.stderr }
  }

  it('retains internal linkage across equal basenames and distinct generated macro call columns', () => {
    const { graph, manifest, code, log } = scan({
      'left/worker.cpp': 'static int local(int x){return x+1;} int left(int x){return local(x);}',
      'right/worker.cpp': 'static int local(int x){return x+2;} int right(int x){return local(x);}',
      'main.cpp': 'int left(int); int right(int);\n#define BOTH() (left(1)+left(2))\n#line 120 "logical.cpp"\nint main(){return BOTH()+right(3);}',
    }, 'required')
    assert.strictEqual(code, 0, log + JSON.stringify(manifest.diagnostics))
    assert.ok(manifest.units.every((u: any) => u.frontend.actual === 'native'))
    const columns = new Set<number>()
    const sides = new Set<string>()
    for (const edge of Object.values<any>(graph.edges)) {
      const caller = graph.nodes[edge.sourceNodeId]?.funcDef
      const callee = graph.nodes[edge.targetNodeId]?.funcDef
      if (caller?.name === 'main' && callee?.name === 'left') {
        assert.strictEqual(edge.callSite.loc.start.line, 120)
        columns.add(edge.callSite.generatedLoc.start.column)
      }
      if (callee?.name === 'local') {
        assert.strictEqual(path.dirname(caller.loc.sourcefile), path.dirname(callee.loc.sourcefile))
        sides.add(path.basename(path.dirname(callee.loc.sourcefile)))
      }
    }
    assert.deepStrictEqual([...sides].sort(), ['left', 'right'])
    assert.strictEqual(columns.size, 2)
  })

  it('carries the dynamic C++ array allocation diagnostic through a native partial result', () => {
    const files = { 'main.cpp': 'int main(int n,char**){ int *p=new int[n]; return p[0]; }' }
    const reference = scan(files, 'off')
    const actual = scan(files, 'required')
    assert.strictEqual(reference.code, 2)
    assert.strictEqual(actual.code, reference.code)
    assert.strictEqual(actual.manifest.units[0].frontend.actual, 'native')
    const want = reference.manifest.units[0].diagnostics
    assert.ok(want.some((d: any) => d.code === 'clang_conversion_partial' && /cpp_allocation_semantics/.test(d.message)))
    assert.deepStrictEqual(actual.manifest.units[0].diagnostics, want)
  })

  it('retries the CLI when a requested template value is wider than the UAST integer contract', () => {
    const files = { 'main.cpp': 'constexpr unsigned long long large(int n){while(n-->1){}return (1ULL<<62)+3;}\ntemplate<class T> constexpr unsigned long long k=large(sizeof(T));\nint main(){return k<int> == 3;}' }
    const reference = scan(files, 'off')
    const actual = scan(files, 'auto')
    assert.strictEqual(actual.code, reference.code)
    assert.strictEqual(actual.manifest.units[0].frontend.actual, 'cli-fallback')
    assert.match(actual.manifest.units[0].frontend.reason, /constant|integer/i)
    assert.deepStrictEqual(actual.manifest.units[0].diagnostics, reference.manifest.units[0].diagnostics)
  })
})
