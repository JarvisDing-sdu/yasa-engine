import * as assert from 'assert'
import { execFileSync, spawnSync } from 'child_process'
import { createHash } from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { after, before, describe, it } from 'mocha'

const engine = path.resolve(__dirname, '../../..')
const sources = {
  'jobs.h': `struct Job { void (*work)(void); void (*done)(void); };
void bind(struct Job *, void (*)(void), void (*)(void));`,
  'register.c': `#include "jobs.h"
static void normal(void) {}
static void finished(void) {}
void submit(struct Job *j) { bind(j, &normal, finished); }`,
  'dispatch.c': `#include "jobs.h"
void bind(struct Job *j, void (*fn)(void), void (*done)(void)) { j->work = fn; j->done = done; }
void run(struct Job *j) { j->work(); }
void finish(struct Job *j) { j->done(); }`,
  'left.c': 'static int local(void) { return 1; }\nint left(void) { return local(); }',
  'right.c': 'static int local(void) { return 2; }\nint right(void) { return local(); }',
  'other.cpp': 'static int local() { return 3; }\nint other() { return local(); }',
  'caller.cpp': 'int other();\nint forward_call() { return other(); }',
}

describe('Clang call graph backend parallelism', function () {
  this.timeout(300_000)
  let root: string
  let input: string
  let database: string
  const units: { entryId: string; domainId: string }[] = []

  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-parallel-backend-'))
    input = path.join(root, 'input')
    database = path.join(root, 'compile_commands.json')
    fs.mkdirSync(input)
    const entries = []
    for (const [name, source] of Object.entries(sources)) {
      const file = path.join(input, name)
      fs.writeFileSync(file, source + '\n')
      if (name.endsWith('.h')) continue
      const cpp = name.endsWith('.cpp')
      const args = [cpp ? 'clang++' : 'clang', '-c', file]
      entries.push({ directory: input, file, arguments: args })
      const entryId = createHash('sha256').update(JSON.stringify([input, file, args])).digest('hex')
      // Deliberately put the larger domain first, in reverse lexical order.
      units.push({ entryId, domainId: cpp ? 'a-other' : 'z-jobs' })
    }
    fs.writeFileSync(database, JSON.stringify(entries))
    for (const count of [4, 6]) {
      const profile = { version: 1, profileId: 'parallel', units: units.slice(0, count) }
      fs.writeFileSync(path.join(root, `profile-${count}.json`), JSON.stringify(profile))
    }
  })

  after(() => fs.rmSync(root, { recursive: true, force: true }))

  function invoke(count: number, workers: number, native = 'auto', label = 'regular') {
    const report = path.join(root, `report-${count}-${workers}-${native}-${label}`)
    const child = spawnSync(process.execPath, [
      '--import', 'tsx', 'src/main.ts', '--language', 'c-cpp', '--sourcePath', input,
      '--compileCommands', database, '--buildProfile', path.join(root, `profile-${count}.json`),
      '--astBackend', 'clang', '--callgraphOnly', '--dumpAllCG', '--report', report,
      '--nativeExtractor', native, '--workerCount', '4', '--backendWorkers', String(workers),
    ], { cwd: engine, encoding: 'utf8', timeout: 120_000 })
    assert.ifError(child.error)
    return { report, child }
  }

  function scan(count: number, workers: number) {
    const { report, child } = invoke(count, workers)
    assert.strictEqual(child.status, 0, child.stderr + child.stdout)
    const manifest = JSON.parse(fs.readFileSync(path.join(report, 'analysis-manifest.json'), 'utf8'))
    assert.strictEqual(manifest.status, 'complete')
    assert.strictEqual(manifest.units.length, count)
    assert.ok(manifest.units.every((unit: any) => unit.status === 'analyzed'))
    const domains = count === 4 ? ['z-jobs'] : ['z-jobs', 'a-other']
    assert.deepStrictEqual(manifest.domains.map((d: any) => d.domainId), domains)
    if (workers > 1) {
      assert.strictEqual(manifest.backend.workerLimit, workers)
      assert.strictEqual(manifest.backend.pipelinedDomains, domains.length)
      assert.strictEqual(manifest.backend.peakWorkers, domains.length)
    }
    // The report directory also occurs in object keys. Keep generated locations,
    // TU identities, node and edge multiplicity, and the original domain order.
    const raw = fs.readFileSync(path.join(report, 'callgraph.json'), 'utf8')
    const prefix = JSON.stringify(report).slice(1, -1)
    const result = JSON.parse(raw.split(prefix).join('<REPORT>'), (key, value) =>
      key === 'callSiteNodehash' ? undefined : value
    )
    assert.deepStrictEqual(result.domains.map((d: any) => d.domainId), domains)
    return result
  }

  function targets(graph: any, caller: string): string[] {
    return Object.values<any>(graph.edges)
      .filter(edge => graph.nodes[edge.sourceNodeId]?.funcDef?.name === caller)
      .map(edge => graph.nodes[edge.targetNodeId]?.funcDef)
      .filter(def => def?.name)
      .map(def => `${path.basename(def?.loc?.sourcefile || '')}:${def?.name}`)
  }

  for (const count of [4, 6]) {
    it(`preserves the entire graph and domain order for ${count === 4 ? 'one domain' : 'two domains'}`, () => {
      const serial = scan(count, 1)
      const parallel = scan(count, 4)
      assert.deepStrictEqual(parallel, serial)
      const jobs = parallel.domains[0].graph
      assert.deepStrictEqual(targets(jobs, 'run'), ['register.c:normal'])
      assert.deepStrictEqual(targets(jobs, 'finish'), ['register.c:finished'])
      assert.deepStrictEqual(targets(jobs, 'left'), ['left.c:local'])
      assert.deepStrictEqual(targets(jobs, 'right'), ['right.c:local'])
      if (count === 6) {
        const other = parallel.domains[1].graph
        assert.deepStrictEqual(targets(other, 'other'), ['other.cpp:local'])
        assert.deepStrictEqual(targets(other, 'forward_call'), ['other.cpp:other'])
        assert.deepStrictEqual(targets(other, 'run'), [])
        assert.deepStrictEqual(targets(jobs, 'other'), [])
      }
    })
  }

  it('runs four overlapping function workers in one lean C domain and preserves every graph byte', function () {
    const helper = path.resolve(process.env.YASA_NATIVE_TEST_HELPER || process.env.YASA_NATIVE_CLANG_EXTRACTOR ||
      path.join(engine, 'native/clang-extractor/build/yasa-clang-extractor'))
    if (!fs.existsSync(helper)) this.skip()
    const { driverPath, streamGraph } = JSON.parse(execFileSync(helper, ['--capabilities'], { encoding: 'utf8' }))
    assert.strictEqual(streamGraph, true, 'Rebuild the native helper with graph streaming support')

    const src = path.join(root, 'functions')
    const db = path.join(root, 'functions.json')
    const profile = path.join(root, 'functions-profile.json')
    const report = path.join(root, 'functions-report')
    fs.mkdirSync(src)
    const chainLength = 32
    const commands = Array.from({ length: 4 }, (_, unit) => {
      const file = path.join(src, `unit${unit}.c`)
      const prefix = `u${unit}_f`
      const lines = Array.from({ length: chainLength }, (_, i) => {
        const result = i ? `${prefix}${i - 1}(y)` : 'y'
        return `int ${prefix}${i}(int x) { int a = x + ${i + 1}; int b = a ^ ${i + 3}; int y = b - 2; return ${result}; }`
      })
      lines.unshift('typedef struct Cell { int v; } Cell;', 'static void empty(void) {}')
      if (unit === 0) {
        lines.unshift('static int (*hook)(int);', 'int target(int x) { return x + 7; }',
          'void install(void) { hook = target; }')
        lines.push('int dispatch(int x) { return hook(x); }')
      }
      if (unit === 1) lines.push('int twice(int x) { int y = u1_f0(x); return u1_f0(y); }')
      if (unit === 2) lines.push('int later(int);', 'int ahead(int x) { return later(x); }',
        'int later(int x) { return u2_f0(x); }')
      if (unit === 3) lines.push('int target(int);', 'int remote(Cell x) { empty(); return target(x.v); }')
      fs.writeFileSync(file, lines.join('\n') + '\n')
      return { directory: src, file, arguments: [driverPath, '-c', file] }
    })
    const selected = commands.map(c => ({
      domainId: 'single', entryId: createHash('sha256').update(JSON.stringify([src, c.file, c.arguments])).digest('hex'),
    }))
    fs.writeFileSync(db, JSON.stringify(commands))
    fs.writeFileSync(profile, JSON.stringify({ version: 1, profileId: 'functions', units: selected }))

    function run(workers: number) {
      // Reuse the exact module paths hashed into the graph, but never reuse a previous scan's output.
      fs.rmSync(report, { recursive: true, force: true })
      const child = spawnSync(process.execPath, [
        '--import', 'tsx', 'src/main.ts', '--language', 'c-cpp', '--sourcePath', src,
        '--compileCommands', db, '--buildProfile', profile, '--workerCount', '4', '--backendWorkers', String(workers),
        '--astBackend', 'clang', '--nativeExtractor', 'required', '--nativeExtractorPath', helper,
        '--callgraphOnly', '--dumpAllCG', '--leanGraph', '--report', report,
      ], { cwd: engine, encoding: 'utf8', timeout: 120_000 })
      assert.ifError(child.error)
      assert.strictEqual(child.status, 0, child.stderr + child.stdout)
      const manifest = JSON.parse(fs.readFileSync(path.join(report, 'analysis-manifest.json'), 'utf8'))
      assert.strictEqual(manifest.status, 'complete')
      assert.deepStrictEqual(manifest.domains.map((d: any) => d.domainId), ['single'])
      assert.strictEqual(manifest.units.length, JSON.parse(fs.readFileSync(db, 'utf8')).length)
      assert.ok(manifest.units.every((u: any) => u.status === 'analyzed'))
      return { manifest, raw: fs.readFileSync(path.join(report, 'callgraph.json')) }
    }

    const serial = run(1)
    const { manifest, raw } = run(4)
    assert.strictEqual(manifest.backend.peakWorkers, 4)
    const workers = manifest.domains[0].functionWorkers
    assert.ok(Array.isArray(workers))
    assert.strictEqual(workers.length, 4)
    assert.strictEqual(new Set(workers.map(w => w.threadId)).size, 4)
    for (const w of workers) {
      assert.ok(Number.isInteger(w.threadId) && w.threadId >= 0)
      assert.ok(Number.isInteger(w.executed) && Number.isInteger(w.committed))
      assert.ok(w.executed >= w.committed && w.committed > 0, JSON.stringify(w))
      assert.ok(w.instructions > 0 && w.interpretMs > 0 && w.waitMs >= 0)
      if (w.threadId) assert.ok(w.calls > 0)
      assert.ok(Number.isFinite(w.startedMs) && Number.isFinite(w.finishedMs))
    }
    assert.ok(Math.max(...workers.map(w => w.startedMs)) < Math.min(...workers.map(w => w.finishedMs)),
      `Expected all four execution intervals to overlap: ${JSON.stringify(workers)}`)
    assert.ok(raw.equals(serial.raw), 'Parallel callgraph.json differs from serial output')
    const graph = JSON.parse(raw.toString('utf8')).domains[0].graph
    for (let unit = 0; unit < commands.length; unit++) {
      for (let i = 1; i < chainLength; i++) {
        assert.deepStrictEqual(targets(graph, `u${unit}_f${i}`), [`unit${unit}.c:u${unit}_f${i - 1}`])
      }
    }
    assert.deepStrictEqual(targets(graph, 'remote').sort(), ['unit0.c:target', 'unit3.c:empty'])
    assert.deepStrictEqual(targets(graph, 'dispatch'), ['unit0.c:target'])
    assert.deepStrictEqual(targets(graph, 'twice'), ['unit1.c:u1_f0', 'unit1.c:u1_f0'])
    assert.deepStrictEqual(targets(graph, 'ahead'), ['unit2.c:later'])
    assert.deepStrictEqual(targets(graph, 'later'), ['unit2.c:u2_f0'])

    // The same worker budget must also split functions inside a single TU.
    fs.writeFileSync(db, JSON.stringify(commands.slice(0, 1)))
    fs.writeFileSync(profile, JSON.stringify({ version: 1, profileId: 'one-unit', units: selected.slice(0, 1) }))
    const one = run(1)
    const many = run(4)
    assert.ok(one.raw.equals(many.raw), 'one-unit graph differs from serial')
    const participants = many.manifest.domains[0].functionWorkers
    assert.strictEqual(participants.length, 4)
    assert.ok(participants.every((w: any) => w.committed > 0 && w.instructions > 0))
  })

  it('keeps the in-process compiler serial while running independent domains without native extraction', () => {
    const { report, child } = invoke(6, 4, 'off')
    assert.strictEqual(child.status, 0, child.stderr + child.stdout)
    const manifest = JSON.parse(fs.readFileSync(path.join(report, 'analysis-manifest.json'), 'utf8'))
    assert.strictEqual(manifest.backend.pipelinedDomains, 0)
    const graph = JSON.parse(fs.readFileSync(path.join(report, 'callgraph.json'), 'utf8'))
    assert.deepStrictEqual(graph.domains.map((d: any) => d.domainId), ['z-jobs', 'a-other'])
    assert.deepStrictEqual(targets(graph.domains[0].graph, 'run'), ['register.c:normal'])
    assert.deepStrictEqual(targets(graph.domains[1].graph, 'forward_call'), ['other.cpp:other'])
  })

  it('retains successful graphs and records failures when another domain cannot compile', () => {
    const files = ['other.cpp', 'caller.cpp'] as const
    try {
      for (const file of files) fs.writeFileSync(path.join(input, file), '#error deliberately unavailable\n')
      const { report, child } = invoke(6, 4, 'auto', 'failed')
      assert.strictEqual(child.status, 2, child.stderr + child.stdout)
      const manifest = JSON.parse(fs.readFileSync(path.join(report, 'analysis-manifest.json'), 'utf8'))
      assert.strictEqual(manifest.status, 'partial')
      assert.deepStrictEqual(manifest.domains.map((d: any) => d.status), ['complete', 'failed'])
      assert.ok(manifest.units.slice(4).every((u: any) => u.status === 'preprocess_failed'))
      const graph = JSON.parse(fs.readFileSync(path.join(report, 'callgraph.json'), 'utf8'))
      assert.deepStrictEqual(graph.domains.map((d: any) => d.domainId), ['z-jobs'])
      assert.deepStrictEqual(targets(graph.domains[0].graph, 'finish'), ['register.c:finished'])
    } finally {
      for (const file of files) fs.writeFileSync(path.join(input, file), sources[file] + '\n')
    }
  })

  it('rejects zero and fractional backend worker counts', () => {
    for (const workers of [0, 1.5]) {
      const { child } = invoke(4, workers)
      assert.strictEqual(child.status, 2, child.stderr + child.stdout)
      assert.match(child.stderr, /backendWorkers/i)
    }
  })
})
