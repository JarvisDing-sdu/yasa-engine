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

const source = `typedef void (*Fn)(void);
static void red(void) {}
static void blue(void) {}
static void green(void) {}

typedef struct Ops { Fn run; } Ops;
typedef struct Channel { Ops ops; } Channel;
typedef struct View { Channel *channel; } View;
static Fn get(View *v) { return v->channel->ops.run; }

void nested(int flag) {
  Channel a, b, c;
  a.ops.run = red;
  b.ops.run = blue;
  c.ops.run = green;
  View x, y, z;
  x.channel = &a;
  y.channel = &b;
  z.channel = &c;
  x.channel->ops.run(); // targets nested red
  y.channel->ops.run(); // targets nested blue
  Fn first = get(&x);
  Fn second = get(&y);
  first(); // targets nested red
  second(); // targets nested blue
  View selected;
  selected.channel = flag ? &a : &b;
  selected.channel->ops.run(); // targets nested blue red
  z.channel->ops.run(); // targets nested green
}

typedef struct Slot { Fn call; } Slot;
typedef struct Owner { Slot *slot; } Owner;
static void attach(Owner *o, Slot *s) { o->slot = s; }
static void set(Owner *o, Fn f) { o->slot->call = f; }

void installed(int change) {
  Slot a, b;
  Owner x, y;
  attach(&x, &a);
  attach(&y, &b);
  set(&x, red);
  set(&y, blue);
  if (change) set(&x, green);
  a.call(); // targets installed green red
  b.call(); // targets installed blue
  x.slot->call(); // targets installed green red
  y.slot->call(); // targets installed blue
}

static Channel *extract(View *v) { return v->channel; }
static Channel *forward(View *v) { return extract(v); }
void returned(void) {
  Channel a = {{ red }}, b = {{ blue }};
  View left = { &a }, right = { &b };
  Channel *first = extract(&left);
  Channel *second = forward(&right);
  first->ops.run(); // targets returned red
  second->ops.run(); // targets returned blue
  View current;
  current.channel = &a;
  current.channel->ops.run(); // targets returned red
  current.channel = &b;
  current.channel->ops.run(); // targets returned blue
}

struct Table { Fn fire; };
static const struct Table ordinary = { red }, alternate = { blue };
static const struct Table *active = &ordinary;
static void change(const struct Table *other) {
  if (active != &alternate) return;
  active = other;
}
struct Client { const struct Table *methods; };
void install(struct Client *client) { client->methods = active; }
void stable(struct Client *client) {
  change(&ordinary);
  active->fire(); // targets stable red
  client->methods->fire(); // targets stable red
}

struct Choices { Fn send; };
static const struct Choices one = { red }, two = { blue };
static const struct Choices *choice = &one;
void mutable(int flag) {
  if (flag) choice = &two;
  choice->send(); // targets mutable blue red
}

struct Handler { Fn apply; };
struct Box { struct Handler *handler; };
static void replace(struct Box *out, struct Box other) { *out = other; }
void overwritten(int flag) {
  struct Handler a = { red }, b = { blue };
  struct Box box = { &a }, other = { &b };
  if (flag) replace(&box, other);
  box.handler->apply(); // targets overwritten blue red
}

struct Record { Fn execute; };
struct Wrapper { struct Record *item; };
void escaped(int flag) {
  struct Record a = { red }, b = { blue };
  struct Wrapper w = { &a };
  struct Record **alias = &w.item;
  if (flag) *alias = &b;
  w.item->execute(); // targets escaped blue red
}

struct Event { Fn resume; };
void nullable(int flag) {
  struct Event event;
  event.resume = red;
  if (flag) event.resume = blue;
  else event.resume = ((void *)0);
  if (event.resume)
    event.resume(); // targets nullable blue
}
void uncertain(Fn f, int flag) {
  struct Event event;
  event.resume = red;
  if (flag) event.resume = f;
  if (event.resume)
    event.resume(); // targets uncertain blue red
}
void supply(int flag) { uncertain(blue, flag); }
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

describe('C summary contexts through pointer-valued fields', function () {
  this.timeout(200_000)
  const runs = new Map<number, Map<string, string[]>>()
  before(function () {
    if (!fs.existsSync(helper)) this.skip()
    const { driverPath } = JSON.parse(execFileSync(helper, ['--capabilities'], { encoding: 'utf8' }))
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-summary-context-'))
    try {
      const input = path.join(root, 'input')
      const file = path.join(input, 'context.c')
      fs.mkdirSync(input)
      fs.writeFileSync(file, source)
      const args = [driverPath, '-c', file]
      const entryId = createHash('sha256')
        .update(JSON.stringify([input, file, args]))
        .digest('hex')
      const profile = { version: 1, profileId: 'context', units: [{ entryId, domainId: 'context' }] }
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
