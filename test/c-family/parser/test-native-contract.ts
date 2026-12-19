import * as assert from 'assert'
import { createHash } from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { spawnSync } from 'child_process'

const engine = path.resolve(__dirname, '../../..')
const driver = process.env.YASA_NATIVE_TEST_CLANGXX
const helper = process.env.YASA_NATIVE_TEST_HELPER
const nativeSuite = driver && helper ? describe : describe.skip

// This lane requires a matching SDK and real executable. The fallback tests run independently.
nativeSuite('native LibTooling semantic contract', function () {
  this.timeout(120_000)
  let root: string
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-native-contract-')) })
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

  function scan(files: Record<string, string>, mode: 'auto' | 'required' | 'off' | 'default', flags: string[] = []) {
    const input = path.join(root, 'input')
    fs.mkdirSync(input, { recursive: true })
    const units = []
    const commands = []
    for (const [name, source] of Object.entries(files)) {
      const filename = path.join(input, name)
      fs.mkdirSync(path.dirname(filename), { recursive: true })
      fs.writeFileSync(filename, source)
      if (name.endsWith('.h')) continue
      const c = name.endsWith('.c')
      const compiler = c ? path.join(path.dirname(driver!), 'clang') : driver!
      const argv = [compiler, ...(c ? ['-std=c11'] : ['-std=c++17']), ...flags, '-c', filename]
      const entryId = createHash('sha256').update(JSON.stringify([input, filename, argv])).digest('hex')
      units.push({ entryId, domainId: 'app' })
      commands.push({ directory: input, file: filename, arguments: argv })
    }
    const db = path.join(root, 'compile_commands.json')
    const profile = path.join(root, 'profile.json')
    fs.writeFileSync(db, JSON.stringify(commands))
    fs.writeFileSync(profile, JSON.stringify({ version: 1, profileId: 'native-contract', units }))
    const report = path.join(root, mode)
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', input,
      '--language', 'c-cpp', '--astBackend', 'clang', ...(mode === 'default' ? [] : ['--nativeExtractor', mode]), '--nativeExtractorPath', helper!,
      '--compileCommands', db, '--buildProfile', profile, '--callgraphOnly', '--dumpAllCG', '--report', report],
    { cwd: engine, encoding: 'utf8', timeout: 90_000 })
    assert.ifError(child.error)
    const read = (name: string) => JSON.parse(fs.readFileSync(path.join(report, name), 'utf8'))
    const manifest = read('analysis-manifest.json')
    return { manifest, timings: read('phase-timings.json'), graph: read('callgraph.json').domains[0]?.graph, code: child.status, log: child.stdout + child.stderr }
  }

  it('exports the selected mixed build, including catch-all and nested templates, in profile order', () => {
    const input = path.join(root, '项目')
    fs.mkdirSync(input)
    const commands = ['test.c', 'one.cpp', 'two.cpp', 'three.cpp', 'excluded.cpp'].map((name, i) => {
      const file = path.join(input, name)
      fs.writeFileSync(file, i === 0 ? 'int c(void) { return 1; }' : i === 4 ? '#error excluded' :
        'template<class T> struct Box { template<class U> U pass(U u) { return u; } };\n' +
        'int run() { try { return Box<int>().pass(1); } catch (...) { return 0; } }\n')
      return { directory: input, file, arguments: [i === 0 ? path.join(path.dirname(driver!), 'clang') : driver!, '-c', file] }
    })
    const db = path.join(root, 'db.json')
    const profile = path.join(root, 'profile.json')
    const units = commands.slice(0, 4).reverse().map(c => ({
      entryId: createHash('sha256').update(JSON.stringify([input, c.file, c.arguments])).digest('hex'), domainId: 'lib',
    }))
    fs.writeFileSync(db, JSON.stringify(commands))
    fs.writeFileSync(profile, JSON.stringify({ version: 1, profileId: 'mixed', units }))
    const cli = (source: string, flag: string, report: string) => {
      const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
        '--language=c-cpp', flag, '--compileCommands', db, '--buildProfile', profile, '--workerCount', '2',
        '--nativeExtractor', 'required', '--nativeExtractorPath', helper!, '--report', report], { cwd: engine, encoding: 'utf8' })
      assert.ifError(child.error)
      assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    }
    const report = path.join(root, 'trees')
    cli(input, '--dumpAllAST', report)
    const manifest = JSON.parse(fs.readFileSync(path.join(report, 'manifest.json'), 'utf8'))
    assert.strictEqual(manifest.completed, 4)
    assert.deepStrictEqual(manifest.results.map((u: any) => u.entryId), units.map(u => u.entryId))
    for (const row of manifest.results) {
      assert.strictEqual(row.frontend.actual, 'native')
      const ast = JSON.parse(fs.readFileSync(path.join(report, row.output), 'utf8'))
      assert.strictEqual(ast.type, 'CompileUnit')
      assert.strictEqual(ast.language, row.language)
      assert.strictEqual(ast._meta.compilerDump.backend, 'clang')
      if (row.language === 'cpp') assert.match(JSON.stringify(ast), /"cppCatchAll":true/)
    }
    const single = path.join(root, 'one.json')
    cli(commands[0].file, '--dumpAST', single)
    const ast = JSON.parse(fs.readFileSync(single, 'utf8'))
    assert.strictEqual(ast._meta.compilerDump.entryId, units[3].entryId)
    assert.strictEqual(ast.body[0]._meta.originalLocation.physicalFile, commands[0].file)
  })

  it('preserves the order and owners of callback fields in compact C graph layouts', () => {
    const result = scan({
      'ops.h': 'struct Ops { int code; int (*read)(void); int (*write)(void); }; extern struct Ops ops;',
      'register.c': '#include "ops.h"\nint first(void){return 1;} int second(void){return 2;} struct Ops ops = {3, first, second};',
      'run.c': '#include "ops.h"\nint get(void){return ops.read();} int put(void){return ops.write();}',
    }, 'required')
    assert.strictEqual(result.code, 0, result.log)
    const unit = result.manifest.units[0]
    const ast = JSON.parse(fs.readFileSync(path.join(root, 'required', 'units', unit.unitId, 'uast.json'), 'utf8'))
    const record = ast.body.find((n: any) => n.id?.name === 'Ops' && n._meta?.cGraphFields)
    assert.deepStrictEqual(record._meta.cGraphFields.map((pair: any) => pair[0]), ['code', 'read', 'write'])
    const { graph } = result
    const targets = (name: string) => Object.values<any>(graph.edges).filter(e =>
      graph.nodes[e.sourceNodeId]?.funcDef?.name === name).map(e => graph.nodes[e.targetNodeId]?.funcDef?.name).filter(Boolean)
    assert.deepStrictEqual(targets('get'), ['first'])
    assert.deepStrictEqual(targets('put'), ['second'])
  })

  it('resolves direct and forwarded formal callbacks by parameter slot across C and C++', () => {
    const c = `typedef void (*task)(int);
      void original(int x) {}
      void invoke(task cb) { (*cb)(7); }
      void step(task cb, int n);
      void relay(task cb) { step(cb, 0); }
      void step(task cb, int n) { if (n) relay(cb); else invoke(cb); }
      void pair(task left, task right) { right(1); }
      void replace(task cb) { cb = original; cb(2); }`
    const cpp = `using task = void (*)(int);
      extern "C" { void invoke(task); void relay(task); void pair(task, task); void replace(task); }
      static void first(int x) {} static void second(int x) {} static void unused(int x) {}
      void run() {
        if (false) invoke(unused);
        invoke(first); relay(&second); pair(first, second); replace(second);
      }`
    for (const mode of ['required', 'off'] as const) {
      const input = mode === 'required' ? { 'dispatch.c': c, 'use.cpp': cpp } : { 'use.cpp': cpp, 'dispatch.c': c }
      const { graph, code, log } = scan(input, mode)
      assert.strictEqual(code, 0, log)
      const targets = (name: string) => Object.values<any>(graph.edges).filter(e =>
        graph.nodes[e.sourceNodeId]?.funcDef?.name === name).map(e => graph.nodes[e.targetNodeId]?.funcDef?.name).sort()
      assert.deepStrictEqual(targets('invoke'), ['first', 'second'])
      assert.deepStrictEqual(targets('pair'), ['second'])
      assert.deepStrictEqual(targets('replace'), ['original'])
    }
  })

  it('forwards callbacks through C++ methods, constructors and static methods of local classes', () => {
    const header = `#pragma once
      using Task = void (*)(int);
      struct Queue {
        void dispatch(Task cb) { (*cb)(1); }
        void route(Task);
        void route(Task cb, bool) { discard(cb); }
        void discard(Task cb) { cb(8); }
        void start();
        void finish();
      };
      void submit(Task);`
    const api = `#include "api.h"
      namespace {
      struct Slot {
        Task const job;
        explicit Slot(Task fn): job(fn) {}
        void run_saved() { job(2); }
      };
      }
      void Queue::route(Task fn) { dispatch(fn); }
      void submit(Task task) { Slot slot(task); slot.run_saved(); }`
    const user = `#include "api.h"
      void from_start(int) {}
      void from_finish(int) {}
      void via_method(int) {}
      void via_slot(int) {}
      void other_slot(int) {}
      void alternative(int) {}
      void Queue::start() {
        struct State {static void handle(int x) { from_start(x); }};
        dispatch(&State::handle);
      }
      void Queue::finish() {
        struct State {static void handle(int x) { from_finish(x); }};
        dispatch(&State::handle);
      }
      namespace {
      struct Slot {
        Task const job;
        explicit Slot(Task fn): job(fn) {}
        void run_other() { (*job)(3); }
      };
      }
      void enter() {
        Queue q; q.start(); q.finish();
        q.route(via_method); q.route(alternative, true);
        submit(&via_slot); Slot slot(other_slot); slot.run_other();
      }`
    for (const mode of ['required', 'off'] as const) {
      const order = mode === 'required' ? { 'api.cpp': api, 'user.cpp': user } : { 'user.cpp': user, 'api.cpp': api }
      const { graph, code, log } = scan({ 'api.h': header, ...order }, mode)
      assert.strictEqual(code, 0, log)
      const targets = (name: string) => {
        const found = new Map<string, string>()
        for (const edge of Object.values<any>(graph.edges)) {
          if (graph.nodes[edge.sourceNodeId]?.funcDef?.name !== name) continue
          const target = graph.nodes[edge.targetNodeId]?.funcDef
          if (target?.name) found.set(edge.targetNodeId, target.name)
        }
        return [...found.values()].sort()
      }
      assert.deepStrictEqual(targets('dispatch'), ['handle', 'handle', 'via_method'])
      assert.deepStrictEqual(targets('handle'), ['from_finish', 'from_start'])
      assert.deepStrictEqual(targets('discard'), ['alternative'])
      assert.deepStrictEqual(targets('run_saved'), ['via_slot'])
      assert.deepStrictEqual(targets('run_other'), ['other_slot'])
    }
  })

  it('tracks queued function pointers by virtual registration and queue field, independent of source order', () => {
    const header = `#pragma once
      using Fn = void (*)(int);
      struct Dispatch { virtual void post(Fn, int) = 0; };
      struct Unrelated { virtual void post(Fn, int) = 0; };`
    const sender = `#include "api.h"
      struct Actions { static void run(int) {} };
      void wrong(int) {}
      void send(Dispatch *p, Unrelated *other) {
        p->post(&Actions::run, 7);
        other->post(wrong, 1);
      }`
    const receiver = `#include "api.h"
      #include <queue>
      void backup(int) {}
      struct Worker : Dispatch {
        struct Item {
          Item(Fn job, int value) : job(job), value(value) {}
          Fn const job;
          int value;
        };
        std::queue<Item> queue, delayed;
        void post(Fn cb, int x) override { queue.emplace(cb, x); }
        void later() { delayed.emplace(backup, 42); }
        void consume() {
          auto local = queue.front().job;
          auto value = queue.front().value;
          queue.pop();
          local(value);
        }
        void deferred() { delayed.back().job(1); }
        void replace() { auto f = queue.front().job; f = backup; f(0); }
      };`
    for (const mode of ['required', 'off'] as const) {
      const order = mode === 'required' ? { 'receiver.cpp': receiver, 'sender.cpp': sender }
        : { 'sender.cpp': sender, 'receiver.cpp': receiver }
      const { graph, code, log } = scan({ 'api.h': header, ...order }, mode)
      assert.ok(graph && (code === 0 || code === 2), log)
      const targets = (name: string) => {
        const names = Object.values<any>(graph.edges)
          .filter(e => graph.nodes[e.sourceNodeId]?.funcDef?.name === name)
          .map(e => graph.nodes[e.targetNodeId]?.funcDef?.name)
          .filter(n => ['run', 'wrong', 'backup'].includes(n))
        return [...new Set(names)].sort()
      }
      assert.deepStrictEqual(targets('consume'), ['run'])
      assert.deepStrictEqual(targets('deferred'), ['backup'])
      assert.deepStrictEqual(targets('replace'), ['backup'])
    }
  })

  it('resolves read-only C tables by object and retains the field union for unknown receivers', () => {
    const result = scan({
      'ops.h': 'struct Ops { int (*read)(void); }; extern const struct Ops left, right;',
      'tables.c': '#include "ops.h"\nint a(void){return 1;} int b(void){return 2;} const struct Ops left = {.read = a}, right = {b};',
      'run.c': '#include "ops.h"\nint get(void){return left.read();} int put(void){return right.read();}\nint any(const struct Ops *p){return p->read();}',
    }, 'required')
    assert.strictEqual(result.code, 0, result.log)
    const { graph } = result
    const targets = (name: string) => Object.values<any>(graph.edges).filter(e =>
      graph.nodes[e.sourceNodeId]?.funcDef?.name === name).map(e => graph.nodes[e.targetNodeId]?.funcDef?.name).filter(Boolean).sort()
    assert.deepStrictEqual(targets('get'), ['a'])
    assert.deepStrictEqual(targets('put'), ['b'])
    assert.deepStrictEqual(targets('any'), ['a', 'b'])
  })

  it('does not freeze a mutable receiver at its constructor value for independent graph roots', () => {
    const result = scan({ 'receiver.cpp': `void yes() {} void no() {} void other() {} void never() {}
      struct State {
        bool flag = false; int mode = 0;
        void on() { flag = true; mode = 1; }
        void reset() { flag = false; if (flag) never(); }
        void run() { if (flag) yes(); else no(); switch (mode) { case 1: other(); break; } }
      };
      void use(State &s) { s.run(); s.reset(); }` }, 'required')
    const { graph } = result
    const targets = (name: string) => Object.values<any>(graph.edges).filter(e =>
      graph.nodes[e.sourceNodeId]?.funcDef?.name === name).map(e => graph.nodes[e.targetNodeId]?.funcDef?.name).filter(Boolean).sort()
    assert.deepStrictEqual(targets('run'), ['no', 'other', 'yes'])
    assert.deepStrictEqual(targets('reset'), [])
  })

  it('links compiler-generated copy assignment to its member operator and keeps local names private', () => {
    const files = { 'copy.cpp': `void observe() {}
      struct Item {
        Item& operator=(const Item&) { observe(); return *this; }
      };
      struct Wrapper { Item item; };
      void copy(Wrapper& out, const Wrapper& in) { out = in; }
      struct A { void run() { int tmp = 1; if (tmp) observe(); } };
      struct B { void run() { int tmp = 0; if (tmp) observe(); } };` }
    for (const mode of ['required', 'off'] as const) {
      const { graph } = scan(files, mode)
      const calls = Object.values<any>(graph.edges).map(e => {
        const from = graph.nodes[e.sourceNodeId]?.funcDef, to = graph.nodes[e.targetNodeId]?.funcDef
        return [from?.loc?.start?.line, from?.name, to?.loc?.start?.line, to?.name]
      })
      assert.ok(calls.some(([l, f, t, g]) => l === 6 && f === 'copy' && t === 5 && g === 'operator='), JSON.stringify(calls))
      assert.ok(calls.some(([l, f, t, g]) => l === 5 && f === 'operator=' && t === 3 && g === 'operator='))
      assert.ok(calls.some(([l, , , g]) => l === 3 && g === 'observe'))
      assert.deepStrictEqual(calls.filter(([, f, , g]) => f === 'run' && g === 'observe').map(([l]) => l), [7])
    }
  })

  it('tracks callback fields in inline C++ methods without mixing types with the same field name', () => {
    const { graph } = scan({ 'inline.cpp': `int good(int n) { return n; } int other(int n) { return n; }
      struct Left { int (*apply)(int); };
      struct Right { int (*apply)(int); };
      Left a = {good};
      Right b = {other};
      struct User {
        int go(Left *p) { return p->apply(1); }
        int use(Right *p) { return p->apply(2); }
      };` }, 'required')
    const targets = (name: string) => Object.values<any>(graph.edges).filter(e =>
      graph.nodes[e.sourceNodeId]?.funcDef?.name === name).map(e =>
        graph.nodes[e.targetNodeId]?.funcDef?.name).filter(Boolean)
    assert.deepStrictEqual(targets('go'), ['good'])
    assert.deepStrictEqual(targets('use'), ['other'])
  })

  it('keeps the body of every method overload as a distinct graph root', () => {
    const { graph } = scan({ 'overloads.cpp': `void first() {} void second() {} void third() {}
      struct F {
        int pick(int x) { return x; }
        int pick() { first(); return 1; }
        int pick(double x) { second(); return 2; }
        int pick(const char *p) { third(); return 3; }
      };` }, 'required')
    const targets = Object.values<any>(graph.edges).filter(e =>
      graph.nodes[e.sourceNodeId]?.funcDef?.name === 'pick').map(e =>
        [graph.nodes[e.sourceNodeId]?.funcDef?.loc?.start?.line, graph.nodes[e.targetNodeId]?.funcDef?.name])
    assert.deepStrictEqual(targets.sort(), [[4, 'first'], [5, 'second'], [6, 'third']])
  })

  it('keeps calls reachable after a possible output write and an unknown number of loop updates', () => {
    const result = scan({ 'flow.c': `void yes(void){} void no(void){} void other(void){} void never(void){}
      extern void update(_Bool *);
      void check(_Bool *p) {
        *p = 0; update(p); if (*p) yes(); else no();
        *p = 0; if (*p) never();
      }
      void optional_write(int n) {
        _Bool done = 0;
        if (n) done = 1;
        if (!done) yes();
        if (done) other();
        done = 0;
        if (n) { done = 1; return; }
        if (done) never();
      }
      void empty(int choose) {
        if (choose) ; else return;
        yes();
        if (choose) return; else return;
        never();
      }
      void loop(int count) {
        int i = 0; while (count-- > 0) { i++; }
        switch (i) { case 0: yes(); break; case 3: other(); break; }
        i = 0; switch (i) { case 3: never(); break; }
      }` }, 'required')
    assert.strictEqual(result.code, 0, result.log)
    const { graph } = result
    const targets = (name: string) => Object.values<any>(graph.edges).filter(e =>
      graph.nodes[e.sourceNodeId]?.funcDef?.name === name).map(e => graph.nodes[e.targetNodeId]?.funcDef?.name).filter(Boolean).sort()
    assert.deepStrictEqual(targets('check'), ['no', 'yes'])
    assert.deepStrictEqual(targets('loop'), ['other', 'yes'])
    assert.deepStrictEqual(targets('empty'), ['yes'])
    assert.deepStrictEqual(targets('optional_write'), ['other', 'yes'])
  })

  it('invalidates a stale literal at an address passed to an external call until an explicit write', () => {
    const result = scan({ 'outputs.c': `extern void parse(char **);
      extern void update(_Bool *); extern void inspect(const _Bool *);
      void yes(void){} void no(void){} void other(void){} void never(void){}
      void known(_Bool *flag) { *flag = 0; }
      void run(void) {
        char *end = 0; const char *pos;
        parse(&end); pos = end;
        switch (*pos) { case '.': yes(); break; case 0: no(); break; }
        _Bool flag = 0; update(&flag); _Bool copy = flag;
        if (copy) other();
        flag = 0; if (flag) never();
        inspect(&flag); if (flag) never();
        known(&flag); if (flag) never();
      }` }, 'required')
    assert.strictEqual(result.code, 0, result.log)
    const { graph } = result
    const targets = Object.values<any>(graph.edges).filter(e =>
      graph.nodes[e.sourceNodeId]?.funcDef?.name === 'run').map(e => graph.nodes[e.targetNodeId]?.funcDef?.name)
    assert.deepStrictEqual(targets.filter(Boolean).sort(), ['known', 'no', 'other', 'yes'])
  })

  it('keeps possible pointer outputs when a previously visited body is skipped by the graph traversal', () => {
    const result = scan({ 'reuse.c': `struct State { _Bool ready; };
      void set(_Bool *out, int n) { *out = 0; if (n) *out = 1; }
      void read_only(const _Bool *flag) { (void)*flag; }
      void go(void){} void wait_more(void){} void never(void){}
      void run(struct State *s, int n) {
        _Bool ready = 0;
        read_only(&ready); if (ready) never();
        set(&ready, n); s->ready = ready;
        if (s->ready) go(); else wait_more();
        ready = 0; if (ready) never();
      }` }, 'required')
    assert.strictEqual(result.code, 0, result.log)
    const { graph } = result
    const targets = Object.values<any>(graph.edges).filter(e =>
      graph.nodes[e.sourceNodeId]?.funcDef?.name === 'run').map(e => graph.nodes[e.targetNodeId]?.funcDef?.name)
    assert.deepStrictEqual(targets.filter(Boolean).sort(), ['go', 'read_only', 'set', 'wait_more'])
  })

  it('accounts for a zero-trip loop without losing definite writes in the body or on other receivers', () => {
    const result = scan({ 'loops.c': `struct Item { _Bool ready; };
      void hit(void){} void skip(void){} void body(void){} void other(void){} void reset(void){} void once(void){}
      void run(struct Item *a, struct Item *b, int n) {
        b->ready = 0;
        while (n-- > 0) {
          a->ready = 1;
          if (!a->ready) body();
        }
        if (a->ready) hit(); else skip();
        if (b->ready) other();
        a->ready = 0;
        if (a->ready) reset();
        do { a->ready = 1; } while (0);
        if (a->ready) return; else once();
      }` }, 'required')
    assert.strictEqual(result.code, 0, result.log)
    const { graph } = result
    const targets = Object.values<any>(graph.edges).filter(e =>
      graph.nodes[e.sourceNodeId]?.funcDef?.name === 'run').map(e => graph.nodes[e.targetNodeId]?.funcDef?.name)
    assert.deepStrictEqual(targets.filter(Boolean).sort(), ['hit', 'skip'])
  })

  it('keeps unknown array elements distinct from their literal index in a switch', () => {
    const result = scan({ 'index.c': `void upper(void){} void other(void){} void never(void){}
      void dispatch(const char *p) { switch (p[0]) { case 'A': upper(); break; default: other(); } }
      void constant(void) { switch (0) { case 'A': never(); break; default: other(); } }` }, 'required')
    assert.strictEqual(result.code, 0, result.log)
    const { graph } = result
    const callees = (name: string) => Object.values<any>(graph.edges).filter(e =>
      graph.nodes[e.sourceNodeId]?.funcDef?.name === name).map(e => graph.nodes[e.targetNodeId]?.funcDef?.name).sort()
    assert.deepStrictEqual(callees('dispatch'), ['other', 'upper'])
    assert.deepStrictEqual(callees('constant'), ['other'])
  })

  it('does not bind the dependent template pattern to one of its overload instantiations by position', () => {
    const result = scan({ 'same.cpp': `int one(int x){return x;} int one(double x){return (int)x;}
      template<class T> int use(T x){ return one(x); }
      int run(){return use(2) + use(1.5);}` }, 'required')
    const unit = result.manifest.units[0]
    const ast = JSON.parse(fs.readFileSync(path.join(root, 'required', 'units', unit.unitId, 'uast.json'), 'utf8'))
    const targets: any[] = []
    const visit = (value: any) => {
      if (!value || typeof value !== 'object') return
      if (value.type === 'CallExpression') targets.push(value.callee)
      for (const [key, child] of Object.entries(value)) if (key !== '_meta' && key !== 'loc') visit(child)
    }
    visit(ast)
    const pattern = targets.find(n => n._meta?.clangDependent)
    assert.strictEqual(pattern?.name, 'one')
    assert.ok(!pattern._meta.cFamilySymbol)
    const bound = targets.filter(n => n !== pattern && n.loc.start.line === pattern.loc.start.line)
    assert.strictEqual(bound.length, 2)
    assert.strictEqual(new Set(bound.map(n => n._meta.cFamilySymbol.key)).size, 2)
  })

  it('does not bind a C function to a same-named unrelated system template', () => {
    const files = {
      'wrapper.h': `#pragma GCC system_header
        extern "C" double transform(double);
        namespace wrappers { template<class T> T transform(T x) { return x + 1; } }
        using wrappers::transform;`,
      'sample.cpp': '#include "wrapper.h"\ndouble run(double x){ return transform(x); }',
    }
    for (const mode of ['required', 'off'] as const) {
      const result = scan(files, mode)
      assert.strictEqual(result.code, 0, result.log)
      assert.strictEqual(result.manifest.units[0].status, 'analyzed')
    }
  })

  it('retains both SIMD operand calls on the shared C graph path', () => {
    const files = { 'vector.c': `typedef int I __attribute__((vector_size(16)));
      typedef float F __attribute__((vector_size(16)));
      I left(I x){ return x; } I right(I x){ return x; }
      F run(I x){ return __builtin_convertvector(__builtin_shufflevector(left(x), right(x), 0,0,5,6), F); }` }
    for (const mode of ['required', 'off'] as const) {
      const result = scan(files, mode)
      assert.strictEqual(result.code, 0, result.log)
      const graph = result.graph
      const targets = Object.values<any>(graph.edges).filter(e =>
        graph.nodes[e.sourceNodeId]?.funcDef?.name === 'run').map(e => graph.nodes[e.targetNodeId]?.funcDef?.name)
      assert.deepStrictEqual(targets.sort(), ['left', 'right'])
    }
  })

  it('selects native extraction by default for both languages in one domain', () => {
    const header = Array.from({length: 1500}, (_, i) => `typedef unsigned long header_type_${i};`).join('\n')
    const body = (name: string) => `#include "shared.h"\nint ${name}(void){ return dispatch(); }`
    const files = {
      'shared.h': header + '\nextern int pick(void); static inline int dispatch(void){return _Generic(0,int:pick,default:pick)();}',
      'aa.c': body('one'), 'bb.c': body('two'),
      'cc.c': '#define pick alternative\n' + body('three'),
      'main.cpp': 'extern "C" { int one(); int two(); int three(); int pick(){return 1;} int alternative(){return 2;} } int main(){return one()+two()+three();}',
    }
    const plain = scan(files, 'off')
    const actual = scan(files, 'default')
    assert.strictEqual(plain.code, 0, plain.log)
    assert.strictEqual(actual.code, 0, actual.log)
    assert.deepStrictEqual(actual.manifest.units.map((u: any) => [u.language, u.frontend.actual]),
      [['c', 'native'], ['c', 'native'], ['c', 'native'], ['cpp', 'native']])
    assert.ok(actual.timings.precompileUnitTotals.expandedPchUnits >= 1)
    const edges = (g: any) => Object.values<any>(g.edges).map(e => {
      const source = g.nodes[e.sourceNodeId]?.funcDef, target = g.nodes[e.targetNodeId]?.funcDef
      return JSON.stringify([source?.name, target?.name, e.callSite?.loc?.sourcefile, e.callSite?.loc?.start])
    }).sort()
    assert.deepStrictEqual(edges(actual.graph), edges(plain.graph))
    const targets = Object.values<any>(actual.graph.edges).filter(e =>
      actual.graph.nodes[e.sourceNodeId]?.funcDef?.name === 'dispatch').map(e => actual.graph.nodes[e.targetNodeId]?.funcDef?.name)
    assert.ok(targets.includes('pick') && targets.includes('alternative'))
  })

  it('uses semantic virtual dispatch for derived classes even without an override keyword', () => {
    const result = scan({ 'virtual.cpp': `
      struct Base { virtual int dynamic() { return 1; } };
      struct Derived : Base {
        int dynamic() { return 2; }
        int fixed() { return 3; }
      };
      int f(Derived *d) { return d->dynamic() + d->fixed(); }
    ` }, 'required')
    assert.ok(result.graph, result.log)
    const unit = result.manifest.units[0]
    assert.strictEqual(unit.frontend.actual, 'native')
    const ast = JSON.parse(fs.readFileSync(path.join(root, 'required', 'units', unit.unitId, 'uast.json'), 'utf8'))
    const calls = new Map<string, any>()
    JSON.stringify(ast, (_key, node) => {
      if (node?.type === 'CallExpression') calls.set(node.callee.property?.name, node)
      return node
    })
    assert.ok(calls.get('fixed')?._meta.clangSameUnitMethod)
    assert.ok(calls.has('dynamic'))
    assert.strictEqual(calls.get('dynamic')._meta.clangSameUnitMethod, undefined)
    assert.strictEqual(calls.get('dynamic').callee._meta.clangDirectMethod, undefined)
    assert.ok(Object.values<any>(result.graph.edges).some(edge =>
      result.graph.nodes[edge.sourceNodeId].funcDef?.name === 'f' &&
      result.graph.nodes[edge.targetNodeId].funcDef?.name === 'fixed'))
  })

  for (const lang of ['c', 'cpp']) it('preserves external field identities in a precompiled prefix for ' + lang, () => {
    const dir = path.join(root, 'sdk')
    fs.mkdirSync(dir)
    const external = path.join(dir, 'shape.h')
    fs.writeFileSync(external, 'typedef struct { int width, height; } Shape;\n')
    const padding = Array.from({ length: 1600 }, (_, i) => 'typedef long Padding' + i + ';').join('\n')
    const unit = (name: string) => '#include "shared.h"\nint ' + name +
      '(int x) { Shape s = { 1, x }; return s.height; }'
    const files = { 'shared.h': padding + '\n#include <shape.h>\n',
      ['a.' + lang]: unit('first'), ['b.' + lang]: unit('second') }
    const result = scan(files, 'default', ['-isystem', dir])
    assert.strictEqual(result.code, 0, result.log)
    assert.strictEqual(result.timings.precompileUnitTotals.expandedPchUnits, 1)
    assert.strictEqual(result.manifest.units.length, 2)
    for (const unit of result.manifest.units) {
      assert.strictEqual(unit.frontend.actual, 'native')
      const tree = JSON.parse(fs.readFileSync(path.join(root, 'default', 'units', unit.unitId, 'uast.json'), 'utf8'))
      const keys: string[] = [], uses: unknown[] = []
      JSON.stringify(tree, (_key, node) => {
        if (node?.type === 'ObjectProperty') keys.push(node.key.name)
        if (node?.type === 'MemberAccess') uses.push([node.property.name, node.property._meta.clangExternalField])
        return node
      })
      assert.deepStrictEqual(keys, ['width', 'height'])
      assert.deepStrictEqual(uses, [['height', {sourcefile: external, physicalFile: external, line: 1, beginLine: 1}]])
    }
  })

  it('reuses a C++ header across matching TUs and preserves template calls under different macros', () => {
    const declarations = Array.from({ length: 1600 }, (_, i) => `using Word${i} = unsigned long;`).join('\n')
    const shared = '#pragma GCC visibility push(hidden)\n' + declarations +
      '\n#pragma GCC visibility pop\nint foo(int); int bar(int);\n' +
      'template<class T> struct Box { static int get(T x) { return PICK(x); } };'
    const unit = (name: string, fn: string) =>
      `#define PICK ${fn}\n#include "shared.h"\nint ${name}(int x) { return Box<int>::get(x); }`
    const files = { 'shared.h': shared, 'aa.cpp': unit('a', 'foo'),
      'bb.cpp': unit('b', 'foo'),
      'cc.cpp': unit('c', 'bar'),
      'dd.cpp': 'int foo(int x){return x;} int bar(int x){return x+1;}' }
    const cached = scan(files, 'default')
    const plain = scan(files, 'off')
    assert.strictEqual(cached.code, plain.code)
    assert.ok(cached.graph && plain.graph)
    assert.ok(cached.manifest.units.every((u: any) => u.frontend.actual === 'native'))
    assert.strictEqual(cached.timings.precompileUnitTotals.expandedPchUnits, 1)
    const edges = (g: any) => Object.values<any>(g.edges).map(e =>
      JSON.stringify([g.nodes[e.sourceNodeId]?.funcDef?.name, g.nodes[e.targetNodeId]?.funcDef?.name,
        e.callSite?.loc, e.callSite?.generatedLoc?.start])).sort()
    assert.deepStrictEqual(edges(cached.graph), edges(plain.graph))
  })

  it('shares a nested C preamble across differently named sources but excludes prior declarations', () => {
    const header = Array.from({ length: 1200 }, (_, i) => `typedef unsigned long SharedType${i};`).join('\n')
    const files = {
      'math.h': header + '\nint target(int); static inline int inner(int x){return target(x);}',
      'outer.h': '#include "math.h"\nint one(int);',
      'another_outer_name.h': '#include "math.h"\nint two(int);',
      'a.c': '#include "outer.h"\nint one(int x){return inner(x);}',
      'longer_source_name.c': '#include "another_outer_name.h"\nint two(int x){return inner(x);}',
      'prior.c': 'typedef int Result;\n#include "math.h"\nResult three(int x){return inner(x);}',
      'target.c': 'int target(int x){return x;}',
    }
    const cached = scan(files, 'default'), plain = scan(files, 'off')
    assert.strictEqual(cached.code, 0, cached.log)
    assert.strictEqual(plain.code, 0, plain.log)
    assert.strictEqual(cached.timings.precompileUnitTotals.expandedPchUnits, 1)
    const edges = (g: any) => Object.values<any>(g.edges).map(e =>
      JSON.stringify([g.nodes[e.sourceNodeId]?.funcDef?.loc, g.nodes[e.targetNodeId]?.funcDef?.loc,
        e.callSite?.loc, e.callSite?.generatedLoc?.start])).sort()
    assert.deepStrictEqual(edges(cached.graph), edges(plain.graph))
    assert.strictEqual(edges(cached.graph).length, 6)
  })

  it('reuses a nested header across different enclosing files only before context-dependent declarations', () => {
    const padding = Array.from({length: 1400}, (_, i) => `using LargeHeaderType${i} = unsigned long;`).join('\n')
    const files = {
      'shared.h': padding + '\nint target(int); template<typename T> int inner(T x){return target(x);}',
      'short.h': '#include "shared.h"\nint aa(int);', 'a_much_longer_wrapper.h': '#include "shared.h"\nint bb(int);',
      'a.cpp': '#include "short.h"\nint aa(int x){return inner(x);}',
      'a_long_source_name.cpp': '#include "a_much_longer_wrapper.h"\nint bb(int x){return inner(x);}',
      'scoped.cpp': 'namespace local {\n#include "shared.h"\nint target(int x){return x + 3;} }\nint cc(){return local::inner(3);}',
      'main.cpp': 'int aa(int); int bb(int); int cc(); int target(int x){return x;} int main(){return aa(1)+bb(2)+cc();}',
    }
    const cached = scan(files, 'default')
    const plain = scan(files, 'off')
    assert.strictEqual(cached.code, plain.code)
    assert.ok(cached.graph && plain.graph)
    assert.strictEqual(cached.timings.precompileUnitTotals.expandedPchUnits, 1)
    assert.ok(cached.manifest.units.every((u: any) => u.frontend.actual === 'native'))
    const edges = (g: any) => Object.values<any>(g.edges).map(e =>
      JSON.stringify([g.nodes[e.sourceNodeId]?.funcDef?.loc, g.nodes[e.targetNodeId]?.funcDef?.loc,
        e.callSite?.loc, e.callSite?.generatedLoc?.start])).sort()
    assert.deepStrictEqual(edges(cached.graph), edges(plain.graph))
  })

  it('links placement construction from a factory to its own selected overload', () => {
    const files = { 'item.cpp': `
      void *operator new(decltype(sizeof(0)), void*) noexcept;
      struct Item {
        int i;
        Item(int n):i(n){}
        Item(long n):i(n){}
        static Item *create(void *p){return new(p) Item(11);}
      };
    ` }
    for (const mode of ['required', 'off'] as const) {
      const result = scan(files, mode)
      assert.strictEqual(result.code, 0, result.log)
      const graph = result.graph
      const edges = Object.values<any>(graph.edges).map(edge => {
        const from = graph.nodes[edge.sourceNodeId].funcDef
        const to = graph.nodes[edge.targetNodeId].funcDef
        return [from?.name, to?.name, to?.loc.start.line, edge.callSite?.loc?.start.line]
      })
      assert.ok(edges.some(([from, to, line, site]) => from === 'create' && to === 'Item' && line === 5 && site === 7),
        JSON.stringify(edges))
      assert.ok(!edges.some(([from, to, line]) => from === 'create' && to === 'Item' && line === 6))
    }
  })

  it('inherits internal linkage from a prototype through redeclarations in each translation unit', () => {
    const files = {
      'a.c': 'static int local(void); int local(void); int a(void){return local();} int local(void){return 1;}',
      'b.c': 'static int local(void); int b(void){return local();} int local(void){return 2;}',
      'c.c': 'int local(void); int c(void){return local();} int local(void){return 3;}',
    }
    for (const mode of ['required', 'off'] as const) {
      const result = scan(files, mode)
      assert.strictEqual(result.code, 0, result.log)
      const resolved = Object.values<any>(result.graph.edges).flatMap(edge => {
        const from = result.graph.nodes[edge.sourceNodeId].funcDef
        const to = result.graph.nodes[edge.targetNodeId].funcDef
        return to?.name === 'local' ? [from.name + '->' + path.basename(to.loc.sourcefile)] : []
      })
      assert.deepStrictEqual(resolved.sort(), ['a->a.c', 'b->b.c', 'c->c.c'])
    }
  })

  it('retains internal linkage across equal basenames and distinct generated macro call columns', () => {
    const { graph, manifest, code, log } = scan({
      'left/worker.cpp': 'static int local(int x){return x+1;} int left(int x){return local(x);}',
      'right/worker.cpp': 'static int local(int x){return x+2;} int right(int x){return local(x);}',
      'main.cpp': 'int left(int); int right(int);\n#define BOTH() (left(1)+left(2))\n#line 120 "logical.cpp"\nint main(){return BOTH()+right(3);}',
    }, 'required')
    assert.strictEqual(code, 0, log + JSON.stringify(manifest.diagnostics))
    assert.ok(manifest.units.every((u: any) => u.frontend.actual === 'native'))
    const columns = new Set<number>()
    const sides = new Set<string>()
    for (const edge of Object.values<any>(graph.edges)) {
      const caller = graph.nodes[edge.sourceNodeId]?.funcDef
      const callee = graph.nodes[edge.targetNodeId]?.funcDef
      if (caller?.name === 'main' && callee?.name === 'left') {
        assert.strictEqual(edge.callSite.loc.start.line, 120)
        columns.add(edge.callSite.generatedLoc.start.column)
      }
      if (callee?.name === 'local') {
        assert.strictEqual(path.dirname(caller.loc.sourcefile), path.dirname(callee.loc.sourcefile))
        sides.add(path.basename(path.dirname(callee.loc.sourcefile)))
      }
    }
    assert.deepStrictEqual([...sides].sort(), ['left', 'right'])
    assert.strictEqual(columns.size, 2)
  })

  it('carries the dynamic C++ array allocation diagnostic through a native partial result', () => {
    const files = { 'main.cpp': 'int main(int n,char**){ int *p=new int[n]; return p[0]; }' }
    const reference = scan(files, 'off')
    const actual = scan(files, 'required')
    assert.strictEqual(reference.code, 2)
    assert.strictEqual(actual.code, reference.code)
    assert.strictEqual(actual.manifest.units[0].frontend.actual, 'native')
    const want = reference.manifest.units[0].diagnostics
    assert.ok(want.some((d: any) => d.code === 'clang_conversion_partial' && /cpp_allocation_semantics/.test(d.message)))
    assert.deepStrictEqual(actual.manifest.units[0].diagnostics, want)
  })

  it('retries the CLI when a requested template value is wider than the UAST integer contract', () => {
    const files = { 'main.cpp': 'constexpr unsigned long long large(int n){while(n-->1){}return (1ULL<<62)+3;}\ntemplate<class T> constexpr unsigned long long k=large(sizeof(T));\nint main(){return k<int> == 3;}' }
    const reference = scan(files, 'off')
    const actual = scan(files, 'auto')
    assert.strictEqual(actual.code, reference.code)
    assert.strictEqual(actual.manifest.units[0].frontend.actual, 'cli-fallback')
    assert.match(actual.manifest.units[0].frontend.reason, /constant|integer/i)
    assert.deepStrictEqual(actual.manifest.units[0].diagnostics, reference.manifest.units[0].diagnostics)
  })
})
