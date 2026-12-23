import * as assert from 'assert'
import { execFileSync, spawnSync } from 'child_process'
import { createHash } from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { before, describe, it } from 'mocha'

const engine = path.resolve(__dirname, '../../..')
const helper = path.resolve(
  process.env.YASA_NATIVE_TEST_HELPER ||
    process.env.YASA_NATIVE_CLANG_EXTRACTOR ||
    path.join(engine, 'native/clang-extractor/build/yasa-clang-extractor')
)

// Each annotation gives a caller and the complete set of possible target names
// at that source line. Keep all indirect calls on distinct lines, including
// pairs in the same function that would be indistinguishable in a caller graph.
const source = `typedef void (*Fn)(void);
typedef struct Stream { Fn get; } Stream;
typedef struct Pair { Stream left; Stream right; } Pair;
void hello(void) {}
void bye(void) {}
void other(void) {}

void separate(void) {
  Stream a, b;
  a.get = hello;
  b.get = bye;
  a.get(); // targets separate hello
  b.get(); // targets separate bye
}

void alias(void) {
  Stream a, b;
  Stream *p = &a;
  Stream *q = p;
  b.get = other;
  q->get = hello;
  a.get(); // targets alias hello
  p->get(); // targets alias hello
}

void nested(void) {
  Pair p;
  p.left.get = hello;
  p.right.get = bye;
  p.left.get(); // targets nested hello
  p.right.get(); // targets nested bye
}

static void init(Stream *s, Fn callback) { s->get = callback; }
static void forward_init(Stream *s, Fn callback) { init(s, callback); }

void by_init(void) {
  Stream a, b;
  init(&a, hello);
  init(&b, bye);
  a.get(); // targets by_init hello
  b.get(); // targets by_init bye
}

void by_wrapper(void) {
  Pair p;
  forward_init(&p.left, bye);
  forward_init(&p.right, other);
  p.left.get(); // targets by_wrapper bye
  p.right.get(); // targets by_wrapper other
}

static void invoke(Stream *s) {
  s->get(); // targets invoke bye hello
}
void shared_reader(int choice) {
  Stream a, b;
  init(&a, hello);
  init(&b, bye);
  if (choice) invoke(&a); else invoke(&b);
}

void conditional_read(int choice) {
  Stream a, b;
  a.get = hello;
  b.get = bye;
  Stream *s = choice ? &a : &b;
  s->get(); // targets conditional_read bye hello
}
void conditional_write(int change) {
  Stream s;
  s.get = hello;
  if (change) s.get = other;
  s.get(); // targets conditional_write hello other
}

static Fn id(Fn f) { return f; }
static Fn pass(Fn f) { return id(f); }
static Fn second(Fn unused, Fn f) { return f; }
static Fn choose(int flag, Fn x, Fn y) { return flag ? x : y; }

void returned(void) {
  Fn a = id(hello);
  Fn b = id(bye);
  a(); // targets returned hello
  b(); // targets returned bye
}
void wrapped(void) {
  Fn a = pass(bye);
  Fn b = pass(other);
  a(); // targets wrapped bye
  b(); // targets wrapped other
}
void reordered(void) {
  Fn a = second(hello, other);
  Fn b = second(other, bye);
  a(); // targets reordered other
  b(); // targets reordered bye
}
void selected(int flag) {
  Fn a = choose(flag, hello, bye);
  Fn b = choose(flag, bye, other);
  a(); // targets selected bye hello
  b(); // targets selected bye other
}

static Fn current;
static void remember(Fn f) { current = f; }
void global_write(int flag) {
  if (flag) remember(hello); else remember(other);
  current(); // targets global_write hello other
}
`

const aliases = `typedef void (*Fn)(void);
void hello(void) {}
void bye(void) {}
void other(void) {}

typedef struct Shared { Fn get; } Shared;
static Shared shared;
static Shared *alias = &shared;

void global_alias(int flag) {
  shared.get = hello;
  if (flag) alias->get = bye;
  shared.get(); // targets global_alias bye hello
}

typedef struct Slot { Fn get; } Slot;
typedef void (*Setter)(Slot *, Fn);
static void init(Slot *s, Fn fn) { s->get = fn; }
static void apply(Setter set, Slot *s, Fn fn) {
  set(s, fn); // targets apply init
}

void indirect_store(int flag) {
  Slot slot;
  init(&slot, hello);
  if (flag) apply(init, &slot, bye);
  slot.get(); // targets indirect_store bye hello
}

typedef struct Entry { Fn get; } Entry;

void dynamic_index(unsigned i) {
  Entry table[2];
  table[0].get = hello;
  table[1].get = bye;
  table[i & 1].get = other;
  table[0].get(); // targets dynamic_index hello other
  table[1].get(); // targets dynamic_index bye other
}

typedef struct Record { Fn get; } Record;
static Fn getter(Record *r) { return r->get; }

void field_result(void) {
  Record a, b;
  a.get = hello;
  b.get = bye;
  Fn first = getter(&a);
  Fn second = getter(&b);
  first(); // targets field_result hello
  second(); // targets field_result bye
}

typedef struct Item { Fn action; } Item;
typedef struct Holder { Item *value; } Holder;
void through_member(int flag) {
  Item a;
  Holder h;
  a.action = hello;
  h.value = &a;
  if (flag) h.value->action = bye;
  a.action(); // targets through_member bye hello
}

typedef struct Output { Fn callback; } Output;
static Fn forward(Fn f) { return f; }
static void store_result(Output *dest, Fn fn) { dest->callback = forward(fn); }
void result_into_member(void) {
  Output a, b;
  store_result(&a, hello);
  store_result(&b, other);
  a.callback(); // targets result_into_member hello
  b.callback(); // targets result_into_member other
}

`

function checkFixture(program: string) {
  const expected = program.split('\n').flatMap((line, i) => {
    const [, annotation] = line.split('// targets ')
    if (!annotation) return []
    const [caller, ...targets] = annotation.trim().split(/\s+/)
    return [{ caller, line: i + 1, targets: targets.sort() }]
  })

  const runs = new Map<number, Map<string, string[]>>()

  before(function () {
    if (!fs.existsSync(helper)) this.skip()
    const { driverPath } = JSON.parse(execFileSync(helper, ['--capabilities'], { encoding: 'utf8' }))
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-summary-memory-'))
    try {
      const input = path.join(root, 'input')
      const file = path.join(input, 'memory.c')
      const database = path.join(root, 'compile_commands.json')
      const profile = path.join(root, 'profile.json')
      fs.mkdirSync(input)
      fs.writeFileSync(file, program)
      const args = [driverPath, '-c', file]
      const entryId = createHash('sha256')
        .update(JSON.stringify([input, file, args]))
        .digest('hex')
      fs.writeFileSync(database, JSON.stringify([{ directory: input, file, arguments: args }]))
      fs.writeFileSync(
        profile,
        JSON.stringify({ version: 1, profileId: 'memory', units: [{ entryId, domainId: 'memory' }] })
      )

      for (const workers of [1, 4]) {
        const report = path.join(root, `report-${workers}`)
        const child = spawnSync(
          process.execPath,
          [
            '--import',
            'tsx',
            'src/main.ts',
            '--language',
            'c-cpp',
            '--sourcePath',
            input,
            '--compileCommands',
            database,
            '--buildProfile',
            profile,
            '--report',
            report,
            '--astBackend',
            'clang',
            '--nativeExtractor',
            'required',
            '--nativeExtractorPath',
            helper,
            '--callgraphOnly',
            '--dumpAllCG',
            '--leanGraph',
            '--functionSummaries',
            '--backendWorkers',
            String(workers),
          ],
          { cwd: engine, encoding: 'utf8', timeout: 90_000 }
        )
        assert.ifError(child.error)
        assert.strictEqual(child.status, 0, child.stderr + child.stdout)
        const manifest = JSON.parse(fs.readFileSync(path.join(report, 'analysis-manifest.json'), 'utf8'))
        assert.strictEqual(manifest.status, 'complete')
        assert.strictEqual(manifest.functionSummaries, true)
        const { graph } = JSON.parse(fs.readFileSync(path.join(report, 'callgraph.json'), 'utf8')).domains[0]
        const targets = new Map<string, string[]>()
        for (const edge of Object.values<any>(graph.edges)) {
          const caller = graph.nodes[edge.sourceNodeId]?.funcDef?.name
          const callee = graph.nodes[edge.targetNodeId]?.funcDef?.name
          const key = `${caller}:${edge.callSite?.loc?.start?.line}`
          const names = targets.get(key) || []
          names.push(callee || '<unresolved>')
          targets.set(key, names)
        }
        runs.set(workers, targets)
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  for (const { caller, line, targets } of expected) {
    const key = `${caller}:${line}`
    it(`resolves the exact callback set at ${key} with one and four workers`, () => {
      for (const [workers, graph] of runs) {
        assert.deepStrictEqual(graph.get(key)?.sort(), targets, `${key}, ${workers} worker(s)`)
      }
    })
  }
}

describe('C summary memory and parameter flow', function () {
  this.timeout(200_000)
  describe('object paths and call sites', () => checkFixture(source))
  describe('aliasing and returned fields', () => checkFixture(aliases))
})
