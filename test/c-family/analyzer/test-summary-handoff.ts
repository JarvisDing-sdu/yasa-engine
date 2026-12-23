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

interface Options {
  ordinary?: string
  publish?: string
  condition?: string
  beforePhase?: string
  beforeProtect?: string
  beforeForward?: string
  otherwise?: string
  after?: string
  write?: string
  extra?: string
  relay?: boolean
}

/** Generate one independent C program with two reads of the same callback.
 * @param options Registration and state changes for this link domain.
 * @returns {string} Code with an ordinary read and a guarded dispatch.
 */
function program(options: Options) {
  const {
    ordinary = 'if (mode) install(h, normal); else install(h, backup);',
    publish = 'publish(h, wake);',
    condition = 'f->flags & 4',
    after = '',
    beforePhase = '',
    otherwise = '',
    write = 'f->fn = cb;',
    extra = '',
    relay = false,
  } = options
  const transfer = relay
    ? `
#include <setjmp.h>
static jmp_buf env;
static void transfer(struct Host *h, int state) { longjmp(env, state); }
static void protect(struct Host *h, void (*work)(struct Host *)) {
  if (setjmp(env) == 0) {
    ${options.beforeForward ?? ''}
    (*work)(h);
  }
}`
    : ''
  const enter = relay
    ? `
static void enter(struct Host *h, int mode) {
  if (h->phase == 0) { (void)h; }
  else if (h->phase != 5) return;
  ${options.beforeProtect ?? ''}
  protect(h, consume);
}`
    : ''
  return `
struct Host;
extern void switch_slot(struct Host *);
typedef void (*Action)(struct Host *, int);
struct Frame { unsigned flags; Action fn; };
struct Host { int phase; struct Frame *current; };
static void normal(struct Host *h, int code) {}
static void backup(struct Host *h, int code) {}
static void wake(struct Host *h, int code) {}
static void retry(struct Host *h, int code) {}
${transfer}
static void install(struct Host *h, Action cb) {
  if (h->phase == 0) h->current->fn = cb;
}
static void inspect(struct Host *h) {
  struct Frame *f = h->current;
  if (f->fn) f->fn(h, 0);
}
static void publish(struct Host *h, Action cb) {
  struct Frame *f = h->current;
  ${beforePhase}
  h->phase = 5;
  if (${condition}) {
    ${write}
    ${relay ? 'transfer(h,5);' : ''}
  } ${otherwise}
}
static void consume(struct Host *h) {
  struct Frame *f = h->current;
  ${relay ? 'if (h->phase == 0) return; else' : 'if (h->phase == 5)'} {
    h->phase = 0;
    if (f->flags & 4) {
      if (f->fn) f->fn(h, 5);
    }
  }
}
${enter}
${extra}
void run(struct Host *h, struct Frame *spare, Action unknown, int mode) {
  h->phase = 0;
  ${ordinary}
  inspect(h);
  ${relay ? 'if (setjmp(env) != 0) { enter(h, mode); return; }' : ''}
  ${publish}
  ${after}
  ${relay ? '' : 'consume(h);'}
}
`
}

const switchSlot = 'switch_slot(h);'
const publishNull = 'publish(h, 0);'
const keep = ['backup', 'normal', 'wake']
const scenarios: [string, Options, string[]][] = [
  ['explicit null', { publish: publishNull }, []],
  ['single stale target', { ordinary: 'install(h, normal);', publish: publishNull }, []],
  ['non-null callback', {}, ['wake']],
  ['several callbacks', { publish: 'if (mode) publish(h, wake); else publish(h, retry);' }, ['retry', 'wake']],
  ['unknown callback', { publish: 'if (mode) publish(h, wake); else publish(h, unknown);' }, keep],
  ['escaped publisher', { extra: 'void (*escaped)(struct Host *, Action) = publish;' }, keep],
  ['different mask', { condition: 'f->flags & 2' }, keep],
  ['mask enabled in skipped branch', { otherwise: 'else { f->flags |= 4; }' }, keep],
  ['slot invalidated after load', { beforePhase: switchSlot }, keep],
  ['mask toggled after assignment', { write: 'f->fn = cb; f->flags ^= 4;' }, keep],
  ['mask incremented in alternate branch', { otherwise: 'else { f->flags += 4; }' }, keep],
  ['other frame', { after: 'h->current = spare;' }, keep],
  ['overwritten', { after: 'if (mode) h->current->fn = normal;' }, keep],
  ['unknown state', { publish: 'if (mode) h->phase = mode; else publish(h, wake);' }, keep],
  ['partial write', { write: 'if (f->flags & 2) f->fn = cb;' }, keep],
  ['unknown effects', { write: 'f->fn = cb; inspect(h);' }, keep],
  ['nonlocal slot invalidated after load', { relay: true, beforePhase: switchSlot }, keep],
  ['nonlocal transfer', { relay: true }, ['wake']],
  ['nonlocal null', { relay: true, publish: publishNull }, []],
  ['slot changed before forwarding', { relay: true, beforeForward: switchSlot }, keep],
  ['slot changed after state check', { relay: true, beforeProtect: 'if (mode) switch_slot(h);' }, keep],
  ['nonlocal mismatch', { relay: true, condition: 'f->flags & 8' }, keep],
]

interface Sites {
  consume: string[]
  inspect: string[]
}

/** Analyze all independent link domains in a single invocation.
 * @param root Directory containing generated source files and build metadata.
 * @param workers Number of backend workers.
 * @returns {Map<string, Sites>} Both call sites in each domain.
 */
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
  const { domains } = JSON.parse(fs.readFileSync(path.join(report, 'callgraph.json'), 'utf8'))

  const targets = new Map<string, Sites>()
  for (const { domainId, graph } of domains) {
    const sites: Sites = { consume: [], inspect: [] }
    for (const edge of Object.values<any>(graph.edges)) {
      const caller = graph.nodes[edge.sourceNodeId]?.funcDef?.name
      const target = graph.nodes[edge.targetNodeId]?.funcDef?.name || '<unresolved>'
      if (caller === 'consume') sites.consume.push(target)
      if (caller === 'inspect') sites.inspect.push(target)
    }
    sites.consume.sort()
    targets.set(domainId, sites)
  }
  return targets
}

describe('C summary callback handoff', function testHandoff() {
  this.timeout(200_000)
  const runs = new Map<number, Map<string, Sites>>()
  const cases = scenarios.map(([name, options, expected]) => ({
    id: name.replace(/ /g, '-'),
    source: program(options),
    expected,
  }))
  before(function prepare() {
    if (!fs.existsSync(helper)) this.skip()
    const { driverPath } = JSON.parse(execFileSync(helper, ['--capabilities'], { encoding: 'utf8' }))
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-summary-handoff-'))
    try {
      const input = path.join(root, 'input')
      fs.mkdirSync(input)
      const commands = cases.map(({ id, source }) => {
        const file = path.join(input, `${id}.c`)
        fs.writeFileSync(file, source)
        return { directory: input, file, arguments: [driverPath, '-c', file] }
      })
      const units = commands.map(({ file, arguments: args }, i) => ({
        entryId: createHash('sha256')
          .update(JSON.stringify([input, file, args]))
          .digest('hex'),
        domainId: cases[i].id,
      }))
      fs.writeFileSync(path.join(root, 'compile_commands.json'), JSON.stringify(commands))
      fs.writeFileSync(path.join(root, 'profile.json'), JSON.stringify({ version: 1, profileId: 'handoff', units }))
      for (const workers of [1, 4]) runs.set(workers, analyze(root, workers))
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  for (const { id, expected } of cases) {
    it(id, () => {
      for (const [workers, graph] of runs) {
        const result = graph.get(id)
        const context = `${id}, ${workers} worker(s)`
        assert.ok(result, `missing domain ${context}`)
        // A null-only writer keeps the call site with no internal target.
        assert.deepStrictEqual(result.consume, expected.length ? expected : ['<unresolved>'], context)
        assert.ok(result.inspect.includes('normal'), `discarded a live callback at an unrelated site in ${context}`)
      }
    })
  }
})
