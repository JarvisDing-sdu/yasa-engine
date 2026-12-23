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

// One indirect call per function. Check the complete target set, including
// cases where a stale constant would silently remove a valid callback.
const source = `typedef void (*Fn)(void);
void a(void) {}
void b(void) {}
void c(void) {}

void local_index(void) {
  Fn items[] = {a, b};
  int index = 0;
  items[index]();
}
void known_case(void) {
  int mode = 1;
  Fn f = b;
  switch (mode) {
    case 1: f = a; break;
    default: f = b; break;
  }
  f();
}
void merged_exits(int mode) {
  Fn f = c;
  switch (mode) {
    case 1: f = a; break;
    case 2: f = b; break;
    default: f = a; break;
  }
  f();
}
void fallthrough(int mode) {
  Fn f = c;
  switch (mode) {
    case 1: f = a;
    case 2: f(); break;
    default: break;
  }
}
void no_default(int mode) {
  Fn f = a;
  switch (mode) {
    case 1: f = b; break;
  }
  f();
}
void returned_case(int mode) {
  Fn f = a;
  switch (mode) {
    case 1: f = b; return;
  }
  f();
}
void branch_index(int change) {
  Fn items[] = {a, b};
  int index = 0;
  if (change) index = 1;
  items[index]();
}
void loop_index(unsigned n) {
  Fn items[] = {a, b};
  int index = 0;
  while (n) {
    index = 1;
    --n;
  }
  items[index]();
}

void reassigned_index(void) {
  Fn items[] = {a, b};
  int index = 0;
  index = 1;
  items[index]();
}
void shadow_index(void) {
  Fn items[] = {a, b};
  int index = 0;
  { int index = 1; (void)index; }
  items[index]();
}
void changed_index(int change) {
  Fn items[] = {a, b};
  int index = 0;
  if (change) ++index;
  items[index]();
}
void escaped_index(int change) {
  Fn items[] = {a, b};
  int index = 0;
  int *p = &index;
  *p = change ? 1 : 0;
  items[index]();
}
void constant_join(int change) {
  Fn items[] = {a, b};
  int index;
  if (change) index = 1; else index = 1;
  items[index]();
}
void dead_loop(void) {
  Fn items[] = {a, b};
  int index = 0;
  while (0) index = 1;
  items[index]();
}
void loop_exit(unsigned n, int stop) {
  Fn f = a;
  while (n--) {
    if (!stop) { f = b; continue; }
    f = c;
    break;
  }
  f();
}
void nested_break(int mode) {
  Fn f = a;
  do {
    switch (mode) {
      case 1: f = b; continue;
      default: f = c; break;
    }
    f = a;
  } while (0);
  f();
}
void backward_join(int mode) {
  Fn f = a;
  if (mode) goto later;
  goto done;
earlier:
  f = b;
done:
  f();
  return;
later:
  goto earlier;
}
void nested_case(int mode) {
  Fn f = c;
  switch (mode) {
    case 1: { f = a; case 2: f = b; break; }
    default: return;
  }
  f();
}
`

const expected: Record<string, string[]> = {
  local_index: ['a'],
  known_case: ['a'],
  merged_exits: ['a', 'b'],
  // Reaching case 2 from case 1 carries a, jumping there directly carries c.
  fallthrough: ['a', 'c'],
  no_default: ['a', 'b'],
  returned_case: ['a'],
  branch_index: ['a', 'b'],
  loop_index: ['a', 'b'],
  reassigned_index: ['b'],
  shadow_index: ['a'],
  changed_index: ['a', 'b'],
  escaped_index: ['a', 'b'],
  constant_join: ['b'],
  dead_loop: ['a'],
  loop_exit: ['a', 'b', 'c'],
  nested_break: ['a', 'b'],
  backward_join: ['a', 'b'],
  nested_case: ['b'],
}

function collect(program: string, allowPartial = false) {
  const runs = new Map<number, Map<string, string[]>>()
  const { driverPath } = JSON.parse(execFileSync(helper, ['--capabilities'], { encoding: 'utf8' }))
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-summary-flow-'))
  try {
    const input = path.join(root, 'input')
    const file = path.join(input, 'flow.c')
    const database = path.join(root, 'compile_commands.json')
    const profile = path.join(root, 'profile.json')
    fs.mkdirSync(input)
    fs.writeFileSync(file, program)
    const args = [driverPath, '-c', file]
    const entryId = createHash('sha256').update(JSON.stringify([input, file, args])).digest('hex')
    fs.writeFileSync(database, JSON.stringify([{ directory: input, file, arguments: args }]))
    fs.writeFileSync(profile, JSON.stringify({ version: 1, profileId: 'flow', units: [{ entryId, domainId: 'flow' }] }))

    for (const workers of [1, 4]) {
      const report = path.join(root, `report-${workers}`)
      const child = spawnSync(process.execPath, [
        '--import', 'tsx', 'src/main.ts', '--language', 'c-cpp', '--sourcePath', input,
        '--compileCommands', database, '--buildProfile', profile, '--report', report,
        '--astBackend', 'clang', '--nativeExtractor', 'required', '--nativeExtractorPath', helper,
        '--callgraphOnly', '--dumpAllCG', '--leanGraph', '--functionSummaries', '--backendWorkers', String(workers),
      ], { cwd: engine, encoding: 'utf8', timeout: 90_000 })
      assert.ifError(child.error)
      assert.ok(child.status === 0 || (allowPartial && child.status === 2), child.stderr + child.stdout)
      const manifest = JSON.parse(fs.readFileSync(path.join(report, 'analysis-manifest.json'), 'utf8'))
      assert.strictEqual(manifest.status, child.status === 0 ? 'complete' : 'partial')
      assert.strictEqual(manifest.functionSummaries, true)
      const { graph } = JSON.parse(fs.readFileSync(path.join(report, 'callgraph.json'), 'utf8')).domains[0]
      const targets = new Map<string, string[]>()
      for (const edge of Object.values<any>(graph.edges)) {
        const caller = graph.nodes[edge.sourceNodeId]?.funcDef?.name
        const callee = graph.nodes[edge.targetNodeId]?.funcDef?.name
        if (!caller) continue
        const names = targets.get(caller) || []
        names.push(callee || '<unresolved>')
        targets.set(caller, names)
      }
      runs.set(workers, targets)
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
  return runs
}

describe('C summary control flow', function () {
  this.timeout(200_000)
  let runs: ReturnType<typeof collect>
  before(function () {
    if (!fs.existsSync(helper)) this.skip()
    runs = collect(source)
  })

  for (const [caller, names] of Object.entries(expected)) {
    it(`resolves the exact targets of ${caller} with one and four workers`, () => {
      for (const [workers, targets] of runs)
        assert.deepStrictEqual(targets.get(caller)?.sort(), names, `${caller}, ${workers} worker(s)`)
    })
  }

  it('keeps all label entries when Clang cannot resolve a computed goto', () => {
    const jumps = collect(`void a(void) {} void b(void) {}
      void dispatch(unsigned op) {
        void *labels[] = {&&first, &&second};
        goto *labels[op & 1];
        first: a(); return;
        second: b(); return;
      }`, true)
    for (const [workers, targets] of jumps)
      assert.deepStrictEqual(targets.get('dispatch')?.sort(), ['a', 'b'], workers + ' workers')
  })
})
