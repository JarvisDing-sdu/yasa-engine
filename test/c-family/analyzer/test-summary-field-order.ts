import * as assert from 'assert'
import { execFileSync } from 'child_process'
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

// Check each source line separately. A caller-level union cannot tell whether
// the second assignment incorrectly changed the result of the first read.
const source = `typedef void (*Fn)(void);
typedef struct Item { Fn cb; } Item;
void red(void) {}
void blue(void) {}
void green(void) {}

void overwrite(void) {
  Item item;
  item.cb = red;
  item.cb = blue;
  item.cb(); // targets overwrite blue
}

void snapshot(void) {
  Item item;
  item.cb = red;
  Fn first = item.cb;
  item.cb = blue;
  first(); // targets snapshot red
}

void ordered(void) {
  Item item;
  item.cb = red;
  item.cb(); // targets ordered red
  item.cb = blue;
  item.cb(); // targets ordered blue
}

void separate(void) {
  Item a, b;
  a.cb = red;
  b.cb = green;
  a.cb = blue;
  a.cb(); // targets separate blue
  b.cb(); // targets separate green
}

void both_arms(int flag) {
  Item item;
  item.cb = red;
  if (flag) item.cb = blue;
  else item.cb = green;
  item.cb(); // targets both_arms blue green
}

void one_arm(int flag) {
  Item item;
  item.cb = red;
  if (flag) item.cb = blue;
  item.cb(); // targets one_arm blue red
}

void via_alias(int flag) {
  Item item;
  item.cb = red;
  Item *p = &item;
  if (flag) p->cb = blue;
  item.cb(); // targets via_alias blue red
}

static void set_blue(Item *p) { p->cb = blue; }
void via_call(int flag) {
  Item item;
  item.cb = red;
  if (flag) set_blue(&item);
  item.cb(); // targets via_call blue red
}

void copied_record(void) {
  Item item;
  item.cb = red;
  Item copy = item;
  item.cb = blue;
  copy.cb(); // targets copied_record red
  item.cb(); // targets copied_record blue
}

void private_pointer(void) {
  Item item;
  Item *p = &item;
  item.cb = red;
  p->cb = blue;
  item.cb(); // targets private_pointer blue
}

void escaped_pointer(int flag) {
  Item item;
  Item *p = &item;
  item.cb = red;
  if (flag) set_blue(p);
  item.cb(); // targets escaped_pointer blue red
}

void repeated_guard(int k) {
  Fn cb = red;
  if (k) cb = blue;
  if (k) {
    cb(); // targets repeated_guard blue
  }
}

void changed_guard(int k, int other) {
  Fn cb = red;
  if (k) cb = blue;
  k = other;
  if (k) {
    cb(); // targets changed_guard blue red
  }
}

void local_sum(void) {
  int x = 1;
  Fn cb = red;
  if (x + 1 == 2) cb = blue;
  cb(); // targets local_sum blue
}

void local_mask(void) {
  int flags = 5;
  Fn cb = red;
  if (flags & 4) cb = blue;
  cb(); // targets local_mask blue
}

void escaped_mask(int value) {
  int flags = 5;
  int *p = &flags;
  *p = value;
  Fn cb = red;
  if (flags & 4) cb = blue;
  cb(); // targets escaped_mask blue red
}
`

const tagged = `typedef int (*Fn)(void);
struct Op { Fn action; };

static int red(void) { return 10; }
static int blue(void) { return 20; }
static int green(void) { return 30; }

static const struct Op tab_red = { red };
static const struct Op tab_blue = { blue };
static const struct Op tab_green = { green };

struct Entry {
  const struct Op *ops;
  int kind;
  struct Entry *next;
};

static void init(struct Entry *e, const struct Op *ops, int kind) {
  e->ops = ops;
  e->kind = kind;
}

void configure(struct Entry *a, struct Entry *b, struct Entry *c) {
  init(a, &tab_red, 1);
  init(b, &tab_blue, 1);
  init(c, &tab_green, 2);
}

int dispatch_one(struct Entry *e) {
  if (e->kind == 1)
    return e->ops->action(); // targets dispatch_one blue red
  return -1;
}

int dispatch_two(struct Entry *e) {
  if (e->kind == 2)
    return e->ops->action(); // targets dispatch_two green
  return -1;
}

int seek_one(struct Entry *e) {
  while (e && e->kind != 1)
    e = e->next;
  return e ? e->ops->action() : -1; // targets seek_one blue red
}

int dispatch_any(struct Entry *e) {
  return e->ops->action(); // targets dispatch_any blue green red
}

struct DynamicEntry {
  const struct Op *ops;
  int kind;
};

static void init_dynamic(struct DynamicEntry *e, const struct Op *ops, int kind) {
  e->ops = ops;
  e->kind = kind;
}

void configure_dynamic(struct DynamicEntry *a, struct DynamicEntry *b,
                       struct DynamicEntry *c, int kind) {
  init_dynamic(a, &tab_red, 1);
  init_dynamic(b, &tab_blue, 1);
  init_dynamic(c, &tab_green, kind);
}

int dispatch_dynamic(struct DynamicEntry *e) {
  if (e->kind == 1)
    return e->ops->action(); // targets dispatch_dynamic blue green red
  return -1;
}

struct Mutable { const struct Op *ops; int kind; };

static void init_mutable(struct Mutable *e, const struct Op *ops, int kind) {
  e->ops = ops;
  e->kind = kind;
}

void setup_mutable(struct Mutable *a, struct Mutable *b, struct Mutable *c) {
  init_mutable(a, &tab_red, 1);
  init_mutable(b, &tab_blue, 1);
  init_mutable(c, &tab_green, 2);
}

int dispatch_retagged(struct Mutable *e) {
  e->kind = 1;
  if (e->kind == 1)
    return e->ops->action(); // targets dispatch_retagged blue green red
  return -1;
}

int stopped_early(struct Entry *e, int stop) {
  while (e && e->kind != 1) {
    if (stop) break;
    e = e->next;
  }
  return e ? e->ops->action() : -1; // targets stopped_early blue green red
}
`

function analyze(root: string, workers: number): Map<string, string[]> {
  const report = path.join(root, `report-${workers}`)
  const args = [
    '--import',
    'tsx',
    'src/main.ts',
    '--language',
    'c-cpp',
    '--sourcePath',
    path.join(root, 'input'),
    '--compileCommands',
    path.join(root, 'compile_commands.json'),
    '--buildProfile',
    path.join(root, 'profile.json'),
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
  ]
  execFileSync(process.execPath, args, { cwd: engine, timeout: 90_000 })
  const manifest = JSON.parse(fs.readFileSync(path.join(report, 'analysis-manifest.json'), 'utf8'))
  assert.strictEqual(manifest.status, 'complete')
  assert.strictEqual(manifest.functionSummaries, true)
  assert.strictEqual(manifest.units[0].frontend.actual, 'native')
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
  return targets
}

function checkFixture(title: string, source: string) {
  describe(title, function () {
    this.timeout(200_000)
    const runs = new Map<number, Map<string, string[]>>()
    before(function () {
      if (!fs.existsSync(helper)) this.skip()
      const { driverPath } = JSON.parse(execFileSync(helper, ['--capabilities'], { encoding: 'utf8' }))
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-summary-field-order-'))
      try {
        const input = path.join(root, 'input')
        const file = path.join(input, 'fields.c')
        fs.mkdirSync(input)
        fs.writeFileSync(file, source)
        const args = [driverPath, '-c', file]
        const entryId = createHash('sha256')
          .update(JSON.stringify([input, file, args]))
          .digest('hex')
        const profile = { version: 1, profileId: 'fields', units: [{ entryId, domainId: 'fields' }] }
        const database = [{ directory: input, file, arguments: args }]
        fs.writeFileSync(path.join(root, 'compile_commands.json'), JSON.stringify(database))
        fs.writeFileSync(path.join(root, 'profile.json'), JSON.stringify(profile))
        for (const workers of [1, 4]) runs.set(workers, analyze(root, workers))
      } finally {
        fs.rmSync(root, { recursive: true, force: true })
      }
    })

    source.split('\n').forEach((line, index) => {
      const [, annotation] = line.split('// targets ')
      if (!annotation) return
      const [caller, ...expected] = annotation.trim().split(/\s+/)
      const key = `${caller}:${index + 1}`
      it(`resolves the exact callback set at ${key}`, () => {
        for (const [workers, graph] of runs) {
          assert.deepStrictEqual(graph.get(key)?.sort(), expected.sort(), `${key}, ${workers} worker(s)`)
        }
      })
    })
  })
}
checkFixture('C summary field updates in execution order', source)
checkFixture('C summary dispatch through tagged tables', tagged)
