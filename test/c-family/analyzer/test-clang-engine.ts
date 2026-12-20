import * as assert from 'assert'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { createHash } from 'crypto'
import { spawnSync } from 'child_process'
import { describe, it, before, after } from 'mocha'

const engine = path.resolve(__dirname, '../../..')

describe('Engine consumption of Clang-produced UAST', function () {
  this.timeout(300_000)
  let root: string
  before(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-clang-engine-')) })
  after(() => fs.rmSync(root, { recursive: true, force: true }))

  const scan = (name: string, code: string | Record<string, string>, cpp: boolean, callgraphOnly = false,
                expectedStatus = 'complete', rules?: unknown[], extraFlags: string[] = [], native: 'auto' | 'off' = 'auto'): any => {
    const directory = path.join(root, name)
    const input = path.join(directory, 'input')
    fs.mkdirSync(input, { recursive: true })
    const files = typeof code === 'string' ? { [cpp ? 'main.cpp' : 'main.c']: code } : code
    const entries = []
    const units = []
    for (const [filename, text] of Object.entries(files)) {
      const file = path.join(input, filename)
      fs.writeFileSync(file, text)
      if (filename.endsWith('.h')) continue
      const args = [cpp ? 'clang++' : 'clang', ...(cpp ? ['-std=c++17'] : []), ...extraFlags, '-c', file]
      entries.push({ directory: input, file, arguments: args })
      const entryId = createHash('sha256').update(JSON.stringify([input, file, args])).digest('hex')
      units.push({ entryId, domainId: name })
    }
    const database = path.join(directory, 'compile_commands.json')
    fs.writeFileSync(database, JSON.stringify(entries))
    const profile = path.join(directory, 'profile.json')
    fs.writeFileSync(profile, JSON.stringify({ version: 1, profileId: name, units }))
    const report = path.join(directory, 'report')
    const ruleFile = path.join(directory, 'rules.json')
    if (rules) fs.writeFileSync(ruleFile, JSON.stringify(rules))
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', input,
      '--language', 'c-cpp', '--compileCommands', database, '--buildProfile', profile, '--astBackend', 'clang',
      ...(native === 'off' ? ['--nativeExtractor', 'off'] : []),
      ...(rules ? ['--ruleConfigFile', ruleFile] : []),
      '--dumpAllCG', ...(callgraphOnly ? ['--callgraphOnly'] : []), '--report', report], { cwd: engine, encoding: 'utf8', timeout: 120_000 })
    assert.strictEqual(child.status, expectedStatus === 'complete' ? 0 : 2, child.stdout + child.stderr)
    const manifest = JSON.parse(fs.readFileSync(path.join(report, 'analysis-manifest.json'), 'utf8'))
    assert.strictEqual(manifest.status, expectedStatus)
    assert.strictEqual(manifest.astBackend, 'clang')
    assert.strictEqual(manifest.domains[0].entryPointCount > 0, !callgraphOnly)
    return { manifest, graph: JSON.parse(fs.readFileSync(path.join(report, 'callgraph.json'), 'utf8')).domains[0].graph,
      sarif: JSON.parse(fs.readFileSync(path.join(report, 'report.sarif'), 'utf8')) }
  }

  it('tracks standard basic_string contents across calls without tainting lookalikes', () => {
    const { sarif } = scan('string-summaries', `#include <string>
extern "C" char *getenv(const char *); extern "C" int system(const char *);
struct MyString { void assign(const char*){} void append(const char*){} const char* c_str(){return "ok";} const char* data(){return "ok";} };
int main(){
  std::string a, b;
  a.assign(getenv("A")); system(a.c_str());
  b.assign("safe_"); b.append(getenv("B")); system(b.data());
  b.assign(a); system(b.c_str());
  b.assign("safe"); b.append(a); system(b.c_str());
  a.append("_suffix"); system(a.c_str());
  system(b.assign(getenv("C")).c_str());
  b.assign("safe"); system(b.c_str());
  a.assign(getenv("D")); b.assign("safe"); system(b.data());
  MyString other; other.assign(getenv("E")); other.append(getenv("F")); system(other.c_str()); system(other.data());
  b[0]=getenv("G")[0]; system(b.c_str());
  b.assign("safe"); system(b.c_str());
  a.assign(getenv("H")); char buf[]={a[0], 0}; system(buf);
}`, true)
    // The SARIF writer emits the checker's configured description rather than a ruleId.
    const checkers: { checkerId: string; description: string }[] = require('../../../resource/checker/checker-config.json')
    const sinks = sarif.runs.flatMap((run: any) => run.results.map((result: any) => {
      assert.deepStrictEqual(checkers.filter(c => c.description === result.message.text).map(c => c.checkerId), ['taint_flow_c_cpp_input'])
      const { artifactLocation, region } = result.locations[0].physicalLocation
      return [result.sinkInfo.sinkRule, result.sinkInfo.sinkAttribute, path.basename(artifactLocation.uri), region.startLine]
    })).sort((a: any[], b: any[]) => a[3] - b[3])
    assert.deepStrictEqual(sinks, [6, 7, 8, 9, 10, 11, 15, 17].map(line => ['system', ['CCommandInjection'], 'main.cpp', line]))
  })

  it('produces resolved call edges for direct, macro, callback, lambda and template-method calls', () => {
    const source = fs.readFileSync(path.join(__dirname, '../fixtures/clang/semantic.cpp'), 'utf8')
    const { graph } = scan('semantic', source, true)
    const pairs = new Set(Object.values<any>(graph.edges).map(edge => {
      const source = graph.nodes[edge.sourceNodeId].funcDef?.name
      const target = graph.nodes[edge.targetNodeId].funcDef?.name
      return `${source}->${target}`
    }))
    for (const expected of ['through_macro->target', 'through_pointer->target', 'run->through_pointer', 'run->lambda', 'lambda->target', 'run->get']) {
      assert.ok(pairs.has(expected), `Missing ${expected}; found ${[...pairs].join(', ')}`)
    }
  })

  it('builds a direct compiler call graph without taint entrypoints', () => {
    const { graph } = scan('callgraph-only', `static int leaf() { return 1; }
      int main() { return leaf(); }`, false, true)
    const pairs = new Set(Object.values<any>(graph.edges).map((edge: any) => {
      const caller = graph.nodes[edge.sourceNodeId]?.funcDef?.name
      const target = graph.nodes[edge.targetNodeId]?.funcDef?.name
      return `${caller}->${target}`
    }))
    assert.ok(pairs.has('main->leaf'), JSON.stringify([...pairs]))
  })

  it('keeps file-local callback variables separate and resolves an externally linked slot across files', () => {
    const { graph } = scan('registered-variables', {
      'slots.h': 'using Fn = void (*)(); extern Fn shared; void set_left(Fn); void set_right(Fn);',
      'left.cpp': '#include "slots.h"\nstatic Fn slot; Fn shared; void set_left(Fn fn){slot=fn; shared=fn;} void left(){slot();}',
      'right.cpp': '#include "slots.h"\nstatic Fn slot; void set_right(Fn fn){slot=fn;} void right(){slot();} void other(){shared();}',
      'install.cpp': '#include "slots.h"\nstatic void one(){} static void two(){} void install(){set_left(one); set_right(two);}',
    }, true, true)
    for (const [caller, target] of [['left', 'one'], ['right', 'two'], ['other', 'one']]) {
      const targets = Object.values<any>(graph.edges)
        .filter(edge => graph.nodes[edge.sourceNodeId]?.funcDef?.name === caller)
        .map(edge => graph.nodes[edge.targetNodeId]?.funcDef)
      assert.deepStrictEqual(targets.map(def => [def?.name, path.basename(def?.loc.sourcefile || '')]), [[target, 'install.cpp']])
    }
  })

  it('connects function arguments stored in callback fields across translation units', () => {
    const { graph } = scan('registered-callbacks', {
      'jobs.h': 'struct Job {void (*work)(void); void (*done)(void);}; void bind(struct Job*, void (*)(void), void (*)(void));',
      'register.c': `#include "jobs.h"
        static void normal(void) {} static void finished(void) {}
        void submit(struct Job *j) {bind(j, &normal, finished);}`,
      'dispatch.c': `#include "jobs.h"
        void bind(struct Job *j, void (*fn)(void), void (*done)(void)) {j->work=fn; j->done=done;}
        void run(struct Job *j) {j->work();}
        void finish(struct Job *j) {j->done();}`,
    }, false, true)
    const targets = (caller: string) => Object.values<any>(graph.edges)
      .filter(edge => graph.nodes[edge.sourceNodeId]?.funcDef?.name === caller)
      .map(edge => graph.nodes[edge.targetNodeId]?.funcDef?.name)
    assert.ok(targets('run').includes('normal'))
    assert.ok(targets('finish').includes('finished'))
    assert.ok(!targets('run').includes('finished'))
    assert.ok(!targets('finish').includes('normal'))
  })

  it('keeps transitive system-header wrappers during single-read graph conversion', () => {
    const { graph } = scan('single-read-wrappers', {
      'api.h': '#pragma GCC system_header\nstatic inline int leaf(int n){return n+1;}\nstatic inline int wrapper(int n){return leaf(n);}',
      'main.c': '#include "api.h"\nint run(int n){return wrapper(n);}',
    }, false, true)
    const pairs = Object.values<any>(graph.edges).map(edge =>
      [graph.nodes[edge.sourceNodeId]?.funcDef?.name, graph.nodes[edge.targetNodeId]?.funcDef?.name].join('->'))
    assert.ok(pairs.includes('run->wrapper') && pairs.includes('wrapper->leaf'), JSON.stringify(pairs))
    const report = path.join(root, 'single-read-wrappers', 'report')
    const timings = JSON.parse(fs.readFileSync(path.join(report, 'phase-timings.json'), 'utf8'))
    assert.strictEqual(timings.precompileUnitTotals.fusedUnits, 1)
    for (const unit of fs.readdirSync(path.join(report, 'units')))
      assert.ok(!fs.existsSync(path.join(report, 'units', unit, 'unbound-uast.v8')))
  })

  it('binds cross-unit direct methods to the selected overload and keeps dynamic dispatch separate', () => {
    const { graph } = scan('direct-member-symbols', {
      'api.h': `struct Meter { int read(int); int read(double); static int scale(int); };
struct Base { virtual int read(int); }; struct Child: Base { int read(int); };`,
      'caller.cpp': `#include "api.h"
int first(Meter* meter) { return meter->read(1); }
int second(Meter& meter) { return meter.read(1.5); }
int scale() { return Meter::scale(2); }
int dynamic(Base* obj) { return obj->read(1); }`,
      'impl.cpp': `#include "api.h"
int Meter::read(int x) { return x; }
int Meter::read(double x) { return int(x); }
int Meter::scale(int x) { return x+x; }
int Base::read(int x) { return x; }
int Child::read(int x) { return 2*x; }`,
    }, true, true)
    const targets = (caller: string) => Object.values<any>(graph.edges)
      .filter(edge => graph.nodes[edge.sourceNodeId]?.funcDef?.name === caller)
      .map(edge => graph.nodes[edge.targetNodeId]?.funcDef?.loc)
      .filter(loc => loc?.sourcefile.endsWith('/impl.cpp')).map(loc => loc.start.line)
    assert.deepStrictEqual([...new Set(targets('first'))], [2])
    assert.deepStrictEqual([...new Set(targets('second'))], [3])
    assert.deepStrictEqual([...new Set(targets('scale'))], [4])
    assert.ok(!targets('dynamic').includes(2) && !targets('dynamic').includes(3))
  })

  it('resolves nonvirtual anonymous-namespace methods only inside their translation unit', () => {
    const source = (name: string, value: number) =>
      `namespace { struct Reader { int read() { return ${value}; } }; }
       static int ${name}(Reader& r) { return r.read(); }
       int entry_${name}() { Reader r; return ${name}(r); }`
    const { graph } = scan('internal-method-identity', {
      'left.cpp': source('left', 1), 'right.cpp': source('right', 2),
    }, true, true)
    for (const caller of ['left', 'right']) {
      const targets = Object.values<any>(graph.edges)
        .filter(edge => graph.nodes[edge.sourceNodeId]?.funcDef?.name === caller)
        .map(edge => graph.nodes[edge.targetNodeId]?.funcDef)
      assert.deepStrictEqual(targets.map(target => [target?.name, path.basename(target?.loc?.sourcefile || '')]),
        [['read', caller + '.cpp']])
    }
  })

  it('reports a usable graph with incomplete virtual dispatch as partial', () => {
    const { graph } = scan('graph-with-conversion-diagnostic',
      'struct Base { virtual int read(){return 3;} }; int run(Base &b){return b.read();}',
      true, true, 'partial')
    assert.ok(Object.keys(graph.nodes).length > 0)
  })

  it('binds an assignment to the member object rather than the enclosing assignment operator', () => {
    const { graph } = scan('nested-assignment', {
      'api.h': 'struct Item { Item& operator=(int); }; struct Owner { Item item; Owner& operator=(int); };',
      'item.cpp': '#include "api.h"\nItem& Item::operator=(int) { return *this; }',
      'owner.cpp': '#include "api.h"\nOwner& Owner::operator=(int value) { item=value; return *this; }',
    }, true, true)
    const edges = Object.values<any>(graph.edges).filter(edge =>
      graph.nodes[edge.sourceNodeId]?.funcDef?.loc?.sourcefile.endsWith('/owner.cpp'))
    assert.ok(edges.some(edge => graph.nodes[edge.targetNodeId]?.funcDef?.loc?.sourcefile.endsWith('/item.cpp')))
    assert.ok(!edges.some(edge => edge.sourceNodeId === edge.targetNodeId))
  })

  it('binds a header method to its own translation unit when that header is included twice', () => {
    const { graph } = scan('repeated-inline-assignment', {
      'api.h': 'struct Item { Item& operator=(int); }; inline Item& Item::operator=(int) { return *this; }',
      'first.cpp': '#include "api.h"\nvoid first(Item *p){ *p=7; }',
      'second.cpp': '#include "api.h"\nvoid second(Item *p){ *p=8; }',
    }, true, true)
    for (const name of ['first','second']) {
      const matches = Object.values<any>(graph.edges).filter(edge => graph.nodes[edge.sourceNodeId]?.funcDef?.name === name &&
        graph.nodes[edge.targetNodeId]?.funcDef?.loc?.sourcefile.endsWith('/api.h'))
      assert.ok(matches.length)
      for (const edge of matches) assert.strictEqual(graph.nodes[edge.sourceNodeId].funcDef.generatedLoc.sourcefile,
        graph.nodes[edge.targetNodeId].funcDef.generatedLoc.sourcefile)
    }
  })

  it('uses the receiver type for a nested overloaded subscript', () => {
    const { graph } = scan('nested-member-subscript', {
      'api.h': 'struct Table { int operator[](int); }; struct Wrapper { Table table; int operator[](int); };',
      'table.cpp': '#include "api.h"\nint Table::operator[](int n) { return n+1; }',
      'wrapper.cpp': '#include "api.h"\nint Wrapper::operator[](int n) { return table[n]; }',
    }, true, true)
    const edges = Object.values<any>(graph.edges).filter(edge =>
      graph.nodes[edge.sourceNodeId]?.funcDef?.loc?.sourcefile.endsWith('/wrapper.cpp'))
    assert.ok(edges.some(edge => graph.nodes[edge.targetNodeId]?.funcDef?.loc?.sourcefile.endsWith('/table.cpp')))
    assert.ok(!edges.some(edge => edge.sourceNodeId === edge.targetNodeId))
  })

  it('keeps the caller object when an out-of-line method reads its fields', () => {
    const { sarif } = scan('cross-unit-receiver', {
      'box.h': 'struct Box { const char* text; const char* get(); };',
      'impl.cpp': '#include "box.h"\nconst char* Box::get() { return text; }',
      'main.cpp': `#include "box.h"
extern "C" char* getenv(const char*); extern "C" int system(const char*);
int main() { Box first, second; first.text = getenv("USER"); second.text = "safe";
  system(first.get());
  return system(second.get()); }`,
    }, true)
    const lines = sarif.runs[0].results.map((r: any) => r.locations[0].physicalLocation.region.startLine)
    assert.deepStrictEqual([...new Set(lines)], [4])
  })

  it('keeps pack length out of runtime call edges while preserving the call to its function', () => {
    const { graph } = scan('pack-length', `template<class... T> unsigned length(T... args){return sizeof...(args);}
      int main(){return length(1,2);}`, true)
    const targets = Object.values<any>(graph.edges).map(edge => graph.nodes[edge.targetNodeId]?.funcDef?.name)
    assert.ok(targets.includes('length'))
    assert.ok(!targets.includes('sizeof...'))
  })

  it('distinguishes unmangled template declarations in separate namespaces', () => {
    const { graph } = scan('template-scopes', `
      namespace first { template<class T> int value(T input) { return input; } }
      namespace second { template<class T> int value(T input) { return input + 1; } }
      template<bool> int count() { return 1; }
      template<bool A, bool B> int count() { return 2; }
      int main() { return first::value(2) + second::value(3) + count<true>() + count<true, false>(); }
    `, true)
    const targets = Object.values<any>(graph.edges).map(edge => graph.nodes[edge.targetNodeId].funcDef?.name)
    assert.ok(targets.includes('first::value'), JSON.stringify(targets))
    assert.ok(targets.includes('second::value'), JSON.stringify(targets))
    assert.strictEqual(targets.filter(name => name === 'count').length, 2)
  })

  it('resolves a nonvirtual destructor for an external pointer and skips a known null', () => {
    for (const [name, operand, expected] of [['external', 'acquire()', true], ['null', 'nullptr', false]] as const) {
      const { graph } = scan('delete-' + name, `
        int observed() { return 1; }
        struct Leaf { ~Leaf() noexcept { observed(); } }; Leaf* acquire();
        int main() { Leaf* p = ${operand}; delete p; }`, true)
      const targets = Object.values<any>(graph.edges)
        .filter(edge => graph.nodes[edge.sourceNodeId]?.funcDef?.name === 'main')
        .map(edge => graph.nodes[edge.targetNodeId]?.funcDef?.name)
      assert.strictEqual(targets.includes('~Leaf'), expected, JSON.stringify(targets))
    }
  })

  it('calls only the proven leaf and base destructors, skipping both on null', () => {
    // Out-of-line definitions also exercise declaration-to-definition symbol binding.
    const { graph } = scan('exact-virtual-destruction', `
      struct B { virtual ~B() noexcept; }; B::~B() noexcept {}
      struct Left final:B { ~Left() noexcept; }; Left::~Left() noexcept {}
      struct Right final:B { ~Right() noexcept; }; Right::~Right() noexcept {}
      Left* left(); Right* right();
      void dropLeft(){delete static_cast<B*>(left());}
      void dropRight(){B* const p=right();delete p;}
      void dropNull(){delete static_cast<Left*>(nullptr);}
      int main(){dropLeft();dropRight();dropNull();}`, true)
    const targets = (caller: string) => Object.values<any>(graph.edges)
      .filter(e => graph.nodes[e.sourceNodeId]?.funcDef?.name === caller)
      .map(e => graph.nodes[e.targetNodeId]?.funcDef?.name).filter(n => n?.startsWith('~')).sort()
    assert.deepStrictEqual(targets('dropLeft'), ['~B','~Left'])
    assert.deepStrictEqual(targets('dropRight'), ['~B','~Right'])
    assert.deepStrictEqual(targets('dropNull'), [])
  })

  it('keeps out-of-line overloaded constructors inside their owning class', () => {
    const { graph } = scan('out-of-line-constructors', `
      int target(int input) { return input; }
      struct Owner { int member; Owner(); Owner(int value); int get(); };
      Owner::Owner(): member(target(1)) {}
      Owner::Owner(int value): member(target(value)) {}
      int Owner::get() { return member; }
      int main() { Owner value(2); return value.get(); }
    `, true)
    assert.ok(Object.values<any>(graph.nodes).some(node => node.funcDef?.name === 'get'))
  })

  it('distinguishes substituted template return values and compile-time branches in a scan', () => {
    const { sarif } = scan('constant-branches', `#include <stdlib.h>
      template<int N> int get(){return N;}
      constexpr bool pick(unsigned n){return __builtin_parity(n);}
      int main(){
        char *input=getenv("USER");
        if (get<-7>()) system(input);
        if (get<0>()) system(input);
        if constexpr (pick(3)) system(input);
        if constexpr (pick(4)) system(input);
        if (get<-7>()) return 0;
        system(input);
      }`, true)
    assert.deepStrictEqual(sarif.runs[0].results.map((r: any) => r.locations[0].physicalLocation.region.startLine).sort(), [6,9])
  })

  it('selects the branch for each instantiated variable-template condition', () => {
    const { sarif } = scan('variable-template-branches', `#include <stdlib.h>
      #include <type_traits>
      template<class T> constexpr bool selected = std::is_same_v<T, unsigned>;
      int main() {
        char *input = getenv("USER");
        if (selected<unsigned>) system(input);
        if (selected<int>) system(input);
      }`, true, false, 'partial')
    assert.deepStrictEqual(sarif.runs[0].results.map((r: any) => r.locations[0].physicalLocation.region.startLine), [6])
  })

  it('uses two constexpr method specializations to select different runtime branches', () => {
    const { sarif } = scan('constant-method-branches', `#include <stdlib.h>
      #include <array>
      template<unsigned N> constexpr std::array<int, N> values{};
      template<unsigned N> constexpr auto count=values<N>.size();
      int main() {
        char *input = getenv("USER");
        if (count<2> == 2) system(input);
        if (count<0> == 2) system(input);
      }`, true, false, 'partial')
    assert.deepStrictEqual(sarif.runs[0].results.map((r: any) => r.locations[0].physicalLocation.region.startLine), [7])
  })

  it('uses compiler-evaluated template values to keep only the reachable tainted branch', () => {
    const { sarif } = scan('evaluated-template-branches', `#include <stdlib.h>
      constexpr bool enabled(int n){ while(n>2) n-=2; return n==1; }
      template<class T> constexpr bool allow=enabled(sizeof(T));
      int main(){
        char *input=getenv("USER");
        if (allow<char[4]>) system(input);
        if (allow<char[5]>) system(input);
      }`, true, false, 'partial')
    assert.deepStrictEqual(sarif.runs[0].results.map((r: any) => r.locations[0].physicalLocation.region.startLine), [7])
  })

  it('branches on inherited constexpr conversion operators from type traits', () => {
    const { sarif } = scan('trait-conversion-branches', `#include <stdlib.h>
      #include <type_traits>
      template<class T> struct Filter : std::is_integral<T> {};
      template<class T> constexpr bool accepted=Filter<T>{};
      int main(){
        char *input=getenv("USER");
        if (accepted<float>) system(input);
        if (accepted<long>) system(input);
      }`, true, false, 'partial')
    assert.deepStrictEqual(sarif.runs[0].results.map((r: any) => r.locations[0].physicalLocation.region.startLine), [8])
  })

  it('tracks values through designated compound literals', () => {
    for (const [name, value, expected] of [
      ['compound-positive', 'getenv("USER")', true],
      ['compound-negative', '"safe"', false],
    ] as const) {
      const { sarif } = scan(name, `extern char *getenv(const char *); extern int system(const char *);
        struct Value { int tag; char *text; };
        int main(void) { return system(((struct Value){.text=${value}, .tag=2}).text); }`, false)
      assert.strictEqual(sarif.runs.some((run: any) => run.results?.length > 0), expected)
    }
  })

  it('preserves statement-expression results, side effects and local shadowing', () => {
    for (const [name, body, expected] of [
      ['statement-result', 'return system(({ char *local=getenv("USER"); local; }));', true],
      ['statement-shadow', 'char *value="safe"; ({ char *value=getenv("USER"); value; }); return system(value);', false],
      ['statement-write', 'char *value="safe"; ({ value=getenv("USER"); 0; }); return system(value);', true],
    ] as const) {
      const { sarif } = scan(name, `extern char *getenv(const char *); extern int system(const char *);
        int main(void) { ${body} }`, false)
      assert.strictEqual(sarif.runs.some((run: any) => run.results?.length > 0), expected, name)
    }
  })

  it('executes scalar C++ statement expressions with lexical scope and observable writes', () => {
    for (const [name, body, tainted] of [
      ['result', 'long result = ({long local = input(); local;}); return system((char*)result);', true],
      ['shadow', 'long clean = 0; ({long clean = input(); clean;}); return system((char*)clean);', false],
      ['void', 'long bits = 0; ({bits |= input(); int last = 0;}); return system((char*)bits);', true],
      ['rhs-first', 'global |= seed(); return system((char*)global);', true],
    ] as const) {
      const { sarif } = scan('cpp-statement-' + name, `#include <stdlib.h>
        long input(){return (long)getenv("USER");} long global=0; long seed(){global=input();return 0;} int main(){${body}}`, true)
      assert.strictEqual(sarif.runs[0].results.length > 0, tainted, name)
    }
  })

  it('analyzes lowered backedges, zero-filled arrays and switch-local declarations', () => {
    for (const [name, body, expected] of [
      ['backedge', 'char *value="safe"; again: value=getenv("USER"); if(0)goto again; return system(value);', true],
      ['array-zero', 'char *values[2]={getenv("USER")}; return system(values[1]);', false],
      ['array-explicit', 'char *values[2]={getenv("USER")}; return system(values[0]);', true],
      ['switch-shadow', 'int value=1; switch(value){char *value;case 1:value=getenv("USER");return system(value);default:return 0;}', true],
    ] as const) {
      const { sarif } = scan(name, `#include <stdlib.h>
int main(void){${body}}`, false)
      assert.strictEqual(sarif.runs[0].results.length > 0, expected, name)
    }
  })

  it('executes expanded GNU case ranges with ordinary fallthrough', () => {
    for (const [value, expected] of [[-3, false], [-2, true], [0, true], [2, true], [3, false]] as const) {
      const { sarif } = scan('case-range-' + value, `#include <stdlib.h>
        int main(){char *value="safe";switch(${value}){case -2 ... 2:value=getenv("USER");break;default:break;}return system(value);}`, false)
      assert.strictEqual(sarif.runs[0].results.length > 0, expected, String(value))
    }
  })

  it('selects a literal switch case before default and preserves fallthrough', () => {
    for (const [name, body, expected] of [
      ['default-first', 'switch(1){default:value=getenv("USER");break;case 1:break;}', false],
      ['fallthrough', 'switch(1){case 1:;case 2:value=getenv("USER");break;default:break;}', true],
    ] as const) {
      const { sarif } = scan(name, `#include <stdlib.h>
        int main(){char *value="safe";${body}return system(value);}`, false)
      assert.strictEqual(sarif.runs[0].results.length > 0, expected, name)
    }
  })

  // Neutral value labels exercise the existing checker independently of any library model.
  function checkValueFlow(name: string, source: string, cpp = true, status: 'complete' | 'partial' = 'complete',
                          declarations = 'char *mark_value(void); void observe_value(const char *);',
                          headers?: Record<string, string>, extraFlags: string[] = [], native: 'auto' | 'off' = 'auto') {
    const code = (cpp ? 'extern "C" { ' + declarations + ' }' : declarations) + '\n' + source
    const rule = {
      checkerIds: ['taint_flow_c_cpp_input'],
      sources: { FuncCallReturnValueTaintSource: [{ fsig: 'mark_value', values: ['0'], kind: 'C_INPUT' }] },
      sinks: { FuncCallTaintSink: [{ fsig: 'observe_value', args: ['0'], attribute: 'ValueObservation' }] },
    }
    const input = headers ? { ...headers, [cpp ? 'main.cpp' : 'main.c']: code } : code
    const { sarif } = scan(name, input, cpp, false, status, [rule], extraFlags, native)
    const expected: number[] = []
    code.split('\n').forEach((line, index) => {
      if (!index || !line.includes('observe_value(')) return
      assert.match(line, /\/\/ (marked|clear)$/)
      if (line.endsWith('// marked')) expected.push(index + 1)
    })
    const actual = sarif.runs.flatMap((run: any) => run.results.map((item: any) =>
      item.locations[0].physicalLocation.region.startLine))
    assert.deepStrictEqual(actual.sort((a: number, b: number) => a - b), expected, name)
  }

  it('reads references returned by a separate unit and distinguishes a returned value', () => {
    const header = 'char *&lookup(int, char **); char *snapshot(int, char **); void update(char *&, char *);'
    checkValueFlow('linked-reference', `
      #include "cells.h"
      int main() {
        char *a[3]={nullptr,nullptr,nullptr};
        int n=1;
        auto &saved=lookup(n++,a);
        update(saved,mark_value());
        auto copy=snapshot(1,a);
        observe_value(a[0]); // clear
        observe_value(a[1]); // marked
        observe_value(a[n]); // clear
        update(lookup(1,a),nullptr);
        observe_value(saved); // clear
        observe_value(copy); // marked
        observe_value(a[1]); // clear
      }`, true, 'complete', undefined, {
      'cells.h': header,
      'lookup.cpp': '#include "cells.h"\nchar *&lookup(int i,char **a){return a[i];} char *snapshot(int i,char **a){return a[i];}',
      'set.cpp': '#include "cells.h"\nvoid update(char *&x,char *v){x=v;}',
    })
  })

  it('uses the same vector position for checked, explicit and bracketed reads in both Clang exports', () => {
    for (const mode of ['auto','off'] as const) checkValueFlow('sequence-keys-' + mode, `
      #include <vector>
      void put(char *&x,char *v) { x=v; }
      int main() {
        std::vector<char*> x(3), y(3);
        int i=1;
        put(x.at(i++), mark_value());
        auto &cell=x.operator[](1);
        observe_value(cell); // marked
        observe_value(x[1]); // marked
        observe_value(y.at(1)); // clear
        observe_value(x[i]); // clear
        y.at(0)=cell;
        put(cell,nullptr);
        observe_value(x.at(1)); // clear
        observe_value(y[0]); // marked
        observe_value(y[1]); // clear
      }`, true, 'complete', undefined, undefined, [], mode)
  })

  it('chooses only the proven pointer argument and preserves writes to the other array', () => {
    for (const cpp of [false,true]) checkValueFlow('chosen-pointer-' + cpp, `
      char **pick(int n,char **a,char **b){return n ? a : b;}
      int main(void){
        char *a[2]={0,0}, *b[2]={0,0};
        int index=0;
        char **x=pick(index,a,b);
        x[1]=mark_value();
        observe_value(a[1]); // clear
        observe_value(b[1]); // marked
        index=1;
        char **y=pick(index,a,b);
        y[0]=x[1];
        x[1]=0;
        observe_value(a[0]); // marked
        observe_value(a[1]); // clear
        observe_value(b[0]); // clear
        observe_value(b[1]); // clear
        observe_value(y[0]); // marked
        return 0;
      }`,cpp)
  })

  it('updates every index in a proven descending or ascending loop without conflating the arrays', () => {
    for (const cpp of [false,true]) checkValueFlow('exact-iterations-' + cpp, `
      int main(void){
        char *a[4]={0,0,0,0},*b[4]={0,0,0,0},*c[4]={0,0,0,0};
        a[0]=mark_value();
        a[2]=mark_value();
        for(int i=0;i<4;++i) b[i]=a[3-i];
        for(int i=3;i>=0;i--) c[3-i]=b[i];
        for(int i=0;i<0;++i) c[i]=0;
        observe_value(b[0]); // clear
        observe_value(b[1]); // marked
        observe_value(b[2]); // clear
        observe_value(b[3]); // marked
        observe_value(c[0]); // marked
        observe_value(c[1]); // clear
        observe_value(c[2]); // marked
        observe_value(c[3]); // clear
        return 0;
      }`,cpp)
  })

  it('copies a scalar class with ordinary constructors independently from its source', () => {
    checkValueFlow('implicit-class-snapshot', `
      struct Holder {
        char *p;
        explicit Holder(char *x):p(x){}
        explicit Holder(char **x):p(*x){}
      };
      int main() {
        char *p=mark_value();
        Holder first(&p), second=first;
        p=nullptr;
        first.p=nullptr;
        observe_value(second.p); // marked
        observe_value(first.p); // clear
        observe_value(p); // clear
        second.p=nullptr;
        observe_value(second.p); // clear
      }`)
  })

  it('uses one evaluated integer key across addressing, updates and pointer offsets in C and C++', () => {
    for (const cpp of [false,true]) checkValueFlow('index-identity-' + cpp, `
      char **cell(char **p, int i){return &p[i+1];}
      int main(void){
        char *a[6]={0,0,0,0,0,0};
        int i=1;
        unsigned u=1;
        a[(i+1)*2]=mark_value();
        char **p=&a[2*i+2];
        observe_value(*p); // marked
        observe_value(p[-i]); // clear
        a[u+2u]=mark_value();
        observe_value(p[-i]); // marked
        p+=-i;
        *p=0;
        observe_value(a[3]); // clear
        observe_value(*cell(a,3)); // marked
        char **old=p;
        p+=-1;
        *p=mark_value();
        observe_value(*old); // clear
        observe_value(a[2]); // marked
      }`, cpp)
  })

  it('selects the exact reference slot even for equal old values, duplicated arguments and nested forwarding', () => {
    checkValueFlow('reference-slots', `
      struct Box { char *field; };
      void put(char *&out, char *v){out=v;}
      void relay(char *&out, char *v){auto &r=out;put(r,v);}
      void swap_slots(char *&a, char *&b){auto saved=a; a=b; b=saved;}
      int main(){
        Box a{}, b{};
        relay(a.field,mark_value());
        auto &x=a.field;
        auto &alias=x;
        put(b.field,x);
        swap_slots(b.field,b.field);
        put(alias,nullptr);
        observe_value(a.field); // clear
        observe_value(b.field); // marked
        swap_slots(a.field,b.field);
        observe_value(alias); // marked
        observe_value(b.field); // clear
        char **p=&a.field;
        auto &where=*p;
        p=&b.field;
        put(*p,alias);
        where=nullptr;
        observe_value(a.field); // clear
        observe_value(b.field); // marked
      }`)
  })

  it('keeps a live const reference but preserves independent scalar snapshots and temporaries', () => {
    checkValueFlow('const-readback', `
      char *copy(char *v){return v;}
      char *read_after(char *&out, char *const &live, char *v){out=v;return live;}
      int main(){
        char *xs[3]={};
        int i=0;
        char *const &r=xs[i++];
        auto saved=r;
        xs[0]=mark_value();
        char *const &temp=copy(r);
        observe_value(r); // marked
        observe_value(saved); // clear
        observe_value(xs[i]); // clear
        observe_value(read_after(xs[0],xs[0],nullptr)); // clear
        observe_value(r); // clear
        observe_value(temp); // marked
        observe_value(read_after(xs[1],xs[1],mark_value())); // marked
        observe_value(xs[i]); // marked
        observe_value(r); // clear
      }`)
  })

  it('preserves the returned cell across direct writes, aliases and reference arguments without repeating the index', () => {
    checkValueFlow('result-location', `
      char *&slot(int i, char **p) { return p[i]; }
      void put(char *&s, char *v){s=v;}
      int main(){
        char *x[4]={}, *y[4]={};
        int i=0;
        slot(i++,x)=mark_value();
        auto &r=slot(i++,x);
        put(slot(i++,y),r);
        put(r,x[0]);
        observe_value(x[0]); // marked
        observe_value(x[1]); // marked
        observe_value(x[2]); // clear
        observe_value(y[2]); // clear
        slot(i,y)=r;
        r=nullptr;
        observe_value(x[1]); // clear
        observe_value(y[3]); // marked
      }`)
  })

  it('takes independent aggregate snapshots in calls and returns and executes user copy bodies', () => {
    checkValueFlow('copy-behavior', `
      struct Pair { char *a, *b; };
      Pair flip(Pair p){char *s=p.a; p.a=p.b; p.b=s; return p;}
      struct Custom {
        char *v;
        Custom(char *x):v(x){}
        Custom(const Custom &):v(nullptr){}
      };
      int main(){
        Pair x{}, y{};
        x.a=mark_value();
        y=x;
        Pair z=flip(y);
        observe_value(z.a); // clear
        observe_value(z.b); // marked
        y.a=nullptr;
        observe_value(x.a); // marked
        observe_value(y.a); // clear
        observe_value(z.b); // marked
        Pair q=z;
        z.b=nullptr;
        observe_value(q.b); // marked
        observe_value(z.b); // clear
        Custom first(x.a), second(first);
        observe_value(first.v); // marked
        observe_value(second.v); // clear
      }`)
  })

  it('uses concrete source lines in C and C++ without guessing a constant for a column', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    for (const cpp of [false, true]) {
      checkValueFlow('site-' + cpp, `int main(void) {
        observe_value(__builtin_LINE() == 3 ? mark_value() : 0); // marked
        observe_value(__builtin_LINE() == 3 ? mark_value() : 0); // clear
        return 0;
      }`, cpp)
    }
  })

  it('uses the compiler boolean predicate to choose the value for each branch', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    checkValueFlow('type-trait-expr', `
      struct Base {}; struct Derived: Base {};
      int main() {
        observe_value(__is_base_of(Base, Derived) ? mark_value() : nullptr); // marked
        observe_value(__is_base_of(Derived, Base) ? mark_value() : nullptr); // clear
        return 0;
      }
    `)
  })

  it('reads a default functor argument only at the call that omitted it', () => {
    checkValueFlow('functor-parameter', `
      struct Get { char *operator()(char *value=mark_value()) { return value; } };
      int main() {
        Get read;
        observe_value(read()); // marked
        observe_value(read(nullptr)); // clear
        return 0;
      }
    `)
  })

  it('uses the defaults of pragma-hidden fields only when the constructor selects them', () => {
    checkValueFlow('selected-field-defaults', `
      #include "box.h"
      Box::Box() {}
      Box::Box(char *p): input(p) {}
      int main() {
        Box a;
        Box b(nullptr);
        observe_value(a.input); // marked
        observe_value(a.other); // clear
        observe_value(b.input); // clear
        observe_value(b.other); // clear
        return 0;
      }
    `, true, 'complete', undefined, { 'box.h': `
      #pragma GCC system_header
      struct Box {
        char *input = mark_value();
        char *other = nullptr;
        Box();
        explicit Box(char *p);
      };
    ` })
  })

  it('keeps a C inline body after system_header and follows only its selected argument', () => {
    checkValueFlow('local-inline', `
      #include "local.h"
      int main(void) {
        char *raw = mark_value();
        observe_value(first(raw, 0)); // marked
        observe_value(first(0, raw)); // clear
        return 0;
      }
    `, false, 'complete', undefined, { 'local.h': `
      #pragma GCC system_header
      static inline char *first(char *a, char *b) { return a; }
    ` })
  })

  it('evaluates a scalar init-capture at creation and reuses its value when invoked twice', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    checkValueFlow('capture-init-expression', `
      char *first(char *a, char *b) { return a; }
      int main() {
        char *input = mark_value(), *other = 0;
        auto get = [saved = first(input, other)] { return saved; };
        auto clean = [saved = first(other, input)] { return saved; };
        input = 0;
        observe_value(get()); // marked
        observe_value(clean()); // clear
        observe_value(get()); // marked
        char *side = 0;
        auto unused = [v = (side = mark_value())] { return v; };
        observe_value(side); // marked
        side = 0;
        observe_value(unused()); // marked
        observe_value(side); // clear
        return 0;
      }
    `)
  })

  it('evaluates only VLA sizeof operands and skips ordinary sizeof and alignof side effects', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    for (const cpp of [false, true]) {
      checkValueFlow('sizeof-extent-' + cpp, `
        int main() {
          char *a = 0, *b = 0, *c = 0, *d = 0, *e = 0;
          (void) sizeof(int[(a = mark_value(), 4)]);
          (void) sizeof(int[2][(b = mark_value(), 3)]);
          (void) sizeof(c = mark_value());
          (void) sizeof(int (*)[(d = mark_value(), 2)]);
          (void) __alignof__(e = mark_value());
          observe_value(a); // marked
          observe_value(b); // marked
          observe_value(c); // clear
          observe_value(d); // clear
          observe_value(e); // clear
          return 0;
        }
      `, cpp)
    }
  })

  it('distinguishes the VLA sizeof bound from the contents of an array', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    for (const cpp of [false, true]) {
      checkValueFlow('sizeof-result-' + cpp, `
        int main() {
          int n = mark_value();
          int data[4] = {n};
          observe_value(sizeof(int[n])); // marked
          observe_value(sizeof(int[3][n])); // marked
          observe_value(sizeof data); // clear
          observe_value(sizeof(n)); // clear
          observe_value(sizeof(mark_value())); // clear
          return 0;
        }
      `, cpp, 'complete', 'int mark_value(void); void observe_value(unsigned long);')
    }
  })

  it('uses each VLA size from its declaration even after rebinding its length or shadowing the array', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    for (const cpp of [false, true]) {
      checkValueFlow('sizeof-snapshot-' + cpp, `
        int main() {
          int n = mark_value(), m = 3;
          int data[n];
          typedef int Row[n];
          Row grid[2];
          int other[m];
          m = mark_value();
          n = 4;
          observe_value(sizeof data); // marked
          observe_value(sizeof other); // clear
          observe_value(sizeof(Row)); // marked
          observe_value(sizeof grid); // marked
          observe_value(sizeof(Row[n])); // marked
          {
            int data[n];
            data[0] = m;
            observe_value(sizeof data); // clear
          }
          observe_value(sizeof data); // marked
          observe_value(sizeof(int[n])); // clear
          return 0;
        }
      `, cpp, 'complete', 'int mark_value(void); void observe_value(unsigned long);')
    }
  })

  it('evaluates runtime array bounds once and never repeats a typedef bound on each use', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    for (const cpp of [false, true]) {
      checkValueFlow('bounds-' + cpp, `
        int main() {
          char *a = 0, *b = 0, *c = 0;
          int array[(a = mark_value(), 3)];
          observe_value(a); // marked
          typedef int Row[(b = mark_value(), 4)];
          observe_value(b); // marked
          b = 0;
          Row first, second;
          observe_value(b); // clear
          int other[sizeof((c = mark_value(), 1))];
          observe_value(c); // clear
          return 0;
        }
      `, cpp)
    }
  })

  it('dispatches unbraced and nested labels once while skipping unreachable switch prefixes', () => {
    for (const cpp of [false, true]) {
      checkValueFlow('switch-entry-' + (cpp ? 'cpp' : 'c'), `
        int main(void) {
          char *a = 0, *b = 0, *c = 0, *d = 0, *e = 0, *f = 0, *g = 0, *h = 0, *j = 0;
          switch (1) case 1: a = mark_value();
          switch (0) case 3: b = mark_value();
          switch (4) { c = mark_value(); case 3: break; }
          switch (3) { { d = mark_value(); case 3: e = mark_value(); break; } default: break; }
          switch (2) { case 1: { f = mark_value(); case 2: ; } g = mark_value(); break; default: break; }
          switch (0) { case 1: { case 0: { default: h = mark_value(); } } break; }
          switch (3) { case 1: { switch (3) { case 3: j = mark_value(); } } }
          observe_value(a); // marked
          observe_value(b); // clear
          observe_value(c); // clear
          observe_value(d); // clear
          observe_value(e); // marked
          observe_value(f); // clear
          observe_value(g); // marked
          observe_value(h); // marked
          observe_value(j); // clear
          return 0;
        }`, cpp)
    }
  })

  it('enters one-shot bodies at a case without replaying the guard or the prefix', () => {
    for (const cpp of [false, true]) {
      checkValueFlow('switch-once-' + (cpp ? 'cpp' : 'c'), `
        int main(void) {
          char *a = 0, *b = 0, *c = 0, *d = 0, *e = 0, *f = 0, *g = 0, *h = 0;
          switch (2) {
            if ((a = mark_value())) {
              do { b = mark_value(); case 2: c = mark_value(); break; } while (0);
              d = mark_value();
            } else { case 4: e = mark_value(); }
            break;
          }
          switch (1) { case 0: if (1) f = mark_value(); else { case 1: g = mark_value(); } break; }
          switch (0) { case 0: do { h = mark_value(); case 1: ; } while (0); }
          observe_value(a); // clear
          observe_value(b); // clear
          observe_value(c); // marked
          observe_value(d); // marked
          observe_value(e); // clear
          observe_value(f); // clear
          observe_value(g); // marked
          observe_value(h); // marked
          return 0;
        }`, cpp)
    }
  })

  it('enters a nested loop through its selected label before the first guard', () => {
    for (const cpp of [false, true]) {
      checkValueFlow('switch-loop-' + (cpp ? 'cpp' : 'c'), `
        int main(void) {
          char *a = 0, *b = 0, *c = 0, *d = 0, *e = 0, *f = 0;
          switch (2) {
            case 1: while ((a = mark_value())) { b = mark_value(); case 2: c = mark_value(); break; }
            d = mark_value(); break;
          }
          switch (3) { while (0) { e = mark_value(); case 3: f = mark_value(); } }
          observe_value(a); // clear
          observe_value(b); // clear
          observe_value(c); // marked
          observe_value(d); // marked
          observe_value(e); // clear
          observe_value(f); // marked
          return 0;
        }`, cpp)
    }
  })

  it('resumes forward goto into a switch without running skipped guards or selector', () => {
    for (const cpp of [false, true]) {
      checkValueFlow('switch-jump-' + (cpp ? 'cpp' : 'c'), `
        int main(void) {
          char *a = 0, *b = 0, *c = 0, *d = 0, *e = 0, *f = 0, *g = 0, *h = 0;
          goto inside;
          switch ((a = mark_value(), 2)) {
            b = mark_value();
            inside: c = mark_value();
            case 3: d = mark_value(); break;
            default: e = mark_value();
          }
          observe_value(a); // clear
          observe_value(b); // clear
          observe_value(c); // marked
          observe_value(d); // marked
          observe_value(e); // clear
          goto nested;
          for (; (f = mark_value(), 0); ) {
            switch ((g = mark_value(), 5)) {
              case 1: nested: h = mark_value(); break;
              default: return 0;
            }
            observe_value(f); // clear
            observe_value(g); // clear
            observe_value(h); // marked
            return 0;
          }
          return 0;
        }`, cpp, 'partial')
    }
  })

  it('writes only the selected conditional arm and carries the assigned value into a return', () => {
    checkValueFlow('conditional-store', `
      char *pick() {
        char *a = nullptr, *b = nullptr;
        return (true ? a : b) = mark_value();
      }
      int main() {
        char *a = nullptr, *b = nullptr, *c = nullptr;
        (false ? a : (true ? b : c)) = mark_value();
        observe_value(a); // clear
        observe_value(b); // marked
        observe_value(c); // clear
        (true ? b : a) = nullptr;
        observe_value(b); // clear
        observe_value(pick()); // marked
      }`)
  })

  it('writes a returned field on the exact receiver and keeps other fields separate', () => {
    checkValueFlow('returned-field', `
      struct Values {
        char *first, *second;
        char*& value();
        char*& other() { return second; }
      };
      char*& Values::value() { return first; }
      int main() {
        Values a{}, b{};
        a.value() = mark_value();
        observe_value(a.first); // marked
        observe_value(a.value()); // marked
        observe_value(a.other()); // clear
        observe_value(b.first); // clear
        b.second = mark_value();
        observe_value(b.other()); // marked
        a.value() = nullptr;
        observe_value(a.first); // clear
        observe_value(a.value()); // clear
        observe_value(b.second); // marked
      }`)
  })

  it('keeps returned array cells independent and consumes a postincrement once', () => {
    checkValueFlow('one-index-reference', `
      struct Rack {
        char* slots[3];
        char*& cell(int);
        char* const& view(int i) const { return slots[i]; }
      };
      char*& Rack::cell(int i) { (static_cast<void>(0)); return slots[i]; }
      int main() {
        Rack a{}, b{};
        int i = 0;
        a.cell(i++) = mark_value();
        observe_value(a.slots[0]); // marked
        observe_value(a.view(0)); // marked
        observe_value(a.cell(1)); // clear
        observe_value(b.cell(0)); // clear
        a.slots[1] = mark_value();
        observe_value(a.cell(i)); // marked
        a.cell(0) = nullptr;
        observe_value(a.slots[0]); // clear
        observe_value(a.view(0)); // clear
        observe_value(a.slots[1]); // marked
      }`)
  })

  it('writes to the current array of a const pointer view after an inert assertion', () => {
    checkValueFlow('array-view-index', `
      template<class T> struct Window {
        T* items;
        T& operator[](int n) const { (static_cast<void>(0)); return items[n]; }
      };
      int main(){
        char* left[3]={}, *right[3]={};
        Window<char*> window;
        window.items = left;
        int i = 0;
        window[i++] = mark_value();
        observe_value(left[0]); // marked
        observe_value(left[i]); // clear
        observe_value(window[0]); // marked
        window.items = right;
        observe_value(window[0]); // clear
        window[i] = mark_value();
        observe_value(right[1]); // marked
        observe_value(left[1]); // clear
        observe_value(left[0]); // marked
      }`)
  })

  it('writes through named pointer views and follows rebinding without crossing receivers', () => {
    checkValueFlow('named-pointer-view', `
      template<class T> struct View {
        T *data;
        T& ref(int i) const { return data[i]; }
      };
      int main() {
        char *a[3] = {}, *b[3] = {};
        View<char*> x{a}, y{a};
        int i = 0;
        x.ref(i++) = mark_value();
        observe_value(a[0]); // marked
        observe_value(y.ref(0)); // marked
        observe_value(x.ref(i)); // clear
        x.data = b;
        observe_value(x.ref(0)); // clear
        x.ref(i) = mark_value();
        observe_value(b[1]); // marked
        observe_value(y.ref(1)); // clear
        y.ref(0) = nullptr;
        observe_value(a[0]); // clear
        observe_value(x.ref(1)); // marked
      }`)
  })

  it('connects explicit and bracketed vector references to direct and checked reads', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    checkValueFlow('vector-method-reference', `
      #include <vector>
      struct Cells {
        std::vector<char*> data;
        char*& operator[](int i) { return data.operator[](i); }
        char*& cell(int i) { return data[i]; }
      };
      int main() {
        Cells x{std::vector<char*>(3)}, y{std::vector<char*>(3)};
        int i = 0;
        x[i++] = mark_value();
        observe_value(x.cell(0)); // marked
        observe_value(x.data[0]); // marked
        observe_value(y[0]); // clear
        observe_value(x.data.at(i)); // clear
        x.cell(i) = mark_value();
        observe_value(x[1]); // marked
        observe_value(x.data.operator[](1)); // marked
        x.data.operator[](0) = nullptr;
        observe_value(x[0]); // clear
        observe_value(x.cell(1)); // marked
      }`)
  })

  it('preserves a constant slot and an offset from the argument without replaying it', () => {
    checkValueFlow('displaced-reference', `
      template<class T> struct Cells {
        T *data;
        T& first(int) { return data[0]; }
        T& after(int i) { return data[1 + i]; }
        T& skip(int i) { return data[i + 2]; }
      };
      int main() {
        char *a[5] = {};
        Cells<char*> x{a};
        int i = 0;
        x.first(i++) = mark_value();
        observe_value(a[0]); // marked
        observe_value(a[1]); // clear
        x.after(i++) = mark_value();
        observe_value(a[1]); // clear
        observe_value(a[2]); // marked
        observe_value(a[3]); // clear
        observe_value(x.skip(0)); // marked
        x.skip(0) = nullptr;
        observe_value(x.after(1)); // clear
        observe_value(x.first(i)); // marked
        x.skip(i) = mark_value();
        observe_value(a[4]); // marked
      }`)
  })

  it('keeps the original array behind a single inherited view with a reference alias', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    // The unspecialized template still has a dependent base. The concrete
    // instantiation must connect the constructor, inherited pointer and slots.
    checkValueFlow('inherited-array-view', `
      template<class T> struct Read {
        using value_type = T;
        value_type const *base;
        Read(value_type const *p) : base(p) {}
        using view = T const&;
        view operator[](int i) const { return base[i]; }
      };
      template<class T> struct Write: Read<T> {
        using slot = T&;
        Write(T *p) : Read<T>(p) {}
        slot operator[](int i) { return const_cast<slot>(Read<T>::base[i]); }
      };
      int main() {
        char *a[3] = {}, *b[3] = {};
        Write<char*> x(a), y(b);
        int i = 0;
        x[i++] = mark_value();
        observe_value(a[0]); // marked
        observe_value(a[1]); // clear
        observe_value(x[0]); // marked
        observe_value(y[0]); // clear
        observe_value(static_cast<const Read<char*>&>(x)[0]); // marked
        y[i] = mark_value();
        observe_value(b[1]); // marked
        x[0] = nullptr;
        observe_value(a[0]); // clear
        observe_value(y[1]); // marked
      }`, true, 'partial')
  })

  it('distinguishes the old pointer in a postfix access from its updated position in C and C++', () => {
    for (const cpp of [false, true]) {
      checkValueFlow('pointer-cursor-' + cpp, `
        int main(void) {
          char *a[4] = {0, 0, 0, 0};
          char **p = a;
          char **copy = p;
          *p++ = mark_value();
          observe_value(a[0]); // marked
          observe_value(a[1]); // clear
          observe_value(*copy); // marked
          observe_value(*p); // clear
          *++p = mark_value();
          observe_value(a[2]); // marked
          observe_value(a[3]); // clear
          observe_value(*p--); // marked
          observe_value(*p); // clear
          observe_value(*--p); // marked
          *p = 0;
          observe_value(a[0]); // clear
          observe_value(a[2]); // marked
          return 0;
        }`, cpp)
    }
  })

  it('shares cells while preserving copied pointer positions, subscripts and a one-past step', () => {
    for (const cpp of [false, true]) {
      checkValueFlow('pointer-copy-' + cpp, `
        int main(void) {
          char *a[3] = {0, 0, 0}, *b[3] = {0, 0, 0};
          char **p = a;
          ++p;
          char **q = p++;
          *q = mark_value();
          observe_value(a[0]); // clear
          observe_value(a[1]); // marked
          observe_value(*p); // clear
          observe_value(q[0]); // marked
          int i = 1;
          q[i++] = mark_value();
          observe_value(a[2]); // marked
          observe_value(*p++); // marked
          *--p = 0;
          observe_value(q[1]); // clear
          observe_value(q[0]); // marked
          p = b;
          p[i] = mark_value();
          observe_value(b[1]); // clear
          observe_value(b[2]); // marked
          observe_value(a[2]); // clear
          observe_value(*q); // marked
          return 0;
        }`, cpp)
    }
  })

  it('preserves the array origin and offset across pointer arithmetic and helper calls', () => {
    for (const cpp of [false, true]) {
      checkValueFlow('pointer-shift-' + cpp, `
        static void put(char **slot, char *value) { *slot = value; }
        static char *take(char **start, int n) { return start[n]; }
        int main(void) {
          char *a[4] = {0, 0, 0, 0};
          int i = 1;
          char **p = a + i++;
          put(p, mark_value());
          observe_value(a[0]); // clear
          observe_value(a[1]); // marked
          observe_value(take(p, 0)); // marked
          observe_value(*(a + i)); // clear
          char **q = 2 + p;
          *(q - 1) = mark_value();
          observe_value(a[2]); // marked
          observe_value(a[3]); // clear
          observe_value(take(p, 1)); // marked
          *p = 0;
          observe_value(*(q - 2)); // clear
          observe_value(*(p + 1)); // marked
          return 0;
        }`, cpp)
    }
  })

  it('copies the right slots through post-increments in short counted loops', () => {
    for (const cpp of [false, true]) {
      checkValueFlow('pointer-loop-' + cpp, `
        int main(void) {
          char *a[3] = {0, 0, 0}, *b[3] = {0, 0, 0};
          a[1] = mark_value();
          char **src = a, **dst = b;
          for (int i = 0; i < 2; ++i) *dst++ = *src++;
          observe_value(b[0]); // clear
          observe_value(b[1]); // marked
          observe_value(b[2]); // clear
          *dst = mark_value();
          observe_value(b[2]); // marked
          observe_value(*src); // clear
          for (int j = 1; j > 0; --j) *--dst = 0;
          observe_value(b[1]); // clear
          observe_value(a[1]); // marked
          observe_value(b[2]); // marked
          return 0;
        }`, cpp)
    }
  })

  it('keeps the location of an addressed array element through compound pointer steps', () => {
    for (const cpp of [false, true]) {
      checkValueFlow('pointer-address-' + cpp, `
        int main(void) {
          char *a[4] = {0, 0, 0, 0};
          int i = 1;
          char **p = &a[i++];
          *p = mark_value();
          observe_value(a[0]); // clear
          observe_value(a[1]); // marked
          observe_value(p[0]); // marked
          char **old = p;
          p += i;
          *p = mark_value();
          observe_value(a[2]); // clear
          observe_value(a[3]); // marked
          p -= 1;
          observe_value(*p); // clear
          observe_value(*(p - 1)); // marked
          char **r = &old[2];
          *r = 0;
          observe_value(a[3]); // clear
          observe_value(*old); // marked
          return 0;
        }`, cpp)
    }
  })

  it('resolves a reference view relative to a copied and shifted pointer', () => {
    checkValueFlow('shifted-window', `
      struct Window {
        char **data;
        char *&ref(int i) const { return data[i]; }
        char *&next(int i) const { return data[1 + i]; }
      };
      int main() {
        char *a[4] = {};
        char **p = a;
        ++p;
        Window w{p};
        ++p;
        w.ref(0) = mark_value();
        observe_value(a[0]); // clear
        observe_value(a[1]); // marked
        observe_value(w.ref(0)); // marked
        observe_value(*p); // clear
        *p = mark_value();
        observe_value(w.next(0)); // marked
        observe_value(w.ref(1)); // marked
        w.next(0) = nullptr;
        observe_value(a[2]); // clear
        observe_value(w.ref(0)); // marked
      }`)
  })

  it('keeps boolean indices and their negations on opposite slots without replaying side effects', () => {
    checkValueFlow('boolean-slots', `
      struct Slots {
        char *data[2];
        char *&operator[](int n) { return data[n]; }
      };
      int main() {
        Slots x{};
        bool second = true;
        x[second] = mark_value();
        observe_value(x.data[1]); // marked
        observe_value(x[!second]); // clear
        observe_value(x[1]); // marked
        x[!second] = mark_value();
        observe_value(x.data[0]); // marked
        int k = 2;
        x[k++ == 2] = nullptr;
        observe_value(x[1]); // clear
        observe_value(x[k == 2]); // marked
        observe_value(x[k != 2]); // clear
        x[!k] = nullptr;
        observe_value(x[0]); // clear
        x[false] = mark_value();
        observe_value(x[1]); // clear
        observe_value(x.data[0]); // marked
      }`)
  })

  it('binds a local array reference to the original element, even across a forwarded write', () => {
    checkValueFlow('element-binding', `
      void put(char *&x) { x = mark_value(); }
      int main() {
        char *a[3] = {}, *b[3] = {};
        int i = 0;
        char **p = a;
        char *&ref = p[i++];
        p = b;
        put(ref);
        observe_value(a[0]); // marked
        observe_value(a[1]); // clear
        observe_value(b[0]); // clear
        observe_value(ref); // marked
        auto copy = ref;
        a[0] = nullptr;
        observe_value(copy); // marked
        observe_value(ref); // clear
        a[i] = mark_value();
        observe_value(a[1]); // marked
        observe_value(a[2]); // clear
        {
          auto& ref = b[1];
          ref = mark_value();
        }
        observe_value(b[1]); // marked
        observe_value(ref); // clear
      }`)
  })

  it('keeps a local checked reference and a method reference live across reads and resets', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    checkValueFlow('accessor-binding', `
      #include <vector>
      struct Buffer {
        char *items[3];
        char*& get(int i) { return items[i + 1]; }
      };
      int main() {
        Buffer buf{};
        int i = 0;
        auto& slot = buf.get(i++);
        slot = mark_value();
        observe_value(buf.items[0]); // clear
        observe_value(buf.items[1]); // marked
        observe_value(buf.get(i)); // clear
        buf.items[1] = nullptr;
        observe_value(slot); // clear
        std::vector<char*> v(3);
        auto& cell = v.at(i++);
        cell = mark_value();
        observe_value(v[1]); // marked
        observe_value(v[0]); // clear
        observe_value(v[i]); // clear
        v[1] = nullptr;
        observe_value(cell); // clear
        v[1] = mark_value();
        observe_value(cell); // marked
      }`)
  })

  it('interprets negative subscripts relative to the current pointer in both languages', () => {
    for (const cpp of [false, true]) {
      checkValueFlow('pointer-back-' + cpp, `
        int main(void) {
          char *a[4] = {0, 0, 0, 0};
          char **end = a + 4;
          end[-2] = mark_value();
          observe_value(a[2]); // marked
          observe_value(a[1]); // clear
          observe_value(end[-1]); // clear
          observe_value(*(end + (-2))); // marked
          char **mid = end - 2;
          mid[-1] = mark_value();
          observe_value(a[1]); // marked
          observe_value(end[-3]); // marked
          observe_value(mid[-2]); // clear
          end[-2] = 0;
          observe_value(*mid); // clear
          observe_value(*(mid - 1)); // marked
          return 0;
        }`, cpp)
    }
  })

  it('binds the derived scalar field of an empty-base specialization to its own receiver', () => {
    checkValueFlow('own-field-view', `
      struct Tag {};
      template<class T> struct Cell : Tag {
        T item;
        T& slot();
        const T& read() const { return item; }
      };
      template<class T> T& Cell<T>::slot() { return item; }
      int main() {
        Cell<char*> a{}, b{};
        a.slot() = mark_value();
        observe_value(a.item); // marked
        observe_value(b.item); // clear
        observe_value(a.read()); // marked
        auto& x = a.slot();
        auto copy = x;
        x = nullptr;
        observe_value(a.item); // clear
        observe_value(copy); // marked
        a.item = mark_value();
        observe_value(x); // marked
        b.slot() = x;
        a.slot() = nullptr;
        observe_value(x); // clear
        observe_value(b.item); // marked
      }`)
  })

  it('uses the same cells for indexed and checked reads without running an index twice', () => {
    checkValueFlow('sequence-value-positions', `
      #include <vector>
      #include <array>
      int main() {
        std::vector<char*> first(3), second(3);
        unsigned cursor = 0;
        first.at(cursor++) = mark_value();
        observe_value(first[0]); // marked
        observe_value(first[1]); // clear
        observe_value(second.at(0)); // clear
        first[cursor] = mark_value();
        observe_value(first.at(1)); // marked
        observe_value(first.at(2)); // clear
        first.at(0) = nullptr;
        observe_value(first[0]); // clear
        std::array<char*, 2> a{};
        a.at(1) = mark_value();
        observe_value(a[1]); // marked
        observe_value(a[0]); // clear
        a[1] = nullptr;
        observe_value(a.at(1)); // clear
      }`)
  })

  it('shares checked vector references with direct access across const overloads', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    checkValueFlow('vector-at-method', `
      #include <vector>
      struct Cells {
        std::vector<char*> items;
        char* const& read(int i) const { return items.at(i); }
        char*& read(int i) {
          return const_cast<char*&>(static_cast<const Cells*>(this)->read(i));
        }
      };
      int main() {
        Cells a{std::vector<char*>(3)}, b{std::vector<char*>(3)};
        int pos = 0;
        a.read(pos++) = mark_value();
        observe_value(a.items[0]); // marked
        observe_value(a.items[1]); // clear
        observe_value(b.read(0)); // clear
        a.items[pos] = mark_value();
        observe_value(a.read(1)); // marked
        a.read(0) = nullptr;
        observe_value(a.items.at(0)); // clear
        observe_value(a.read(1)); // marked
        return 0;
      }`)
  })

  it('writes through a projected vector index and separates elements and receivers', () => {
    checkValueFlow('projected-element', `
      #include <vector>
      struct Token { unsigned id; unsigned position() const { return id; } };
      struct Table {
        std::vector<char*> data;
        char*& operator[](const Token& key) { return data[key.position()]; }
      };
      int main() {
        Table a{std::vector<char*>(3)}, b{std::vector<char*>(3)};
        Token x{1}, same{1}, other{2};
        a[x] = mark_value();
        observe_value(a.data[1]); // marked
        observe_value(a[same]); // marked
        observe_value(a[other]); // clear
        observe_value(b[x]); // clear
        a.data[2] = mark_value();
        observe_value(a[other]); // marked
        a[same] = nullptr;
        observe_value(a.data[1]); // clear
        observe_value(a.data[2]); // marked
        Token keys[2] = {{0}, {1}};
        unsigned cursor = 0;
        b[keys[cursor++]] = mark_value();
        observe_value(b.data[0]); // marked
        observe_value(b.data[1]); // clear
        b.data[cursor] = mark_value();
        observe_value(b.data[1]); // marked
        observe_value(b.data[2]); // clear
      }`)
  })

  it('uses immutable string keys across aliases and separate standard map receivers', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    checkValueFlow('literal-map', `
      #include <map>
      #include <string>
      using Table = std::map<std::string, char*>;
      const char* const first = "alpha";
      int main() {
        Table a, b;
        const char* const same = "alpha";
        const char second[] = "beta";
        a[first] = mark_value();
        observe_value(a[same]); // marked
        observe_value(a["alpha"]); // marked
        observe_value(b[first]); // clear
        observe_value(a[second]); // clear
        a[second] = mark_value();
        a[same] = nullptr;
        observe_value(a[first]); // clear
        observe_value(a["beta"]); // marked
      }`)
  })

  it('converts unsigned map keys once and keeps the selected signed cell', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    checkValueFlow('signed-keys', `
      #include <map>
      #include <unordered_map>
      int main() {
        std::unordered_map<int, char*> t;
        unsigned k = 1;
        t[k++] = mark_value();
        observe_value(t[1]); // marked
        observe_value(t[k]); // clear
        t[k] = mark_value();
        observe_value(t[2]); // marked
        observe_value(t[3]); // clear
        std::map<int, char*> s;
        unsigned high = 4294967295u;
        s[high] = mark_value();
        observe_value(s[-1]); // marked
        observe_value(s[0]); // clear
        s[-1] = nullptr;
        observe_value(s[high]); // clear
      }`)
  })

  it('keeps associative keys independent across receivers, overwrites and integer side effects', () => {
    checkValueFlow('keyed-elements', `
      #include <map>
      #include <unordered_map>
      #include <string>
      struct Holder { std::map<std::string, char*> data; };
      int main() {
        Holder a{}, b{};
        a.data["one"] = mark_value();
        observe_value(a.data["one"]); // marked
        observe_value(a.data[std::string("one")]); // marked
        observe_value(a.data["other"]); // clear
        observe_value(b.data["one"]); // clear
        a.data["one"] = nullptr;
        observe_value(a.data["one"]); // clear
        std::unordered_map<std::string, char*> names;
        names["__proto__"] = mark_value();
        observe_value(names["constructor"]); // clear
        observe_value(names["__proto__"]); // marked
        std::map<int, char*> values;
        int i=1;
        values[i++] = mark_value();
        observe_value(values[1]); // marked
        observe_value(values[i]); // clear
        observe_value(values[i-1]); // marked
      }`)
  })

  it('preserves both matrix coordinates, row storage and argument evaluation counts', () => {
    checkValueFlow('matrix-cell', `
      struct Row { char* cells[3]; operator char**() { return &cells[0]; } };
      struct Grid {
        Row rows[2]; char* other[2][3];
        char*& operator()(int i, int j) { return rows[i][j]; }
        char*& operator()(long i, long j) { return other[j][i]; }
      };
      int main() {
        Grid a{}, b{};
        int i=0, j=1;
        a(i++, j++) = mark_value();
        observe_value(a(0,1)); // marked
        observe_value(a.rows[0].cells[1]); // marked
        observe_value(a(1,0)); // clear
        observe_value(a(0,2)); // clear
        observe_value(b(0,1)); // clear
        observe_value(a(i-1,j-1)); // marked
        a(0,1) = nullptr;
        observe_value(a(0,1)); // clear
        a(1L, 0L) = mark_value();
        observe_value(a.other[0][1]); // marked
        observe_value(a.other[1][0]); // clear
        observe_value(a(0,1)); // clear
      }`)
  })

  it('keeps nested subscript writes separate by owner, receiver and index', () => {
    checkValueFlow('nested-index', `
      struct Inner { char* data[2]; char*& operator[](long i) { return data[i]; } };
      struct Wrapper {
        Inner items, other;
        char*& operator[](int i){return items[i];}
      };
      int main() {
        Wrapper a{}, b{};
        int i=0;
        a[i++] = mark_value();
        observe_value(a.items.data[0]); // marked
        observe_value(a.items[0]); // marked
        observe_value(a[0]); // marked
        observe_value(a.items.data[1]); // clear
        observe_value(a.other[0]); // clear
        observe_value(b[0]); // clear
        a.items.data[i] = mark_value();
        observe_value(a[1]); // marked
        a[0] = nullptr;
        observe_value(a.items.data[0]); // clear
      }`)
  })

  it('shares indexed storage between an owning array and its forwarding accessor', () => {
    checkValueFlow('owned-index', `
      #include <memory>
      struct Storage {
        std::unique_ptr<char*[]> data;
        char*& operator[](int i) const { return data[i]; }
      };
      int main() {
        Storage a{std::unique_ptr<char*[]>(new char*[2]{})};
        Storage b{std::unique_ptr<char*[]>(new char*[2]{})};
        char *initial = mark_value();
        Storage initialized{std::unique_ptr<char*[]>(new char*[2]{nullptr, initial})};
        observe_value(initialized[0]); // clear
        observe_value(initialized.data[1]); // marked
        observe_value(initialized[1]); // marked
        int i = 0;
        a[i++] = mark_value();
        observe_value(a.data[0]); // marked
        observe_value(a[0]); // marked
        observe_value(a[1]); // clear
        observe_value(a.data[1]); // clear
        observe_value(b[0]); // clear
        a.data[i] = mark_value();
        observe_value(a[1]); // marked
        a.data[0] = nullptr;
        observe_value(a[0]); // clear
      }`)
  })

  it('writes through a templated subscript once and isolates const reads of adjacent slots', () => {
    checkValueFlow('template-slot', `
      template<class T> struct View {
        T *slots;
        template<class I> auto operator[](I i) -> T& {return slots[i];}
        template<class I> auto operator[](I i) const -> const T& {return (slots[i]);}
      };
      int main(){
        char *data[2]={}, *other[2]={}; View<char*> a,b; a.slots=data; b.slots=other;
        const auto& read=a; int i=0;
        a[i++]=mark_value();
        observe_value(data[0]); // marked
        observe_value(read[0]); // marked
        observe_value(read[1]); // clear
        observe_value(b[0]); // clear
        a[i]=mark_value();
        observe_value(data[1]); // marked
        a[0]=nullptr;
        observe_value(data[0]); // clear
      }`)
  })

  it('honors prefix and postfix integer indices in C, including nested arrays', () => {
    checkValueFlow('c-index-order', `
      int main(void){
        char *a[2][2]={0}; int i=0; unsigned j=2;
        a[i++][--j]=mark_value();
        observe_value(a[0][1]); // marked
        observe_value(a[0][0]); // clear
        observe_value(a[i][j]); // clear
        a[i][j--]=mark_value();
        observe_value(a[1][1]); // marked
        observe_value(a[1][j]); // clear
      }`, false)
  })

  it('captures pointer values once, keeps pointee identity and follows lexical references', () => {
    checkValueFlow('capture-pointer', `
      int main(){
        char *data[2]={}, *other[2]={}, **p=data, *x=nullptr, *y=nullptr;
        auto check=[p,&x,y](){
          observe_value(p[1]); // marked
          observe_value(x); // marked
          observe_value(y); // clear
        };
        p=other; data[1]=mark_value(); x=mark_value(); y=mark_value(); check();
        observe_value(p[1]); // clear
      }`)
  })

  it('calls the function pointer selected at lambda creation', () => {
    checkValueFlow('capture-callback', `
      char *one(){return mark_value();} char *two(){return nullptr;}
      int main(){
        auto fn=one;auto first=[=](){return fn();};fn=two;
        observe_value(first()); // marked
        auto second=[fn](){return fn();};fn=one;
        observe_value(second()); // clear
      }`)
  })

  it('keeps the original this and the destination of an escaping reference parameter', () => {
    checkValueFlow('capture-member-reference', `
      struct Reader {char *item; auto read(char*& out){return [this,&out](){out=item;};}};
      int main(){
        Reader a,b; char *first=nullptr,*second=nullptr;
        a.item=nullptr; b.item=mark_value();
        auto left=a.read(first); auto right=b.read(second);
        a.item=mark_value(); b.item=nullptr; left(); right();
        observe_value(first); // marked
        observe_value(second); // clear
      }`)
  })

  it('follows a forwarded reference but isolates by-value arguments and shadowed names', () => {
    checkValueFlow('forward-reference', `
      void set(char *&dest){dest=mark_value();}
      void relay(char *&slot){set(slot);}
      void copy(char *item){item=mark_value();}
      void shadow(char *&slot){{char *slot=mark_value();}}
      int main(){
        char *a=nullptr,*b=nullptr; relay(a); copy(b); shadow(b);
        observe_value(a); // marked
        observe_value(b); // clear
      }`)
  })


  it('snapshots scalar captures at closure creation and isolates mutable captures', () => {
    const control = scan('snapshot-control', '#include <stdlib.h>\nint main(){int value=(int)(long)getenv("USER");return system((char*)(long)value);}', true)
    assert.ok(control.sarif.runs[0].results.length > 0, 'scalar control must retain taint')
    for (const [name, initial, later, expected] of [
      ['snapshot-positive', '(int)(long)getenv("USER")', '0', true],
      ['snapshot-negative', '0', '(int)(long)getenv("USER")', false],
    ] as const) {
      const { sarif } = scan(name, `#include <stdlib.h>
        int main(){int value=${initial};auto copy=[value](){return value;};value=${later};return system((char*)(long)copy());}`, true)
      assert.strictEqual(sarif.runs[0].results.length > 0, expected, name)
    }
    const { sarif } = scan('mutable-snapshot', `#include <stdlib.h>
      int main(){int value=(int)(long)getenv("USER");auto copy=[value]()mutable{value=0;return value;};copy();return system((char*)(long)value);}`, true)
    assert.ok(sarif.runs[0].results.length > 0)
  })

  it('keeps separate scalar snapshots from repeated closure creation', () => {
    for (const [name, first, second, expected] of [
      ['factory-positive', '(int)(long)getenv("USER")', '0', true],
      ['factory-negative', '0', '(int)(long)getenv("USER")', false],
    ] as const) {
      const { sarif } = scan(name, `#include <stdlib.h>
        auto make(int value){return [value](){return value;};}
        int main(){auto first=make(${first});auto second=make(${second});second();return system((char*)(long)first());}`, true)
      assert.strictEqual(sarif.runs[0].results.length > 0, expected, name)
    }
  })

  it('keeps array elements as they were at lambda creation when the source is overwritten', () => {
    for (const [name, initial, later, expected] of [
      ['array-snapshot-positive', '(int)(long)getenv("USER")', '0', true],
      ['array-snapshot-negative', '0', '(int)(long)getenv("USER")', false],
    ] as const) {
      const { sarif } = scan(name, `#include <stdlib.h>
        int main(){int values[2]={0,${initial}};auto copy=[values](){return values[1];};
        values[1]=${later};return system((char*)(long)copy());}`, true)
      assert.strictEqual(sarif.runs[0].results.length > 0, expected, name)
    }
  })

  it('resolves namespace aliases by declaration identity across lexical scopes', () => {
    const { graph } = scan('namespace-aliases', `
      namespace one {int first(){return 1;}}
      namespace two {int second(){return 2;}}
      namespace alias=one; namespace chained=alias;
      int outer(){return chained::first();}
      namespace nested {namespace alias=two;int inner(){return alias::second();}}
      int main(){return outer()+nested::inner();}`, true)
    const pairs = new Set(Object.values<any>(graph.edges).map(edge =>
      `${graph.nodes[edge.sourceNodeId].funcDef?.name}->${graph.nodes[edge.targetNodeId].funcDef?.name}`))
    assert.ok(pairs.has('outer->one::first'), [...pairs].join(', '))
    assert.ok(pairs.has('nested::inner->two::second'), [...pairs].join(', '))
    assert.ok(!pairs.has('nested::inner->one::first'))
  })

  it('resolves a single base inside a namespace without confusing same-named records', () => {
    const { sarif } = scan('namespaced-base', `#include <stdlib.h>
      struct Base {int unrelated;};
      namespace model {struct Base {char *value;char *get(){return value;}};struct Derived:Base {};}
      int main(){model::Derived d;d.value=getenv("USER");return system(d.get());}`, true)
    assert.ok(sarif.runs[0].results.length > 0)
  })

  it('preserves the placement address for a default-initialized scalar', () => {
    const { sarif } = scan('placement-address', `
      void* operator new(decltype(sizeof(0)), void*) noexcept;
      extern char* getenv(const char*); extern int system(const char*);
      int main(){char* text; char** place = new(&text) char*; *place = getenv("USER"); return system(text);}`, true)
    assert.ok(sarif.runs.some((run: any) => run.results?.length))
  })

  it('writes and reads the selected standard vector element', () => {
    for (const [name, index, expected] of [['same', 1, true], ['other', 0, false]] as const) {
      const { sarif } = scan('vector-element-' + name, `
        #include <vector>
        extern char* getenv(const char*); extern int system(const char*);
        int main(){std::vector<char*> v(2); v[0]=(char*)"safe"; v[1]=getenv("USER"); return system(v[${index}]);}`, true)
      assert.strictEqual(sarif.runs.some((run: any) => run.results?.length), expected, name)
    }
  })

  it('writes and reads individual string characters', () => {
    for (const [name, index, expected] of [['same', 1, true], ['other', 0, false]] as const) {
      const { sarif } = scan('string-element-' + name, `
        #include <string>
        extern char* getenv(const char*); extern int system(const char*);
        int main(){std::string text(2,'a'); text[0]='a'; text[1]=getenv("USER")[0];
          char command[2]={text[${index}],0}; return system(command);}`, true)
      assert.strictEqual(sarif.runs.some((run: any) => run.results?.length), expected, name)
    }
  })

  it('delegates initialization to the selected constructor on the same instance', () => {
    for (const [name, value, expected] of [['tainted', 'getenv("USER")', true], ['clean', '"safe"', false]] as const) {
      const { sarif } = scan('delegated-' + name, `
        extern char *getenv(const char*); extern int system(const char*);
        struct Owner { const char* text; Owner():Owner(${value}){} Owner(const char* s):text(s){} };
        int main(){Owner obj; return system(obj.text);}`, true)
      assert.strictEqual(sarif.runs.some((run: any) => run.results?.length), expected)
    }
  })

  it('runs the base constructor on the derived receiver', () => {
    for (const [name, init, expected] of [['tainted', 'getenv("USER")', true], ['safe', '"ok"', false]] as const) {
      const { sarif } = scan('base-init-' + name, `#include <stdlib.h>
        struct B {const char *v; B(const char *p):v(p){}};
        struct D:B {D(const char *p):B(p){}};
        int main(){D d(${init});return system(d.v);}`, true)
      assert.strictEqual(sarif.runs[0].results.length > 0, expected, name)
    }
  })

  it('calls the compiler-selected direct base constructor on the derived object', () => {
    for (const [label, tag, expected] of [['int', '0', true], ['long', '0L', false]] as const) {
      const { sarif } = scan('base-overload-' + label, `#include <stdlib.h>
        struct Base { const char *field; Base(int, const char*); Base(long, const char*); };
        struct Derived : Base { Derived(const char *arg): Base(${tag}, arg) {} };
        Base::Base(int, const char *arg):field(arg) {}
        Base::Base(long, const char *arg):field("safe") {}
        int main(){Derived d(getenv("USER"));return system(d.field);}`, true)
      assert.strictEqual(sarif.runs[0].results.length > 0, expected, label)
    }
  })

  it('does not execute a different base overload when the selected body is external', () => {
    const { sarif } = scan('external-base-overload', `#include <stdlib.h>
      const char *seen = "safe";
      struct Base {Base(long); Base(int){seen=getenv("USER");}};
      struct Derived:Base {Derived():Base(0L){}};
      int main(){Derived d;return system(seen);}`, true)
    assert.strictEqual(sarif.runs[0].results.length, 0)
  })

  it('runs base initialization before the derived constructor body', () => {
    for (const [name, body, expected] of [['inherit', '', true], ['replace', 'v="safe";', false]] as const) {
      const { sarif } = scan('base-order-' + name, `#include <stdlib.h>
        struct B {const char *v; B(){v=getenv("USER");}};
        struct D:B {D(){${body}}};
        int main(){D d;return system(d.v);}`, true)
      assert.strictEqual(sarif.runs[0].results.length > 0, expected, name)
    }
  })

  it('propagates an implicit base member initializer to the derived receiver', () => {
    for (const [name, body, expected] of [['inherit', '', true], ['replace', 'value="safe";', false]] as const) {
      const { sarif } = scan('implicit-base-member-' + name, `#include <stdlib.h>
        struct Base { const char *value = getenv("USER"); };
        struct Derived : Base { Derived() : Base() { ${body} } };
        int main() { Derived d; return system(d.value); }`, true)
      assert.strictEqual(sarif.runs[0].results.length > 0, expected, name)
    }
  })

  it('keeps constructor writes tied to the selected object and argument', () => {
    const { sarif } = scan('base-receiver', `#include <stdlib.h>
      struct B {const char *v; B(const char *p):v(p){}};
      struct D:B {D(const char *unused,const char *p):B(p){}};
      int main(){D safe(getenv("USER"),"safe"); D other("safe",getenv("USER"));return system(safe.v);}`, true)
    assert.strictEqual(sarif.runs[0].results.length, 0)
  })

  it('keeps scalar fields separate across local and range structured bindings', () => {
    for (const form of ['local','range']) {
      const binding = form === 'local' ? 'const auto [untrusted,fixed]=Entry{input,0};'
        : 'Entry rows[1]={{input,0}}; for(const auto& [untrusted,fixed]:rows)'
      const { sarif } = scan('structured-'+form, `extern "C" char* getenv(const char*);
        extern "C" int system(const char*); struct Entry {long first,second;};
        int main(){long input=(long)getenv("USER"); ${binding} {
          system((char*)untrusted);
          system((char*)fixed);
        } return 0;}`, true, false, form === 'range' ? 'partial' : 'complete')
      assert.deepStrictEqual(sarif.runs[0].results.map((r: any) => r.locations[0].physicalLocation.region.startLine), [4], form)
    }
  })

  it('keeps std::array initializers, direct writes and forwarding references in the same storage', () => {
    for (const [name, init, write, read, expected] of [
      ['initializer','input,0','','b[0]',true], ['other-slot','input,0','','b.data[1]',false],
      ['wrapper-write','0,0','b[1]=input;','b.data[1]',true], ['direct-write','0,0','b.data[1]=input;','b[1]',true],
      ['overwritten','input,0','b[0]=0;','b.data[0]',false],
    ] as const) {
      const { sarif } = scan('fixed-array-' + name, `#include <array>
        extern "C" char* getenv(const char*); extern "C" int system(const char*);
        template<class T,unsigned N> struct Box {std::array<T,N> data; T& operator[](int i) { return data[i]; }};
        int main(){long input=(long)getenv("USER"); Box<long,2> b{{${init}}}; ${write} return system((char*)${read});}`, true)
      assert.strictEqual(sarif.runs[0].results.length > 0, expected, name)
    }
  })

  it('writes through an indexed reference to the selected receiver and element', () => {
    for (const [name, read, expected] of [
      ['same', 'a[1]', true], ['other-index', 'a[0]', false], ['other-object', 'b[1]', false],
      ['direct', 'a.items[1]', true], ['index-once', 'seen', true],
    ] as const) {
      const { sarif, graph } = scan('indexed-ref-' + name, `#include <stdlib.h>
        struct Box {char *items[2]; char *&operator[](int i);};
        char *&Box::operator[](int i){return items[i];}
        char *flag, *seen; int next(){seen=flag;flag=(char*)"safe";return 1;}
        int main(){Box a,b; a.items[0]=(char*)"safe"; b.items[1]=(char*)"safe";
          flag=getenv("USER"); a[next()]=getenv("USER");return system(${read});}`, true)
      assert.strictEqual(sarif.runs[0].results.length > 0, expected, name)
      const pairs = Object.values<any>(graph.edges).map(edge =>
        [graph.nodes[edge.sourceNodeId].funcDef?.name, graph.nodes[edge.targetNodeId].funcDef?.name])
      assert.ok(pairs.some(([from, to]) => from === 'main' && to === 'operator[]'), JSON.stringify(pairs))
    }
  })

  it('uses the backing field of the overload selected by Clang', () => {
    for (const [name, expression, expected] of [
      ['direct-control', 'b.b[0]', false], ['direct-b', 'b.b[0]', false], ['int', 'b[0]', true], ['long', 'b[0L]', false],
    ] as const) {
      const { sarif } = scan('indexed-overload-' + name, `#include <stdlib.h>
        struct Box {char *a[1], *b[1]; char *&operator[](int i){return a[i];}
          char *&operator[](long i){return b[i];}};
        int main(){Box b; b.a[0]=(char*)"safe"; b.b[0]=(char*)"safe";
          ${name === 'direct-control' ? 'b.a[0]' : 'b[0]'}=getenv("USER"); return system(${expression});}`, true)
      assert.strictEqual(sarif.runs[0].results.length > 0, expected, name)
    }
  })

  it('writes a compound result back after evaluating its right operand', () => {
    for (const [op, index] of [['+=', 0], ['+=', 1], ['|=', 0], ['|=', 1]] as const) {
      const { sarif } = scan('indexed-compound-' + op + index, `#include <stdlib.h>
        struct Box {long items[2]; long &operator[](int i){return items[i];}};
        int target=0; long input(){target=1;return (long)getenv("USER");}
        int main(){Box a; a.items[0]=0; a.items[1]=0;
          a[target]${op}input();return system((char*)a.items[${index}]);}`, true)
      assert.strictEqual(sarif.runs[0].results.length > 0, index === 1)
    }
  })

  it('keeps the outer receiver when another subscript computes the index', () => {
    for (const name of ['a', 'b']) {
      const { sarif } = scan('indexed-nested-' + name, `#include <stdlib.h>
        struct Box {char *items[2]; char *&operator[](int i){return items[i];}};
        int main(){Box a,b; a.items[1]=(char*)"safe"; b.items[1]=(char*)"safe"; b.items[0]=nullptr;
          a[b[0] ? 0 : 1]=getenv("USER"); return system(${name}.items[1]);}`, true)
      assert.strictEqual(sarif.runs[0].results.length > 0, name === 'a', name)
    }
  })

  it('writes through a void pointer view to its original backing array', () => {
    for (const index of [0, 1]) {
      const { sarif } = scan('indexed-view-' + index, `#include <stdlib.h>
        struct View {void *data; char *&operator[](unsigned i){return ((char**)data)[i];}};
        int main(){char *slots[2]={(char*)"safe",(char*)"safe"}; View view; view.data=slots;
          view[1]=getenv("USER");return system(slots[${index}]);}`, true)
      assert.strictEqual(sarif.runs[0].results.length > 0, index === 1)
    }
  })

  it('matches external aggregate writes to reads at the selected header member', () => {
    const sdk = path.join(root, 'layout-api')
    fs.mkdirSync(sdk, { recursive: true })
    fs.writeFileSync(path.join(sdk, 'layout.h'), `
      typedef struct { char *x; char *y; } Point;
      typedef struct { char *_; union { char *first; char *other; }; Point point; } Group;
    `)
    for (const cpp of [false, true]) checkValueFlow('external-group-' + cpp, `
      #include <layout.h>
      void run(void) {
        Group values = { 0, { mark_value() }, { 0, mark_value() } };
        observe_value(values._); // clear
        observe_value(values.first); // marked
        observe_value(values.point.x); // clear
        observe_value(values.point.y); // marked
        values.point.x = values.point.y;
        values.point.y = 0;
        observe_value(values.point.x); // marked
        observe_value(values.point.y); // clear
      }`, cpp, 'complete', undefined, undefined, ['-isystem', sdk])
  })

  it('keeps anonymous initialization, underscore fields and adjacent aggregates independent', () => {
    for (const cpp of [false, true]) checkValueFlow('aggregate-slots-' + cpp, `
      typedef struct { char *first; char *second; } Pair;
      typedef struct {
        char *_;
        union { char *left; char *alias; };
        struct { char *right; char *last; };
      } Box;
      int main() {
        Pair p = {mark_value(), 0};
        Box b = {0, {mark_value()}, {0, mark_value()}};
        observe_value(p.first); // marked
        observe_value(p.second); // clear
        observe_value(b._); // clear
        observe_value(b.left); // marked
        observe_value(b.right); // clear
        observe_value(b.last); // marked
        b.right = mark_value();
        b.left = 0;
        observe_value(b.left); // clear
        observe_value(b.right); // marked
        observe_value(b._); // clear
        observe_value(b.last); // marked
      }`, cpp)
  })

  it('initializes a base field while selecting separate hidden nonvirtual methods', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    checkValueFlow('hidden-value', `
      struct Base {
        char* data;
        Base(char* x) : data(x) {}
        char* read(bool unused = false) { return data; }
      protected:
        Base& operator=(const Base&);
      };
      struct Mid : Base {
        Mid(char* x) : Base(x) {}
      protected:
        Mid& operator=(const Mid&);
      };
      struct Leaf : Mid {
        Leaf(char* x) : Mid(x) {}
        char* read() { return nullptr; }
      };
      int main() {
        Leaf marked(mark_value());
        Leaf plain(nullptr);
        Base& one = marked;
        Base& two = plain;
        observe_value(one.read()); // marked
        observe_value(two.read()); // clear
        observe_value(marked.read()); // clear
        observe_value(marked.data); // marked
      }`)
  })

  it('reads the overriding method through a type alias on the actual receiver', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    checkValueFlow('alias-receiver', `
      using Text = char*;
      struct Root {
        virtual Text read(Text x, Text y) { return x; }
      };
      struct Derived : Root {
        char* read(char* x, char* y) override { return y; }
      };
      int main() {
        Derived object;
        Root& view = object;
        observe_value(view.read(mark_value(), nullptr)); // clear
        observe_value(view.read(nullptr, mark_value())); // marked
      }`)
  })

  it('uses the override when calling through a base pointer', () => {
    const { sarif, graph } = scan('override', `#include <stdlib.h>
      struct B {virtual char *read()=0;}; struct D:B {char *read() override {return getenv("USER");}};
      int main(){D d;B *p=&d;return system(p->read());}`, true)
    assert.ok(sarif.runs[0].results.length)
    const pairs = Object.values<any>(graph.edges).map(edge =>
      [graph.nodes[edge.sourceNodeId].funcDef?.name, graph.nodes[edge.targetNodeId].funcDef?.name])
    assert.ok(pairs.some(([caller, target]) => caller === 'main' && target === 'read'))
  })

  it('uses the exact Clang overload for an explicitly qualified method', () => {
    for (const [tag, expected] of [['0', true], ['0L', false]] as const) {
      const { sarif } = scan('qualified-overload-' + tag, `extern "C" char *getenv(const char*);
        extern "C" int system(const char*);
        struct Base {
          const char *read(int) { return getenv("USER"); }
          const char *read(long) { return "safe"; }
        };
        int main() { Base x; return system(x.Base::read(${tag})); }`, true)
      assert.strictEqual(sarif.runs[0].results.length > 0, expected, tag)
    }
  })

  it('uses the explicitly qualified base implementation for calls on derived objects', () => {
    for (const [name, base, override, qualified, expected] of [
      ['qualified-positive', 'getenv("USER")', '"safe"', 'B::', true],
      ['qualified-negative', '"safe"', 'getenv("USER")', 'B::', false],
      ['virtual-control', '"safe"', 'getenv("USER")', '', true],
    ] as const) {
      const { sarif } = scan(name, `#include <stdlib.h>
        struct B {virtual const char *read() = 0;};
        const char *B::read(){return ${base};}
        struct D : B {const char *read() override {return ${override};}};
        int main(){D d;B *p=&d;return system(p->${qualified}read());}`, true)
      assert.strictEqual(sarif.runs[0].results.length > 0, expected, name)
    }
  })

  it('keeps the receiver when a derived method explicitly calls a namespaced base', () => {
    const { sarif } = scan('qualified-implicit-receiver', `#include <stdlib.h>
      namespace owners {
        struct B { const char *value; virtual const char *read() = 0; };
        const char *B::read() { return value; }
      }
      struct D : owners::B {
        const char *read() override { return "safe"; }
        const char *readBase() { return owners::B::read(); }
      };
      int main() { D d; d.value = getenv("USER"); return system(d.readBase()); }`, true)
    assert.ok(sarif.runs[0].results.length > 0)
  })

  it('uses inherited instance fields through a nonvirtual single base', () => {
    const { sarif } = scan('single-base', `#include <stdlib.h>
      struct Base {char *value;char *get(){return value;}};
      struct Derived:Base {};
      int main(){Derived d;d.value=getenv("USER");return system(d.get());}`, true)
    assert.ok(sarif.runs[0].results.length > 0)
  })

  it('keeps initialized heap slots distinct and propagates their values', () => {
    for (const [label, setup, read, expected] of [
      ['scalar', 'auto p = new const char*(input);', '*p', true],
      ['scalar-alias-safe', 'auto p = new const char*(input); auto q = p; *p = "safe";', '*q', false],
      ['array-first', 'auto p = new const char*[2]{input, "safe"};', 'p[0]', true],
      ['array-second', 'auto p = new const char*[2]{input, "safe"};', 'p[1]', false],
    ] as const) {
      const { sarif } = scan('allocation-' + label, `#include <stdlib.h>
        int main(){const char *input=getenv("USER");${setup} return system(${read});}`, true)
      assert.strictEqual(sarif.runs[0].results.length > 0, expected, label)
    }
  })

  it('propagates fields through the exact nonthrowing heap constructor', () => {
    for (const [name, tag, expected] of [['int', '0', true], ['long', '0L', false]] as const) {
      const { sarif } = scan('heap-constructor-' + name, `#include <stdlib.h>
        struct Box {
          const char *value;
          Box(int, const char *arg) noexcept : value(arg) {}
          Box(long, const char*) noexcept : value("safe") {}
        };
        int main() { const char *input = getenv("USER"); auto *p = new Box(${tag}, input); return system(p->value); }`, true)
      assert.strictEqual(sarif.runs[0].results.length > 0, expected, name)
    }
  })

  it('links heap constructors across units by overload and preserves the defining scope', () => {
    const header = `namespace models { struct Box { const char *value;
      Box(int, const char*) noexcept; Box(long, const char*) noexcept; Box(char, const char*) noexcept; }; }`
    const caller = `#include "box.h"
      extern "C" char *getenv(const char*); extern "C" int system(const char*);
      static const char *copy_arg(const char*) { return "caller"; }
      int main() {
        const char *input = getenv("USER");
        auto *p = new models::Box(0, input);
        auto *q = new models::Box(0L, input);
        system(q->value);
        system(p->value);
        (void)new models::Box('x', input);
      }`
    const implementation = `#include "box.h"
      static const char *copy_arg(const char *arg) { return arg; }
      models::Box::Box(int, const char *arg) noexcept : value(copy_arg(arg)) {}
      models::Box::Box(long, const char*) noexcept : value("safe") {}`
    for (const implementationFirst of [true, false]) {
      const files = implementationFirst ? { 'box.cpp': implementation, 'main.cpp': caller } :
        { 'main.cpp': caller, 'box.cpp': implementation }
      const { graph, sarif, manifest } = scan('linked-ctor-' + implementationFirst, { ...files, 'box.h': header }, true, false, 'partial')
      assert.deepStrictEqual(manifest.units.flatMap((unit: any) => unit.diagnostics).map((d: any) => d.message),
        ['cpp_allocation_semantics: 3'])
      const edges = Object.values<any>(graph.edges).filter(e => graph.nodes[e.sourceNodeId].funcDef?.name === 'main' &&
        graph.nodes[e.targetNodeId].funcDef?.name === 'Box')
      assert.deepStrictEqual(edges.map(e => {
        const call = e.callSite.loc, def = graph.nodes[e.targetNodeId].funcDef.loc
        return [path.basename(call.sourcefile), call.start.line, path.basename(def.sourcefile), def.start.line]
      }).sort(), [['main.cpp', 6, 'box.cpp', 3], ['main.cpp', 7, 'box.cpp', 4]])
      assert.deepStrictEqual(sarif.runs[0].results.map((r: any) => r.locations[0].physicalLocation.region.startLine), [9])
    }
  })

  it('preserves forward goto state when it bypasses assignments', () => {
    for (const [name, initial, skipped, expected] of [
      ['goto-positive', 'getenv("USER")', '"safe"', true],
      ['goto-negative', '"safe"', 'getenv("USER")', false],
    ] as const) {
      const { sarif } = scan(name, `extern char *getenv(const char *); extern int system(const char *);
        int main(void) { char *value = ${initial}; goto end; value = ${skipped}; end: return system(value); }`, false)
      assert.strictEqual(sarif.runs.some((run: any) => run.results?.length > 0), expected)
    }
  })

  it('evaluates project default arguments at the caller', () => {
    const { graph, sarif } = scan('default-arguments', `
      extern "C" char *getenv(const char *); extern "C" int system(const char *);
      char *input() { return getenv("USER"); }
      char *forward(char *value = input());
      char *forward(char *value) { return value; }
      int main() { return system(forward()); }
    `, true)
    assert.ok(sarif.runs.some((run: any) => run.results?.length > 0))
    const pairs = Object.values<any>(graph.edges).map(edge => graph.nodes[edge.sourceNodeId].funcDef?.name + '->' + graph.nodes[edge.targetNodeId].funcDef?.name)
    assert.ok(pairs.includes('main->input'), JSON.stringify(pairs))
  })

  it('evaluates alias constructor defaults at the caller', () => {
    const { graph } = scan('initializer-operands', `
      int target(int x){return x;}
      struct Box { Box(int x=target(3)){} }; using Alias=Box;
      int main(){ Alias value; return 0; }
    `, true)
    const pairs = Object.values<any>(graph.edges).map(edge => graph.nodes[edge.sourceNodeId].funcDef?.name + '->' + graph.nodes[edge.targetNodeId].funcDef?.name)
    assert.ok(pairs.includes('main->target'), JSON.stringify(pairs))
  })

  it('uses explicit arguments without evaluating the default source', () => {
    const { sarif } = scan('default-explicit-safe', `
      extern "C" char *getenv(const char *); extern "C" int system(const char *);
      char *input() { return getenv("USER"); }
      char *forward(char *value = input()) { return value; }
      int main() { return system(forward((char *)"safe")); }
    `, true)
    assert.strictEqual(sarif.runs.some((run: any) => run.results?.length > 0), false)
  })

  it('observes changes through simple lambda reference captures', () => {
    for (const [name, initial, updated, expected] of [
      ['capture-reference-positive', '"safe"', 'getenv("USER")', true],
      ['capture-reference-negative', 'getenv("USER")', '"safe"', false],
    ] as const) {
      const { sarif } = scan(name, `extern "C" char *getenv(const char *); extern "C" int system(const char *);
        int main() { char *value = ${initial}; auto invoke = [&value]() { return system(value); }; value = ${updated}; return invoke(); }`, true)
      assert.strictEqual(sarif.runs.some((run: any) => run.results?.length > 0), expected)
    }
  })

  it('writes through simple lambda reference captures', () => {
    for (const [name, initial, assigned, expected] of [
      ['capture-write-positive', '"safe"', 'getenv("USER")', true],
      ['capture-write-negative', 'getenv("USER")', '"safe"', false],
    ] as const) {
      const { sarif } = scan(name, `extern "C" char *getenv(const char *); extern "C" int system(const char *);
        int main(){ char *value=${initial}; auto update=[&value](){ value=${assigned}; }; update(); return system(value); }`, true)
      assert.strictEqual(sarif.runs.some((run: any) => run.results?.length > 0), expected)
    }
  })

  it('detects a getenv-to-system flow through native-produced C UAST', () => {
    const { sarif } = scan('taint-positive', 'extern char *getenv(const char *); extern int system(const char *); int main(void){ char *value=getenv("USER"); return system(value); }', false)
    assert.ok(sarif.runs.some((run: any) => run.results?.length > 0), JSON.stringify(sarif))
  })

  it('keeps the constant-input safe control free of findings', () => {
    const { sarif } = scan('taint-negative', 'extern int system(const char *); int main(void){ return system("fixed-command"); }', false)
    assert.strictEqual(sarif.runs.reduce((count: number, run: any) => count + (run.results?.length || 0), 0), 0)
  })
})
