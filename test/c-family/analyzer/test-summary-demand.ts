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

// An annotation names all possible callees on that line. Checking each site
// separately catches stale results shared by calls to the same setter.
const source = `typedef void (*Fn)(void);
static void red(void) {}
static void blue(void) {}
static void green(void) {}

void equal_guard(int n) {
  Fn f = red;
  if (n == 7) f = blue;
  if (n != 7)
    f(); // targets equal_guard red
  else
    f(); // targets equal_guard blue
}

typedef struct Box { Fn cb; } Box;
typedef struct Window { Box widget; } Window;
void nested(int enabled) {
  Window view;
  view.widget.cb = red;
  if (enabled) view.widget.cb = blue;
  if (enabled)
    view.widget.cb(); // targets nested blue
  else
    view.widget.cb(); // targets nested red
}

void independent(int mode, int urgent) {
  Fn f = red;
  if (mode == 2) {
    f = blue;
    if (urgent) f = green;
  }
  if (mode == 2)
    f(); // targets independent blue green
}

static void set(Box *out, Fn f) { out->cb = f; }
void replace(void) {
  Box box;
  set(&box, red);
  box.cb(); // targets replace red
  set(&box, blue);
  box.cb(); // targets replace blue
}

void install(int enabled) {
  Box box;
  set(&box, red);
  if (enabled) set(&box, blue);
  if (enabled)
    box.cb(); // targets install blue
  else
    box.cb(); // targets install red
}

void optional(int enabled) {
  Box box;
  set(&box, red);
  if (enabled) set(&box, blue);
  box.cb(); // targets optional blue red
}

void reassigned(int n, int replacement) {
  Fn f = red;
  if (n == 7) f = blue;
  n = replacement;
  if (n != 7)
    f(); // targets reassigned blue red
}

extern int poll_event(void);
void unknown(void) {
  Fn f = red;
  if (poll_event()) f = blue;
  if (poll_event())
    f(); // targets unknown blue red
}
static void guarded(int active, Fn callback) {
  if (active)
    callback(); // targets guarded blue
}
void first(void) { guarded(1, blue); }
void second(void) { guarded(0, red); }

struct Frame { Fn next; };
struct Stack { struct Frame *top; };
static void activate(struct Stack *stack, struct Frame *frame) { stack->top = frame; }
static void resume_top(struct Stack *stack) {
  stack->top->next(); // targets resume_top blue
}
static void complete_outer(struct Stack *stack) {
  stack->top->next(); // targets complete_outer red
}
void change_frame(void) {
  struct Stack state;
  struct Frame outer = { red }, inner = { blue };
  activate(&state, &outer);
  struct Frame *saved = state.top;
  activate(&state, &inner);
  resume_top(&state);
  activate(&state, saved);
  complete_outer(&state);
}

void narrow(int n) {
  Fn f = red;
  if (n == 0) f = blue;
  unsigned char small = n;
  if (!small)
    f(); // targets narrow blue red
}

void backwards(int n) {
  Fn f = red;
again:
  f(); // targets backwards blue red
  if (n) { n = 0; f = blue; goto again; }
}

static Fn get_red(void) { return red; }
static Fn get_blue(void) { return blue; }
void downstream(int n) {
  Fn (*get)(void) = get_red;
  if (n == 4) get = get_blue;
  if (n != 4) {
    Fn result = get(); // targets downstream get_red
    result(); // targets downstream red
  }
}

void many(int a, int b, int c, int d, int e, int g, int h, int i, int j, int k) {
  Fn f = red;
  if (a) f = blue;
  if (b) f = red;
  if (c) f = blue;
  if (d) f = red;
  if (e) f = blue;
  if (g) f = red;
  if (h) f = blue;
  if (i) f = red;
  if (j) f = blue;
  if (k) f = red;
  f(); // targets many blue red
}

static void escaped(int active, Fn callback) {
  if (active)
    callback(); // targets escaped blue red
}
void by_address(void) {
  void (*use)(int, Fn) = escaped;
  escaped(0, red);
  escaped(1, blue);
  use(1, red);
}

void partial_path(int n) {
  Fn f = red;
  if (n) f = blue;
  else poll_event();
  f(); // targets partial_path blue red
}

`

function analyze(root: string, workers: number) {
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
    '--report',
    report,
  ]
  execFileSync(process.execPath, args, { cwd: engine, timeout: 90_000 })
  const manifest = JSON.parse(fs.readFileSync(path.join(report, 'analysis-manifest.json'), 'utf8'))
  assert.strictEqual(manifest.status, 'complete')
  assert.strictEqual(manifest.functionSummaries, true)
  const stats = manifest.domains[0].functionSummaries.replay
  assert.ok(stats.refined > 0 && stats.callerQueries > 0)
  assert.ok(stats.unsupported > 0 && stats.budget > 0)
  assert.strictEqual(stats.ambiguous, stats.refined + stats.unchanged + stats.unsupported + stats.budget)
  assert.strictEqual(stats.rerun, true)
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

describe('Demand-driven C summary refinement', function () {
  this.timeout(200_000)
  const runs = new Map<number, Map<string, string[]>>()
  before(function () {
    if (!fs.existsSync(helper)) this.skip()
    const { driverPath } = JSON.parse(execFileSync(helper, ['--capabilities'], { encoding: 'utf8' }))
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-summary-demand-'))
    try {
      const input = path.join(root, 'input')
      const file = path.join(input, 'demand.c')
      fs.mkdirSync(input)
      fs.writeFileSync(file, source)
      const args = [driverPath, '-c', file]
      const entryId = createHash('sha256')
        .update(JSON.stringify([input, file, args]))
        .digest('hex')
      const profile = { version: 1, profileId: 'demand', units: [{ entryId, domainId: 'demand' }] }
      fs.writeFileSync(
        path.join(root, 'compile_commands.json'),
        JSON.stringify([{ directory: input, file, arguments: args }])
      )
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
