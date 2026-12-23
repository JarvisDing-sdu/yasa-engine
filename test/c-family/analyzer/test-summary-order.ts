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

// Each domain is a separate program. Registering the same kind twice is
// legal, so equal ranks (including a second relay) must remain possible.
function program(compare = '<', relayRank = '3', extra = '', startup = '') {
  return `#include <stdlib.h>
struct Node;
struct Ops { void (*run)(struct Node *); };
struct Node { const struct Ops *ops; int rank; struct Node *link; };
static struct Node *head;

static void low(struct Node *x) {}
static void peer(struct Node *x) {}
static void high(struct Node *x) {}
static void relay(struct Node *x) {
  if (x->link)
    x->link->ops->run(x->link);
}
static const struct Ops low_ops = { low };
static const struct Ops relay_ops = { relay };
static const struct Ops peer_ops = { peer };
static const struct Ops high_ops = { high };
${extra}

static struct Node *configure(const struct Ops *ops, int rank) {
  struct Node *item = calloc(1, sizeof *item);
  if (!item) return NULL;
  item->ops = ops;
  item->rank = rank;
  return item;
}
static void insert(struct Node *item) {
  struct Node **p = &head;
  while (*p && (*p)->rank ${compare} item->rank)
    p = &(*p)->link;
  item->link = *p;
  *p = item;
}

void enqueue(int kind, int priority) {
  struct Node *item;
  switch (kind) {
    case 0: item = configure(&low_ops, 1); break;
    case 1: item = configure(&relay_ops, ${relayRank}); break;
    case 2: item = configure(&peer_ops, 3); break;
    case 3: item = configure(&high_ops, 5); break;
    ${startup}
    default: return;
  }
  if (item) insert(item);
}
void dispatch(void) {
  if (head) head->ops->run(head);
}
`
}

const all = ['high', 'low', 'peer', 'relay']
const ascending = ['high', 'peer', 'relay']
const scenarios = [
  { id: 'ascending', source: program(), expected: ascending },
  { id: 'descending', source: program('>'), expected: ['low', 'peer', 'relay'] },
  {
    id: 'shared',
    source: program(
      '<',
      '5',
      'static const struct Ops other_ops = { relay };',
      'case 4: item = configure(&other_ops, 2); break;'
    ),
    expected: ascending,
  },
  {
    id: 'unordered',
    source: program('<', '3', 'void splice(struct Node *x, struct Node *y) { x->link = y; }'),
    expected: all,
  },
  {
    id: 'mixed',
    source: program('<', '3', 'void redirect(struct Node *x, struct Node *y) { x->ops->run(y); }'),
    expected: all,
  },
  {
    id: 'conditional',
    source: program('<', 'priority ? 3 : 5'),
    expected: ascending,
  },
  {
    id: 'overwrite',
    source: program().replace('if (!item) return NULL;', 'if (!item) return NULL; if (rank == 1 && head) item = head;'),
    expected: all,
  },
  {
    id: 'methodEscape',
    source: program(
      '<',
      '3',
      'void redirect(struct Node *x, struct Node *y) { void (*call)(struct Node *)=x->ops->run; call(y); }'
    ),
    expected: all,
  },
  { id: 'dynamic', source: program('<', 'priority'), expected: all },
  { id: 'bitfield', source: program().replace('int rank;', 'signed int rank : 2;'), expected: all },
  {
    id: 'reconfigure',
    source: program().replace('calloc(1, sizeof *item)', 'head'),
    expected: all,
  },
  {
    id: 'escape',
    source: program('<', '3', 'static const struct Ops *saved;', 'case 4: item = configure(saved, 5); break;').replace(
      'item->rank = rank;',
      'item->rank = rank; saved = ops;'
    ),
    expected: all,
  },
  {
    id: 'mutate',
    source: program('<', '3', 'void retag(struct Node *item) { item->rank = 6; }'),
    expected: all,
  },
  {
    id: 'alias',
    source: program('<', '3', 'struct Node **out(struct Node *item) { return &item->link; }'),
    expected: all,
  },
  {
    id: 'forward',
    source: program()
      .replace(
        'static void relay(struct Node *x) {',
        'static void forward(struct Node *x) { if (x) x->ops->run(x); }\nstatic void relay(struct Node *x) {'
      )
      .replace('x->link->ops->run(x->link);', 'forward(x->link);'),
    expected: ascending,
  },
]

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
  const targets = new Map<string, string[]>()
  for (const { domainId, graph } of domains) {
    const names: string[] = []
    for (const edge of Object.values<any>(graph.edges)) {
      const caller = graph.nodes[edge.sourceNodeId]?.funcDef?.name
      if (caller === (domainId === 'forward' ? 'forward' : 'relay'))
        names.push(graph.nodes[edge.targetNodeId]?.funcDef?.name || '<unresolved>')
    }
    targets.set(domainId, names.sort())
  }
  return targets
}

describe('C summary dispatch through ordered lists', function () {
  this.timeout(200_000)
  const runs = new Map<number, Map<string, string[]>>()
  before(function () {
    if (!fs.existsSync(helper)) this.skip()
    const { driverPath } = JSON.parse(execFileSync(helper, ['--capabilities'], { encoding: 'utf8' }))
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-summary-order-'))
    try {
      const input = path.join(root, 'input')
      fs.mkdirSync(input)
      const commands = scenarios.map(({ id, source }) => {
        const file = path.join(input, id + '.c')
        fs.writeFileSync(file, source)
        return { directory: input, file, arguments: [driverPath, '-c', file] }
      })
      const units = commands.map(({ file, arguments: args }, i) => ({
        entryId: createHash('sha256')
          .update(JSON.stringify([input, file, args]))
          .digest('hex'),
        domainId: scenarios[i].id,
      }))
      fs.writeFileSync(path.join(root, 'compile_commands.json'), JSON.stringify(commands))
      fs.writeFileSync(path.join(root, 'profile.json'), JSON.stringify({ version: 1, profileId: 'order', units }))
      for (const workers of [1, 4]) runs.set(workers, analyze(root, workers))
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  for (const { id, expected } of scenarios) {
    it(`preserves exactly the possible successors for ${id}`, () => {
      for (const [workers, graph] of runs) {
        assert.deepStrictEqual(graph.get(id), expected, `${id}, ${workers} worker(s)`)
      }
    })
  }
})
