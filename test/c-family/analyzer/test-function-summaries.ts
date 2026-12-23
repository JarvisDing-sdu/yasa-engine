import * as assert from 'assert'
import { execFileSync, spawnSync } from 'child_process'
import { createHash } from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { before, describe, it } from 'mocha'

const engine = path.resolve(__dirname, '../../..')
const helper = path.resolve(process.env.YASA_NATIVE_TEST_HELPER || process.env.YASA_NATIVE_CLANG_EXTRACTOR ||
  path.join(engine, 'native/clang-extractor/build/yasa-clang-extractor'))

// Put the readers first. Resolving run() requires propagating a function address
// through two different formals and a global stored in a different module.
const sources = {
  'callbacks.h': `typedef void (*Callback)(void);
Callback factory(void);
void install(Callback);
void relay(Callback);
void cycle_a(Callback, int);
void cycle_b(Callback, int);`,
  'dispatch.c': `extern Callback hook;
void run(void) { hook(); }
void use_factory(void) { Callback f = factory(); f(); }
static void local(void) {}
void left(void) { Callback f = &local; f(); }`,
  'forward.c': `void relay(Callback f) { install(f); }
void cycle_a(Callback f, int n) { if (n) cycle_b(f, n - 1); else f(); }`,
  'register.c': `Callback hook;
void install(Callback f) { hook = f; }
void cycle_b(Callback f, int n) { if (n) cycle_a(f, n - 1); else f(); }`,
  'provider.c': `static void local(void) {}
static void handler(void) {}
Callback factory(void) { return local; }
void submit(int n) { relay(&handler); cycle_a(local, n); }
void right(void) { local(); local(); }`,
}

describe('C function summaries', function () {
  this.timeout(300_000)
  let driverPath: string

  before(function () {
    if (!fs.existsSync(helper)) this.skip()
    driverPath = JSON.parse(execFileSync(helper, ['--capabilities'], { encoding: 'utf8' })).driverPath
  })

  function withProject(
    files: Record<string, string>,
    expectedFunctions: number,
    verify: (scan: (workers: number, reverse?: boolean) => string[]) => void
  ) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-summary-test-'))
    const input = path.join(root, 'input')
    const database = path.join(root, 'compile_commands.json')
    const profile = path.join(root, 'profile.json')
    try {
      fs.mkdirSync(input)
      fs.writeFileSync(path.join(input, 'callbacks.h'), files['callbacks.h'] + '\n')
      const commands = Object.entries(files).filter(([name]) => name.endsWith('.c')).map(([name, body]) => {
        const file = path.join(input, name)
        fs.writeFileSync(file, '#include "callbacks.h"\n' + body + '\n')
        return { directory: input, file, arguments: [driverPath, '-c', file] }
      })
      fs.writeFileSync(database, JSON.stringify(commands))
      const entries = commands.map(c => ({
        entryId: createHash('sha256').update(JSON.stringify([input, c.file, c.arguments])).digest('hex'),
        domainId: 'callbacks',
      }))

      function scan(workers: number, reverse = false) {
        const report = path.join(root, `report-${workers}-${reverse}`)
        const units = reverse ? [...entries].reverse() : entries
        fs.writeFileSync(profile, JSON.stringify({ version: 1, profileId: 'summaries', units }))
        const child = spawnSync(process.execPath, [
          '--import', 'tsx', 'src/main.ts', '--language', 'c-cpp', '--sourcePath', input,
          '--compileCommands', database, '--buildProfile', profile, '--workerCount', '4',
          '--astBackend', 'clang', '--nativeExtractor', 'required', '--nativeExtractorPath', helper,
          '--callgraphOnly', '--dumpAllCG', '--leanGraph', '--functionSummaries',
          '--backendWorkers', String(workers), '--report', report,
        ], { cwd: engine, encoding: 'utf8', timeout: 90_000 })
        assert.ifError(child.error)
        assert.strictEqual(child.status, 0, child.stderr + child.stdout)
        const manifest = JSON.parse(fs.readFileSync(path.join(report, 'analysis-manifest.json'), 'utf8'))
        assert.strictEqual(manifest.status, 'complete')
        assert.strictEqual(manifest.units.length, entries.length)
        const stats = manifest.domains[0].functionSummaries
        assert.strictEqual(stats.functions, expectedFunctions)
        const active = stats.workers.filter((w: any) => w.functions > 0)
        assert.strictEqual(active.reduce((sum: number, w: any) => sum + w.functions, 0), stats.functions)
        if (entries.length >= workers) {
          const contributed = new Set(active.map((w: any) => w.threadId))
          assert.strictEqual(contributed.size, Math.min(workers, os.availableParallelism()))
        }
        const { graph } = JSON.parse(fs.readFileSync(path.join(report, 'callgraph.json'), 'utf8')).domains[0]
        // Keep duplicate calls to the same target. Ignore synthetic and unresolved nodes.
        return Object.values<any>(graph.edges).flatMap(edge => {
          const from = graph.nodes[edge.sourceNodeId]?.funcDef
          const to = graph.nodes[edge.targetNodeId]?.funcDef
          if (!from || !to) return []
          assert.strictEqual(edge.callSite?.loc?.sourcefile, from.loc.sourcefile)
          return [`${from.name} -> ${path.basename(to.loc.sourcefile)}:${to.name}`]
        }).sort()
      }

      verify(scan)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }

  it('propagates callbacks across units and cycles independent of worker count and profile order', () => {
    withProject(sources, 13, scan => {
      const edges = scan(1)
      assert.deepStrictEqual(edges, [
        'run -> provider.c:handler', 'use_factory -> provider.c:factory', 'use_factory -> provider.c:local',
        'left -> dispatch.c:local', 'right -> provider.c:local', 'right -> provider.c:local',
        'submit -> forward.c:relay', 'relay -> register.c:install', 'submit -> forward.c:cycle_a',
        'cycle_a -> register.c:cycle_b', 'cycle_b -> forward.c:cycle_a',
        'cycle_a -> provider.c:local', 'cycle_b -> provider.c:local',
      ].sort())
      assert.deepStrictEqual(scan(4), edges)
      assert.deepStrictEqual(scan(4, true), edges)
    })
  })

  it('distinguishes typed fields, table indices and local overwrites, including pointer stores', () => {
    withProject({
      'callbacks.h': `typedef void (*Callback)(void);
typedef struct Record { Callback fn; } Alias;
struct Other { Callback fn; };
void put(Alias *, Callback);`,
      'fields.c': `void put(Alias *r, Callback f) { r->fn = f; }
void read_alias(struct Record *r) { r->fn(); }
void read_other(struct Other *r) { r->fn(); }`,
      'writers.c': `static void handler(void) {}
static void other(void) {}
void init(Alias *a, struct Other *b) { put(a, handler); b->fn = other; }
static Callback table[] = { handler, other };
void first(void) { table[0](); }
void indexed(unsigned i) { table[i](); }
void once(void) { Callback f = handler; do { f(); } while (0); if (0) other(); }
void strong(void) { Callback f = other; f = handler; f(); }
void indirect(void) { Callback f = other; Callback *p = &f; Callback **pp = &p; **pp = handler; f(); }`,
    }, 11, scan => {
      assert.deepStrictEqual(scan(4), [
        'init -> fields.c:put', 'read_alias -> writers.c:handler', 'read_other -> writers.c:other',
        'first -> writers.c:handler', 'indexed -> writers.c:handler', 'indexed -> writers.c:other',
        'once -> writers.c:handler', 'strong -> writers.c:handler', 'indirect -> writers.c:handler',
      ].sort())
    })
  })

  it('narrows immutable records by a constant index and a matching conditional guard', () => {
    withProject({
      'callbacks.h': 'typedef void (*Callback)(void); struct Row { Callback fn; };',
      'table.c': `static void a(void) {}
static void b(void) {}
static const struct Row choices[] = {{ a }, { b }};
void pick(unsigned i) { i == 0 ? a() : choices[i].fn(); }
void known(void) { choices[1].fn(); }`,
    }, 4, scan => {
      const edges = ['known -> table.c:b', 'pick -> table.c:a', 'pick -> table.c:b']
      assert.deepStrictEqual(scan(1), edges)
      assert.deepStrictEqual(scan(4), edges)
    })
  })

  it('propagates an actual and a returned callback after discovering an indirect callee', () => {
    withProject({
      'callbacks.h': `typedef void (*Callback)(void);
typedef Callback (*Mapper)(Callback);
Mapper make(void);`,
      'consumer.c': `static void done(void) {}
void consume(void) { Mapper f = make(); Callback g = f(done); g(); }`,
      'provider.c': `static Callback relay(Callback f) { return f; }
Mapper make(void) { return relay; }`,
    }, 4, scan => {
      assert.deepStrictEqual(scan(4), [
        'consume -> consumer.c:done', 'consume -> provider.c:make', 'consume -> provider.c:relay',
      ])
    })
  })

  it('handles unknown array stores and avoids a back edge for a single pass', () => {
    withProject({
      'callbacks.h': 'typedef void (*Callback)(void);',
      'array.c': `static void a(void) {}
static void b(void) {}
static void c(void) {}
void store(unsigned i) { Callback t[2] = {a,b}; t[i] = c; t[0](); }
void fresh(void) { Callback t[2]; t[0] = b; t[0](); }
void pass(void) { Callback f = a; do { f(); f = b; } while (0); f(); }`,
    }, 6, scan => {
      assert.deepStrictEqual(scan(4), [
        'fresh -> array.c:b', 'pass -> array.c:a', 'pass -> array.c:b', 'store -> array.c:a', 'store -> array.c:c',
      ])
    })
  })

  it('resolves forward references in static callback initializers without merging local targets', () => {
    const unit = (name: string) => `static void handle(void);
static void (*const hook)(void) = handle;
void ${name}(void) { hook(); handle(); }
static void handle(void) {}`
    withProject({ 'callbacks.h': '', 'first.c': unit('first'), 'second.c': unit('second') }, 4, scan => {
      const expected = ['first -> first.c:handle', 'first -> first.c:handle',
        'second -> second.c:handle', 'second -> second.c:handle']
      assert.deepStrictEqual(scan(1), expected)
      assert.deepStrictEqual(scan(4, true), expected)
    })
  })

  it('keeps callback identities when repeated header layouts are shared by compiler slots', () => {
    const files: Record<string, string> = {
      'callbacks.h': `typedef void (*Callback)(void);
typedef struct Ops { struct Nested { unsigned mode; } child; Callback invoke; } Ops;`,
    }
    const expected: string[] = []
    for (let i = 0; i < 13; i++) {
      files[`u${i}.c`] = `static void target(void) {}
static const Ops ops = {{0}, target};
void call${i}(void) { ops.invoke(); }`
      expected.push(`call${i} -> u${i}.c:target`)
    }
    withProject(files, 26, scan => {
      assert.deepStrictEqual(scan(4), expected.sort())
      assert.deepStrictEqual(scan(1, true), expected)
    })
  })
})
