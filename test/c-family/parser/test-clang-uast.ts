import * as assert from 'assert'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { spawnSync } from 'child_process'
import { describe, it, before, after } from 'mocha'
import { readCompilerDeclarations } from '../../../src/engine/parser/c-family/compiler-declarations'
import { decodeLineMarkers } from '../../../src/engine/parser/c-family/source-map'
import { ClangUastConverter, convertClangAstFile } from '../../../src/engine/parser/c-family/clang-uast'
import { signedIndexWidth } from '../../../src/engine/parser/c-family/indexed-reference'
import { parseScalarLayout, scalarLayoutFor } from '../../../src/engine/parser/c-family/scalar-layout'

const engine = path.resolve(__dirname, '../../..')
const fixtures = path.join(__dirname, '../fixtures/clang')
const walk = (root: any, type: string): any[] => {
  const pending = [root], found: any[] = []
  while (pending.length) {
    const node = pending.pop()
    if (!node || typeof node !== 'object') continue
    if (node.type === type) found.push(node)
    for (const [key, value] of Object.entries(node)) if (!['_meta', 'loc', 'parent'].includes(key)) {
      if (Array.isArray(value)) pending.push(...[...value].reverse())
      else pending.push(value)
    }
  }
  return found
}

describe('experimental Clang AST to UAST', function () {
  this.timeout(300_000)
  let directory: string
  const asts = new Map<string, any>()
  before(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-native-uast-'))
    for (const [name, language, driver] of [['flow.c', 'c', 'clang'], ['semantic.cpp', 'cpp', 'clang++']]) {
      const source = path.join(directory, name)
      fs.copyFileSync(path.join(fixtures, name), source)
      const database = path.join(directory, name + '.compile.json')
      fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: [driver, '-c', source] }]))
      const report = path.join(directory, name + '.uast.json')
      const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
        '--language', language, '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
      assert.strictEqual(child.status, 0, child.stdout + child.stderr)
      asts.set(language, JSON.parse(fs.readFileSync(report, 'utf8')))
    }
  })
  after(() => fs.rmSync(directory, { recursive: true, force: true }))

  function dumpCpp(name: string, code: string, standard = 'c++17', extraFlags: string[] = [], unified = false) {
    return dumpLanguage(name, code, 'cpp', standard, extraFlags, unified)
  }

  function dumpLanguage(name: string, code: string, language: 'c' | 'cpp', standard: string,
                        extraFlags: string[] = [], unified = true, native: 'auto' | 'off' = 'auto') {
    const source = path.join(directory, name + '.' + language)
    const database = source + '.compile.json', report = source + '.json'
    fs.writeFileSync(source, code)
    const compiler = language === 'cpp' ? 'clang++' : 'clang'
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: [compiler, '-std=' + standard, ...extraFlags, '-c', source] }]))
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', unified ? 'c-cpp' : language, '--dumpAST', unified ? '--compileCommands' : '--cCompileCommands', database,
      ...(unified ? ['--nativeExtractor', native] : []),
      unified ? '--astBackend' : '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    return JSON.parse(fs.readFileSync(report, 'utf8'))
  }

  it('identifies evaluated VLA sizeof operands independently of alignments and array pointers', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    const tree = dumpCpp('sizeof-extent', `
      int next(int);
      void work(int n) {
        typedef int Row[n];
        Row *rows = nullptr;
        (void) sizeof(int[next(1)]);
        (void) sizeof(int[next(2)][next(3)]);
        (void) sizeof(int[2][next(4)]);
        (void) sizeof *rows++;
        (void) sizeof(next(5));
        (void) sizeof(int (*)[next(6)]);
        (void) __alignof__(next(7));
        (void) alignof(int[next(8)]);
        (void) sizeof(Row);
      }`, 'c++17', [], true)
    assert.strictEqual(tree._meta.compilerDump.frontend.actual, 'native')
    const traits = walk(tree, 'CallExpression').filter(c => c._meta?.clang?.kind === 'UnaryExprOrTypeTraitExpr')
    const dynamic = traits.filter(t => t._meta.clangVlaSize)
    assert.deepStrictEqual(dynamic.map(c => c._meta.clangVlaSize), ['type','type','type','expression'])
    const calls = dynamic.flatMap(t => walk(t, 'CallExpression')).filter(c => c.callee.name === 'next')
    assert.deepStrictEqual(calls.map(c => c.arguments[0].value), [1,2,3,4])
    assert.strictEqual(walk(dynamic, 'UnaryExpression').filter(n => n.operator === '++').length, 1)
    const row = walk(tree,'ExpressionStatement').find(n => n._meta?.clangArrayBound)
    assert.ok(row)
    const saved = traits.filter(t => t._meta.clangSavedBounds)
    assert.deepStrictEqual(saved.map(t => t._meta.clangSavedBounds), [
      [row._meta.clangArrayBound], [row._meta.clangArrayBound],
    ])
    assert.strictEqual(saved[0]._meta.clangVlaSize, 'expression')
    assert.strictEqual(saved[1]._meta.clangVlaSize, undefined)
  })

  it('preserves runtime array bounds once per written dimension without turning them into initializers', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    for (const cpp of [false, true]) {
      const source = path.join(directory, 'bounds.' + (cpp ? 'cpp' : 'c'))
      const db = source + '.compile.json', report = source + '.json'
      fs.writeFileSync(source, [
        'int extent(int);',
        '#define ARRAY(x, size) int x[size]',
        'void work(int n) {',
        '  ARRAY(items, n ? extent(n) : 1);',
        '  int a[extent(2)], b[extent(3)];',
        '  int grid[2][n];',
        '  int (*p)[extent(4)] = 0;',
        '  typedef int Row[extent(5)];',
        '  Row x, y;',
        '  int fixed[4] = { 1 };',
        '}',
      ].join('\n'))
      fs.writeFileSync(db, JSON.stringify([{ file: source, directory,
        arguments: [cpp ? 'clang++' : 'clang', '-c', source] }]))
      const child = spawnSync(process.execPath, ['--import','tsx','src/main.ts','--sourcePath',source,
        '--language','c-cpp','--dumpAST','--compileCommands',db,'--report',report],
      { cwd: engine, encoding: 'utf8' })
      assert.strictEqual(child.status, 0, child.stdout + child.stderr)
      const tree = JSON.parse(fs.readFileSync(report,'utf8'))
      assert.strictEqual(tree._meta.compilerDump.frontend.actual, 'native')
      const work = walk(tree, 'FunctionDefinition').find(f => f.id.name === 'work')
      const bounds = walk(work, 'ExpressionStatement').filter(n => n._meta?.clangArrayBound)
      assert.deepStrictEqual(bounds.map(n => n._meta.originalLocation.start.line), [4,5,5,6,7,8])
      assert.deepStrictEqual(bounds.map(n => n._meta.clangArrayBound.dimension), [0,0,0,1,0,0])
      assert.strictEqual(bounds[0].expression.type, 'ConditionalExpression')
      assert.strictEqual(bounds[3].expression.name, 'n')
      const calls = walk(work,'CallExpression').filter(n => n.callee.name === 'extent')
      assert.deepStrictEqual(calls.map(c => c.arguments[0].name ?? c.arguments[0].value), ['n',2,3,4,5])
      const variables = walk(work.body, 'VariableDeclaration')
      const find = (name: string) => variables.find(n => n.id.name === name)
      for (const [i,name] of ['items','a','b','grid','p'].entries()) {
        const decl = find(name)
        assert.strictEqual(bounds[i]._meta.clangArrayBound.declarationId, decl._meta.clang.id)
        assert.ok(work.body.body.indexOf(bounds[i]) < work.body.body.indexOf(decl))
      }
      for (const name of ['items','a','b','grid','x','y']) assert.ok(!find(name).init)
      assert.ok(find('fixed').init && find('p').init)
    }
  })

  it('retains the written coroutine body and visits suspension operands exactly once', () => {
    const tree = dumpCpp('suspension', `
      #include <coroutine>
      struct Stream {
        struct promise_type {
          Stream get_return_object();
          std::suspend_never initial_suspend();
          std::suspend_always final_suspend() noexcept;
          std::suspend_always yield_value(int);
          void return_void();
          void unhandled_exception();
        };
      };
      struct Task {
        struct promise_type {
          Task get_return_object();
          std::suspend_never initial_suspend();
          std::suspend_always final_suspend() noexcept;
          void return_value(int);
          void unhandled_exception();
        };
      };
      int item(int);
      void record(int);
      std::suspend_never pause_for(int);
      Stream run(int n) {
        if (n) co_yield item(n);
        co_await pause_for(n);
        record(n);
        co_return;
      }
      Task last(int n) { co_return item(n); }
      Stream declaration(int);
      int ordinary(int n) { return item(n); }
    `, 'c++20', [], true)
    const definitions = walk(tree,'FunctionDefinition')
    const find = (name: string) => definitions.find(n => n.id?.name === name)
    const stream = find('run'), task = find('last')
    assert.ok(stream && task)
    assert.strictEqual(tree._meta.clangBackend.unsupported.coroutine_suspension_semantics, 2)
    assert.ok(stream._meta.clangCoroutine && task._meta.clangCoroutine)
    assert.deepStrictEqual(walk(stream,'CallExpression').map(c => c.callee.name), ['item','pause_for','record'])
    assert.deepStrictEqual(walk(stream,'YieldExpression').map(y => y._meta.clangSuspension), ['yield','await'])
    assert.strictEqual(walk(stream, 'IfStatement').length, 1)
    const ret = walk(stream, 'ReturnStatement')
    assert.strictEqual(ret.length,1)
    assert.ok(ret[0]._meta.clangCoroutineReturn && !ret[0].argument)
    assert.deepStrictEqual(walk(task, 'CallExpression').map(c => c.callee.name), ['item'])
    assert.strictEqual(walk(task, 'ReturnStatement')[0].argument.callee.name,'item')
    assert.ok(!find('declaration') && !find('ordinary')._meta.clangCoroutine)
  })

  it('only proves the step of a C++ integer loop whose counter cannot escape or change', () => {
    const unit = dumpCpp('counter-safety', `
      void change(int&); void step();
      void copy(int n) {
        for (int i=0; i<2; ++i) step();
        for (int i=0; i<n; ++i) step();
        for (int i=0; i<2; ++i) change(i);
        for (int i=0; i<2; ++i) { int& alias = i; ++alias; }
        for (int i=0; i<2; ++i) i = 3;
      }
    `, 'c++17', [], true)
    const counters = walk(unit, 'ForStatement').map(loop => loop._meta.clangIntCounter)
    assert.strictEqual(counters[0].step, 1)
    assert.strictEqual(counters[1], undefined)
    assert.strictEqual(counters.length, 5)
    for (const item of counters.slice(2)) assert.strictEqual(item?.step, undefined)
  })

  it('keeps the attributed statement location and the actual loop kind', () => {
    const tree = dumpCpp('loop-hints', [
      'void step(int); void loop(int n) {',
      '  #pragma nounroll',
      '  for (int i = 0; i < n; ++i) step(i);',
      '  [[likely]]',
      '  if (n) step(n);',
      '}',
    ].join('\n'), 'c++20', [], true)
    for (const [ty, ck, line, hint] of [
      ['ForStatement','ForStmt',3,'LoopHintAttr'], ['IfStatement','IfStmt',5,'LikelyAttr'],
    ] as const) {
      const [stmt] = walk(tree, ty)
      assert.strictEqual(stmt._meta.clang.kind, ck)
      assert.strictEqual(stmt._meta.originalLocation.start.line, line)
      assert.deepStrictEqual(stmt._meta.clangAttributes,[hint])
    }
  })

  it('keeps class fields and template placeholders stable after lazy header loading', () => {
    const raw = 'struct Box { int first; int second; public: };'
    const mk = (kind: string, offset: number, rest = {}) => ({
      kind, range: { begin: { offset }, end: { offset, tokLen: 1 } }, ...rest,
    })
    const converter = new ClangUastConverter({
      language: 'cpp', sourcefile: 'box.hpp', raw, sourceMap: [
        { generatedStartLine: 1, generatedEndLine: 1, origin: { file: 'box.hpp', line: 1, system: false } },
      ],
    })
    const field = (name: string) => mk('FieldDecl', raw.indexOf(name), { name, id: name, type: { qualType: 'int' } })
    const record = converter.visit(mk('CXXRecordDecl', 0, {
      name: 'Box', completeDefinition: true, inner: [
        mk('AccessSpecDecl', raw.indexOf('public')), field('first'), field('second'),
      ],
    }))
    assert.deepStrictEqual(record.body.map((n: any) => n.id?.name || n.type), ['first', 'second', 'Noop'])
    const spec = (id: string, completeDefinition: boolean, offset = 0) => mk('ClassTemplateSpecializationDecl', offset, {
      name: 'Item', id, completeDefinition, inner: [{ kind: 'TemplateArgument', type: { qualType: id } }],
    })
    const template = converter.visit(mk('ClassTemplateDecl', 0, { name: 'Item', inner: [
      spec('float', true), spec('int', false), spec('long', true), spec('short', false), spec('char', false, 10),
    ] }))
    assert.deepStrictEqual(template.expressions.map((n: any) => n._meta.clang.id), ['int', 'short', 'float', 'long', 'char'])
  })

  it('merges delayed C fields around nested records without separating a tag from its declarator', () => {
    const raw = 'struct Outer { int x, y; struct { int flag; } item; int z; };'
    const mk = (kind: string, at: string, id: string, extra = {}) => {
      const offset = raw.indexOf(at)
      return { kind, id, range: { begin: { offset }, end: { offset, tokLen: 1 } }, ...extra }
    }
    const field = (name: string, at: string) =>
      mk('FieldDecl', at, name, { name, type: { qualType: name === 'item' ? 'struct (unnamed)' : 'int' } })
    const nested = mk('RecordDecl', 'struct {', 'tag', {
      tagUsed: 'struct', completeDefinition: true, inner: [field('flag', 'int flag')],
    })
    const x = field('x', 'int x'), y = field('y', 'int x'), item = field('item', 'struct {'), z = field('z', 'int z')
    const convert = (inner: any[]) => {
      const converter = new ClangUastConverter({ language: 'c', sourcefile: 'outer.h', raw, sourceMap: [
        { generatedStartLine: 1, generatedEndLine: 1, origin: { file: 'outer.h', line: 1, system: false } },
      ] })
      const def = converter.visit(mk('RecordDecl', 'struct Outer', 'outer', {
        name: 'Outer', tagUsed: 'struct', completeDefinition: true, inner,
      }))
      const tag = def.body.find((n: any) => n.type === 'ClassDefinition')
      assert.deepStrictEqual(tag.body.map((n: any) => n.id.name), ['flag'])
      return def.body.map((n: any) => n._meta.clang.id)
    }
    assert.deepStrictEqual(convert([x, y, nested, item, z]), ['x', 'y', 'tag', 'item', 'z'])
    assert.deepStrictEqual(convert([nested, x, y, item, z]), ['x', 'y', 'tag', 'item', 'z'])
    // No synthetic tie breaker when the source has a shared start position.
    assert.deepStrictEqual(convert([y, x, nested, item, z]), ['y', 'x', 'tag', 'item', 'z'])
  })

  it('merges lazily loaded fields across inline definitions without swapping fields, overloads or equal offsets', () => {
    const raw = 'struct Pair { int x, y; public: int get() {return x;} int z; int get(int) {return z;} };'
    const mk = (kind: string, offset: number, rest = {}) => ({
      kind, range: { begin: { offset }, end: { offset, tokLen: 1 } }, ...rest,
    })
    const field = (name: string, offset: number) => mk('FieldDecl', offset, { name, id: name, type: { qualType: 'int' } })
    const method = (id: string, offset: number) => mk('CXXMethodDecl', offset, {
      name: 'get', id, type: { qualType: id === 'a' ? 'int ()' : 'int (int)' },
      inner: [mk('CompoundStmt', raw.indexOf('{', offset), { inner: [] })],
    })
    const convert = (inner: any[]) => {
      const converter = new ClangUastConverter({ language: 'cpp', sourcefile: 'pair.hpp', raw, sourceMap: [
        { generatedStartLine: 1, generatedEndLine: 1, origin: { file: 'pair.hpp', line: 1, system: false } },
      ] })
      const def = converter.visit(mk('CXXRecordDecl', 0, { name: 'Pair', completeDefinition: true, inner }))
      return def.body.map((n: any) => n._meta.clang.id || n.type)
    }
    const earlier = [field('x', raw.indexOf('int x')), field('y', raw.indexOf('int x'))]
    const access = mk('AccessSpecDecl', raw.indexOf('public'))
    const a = method('a', raw.indexOf('int get'))
    const b = method('b', raw.lastIndexOf('int get'))
    const z = field('z', raw.indexOf('int z'))
    const expected = ['x', 'y', 'Noop', 'a', 'z', 'b']
    assert.deepStrictEqual(convert([...earlier, access, a, z, b]), expected)
    assert.deepStrictEqual(convert([access, a, b, ...earlier, z]), expected)
    // A tied macro expansion position gives no reason to change relative order.
    assert.deepStrictEqual(convert([a, field('tied', raw.indexOf('int get')), b]), ['a', 'tied', 'b'])
  })

  it('places lazy fields around an intact member template group', () => {
    const raw = 'struct Box { int x; template<class T> void set(T); int y; };'
    const range = (at: string) => ({ begin: { offset: raw.indexOf(at) }, end: { offset: raw.indexOf(at), tokLen: 1 } })
    const field = (name: string) => ({
      kind: 'FieldDecl', name, id: name, range: range('int ' + name), type: { qualType: 'int' },
    })
    const member = (id: string, arg: string, at: string) => ({
      kind: 'CXXMethodDecl', name: 'set', id, range: range(at), type: { qualType: 'void (' + arg + ')' },
    })
    const group = {
      kind: 'FunctionTemplateDecl', name: 'set', range: range('template'), inner: [
        member('primary', 'T', 'void set'), member('instance', 'int', 'void set'),
      ],
    }
    const convert = (inner: any[]) => {
      const converter = new ClangUastConverter({ language: 'cpp', sourcefile: 'box.h', raw, sourceMap: [
        { generatedStartLine: 1, generatedEndLine: 1, origin: { file: 'box.h', line: 1, system: false } },
      ] })
      const def = converter.visit({ kind: 'CXXRecordDecl', name: 'Box', range: range('struct'), completeDefinition: true, inner })
      return def.body.map((n: any) => n._meta.clang.id)
    }
    assert.deepStrictEqual(convert([group, field('x'), field('y')]), ['x', 'primary', 'instance', 'y'])
    assert.deepStrictEqual(convert([field('x'), group, field('y')]), ['x', 'primary', 'instance', 'y'])
    // A later specialization in the same group must not be split off.
    group.inner[1] = member('instance', 'int', '};')
    assert.deepStrictEqual(convert([group, field('x'), field('y')]), ['x', 'primary', 'instance', 'y'])
  })

  it('orders declared and defined instances of a member template together at one source range', () => {
    const raw = 'struct S { template<class T> S(T) {} };'
    const range = (at: string) => ({ begin: { offset: raw.indexOf(at) }, end: { offset: raw.indexOf('}'), tokLen: 1 } })
    const ctor = (id: string, type: string, defined: boolean, mangledName?: string, at = 'S(T)') => ({
      kind: 'CXXConstructorDecl', id, name: 'S', type: { qualType: 'void (' + type + ')' }, mangledName,
      range: range(at), inner: defined ? [{ kind: 'CompoundStmt', range: range('{}') }] : [],
    })
    const convert = (inner: any[]) => {
      const converter = new ClangUastConverter({ language: 'cpp', sourcefile: 'ctor.h', raw, sourceMap: [
        { generatedStartLine: 1, generatedEndLine: 1, origin: { file: 'ctor.h', line: 1, system: false } },
      ] })
      const result = converter.visit({ kind: 'FunctionTemplateDecl', name: 'S', range: range('template'), inner })
      return result.expressions.map((n: any) => [n._meta.clang.id, n.type])
    }
    const primary = ctor('primary', 'T', false)
    const decl = ctor('float', 'float', false, '_ZN1SC1IfEET_')
    const def = ctor('int', 'int', true, '_ZN1SC1IiEET_')
    const expected = [['primary', 'Noop'], ['float', 'Noop'], ['int', 'FunctionDefinition']]
    assert.deepStrictEqual(convert([primary, def, decl]), expected)
    assert.deepStrictEqual(convert([primary, decl, def]), expected)
    const distinct = ctor('char', 'char', false, '_ZN1SC1IcEET_', 'template')
    assert.deepStrictEqual(convert([primary, def, decl, distinct]), [...expected, ['char', 'Noop']])
    // An unused implicit declaration may end at the signature while the used
    // instance extends to the closing brace. A written specialization is a barrier.
    const delayed = { ...decl, yasaTemplateInstance: 'implicit',
      range: { begin: decl.range.begin, end: { offset: raw.indexOf(')'), tokLen: 1 } } }
    const generated = { ...def, yasaTemplateInstance: 'implicit' }
    assert.deepStrictEqual(convert([primary, generated, delayed]), expected)
    assert.deepStrictEqual(convert([primary, delayed, generated]), expected)
    const written = { ...ctor('bool', 'bool', false, '_ZN1SC1IbEET_'), yasaTemplateInstance: 'explicit' }
    assert.deepStrictEqual(convert([primary, generated, written, delayed]),
      [expected[0], expected[2], ['bool', 'Noop'], expected[1]])
  })

  it('keeps every unresolved overload in source-based order even if PCH lookup enumerates them differently', () => {
    const raw = 'int pick(int); int pick(long); double pick(double); template<class T> int pick(T); pick(x);'
    const converter = new ClangUastConverter({ language: 'cpp', sourcefile: 'pick.hpp', raw, sourceMap: [] })
    const candidates = ['int', 'long', 'double'].map(id => ({ kind: 'FunctionDecl', name: 'pick', id }))
    for (const c of candidates) {
      const offset = raw.indexOf('pick(' + c.id)
      converter.visit({ ...c, range: { begin: { offset }, end: { offset, tokLen: 4 } },
        type: { qualType: 'int (' + c.id + ')' } })
    }
    const lookup = (lookups: typeof candidates) => {
      const offset = raw.lastIndexOf('pick')
      const id = converter.visit({ kind: 'UnresolvedLookupExpr', name: 'pick', lookups, usesADL: true,
        range: { begin: { offset }, end: { offset, tokLen: 4 } } })
      assert.ok(id._meta.clangDependent && id._meta.clangLookup.usesADL)
      assert.strictEqual(id._meta.clangDeclarationId, undefined)
      return id._meta.clangCandidates
    }
    const [a, b, c] = candidates
    assert.deepStrictEqual(lookup([c, a, b]), [c, b, a])
    assert.deepStrictEqual(lookup([b, c, a]), [c, b, a])
    const template = { kind: 'FunctionTemplateDecl', name: 'pick', id: 'template' }
    converter.visit({ ...template, range: { begin: { offset: raw.indexOf('template') },
      end: { offset: raw.indexOf('pick(T)'), tokLen: 7 } }, inner: [] })
    assert.deepStrictEqual(lookup([b, template, a, c]), [template, c, b, a])
    const unknown = { ...a, id: 'imported' }
    assert.deepStrictEqual(lookup([a, unknown, c]), [a, unknown, c])
  })

  it('recovers instance fields between static members without changing either initialization sequence', () => {
    const raw = 'struct Mix { static int a; int x; static int b; int y; enum Tag {}; };'
    const converter = new ClangUastConverter({ language: 'cpp', sourcefile: 'mix.hpp', raw, sourceMap: [
      { generatedStartLine: 1, generatedEndLine: 1, origin: { file: 'mix.hpp', line: 1, system: false } },
    ] })
    const at = (offset: number) => ({ begin: { offset }, end: { offset, tokLen: 1 } })
    const member = (name: string, isStatic = false) => ({
      name, id: name, kind: isStatic ? 'VarDecl' : 'FieldDecl', type: { qualType: 'int' },
      storageClass: isStatic ? 'static' : undefined, range: at(raw.indexOf('int ' + name)),
    })
    const owner = converter.visit({ kind: 'CXXRecordDecl', name: 'Mix', completeDefinition: true, range: at(0),
      inner: [member('a', true), member('b', true), { kind: 'EnumDecl', name: 'Tag', range: at(raw.indexOf('enum')) },
        member('x'), member('y')],
    })
    assert.deepStrictEqual(owner.body.map((v: any) => v.id?.name), ['a', 'x', 'b', 'y', 'Tag'])
  })

  it('stabilizes same-range implicit specializations and preserves explicit positions and primary bodies', () => {
    const raw = 'template<class T> struct V {}; template<class T> void f(T) {}'
    const converter = new ClangUastConverter({ language: 'cpp', sourcefile: 'pattern.hpp', raw, sourceMap: [
      { generatedStartLine: 1, generatedEndLine: 1, origin: { file: 'pattern.hpp', line: 1, system: false } },
    ] })
    const at = (offset: number) => ({ begin: { offset }, end: { offset, tokLen: 1 } })
    const spec = (id: string, offset = 0) => ({
      id, name: 'V', kind: 'ClassTemplateSpecializationDecl', completeDefinition: true, range: at(offset),
      inner: [{ kind: 'TemplateArgument', type: { qualType: id } }],
    })
    const primary = { kind: 'CXXRecordDecl', id: 'base', name: 'V', completeDefinition: true, range: at(0) }
    const members = converter.visit({ name: 'V', kind: 'ClassTemplateDecl', range: at(0), inner: [
      primary, spec('long'), spec('int'), spec('char', 8), spec('float'),
    ] })
    assert.deepStrictEqual(members.expressions.map((c: any) => c._meta.clang.id), ['base', 'int', 'long', 'char', 'float'])
    const generated = (s: string) => ({ ...spec(s), yasaTemplateInstance: 'implicit' })
    const unused = (s: string) => ({ ...spec(s, 6), completeDefinition: false, yasaTemplateInstance: 'undeclared' })
    const written = { ...spec('short', 11), yasaTemplateInstance: 'explicit' }
    const implicitGroup = (entries: any[]) => converter.visit({
      name: 'V', kind: 'ClassTemplateDecl', range: at(0), inner: [primary, ...entries, written, generated('bool')],
    }).expressions.map((c: any) => c._meta.clang.id)
    const stable = ['base','char','float','int','long','short','bool']
    assert.deepStrictEqual(implicitGroup([unused('float'), generated('long'), unused('char'), generated('int')]), stable)
    assert.deepStrictEqual(implicitGroup([generated('int'), unused('char'), generated('long'), unused('float')]), stable)
    const method = (id: string, mangledName?: string, offset = 32) => ({
      id, kind: 'FunctionDecl', name: 'f', mangledName, range: at(offset), type: { qualType: 'void (' + id + ')' },
      inner: [{ kind: 'CompoundStmt', range: at(59), inner: [] }],
    })
    const functions = converter.visit({ name: 'f', kind: 'FunctionTemplateDecl', range: at(32), inner: [
      method('T'), method('long', '_Z1fIlEvT_'), method('int', '_Z1fIiEvT_'), method('char', '_Z1fIcEvT_', 43),
    ] })
    assert.deepStrictEqual(functions.expressions.map((f: any) => f._meta.clang.id), ['T', 'int', 'long', 'char'])
  })

  it('names dependent array specializations after their own parameters, even with a reused canonical type', () => {
    for (const earlier of ['Size', 'OtherBound']) {
      const raw = 'struct ArrayBox<Item[Length]> {}'
      const converter = new ClangUastConverter({ sourcefile: 'array.cpp', language: 'cpp', raw, sourceMap: [] })
      const record = converter.visit({
        kind: 'ClassTemplatePartialSpecializationDecl', name: 'ArrayBox', id: 'def', completeDefinition: true,
        loc: { offset: 7 }, range: { begin: { offset: 0 }, end: { offset: raw.length - 1 } },
        inner: [
          { kind: 'TemplateArgument', type: { qualType: 'type-parameter-0-0[' + earlier + ']' } },
          { kind: 'TemplateArgument', type: { qualType: 'void' } },
          { kind: 'TemplateTypeParmDecl', name: 'Item', depth: 0, index: 0 },
          { kind: 'NonTypeTemplateParmDecl', name: 'Length', depth: 0, index: 1 },
        ],
      })
      assert.strictEqual(record.id.name, 'ArrayBox<Item[Length],void>')
    }
  })

  it('preserves the reference category and source parameters in partial array specializations', () => {
    const check = (written: string, canonical: string, expected = canonical) => {
      const raw = 'struct Slice<' + written + '> {}'
      const converter = new ClangUastConverter({ sourcefile: 'array.cpp', language: 'cpp', raw, sourceMap: [] })
      const record = converter.visit({
        kind: 'ClassTemplatePartialSpecializationDecl', name: 'Slice', id: 'def', completeDefinition: true,
        loc: { offset: 7 }, range: { begin: { offset: 0 }, end: { offset: raw.length - 1 } },
        inner: [
          { kind: 'TemplateArgument', type: { qualType: canonical } },
          { kind: 'TemplateTypeParmDecl', name: 'T', depth: 0, index: 0 },
          { kind: 'NonTypeTemplateParmDecl', name: 'N', depth: 0, index: 1 },
          { kind: 'NonTypeTemplateParmDecl', name: 'M', depth: 0, index: 2 },
        ],
      })
      assert.strictEqual(record.id.name, 'Slice<' + expected + '>', written)
    }
    const ref = 'type-parameter-0-0 (&)[Earlier]'
    check('T ( & ) [ N ]', ref, 'T (&)[N]')
    check('T(&&)[N][M]', 'type-parameter-0-0 (&&)[Rows][Cols]', 'T (&&)[N][M]')
    check('T (&)[N][M]', ref)
    check('T (&&)[N]', ref)
    check('T (*)[N]', ref)
    check('T (&)[N+1]', ref)
    check('T (&)[Elsewhere]', ref)
    check('T (&)[N]', 'type-parameter-0-1 (&)[Earlier]')
    check('T (&)[N]', 'type-parameter-1-0 (&)[Earlier]')
    check('T (&)[N]', 'type-parameter-0-0[Earlier]')
    check('const T[N]', 'const type-parameter-0-0[Earlier]', 'const T[N]')
    check('T volatile (&)[N]', 'volatile type-parameter-0-0 (&)[Earlier]', 'T volatile (&)[N]')
    check('volatile T const [N]', 'const volatile type-parameter-0-0[Earlier]', 'volatile T const[N]')
    check('const T[N]', 'volatile type-parameter-0-0[Earlier]')
    check('const T[N]', 'type-parameter-0-0[Earlier]')
    check('const T[N]', 'const type-parameter-0-1[Earlier]')
    check('const T[N]', 'const type-parameter-1-0[Earlier]')
    check('const U[N]', 'const type-parameter-0-0[Earlier]')
  })

  it('reports explicit template definitions without a specialization but leaves using directives alone', () => {
    const converter = new ClangUastConverter({ sourcefile: 'missing.cpp', language: 'cpp', raw: '', sourceMap: [] })
    converter.visit({ kind: 'UsingDirectiveDecl' })
    const directive = converter.visit({
      kind: 'ExplicitInstantiationDecl', templateSpecializationKind: 'explicit_instantiation_definition',
      specializationDeclId: 'missing',
    })
    const unsupported = converter.finish()._meta.clangBackend.unsupported
    assert.strictEqual(unsupported.explicit_instantiation_body, 1)
    assert.strictEqual(unsupported.UsingDirectiveDecl, undefined)
    assert.strictEqual(directive._meta.clangExplicitInstantiation.missingDefinition, true)
  })

  it('links explicit instantiation directives without evaluating template arguments or duplicating bodies', () => {
    const ast = dumpCpp('explicit-instances', `
      int record(int x) { return x; }
      template<class T> T convert(T x) { return record(x); }
      template int convert(int);
      extern template double convert(double);
      template<class T> struct Box { T get() const { return T{}; } };
      template struct Box<int>;`)
    const directives = walk(ast, 'Noop').filter(n => n._meta?.clang?.kind === 'ExplicitInstantiationDecl')
    // Earlier Clang releases only dump the specialization itself.
    if (!directives.length) return
    assert.strictEqual(ast._meta.clangBackend.unsupported.ExplicitInstantiationDecl, undefined)
    assert.strictEqual(ast._meta.clangBackend.unsupported.explicit_instantiation_body, undefined)
    const info = directives.map(n => n._meta.clangExplicitInstantiation)
    assert.deepStrictEqual(info.map(i => i.kind), ['definition', 'declaration', 'definition'])
    const functions = walk(ast, 'FunctionDefinition').filter(n => n._meta?.clang?.id === info[0].specializationDeclId)
    assert.strictEqual(functions.length, 1)
    assert.strictEqual(walk(functions[0], 'CallExpression').filter(n => n.callee?.name === 'record').length, 1)
    assert.ok(!walk(ast, 'FunctionDefinition').some(n => n._meta?.clang?.id === info[1].specializationDeclId))
    assert.strictEqual(walk(ast, 'ClassDefinition').filter(n => n._meta?.clang?.id === info[2].specializationDeclId).length, 1)
  })

  it('distinguishes class template instantiations that have identical source ranges', () => {
    const ast = dumpCpp('class-specialization-hash', `
      template<class T> struct Buffer { T value; T get() const { return value; } };
      int left(Buffer<int> *b) { return b->get(); }
      unsigned right(Buffer<unsigned> *b) { return b->get(); }`)
    const classes = walk(ast, 'ClassDefinition').filter(c =>
      c._meta?.clang?.kind === 'ClassTemplateSpecializationDecl' && c._meta?.qualifiedName?.startsWith('Buffer<'))
    assert.deepStrictEqual(classes.map(c => c._meta.qualifiedName).sort(), ['Buffer<int>', 'Buffer<unsigned int>'])
    assert.deepStrictEqual(classes[0].loc, classes[1].loc)
    assert.ok(classes.every(c => c._meta.nodehash))
    assert.notStrictEqual(classes[0]._meta.nodehash, classes[1]._meta.nodehash)
  })

  it('only marks concrete, nonvirtual member calls for cross-unit binding', () => {
    const ast = dumpCpp('direct-member-targets', `
      struct Base { virtual int f(); int g(); };
      struct Derived : Base { int f(); };
      namespace { struct Private { int h(); }; }
      int base(Base* b) { return b->f(); }
      int inherited(Derived* d) { return d->f(); }
      int fixed(Base* b) { return b->g(); }
      int privateObject(Private* p) { return p->h(); }`)
    const functions = walk(ast, 'FunctionDefinition')
    const target = (name: string) => {
      const definition = functions.find(fn => fn.id.name === name)
      const [call] = walk(definition.body, 'CallExpression')
      return call.callee._meta.clangDirectMethod
    }
    assert.ok(target('fixed'))
    for (const name of ['base', 'inherited', 'privateObject']) assert.strictEqual(target(name), undefined, name)
  })

  it('lowers fixed vector shuffle and conversion without duplicating the operands', () => {
    const source = `using I = int __attribute__((vector_size(16)));
      using F = float __attribute__((vector_size(16)));
      I left(); I right();
      F mix(){return __builtin_convertvector(__builtin_shufflevector(left(), right(), 7,0,5,1), F);}`
    const ast = dumpCpp('vector-lanes', source)
    const vectors = walk(ast, 'Sequence').filter(n => n._meta?.clangVector)
    assert.strictEqual(vectors.length, 2)
    const [convert, shuffle] = vectors
    assert.deepStrictEqual(convert._meta.clangVector, { operation: 'convert', sourceElementType: 'int',
      elementType: 'float', sourceLength: 4, lanes: [0,1,2,3] })
    assert.deepStrictEqual(shuffle._meta.clangVector.lanes, [7,0,5,1])
    const [left, right, array] = shuffle.expressions
    assert.deepStrictEqual(array.properties.map((p: any) => [p.value.object.name, p.value.property.value]),
      [[right.id.name, 3], [left.id.name, 0], [right.id.name, 1], [left.id.name, 1]])
    assert.deepStrictEqual(walk(ast, 'CallExpression').map(n => n.callee.name), ['left', 'right'])
    assert.strictEqual(walk(convert, 'CastExpression').length, 4)
    const unknown = dumpCpp('vector-unknown', source.replace('7,0', '-1,0'))
    assert.strictEqual(unknown._meta.compilerDump.status, 'partial_conversion')
    assert.deepStrictEqual(walk(unknown, 'CallExpression').map(n => n.callee.name), ['left', 'right'])
    assert.ok(!walk(unknown, 'Sequence').some(n => n._meta?.clangVector?.operation === 'shuffle'))
  })

  it('copies fixed scalar array members element by element from the bound constructor argument', () => {
    const ast = dumpCpp('defaulted-array-copy', `struct Packet {
      unsigned long words[2]; Packet()=default; Packet(const Packet&)=default;
    }; Packet duplicate(const Packet& src){return src;}
    struct Element { Element(const Element&); }; struct Objects {
      Element data[2]; Objects(const Objects&)=default;
    }; Objects duplicate(const Objects& src){return src;}
    struct Large { int data[4097]; Large(const Large&)=default; };
    Large duplicate(const Large& src){return src;}`)
    const ctor = walk(ast, 'FunctionDefinition').find(fn => fn.id?.name === 'Packet' && walk(fn, 'AssignmentExpression').length)
    const [assignment] = walk(ctor,'AssignmentExpression')
    assert.strictEqual(assignment.left.property.name, 'words')
    const copy = assignment.right
    assert.deepStrictEqual(copy._meta.clangArrayCopy, { length: 2, elementType: 'unsigned long' })
    const [saved, array] = copy.expressions
    assert.strictEqual(saved.init.property.name, 'words')
    const [parameter] = ctor.parameters
    assert.notStrictEqual(parameter.id.name, '_')
    assert.strictEqual(saved.init.object.name, parameter.id.name)
    assert.strictEqual(saved.init.object._meta.clangDeclarationId, parameter.id._meta.clangDeclarationId)
    assert.ok(array._meta.isArray)
    assert.deepStrictEqual(array.properties.map((p: any) => [p.key.value, p.value.object.name, p.value.property.value]),
      [[0, saved.id.name, 0], [1, saved.id.name, 1]])
    const Analyzer = require('../../../src/engine/analyzer/c-family/c-family-analyzer')
    const { ObjectValue, PrimitiveValue, Scoped } = require('../../../src/engine/util/value-util').ValueUtil
    const analyzer = new Analyzer({ checkerIds: ['callgraph'] })
    const scope = new Scoped('', { sid: 'copy', qid: 'copy' })
    const source = new ObjectValue('copy', { sid: 'source' })
    const words = new ObjectValue('copy.source', { sid: 'words' })
    words.value[0] = new PrimitiveValue('copy', 'zero', 17)
    words.value[1] = new PrimitiveValue('copy', 'one', 29)
    source.value.words = words
    scope.value[parameter.id.name] = source
    const process = analyzer.processInstruction.bind(analyzer)
    let sourceReads = 0
    analyzer.processInstruction = (s: any, n: any, state: any) => {
      if (n === saved.init) sourceReads++
      return process(s, n, state)
    }
    const result = analyzer.processSequence(scope, copy, analyzer.initState(scope))
    assert.strictEqual(sourceReads, 1)
    assert.deepStrictEqual([result.value[0].value, result.value[1].value], [17, 29])
    result.value[0] = new PrimitiveValue('copy', 'changed', 41)
    assert.strictEqual(words.value[0].value, 17)
    assert.strictEqual(scope.value[saved.id.name], undefined)
    assert.strictEqual(ast._meta.clangBackend.unsupported.ArrayInitLoopExpr, 2)
  })

  it('keeps external aggregate keys and member declaration sites without importing the header', function () {
    const sdk = path.join(directory, 'foreign-layout')
    fs.mkdirSync(sdk, { recursive: true })
    const header = path.join(sdk, 'foreign_record.h')
    fs.writeFileSync(header, [
      'typedef struct { int first, second; } Leaf;',
      'typedef struct { unsigned : 3; int _;',
      '  union { int word; int alternate; };',
      '  Leaf pair;',
      '} Packet;',
      'struct Named { int low, high; };',
      'static inline int unused_operation(void) { return 42; }',
    ].join('\n') + '\n')
    for (const native of ['auto', 'off'] as const) for (const lang of ['c', 'cpp'] as const) {
      const ast = dumpLanguage('external-layout-' + native, `#include <foreign_record.h>
        int total(int v) {
          Packet p = { 5, { 6 }, { 7, v } };
          struct Named q = { 9, 10 };
          return p._ + p.word + p.pair.second + q.high;
        }
      `, lang, lang === 'c' ? 'c11' : 'c++17', ['-isystem', sdk], true, native)
      assert.ok(!walk(ast, 'ClassDefinition').some(d => d.id.name === 'Named'))
      assert.ok(!walk(ast, 'FunctionDefinition').some(d => d.id.name === 'unused_operation'))
      const init = (word: string) => walk(ast, 'VariableDeclaration').find(n => n.id.name === word).init
      const keys = (obj: any) => obj.properties.map((p: any) => p.key.name)
      assert.deepEqual(keys(init('p')), ['_', '<anonymous-field:1>', 'pair'], lang + ' / ' + native)
      assert.deepEqual(keys(init('p').properties[1].value), ['word'])
      assert.deepEqual(keys(init('p').properties[2].value), ['first', 'second'])
      assert.equal(init('p').properties[2].value.properties[1].value.name, 'v')
      assert.deepEqual(keys(init('q')), ['low', 'high'])
      const labels = walk(ast, 'MemberAccess').map(n => n.property)
      for (const [key,line] of [['_',2], ['<anonymous-field:1>',3], ['word',3], ['pair',4], ['second',1], ['high',6]] as const) {
        const id = labels.find(p => p.name === key)
        assert.ok(id, key)
        assert.equal(id._meta.clangExternalField.sourcefile, header)
        assert.equal(id._meta.clangExternalField.line, line)
        assert.equal(id._meta.clangExternalField.beginLine, line)
        assert.equal(id._meta.originalLocation.start.line, 5)
      }
    }
  })

  it('binds typedef and anonymous aggregate initializers to their actual member slots', () => {
    for (const native of ['auto', 'off'] as const) for (const lang of ['c', 'cpp'] as const) {
      const ast = dumpLanguage('anonymous-slots-' + native, `
        typedef struct { int a, b; } Pair;
        typedef struct {
          unsigned : 2;
          int _;
          union { int left; int same; };
          struct { int right; int last; };
          struct { int extra; } named;
        } Box;
        int take(int x) {
          Pair p = {x, 0};
          Box b = {1, {x}, {2, 3}, {4}};
          return b._ + b.left + b.right + b.named.extra + p.b;
        }`, lang, lang === 'c' ? 'c11' : 'c++17', [], true, native)
      const vars = walk(ast, 'VariableDeclaration')
      const init = (name: string) => vars.find(d => d.id?.name === name && d._meta?.clang?.kind === 'VarDecl').init
      const keys = (init: any) => init.properties.map((p: any) => p.key.name ?? p.key.value)
      assert.deepStrictEqual(keys(init('p')), ['a', 'b'])
      const outer = init('b'), k = keys(outer)
      assert.strictEqual(k[0], '_')
      assert.strictEqual(k[3], 'named')
      assert.strictEqual(new Set(k).size, 4)
      assert.deepStrictEqual(keys(outer.properties[1].value), ['left'])
      assert.deepStrictEqual(keys(outer.properties[2].value), ['right', 'last'])
      assert.deepStrictEqual(keys(outer.properties[3].value), ['extra'])
      const members = walk(ast, 'MemberAccess')
      for (const [i, prop] of [[1, 'left'], [2, 'right']] as const) {
        const sub = members.find(d => d.property?.name === prop).object.property
        assert.strictEqual(sub.name, k[i])
        assert.strictEqual(sub._meta.clangFieldSpelling, '')
        const field = vars.find(d => d.id?.name === k[i])
        assert.strictEqual(sub._meta.clangDeclarationId, field._meta.clang.id)
        assert.strictEqual(field.id._meta.clangFieldSpelling, '')
      }
    }
  })

  it('fills omitted aggregate fields from the compiler-selected initializer', () => {
    const ast = dumpCpp('aggregate-defaults', `int read_value();
      struct A {int first=read_value(); unsigned char byte=257u; int dependent=first;};
      A make(){return A{};} A override_first(){return A{9};}
      struct Base {int first=5;}; struct Derived:Base {int last=7;};
      Derived derived(){return Derived{};}
      union U {double other; int selected=11;}; U selected(){return U{};}
      namespace api { inline namespace v1 {
        struct Outer { Outer(): nested{} {} struct Nested { char tag=1; }; Nested nested; };
      }}`)
    const props = (name: string) => {
      const fn = walk(ast, 'FunctionDefinition').find(n => n.id?.name === name)
      return walk(walk(fn, 'ReturnStatement')[0], 'ObjectExpression')[0].properties
    }
    const [first, byte, dependent] = props('make')
    assert.strictEqual(first.key.name, 'first')
    assert.strictEqual(first.value.callee.name, 'read_value')
    assert.strictEqual(byte.value.type, 'CastExpression')
    assert.strictEqual(byte.value.as._meta.clangType, 'unsigned char')
    assert.strictEqual(byte.value.expression.value, 257)
    assert.strictEqual(dependent.value.type, 'Noop')
    assert.strictEqual(props('override_first')[0].value.value, 9)
    assert.strictEqual(walk(props('override_first'), 'CallExpression').length, 0)
    const [base, last] = props('derived')
    assert.strictEqual(base.key.value, 0)
    assert.strictEqual(base.value.properties[0].value.value, 5)
    assert.strictEqual(last.key.name, 'last')
    assert.strictEqual(last.value.value, 7)
    const [selected] = props('selected')
    assert.strictEqual(selected.key.name, 'selected')
    assert.strictEqual(selected.value.value, 11)
    const outer = walk(ast, 'FunctionDefinition').find(n => n.id?.name === 'Outer')
    assert.strictEqual(walk(outer, 'ObjectProperty')[0].key.name, 'tag')
    assert.strictEqual(ast._meta.clangBackend.unsupported.CXXDefaultInitExpr, 2)
  })

  it('binds default enum members by declaration, keeping overrides and object defaults distinct', () => {
    const ast = dumpCpp('enum-field-defaults', `namespace model {
      enum class Level : int { None = -3, Next };
      enum class Mode : char { None, Next };
      using Alias = Mode;
      struct Wrapper { Level level; };
      struct Row { Level level = Level::None; Alias mode = (Mode::Next); Wrapper pair{Level::Next}; };
      Row defaults(){return Row{};}
      Row override_one(){return Row{Level::Next};}
    }`)
    const props = (name: string) => {
      const fn = walk(ast, 'FunctionDefinition').find(n => n.id?.name === name)
      return walk(walk(fn, 'ReturnStatement')[0], 'ObjectExpression')[0].properties
    }
    const [level, mode, pair] = props('defaults')
    assert.deepStrictEqual([level.key.name, level.value.type, level.value.value], ['level', 'Literal', -3])
    assert.strictEqual(level.value._meta.clangAggregateFieldDefault.kind, 'DeclRefExpr')
    assert.deepStrictEqual([mode.key.name, mode.value.value], ['mode', 1])
    assert.strictEqual(pair.value.type, 'ObjectExpression')
    assert.strictEqual(pair.value.properties[0].value.value, -2)
    const [explicit, omitted] = props('override_one')
    assert.strictEqual(explicit.value.value, -2)
    assert.strictEqual(explicit.value._meta.clangAggregateFieldDefault, undefined)
    assert.strictEqual(omitted.value.value, 1)
    assert.strictEqual(ast._meta.clangBackend.unsupported.CXXDefaultInitExpr, undefined)
  })

  it('does not fold an enum field default without a resolved enumerator value', () => {
    const converter = new ClangUastConverter({ sourcefile: 'aggregate.cpp', language: 'cpp', raw: '', sourceMap: [] })
    const result = converter.visit({kind: 'InitListExpr', type: {qualType: 'A'}, inner: [
      {kind: 'CXXDefaultInitExpr', valueCategory: 'prvalue', type: {qualType: 'Mode'}, hasRewrittenInit: true, inner: [
        {kind: 'DeclRefExpr', type: {qualType: 'Mode'}, valueCategory: 'prvalue',
          referencedDecl: {kind: 'EnumConstantDecl', id: 'missing', name: 'None'}},
      ]},
    ]})
    assert.strictEqual(result.properties[0].value.type, 'Noop')
    assert.strictEqual(converter.finish()._meta.clangBackend.unsupported.CXXDefaultInitExpr, 1)
  })

  it('keeps nested object defaults, constructor operands and factory calls at the initialization site', () => {
    const ast = dumpCpp('object-defaults', `int read_value();
      struct Point { int x=read_value(); int y; };
      struct Built { int value; Built(int v):value(v){} };
      struct Lifetime { Lifetime(); ~Lifetime(); }; Lifetime factory();
      struct Zero { int number; bool flag; void* pointer; Zero()=default; };
      struct Row { Point point{}; Built built{read_value()}; Lifetime token=factory(); Zero zero{}; };
      void run(){ Row row{}; }
      struct Sibling { int x=4; Built built{x}; };
      struct Nested { Sibling child{}; }; void unknown(){Nested n{};}`, 'c++20')
    const init = walk(ast, 'FunctionDefinition').find(n => n.id?.name === 'run')
    const [point, built, token, zero] = walk(init, 'ObjectExpression')[0].properties
    assert.strictEqual(point.key.name, 'point')
    assert.deepStrictEqual(point.value.properties.map((p: any) => [p.key.name, p.value.callee?.name ?? p.value.value]),
      [['x', 'read_value'], ['y', 0]])
    assert.strictEqual(built.value.type, 'NewExpression')
    assert.strictEqual(built.value.arguments[0].callee.name, 'read_value')
    assert.ok(built.value._meta.clangConstructorSymbol)
    assert.strictEqual(built.value._meta.clangObjectFieldDefault.signature, 'void (int)')
    assert.strictEqual(token.value.callee.name, 'factory')
    assert.ok(token.value._meta.clangObjectFieldDefault.cleanup)
    assert.strictEqual(zero.value._meta.clangObjectFieldDefault.zeroBeforeConstructor, true)
    assert.deepStrictEqual(zero.value.properties.map((p: any) => [p.key.name, p.value.value]),
      [['number', 0], ['flag', false], ['pointer', null]])
    assert.deepStrictEqual(walk(init, 'CallExpression').map(n => n.callee.name), ['read_value', 'read_value', 'factory'])
    const nested = walk(ast, 'FunctionDefinition').find(n => n.id?.name === 'unknown')
    const [child] = walk(nested, 'ObjectExpression')[0].properties
    assert.deepStrictEqual(child.value.properties.map((p: any) => [p.key.name, p.value.type]), [['x', 'Literal'], ['built', 'Noop']])
    assert.strictEqual(child.value.properties[0].value.value, 4)
    assert.strictEqual(ast._meta.clangBackend.unsupported.aggregate_default_lifetime, 1)
    // The dependent receiver occurs in Nested::child's declaration and in its use in unknown().
    assert.strictEqual(ast._meta.clangBackend.unsupported.CXXDefaultInitExpr, 2)
  })

  it('keeps a missing aggregate default visible when Clang supplies no initialization expression', () => {
    const converter = new ClangUastConverter({ sourcefile: 'aggregate.cpp', language: 'cpp', raw: '', sourceMap: [] })
    const result = converter.visit({kind: 'InitListExpr', type: {qualType: 'A'}, inner: [
      {kind: 'CXXDefaultInitExpr', valueCategory: 'prvalue', type: {qualType: 'int'}},
    ]})
    assert.strictEqual(result.properties[0].value.type, 'Noop')
    assert.strictEqual(converter.finish()._meta.clangBackend.unsupported.CXXDefaultInitExpr, 1)
  })

  it('retains nested template signatures without evaluating defaults or constraints', () => {
    const ast = dumpCpp('template-signatures', `
      template<class A> struct Box {};
      template<template<class> class C = Box, int N = 3> struct Example {};
      template<template<template<class...> class, int> class... Cs> using Alias = int;
      template<class T> concept Small = sizeof(T) < 8;
      template<template<Small> class C> int constrained(){return 1;}
      template<class T> struct X;
      template<template<class> class C> struct X<C<int>> {};`, 'c++20')
    const owner = walk(ast, 'ClassDefinition').find(n => n._meta.clangTemplate?.name === 'Example')
    const [c, count] = owner._meta.clangTemplate.parameters
    assert.strictEqual(c.defaultArgument.spelling, 'Box')
    assert.strictEqual(c.parameters[0].depth, 1)
    assert.strictEqual(count.type, 'int')
    assert.strictEqual(count.defaultArgument.spelling, '3')
    const alias = walk(ast, 'Noop').find(n => n._meta.typedef?.name === 'Alias')
    const [pack] = alias._meta.clangTemplate.parameters
    assert.ok(pack.pack && pack.parameters[0].parameters[0].pack)
    assert.deepStrictEqual(pack.parameters.map((p: any) => p.index), [0, 1])
    const fn = walk(ast, 'FunctionDefinition').find(n => n.id?.name === 'constrained')
    assert.strictEqual(fn._meta.clangTemplate.parameters[0].parameters[0].requirements[0].kind, 'ConceptSpecializationExpr')
    const formal = walk(ast, 'Noop').find(n => n._meta.clangTemplateParameter?.name === 'C')
    assert.strictEqual(formal._meta.clangTemplateParameter.parameters[0].kind, 'TemplateTypeParmDecl')
    assert.strictEqual(ast._meta.clangBackend.unsupported.TemplateTemplateParmDecl, undefined)
    assert.strictEqual(ast._meta.clangBackend.unsupported.template_parameter_constraint, 1)
    // Plain Clang JSON does not carry the reference. Older helpers must
    // remain visibly incomplete rather than binding the first matching name.
    if (c.defaultArgument.target) {
      const box = walk(ast, 'ClassDefinition').find(n => n.id?.name === 'Box')
      assert.deepStrictEqual(c.defaultArgument.target,
        { declarationId: box._meta.clang.id, kind: 'CXXRecordDecl', qualifiedName: 'Box' })
      assert.strictEqual(ast._meta.clangBackend.unsupported.template_default_binding, undefined)
    } else assert.strictEqual(ast._meta.clangBackend.unsupported.template_default_binding, 1)
    assert.strictEqual(walk(ast, 'CallExpression').length, 0)
  })

  it('binds a default template only to the retained primary declaration proved by Clang', () => {
    const raw = 'template<class> struct Box {}; template<class> using Alias=Box<int>; Box Alias'
    const converter = new ClangUastConverter({ language: 'cpp', sourcefile: 'defaults.hpp', raw, sourceMap: [
      { generatedStartLine: 1, generatedEndLine: 1, origin: { file: 'defaults.hpp', line: 1, system: false } },
    ] })
    const at = (offset: number, tokLen = 1) => ({ begin: { offset }, end: { offset, tokLen } })
    for (const [kind, member, name, id] of [['ClassTemplateDecl','CXXRecordDecl','Box','0x1'],
      ['TypeAliasTemplateDecl','TypeAliasDecl','Alias','0x2']]) {
      converter.add({ kind, name, range: at(0), inner: [
        { kind: member, id, name, completeDefinition: true, range: at(raw.indexOf(name)) },
      ] })
    }
    const param = (name: string, proof?: any) => converter.visit({
      kind: 'TemplateTemplateParmDecl', name: 'Pick', range: at(0), defaultArg: {kind: 'TemplateArgument'},
      inner: [{ kind: 'TemplateArgument', range: at(raw.lastIndexOf(name), name.length) }],
      yasaDefaultTemplate: proof,
    })._meta.clangTemplateParameter.defaultArgument
    const record = { declarationId: '0x1', kind: 'CXXRecordDecl', qualifiedName: 'Box' }
    const alias = { declarationId: '0x2', kind: 'TypeAliasDecl', qualifiedName: 'Alias' }
    assert.deepStrictEqual(param('Box', record).target, record)
    assert.deepStrictEqual(param('Alias', alias).target, alias)
    for (const proof of [undefined, { ...record, declarationId: '0x3' },
      { ...record, qualifiedName: 'other::Box' }, { ...record, kind: 'TypeAliasDecl' }])
      assert.strictEqual(param('Box', proof).target, undefined)
    assert.strictEqual(converter.finish()._meta.clangBackend.unsupported.template_default_binding, 4)
  })

  it('preserves pseudo-destructor receivers and keeps concrete class destructor calls separate', () => {
    const ast = dumpCpp('explicit-destruction', `using I = int; I* acquire();
      void run(){acquire()->~I();} void direct(I& value){value.~I();}
      struct S { ~S(); }; void real(S* ptr){ptr->~S();}
      template<class T> void dependent(T* p){p->~T();}`)
    const sites = walk(ast, 'UnaryExpression').filter(n => n._meta.clangPseudoDestructor)
    assert.deepStrictEqual(sites.map(n => n._meta.clangPseudoDestructor.spelling),
      ['acquire()->~I', 'value.~I', 'p->~T'])
    assert.deepStrictEqual(sites.map(n => n.argument.callee?.name ?? n.argument.name), ['acquire', 'value', 'p'])
    assert.deepStrictEqual(walk(ast, 'CallExpression').map(n => n.callee.name ?? n.callee.property?.name),
      ['acquire', '~S'])
    const Analyzer = require('../../../src/engine/analyzer/c-family/c/c-analyzer')
    const evaluated: any[] = []
    for (const site of sites) {
      const result = Analyzer.prototype.processUnaryExpression.call({
        processInstruction(_scope: any, arg: any) { evaluated.push(arg) },
      }, {}, site, {})
      assert.strictEqual(result.vtype, 'void')
    }
    assert.deepStrictEqual(evaluated, sites.map(n => n.argument))
    assert.strictEqual(ast._meta.clangBackend.unsupported.pseudo_destructor_lifetime, 3)
  })

  it('keeps noexcept operands unevaluated and only folds proven exception specifications', () => {
    const ast = dumpCpp('exception-test', `int safe() noexcept; int maybe();
      struct Token { ~Token() noexcept(false); }; Token temporary() noexcept;
      bool a(){return noexcept(safe());} bool b(){return noexcept(throw 1);}
      bool c(){return noexcept(maybe());} bool d(){return noexcept(temporary());}
      template<class T> bool e(T f){return noexcept(f());}`)
    assert.deepStrictEqual(walk(ast,'Literal').filter(n => n._meta.clangNoexcept).map(n => n.value), [true, false])
    const unresolved = walk(ast,'CallExpression')
    assert.deepStrictEqual(unresolved.map(n => n.callee.name), ['noexcept','noexcept','noexcept'])
    assert.ok(unresolved.every(n => !n.arguments.length))
    assert.strictEqual(ast._meta.clangBackend.unsupported.noexcept_value_unresolved, 3)
  })

  it('distinguishes static, dynamic and dependent typeid operands', () => {
    const ast = dumpCpp('rtti', `#include <typeinfo>
      struct Poly{virtual ~Poly();}; struct Plain{}; Plain& plain(); Poly& poly(); Poly make(); Poly* ptr(); int number();
      void check(){(void)typeid(Poly);(void)typeid(number());(void)typeid(plain());
        (void)typeid(poly());(void)typeid(*ptr());(void)typeid(make());}
      template<class Poly> void generic(Poly& p){(void)typeid(p);}
      template<class Poly> struct Wrapped { void run(Poly& p); };
      template<class Poly> void Wrapped<Poly>::run(Poly& p){(void)typeid(p);}
      void inside_lambda(){auto fn=[]<class Poly>(Poly& p){(void)typeid(p);};}`, 'c++20')
    const calls=walk(ast,'CallExpression').filter(n=>n._meta.clangTypeid)
    assert.deepStrictEqual(calls.map(n=>n._meta.clangTypeid.evaluation),
      ['unevaluated','unevaluated','unevaluated','evaluated','evaluated','unevaluated','deferred','deferred','deferred'])
    assert.strictEqual(calls[0]._meta.clangTypeid.form, 'type')
    assert.strictEqual(calls[6]._meta.clangTypeid.operand.name, 'p')
    const Analyzer = require('../../../src/engine/analyzer/c-family/c/c-analyzer')
    const evaluated: any[] = []
    for (const call of calls) Analyzer.prototype.processCallExpression.call({
      processInstruction(_scope: any, expr: any) { evaluated.push(expr) },
    }, {}, call, {})
    assert.deepStrictEqual(evaluated.map(n=>walk(n,'CallExpression')[0].callee.name), ['poly','ptr'])
    assert.strictEqual(ast._meta.clangBackend.unsupported.typeid_rtti_semantics, 9)
  })

  it('uses the substituted value or object reference in an instantiated function body', () => {
    const ast = dumpCpp('substituted-arguments', `int object; int read();
      template<int N> int get(){return N;}
      template<int &R> int& ref(){return R;}
      int check(){return get<-7>()+get<0>()+ref<object>();}`)
    const funcs = walk(ast, 'FunctionDefinition').filter(n => n._meta.clang.mangledName)
    const args = (name: string) => funcs.filter(n => n.id.name === name).map(n => walk(n, 'ReturnStatement')[0].argument)
    assert.deepStrictEqual(args('get').map(n => [n.type,n.value]).sort((a,b) => a[1]-b[1]), [['Literal',-7],['Literal',0]])
    assert.deepStrictEqual(args('ref').map(n => [n.type,n.name]), [['Identifier','object']])
  })

  it('keeps the compiler-selected constexpr condition, the initializer, and ordinary runtime conditions', () => {
    const ast = dumpCpp('constexpr-if', `int side(); bool runtime();
      constexpr bool choose(int n){return n>1;}
      template<int N> int select(){ if constexpr(int x=side(); choose(N)) return x; else return -1; }
      int a(){return select<1>();} int b(){return select<3>();}
      int c(){if(runtime()) return 1; return 0;}`)
    const funcs = walk(ast,'FunctionDefinition').filter(n => n.id.name === 'select')
    const tests = funcs.map(fn => walk(fn,'IfStatement')[0].test)
    assert.ok(tests.some(n => n.type === 'CallExpression' && n.callee.name === 'choose'))
    assert.deepStrictEqual(tests.filter(n => n.type === 'Literal').map(n => n.value).sort(), [false,true])
    assert.ok(funcs.every(fn => walk(fn,'CallExpression').filter(n => n.callee.name === 'side').length === 1))
    assert.ok(walk(ast,'IfStatement').some(n => n.test.callee?.name === 'runtime'))
  })

  it('preserves bit reinterpretation and evaluates its operand exactly once', () => {
    const ast = dumpCpp('bit-conversion', `float read_float();
      unsigned bits(){return __builtin_bit_cast(unsigned, read_float());}
      unsigned numeric(){return static_cast<unsigned>(read_float());}`)
    const [call] = walk(ast, 'CallExpression').filter(n => n._meta.clangBitCast)
    assert.deepStrictEqual(call._meta.clangBitCast, {from:'float', to:'unsigned int'})
    assert.strictEqual(call.arguments[0].callee.name, 'read_float')
    const Analyzer = require('../../../src/engine/analyzer/c-family/c/c-analyzer')
    const evaluated: string[] = []
    const symbolic = Analyzer.prototype.processCallExpression.call({
      processInstruction(_scope: any, expr: any) { evaluated.push(expr.callee.name); return null },
    }, {qid:'scope'}, call, {})
    assert.strictEqual(symbolic.operator, '__builtin_bit_cast')
    assert.deepStrictEqual(evaluated, ['read_float'])
    assert.strictEqual(ast._meta.clangBackend.unsupported.bit_cast_representation, 1)
    assert.strictEqual(walk(ast,'CastExpression').length, 1)
  })

  it('preserves the selected calls, argument binding and negation in rewritten comparisons', () => {
    const ast = dumpCpp('rewritten', `struct A {}; struct B {}; A left(); B right();
      bool operator==(A,B); int operator<=>(A,B);
      bool neq(){return left()!=right();}
      bool reverse(){return right()==left();}
      bool less(){return left()<right();}
      bool reversedOrder(){return right()>left();}
      struct C {}; bool operator!=(C,C); bool explicitOp(C c){return c!=c;}`, 'c++20')
    const value = (name: string) => {
      const fn = walk(ast, 'FunctionDefinition').find(n => n.id?.name === name)
      return walk(fn, 'ReturnStatement')[0].argument
    }
    const neq = value('neq'), reverse = value('reverse'), less = value('less'), order = value('reversedOrder')
    assert.strictEqual(neq.operator, '!')
    assert.strictEqual(neq.argument.callee.name, 'operator==')
    assert.strictEqual(reverse.callee.name, 'operator==')
    assert.strictEqual(less.left.callee.name, 'operator<=>')
    assert.strictEqual(less.right.value, 0)
    assert.strictEqual(less.operator, '<')
    assert.strictEqual(order.left.value, 0)
    assert.strictEqual(order.right.callee.name, 'operator<=>')
    assert.strictEqual(order.operator, '>')
    for (const call of [neq.argument, reverse, less.left, order.right]) {
      assert.deepStrictEqual(call.arguments.map((n: any) => n.callee.name), ['left', 'right'])
      assert.ok(call.loc.start.column <= call.loc.end.column)
    }
    for (const expr of [neq, reverse, less, order]) {
      assert.ok(expr._meta.clangRewrittenComparison)
      assert.strictEqual(walk(expr, 'CallExpression').length, 3)
    }
    assert.strictEqual(value('explicitOp').callee.name, 'operator!=')
    assert.strictEqual(value('explicitOp')._meta.clangRewrittenComparison, undefined)
    assert.strictEqual(ast._meta.clangBackend.unsupported.CXXRewrittenBinaryOperator, undefined)
  })

  it('assigns through the selected conditional arm after evaluating the RHS once', () => {
    const ast = dumpCpp('conditional-store', `bool choose(); int next(); int index();
      int write(int a, int b, int *data, bool alt) {
        return (choose() ? data[index()] : (alt ? a : b)) += next();
      }
      int read(bool flag, int a, int b) { return flag ? a : b; }`)
    const [write, read] = walk(ast,'ReturnStatement').map(s => s.argument)
    assert.strictEqual(write.type, 'Sequence')
    const [save, branch] = write.expressions
    assert.strictEqual(save.init.callee.name, 'next')
    assert.strictEqual(branch.test.callee.name, 'choose')
    assert.strictEqual(branch.consequent.left.object.name, 'data')
    assert.strictEqual(branch.consequent.left.property.callee.name, 'index')
    assert.strictEqual(branch.alternative.test.name, 'alt')
    assert.strictEqual(branch.alternative.consequent.left.name, 'a')
    assert.strictEqual(branch.alternative.alternative.left.name, 'b')
    assert.deepStrictEqual(walk(write, 'CallExpression').map(c => c.callee.name).sort(), ['choose', 'index','next'])
    assert.deepStrictEqual(walk(branch, 'AssignmentExpression').map(a => [a.operator, a.right.name]),
      Array(3).fill(['+=', save.id.name]))
    assert.strictEqual(read.type, 'ConditionalExpression')
    assert.strictEqual(walk(read, 'AssignmentExpression').length, 0)
    assert.deepStrictEqual(ast._meta.clangBackend.unsupported, {})
  })

  it('updates the same scalar through a nested assignment without replaying side effects', () => {
    const ast = dumpCpp('chained-store', `int rhs(); int shift(); int index();
      int combine(int n) { return (n <<= shift()) |= rhs(); }
      int uncertain(int *p) { return (p[index()] += shift()) |= rhs(); }`)
    const [value, uncertain] = walk(ast, 'ReturnStatement').map(r => r.argument)
    assert.strictEqual(value.type, 'Sequence')
    assert.deepStrictEqual(walk(value, 'CallExpression').map(c => c.callee.name), ['rhs','shift'])
    const [inner, outer] = walk(value, 'AssignmentExpression')
    assert.deepStrictEqual([inner.operator,outer.operator,inner.left.name,outer.left.name], ['<<=', '|=', 'n','n'])
    assert.ok(inner.left._meta.clangDeclarationId)
    assert.strictEqual(inner.left._meta.clangDeclarationId, outer.left._meta.clangDeclarationId)
    assert.strictEqual(outer.right.name, value.expressions[0].id.name)
    assert.deepStrictEqual(walk(uncertain, 'CallExpression').map(c => c.callee.name).sort(), ['index','rhs','shift'])
    assert.strictEqual(ast._meta.clangBackend.unsupported.assignment_location_semantics, 1)
  })

  it('retains repeated lvalue chains without duplicating calls or assuming an intermediate location', () => {
    const ast = dumpCpp('repeated-stores', `int first(); int second();
      int f(int x,int y){ return ((x=y)=first())=second(); }
      int g(bool flag,int x,int y){ return ((flag?x:y)+=first())|=second(); }`)
    for (const ret of walk(ast, 'ReturnStatement')) {
      const pending = ret.argument
      assert.strictEqual(pending.type, 'TupleExpression')
      assert.strictEqual(pending.elements[1].callee.name, 'second')
      assert.deepStrictEqual(walk(pending.elements[0],'CallExpression').map(c => c.callee.name), ['first'])
    }
    assert.strictEqual(ast._meta.clangBackend.unsupported.assignment_location_semantics, 2)
  })

  it('retains dependent reference writes and nested operators until instantiation', () => {
    const ast = dumpCpp('dependent-stores', `int source(); int key();
      template<class T> void assign(T& v) { v.slot(key()) = source(); }
      template<class T> T& combine(T& v) { return (v <<= 1) |= source(); }
      int run(int x) { return combine(x); }`)
    const tuples = walk(ast, 'TupleExpression').filter(n => n._meta.clangDeferredAssignment)
    assert.deepStrictEqual(tuples.map(t => t._meta.clangDeferredAssignment.operator), ['=', '|='])
    assert.deepStrictEqual(tuples.map(t => t.elements[1].callee.name), ['source','source'])
    assert.strictEqual(tuples[0].elements[0].callee.property.name, 'slot')
    assert.strictEqual(tuples[0].elements[0].arguments[0].callee.name, 'key')
    assert.strictEqual(tuples[1].elements[0].operator, '<<=')
    assert.strictEqual(walk(ast, 'AssignmentExpression').filter(n => n.operator === '|=').length, 1)
    const gaps = ast._meta.clangBackend.unsupported
    assert.strictEqual(gaps.dependent_assignment_target, 2)
    assert.strictEqual(gaps.BinaryOperator, undefined)
    assert.strictEqual(gaps.CompoundAssignOperator, undefined)
  })

  it('resolves static addresses and calls across specializations independently of emission order', () => {
    const tree = dumpCpp('late-methods', `
      template<class T> struct Slot {
        static int convert(int x) { return int(T(x)); }
        int read(int x) { return convert(x); }
        template<class U> int apply(Slot<U>& other, int x) {
          auto f = &Slot<U>::convert;
          return f(x) + Slot<U>::convert(x) + other.read(x);
        }
      };
      int use(Slot<int>& first, Slot<float>& second) {
        return first.apply(second,1) + second.apply(first,2);
      }
    `, 'c++17', [], true)
    const definitions = new Map(walk(tree, 'FunctionDefinition')
      .filter(f => f._meta?.clang?.mangledName).map(f => [f._meta.clang.id, f._meta.clang.mangledName]))
    const targets = new Set<string>()
    let addresses = 0, reads = 0
    for (const ref of walk(tree, 'Identifier')) {
      const symbol = definitions.get(ref._meta?.clangDeclarationId)
      if (symbol && ref.name === 'convert' && ref._meta?.clang?.kind === 'DeclRefExpr') {
        assert.deepStrictEqual(ref._meta.clangStaticMethodAddress, { symbol, local: false })
        addresses++
      }
    }
    for (const call of walk(tree, 'CallExpression')) {
      const { callee } = call
      const ref = callee.property || callee
      const symbol = definitions.get(ref._meta?.clangDeclarationId)
      if (ref.name === 'f') assert.strictEqual(call._meta.clangSameUnitMethod, undefined)
      if (!symbol || !['read', 'convert'].includes(ref.name)) continue
      assert.strictEqual(callee._meta.clangDirectMethod, symbol)
      assert.strictEqual(call._meta.clangSameUnitMethod, symbol)
      if (ref.name === 'read') {
        assert.strictEqual(ref._meta.clangStaticMethodAddress, undefined)
        reads++
      }
      targets.add(symbol)
    }
    assert.strictEqual(addresses, 6)
    assert.strictEqual(reads, 2)
    assert.strictEqual(targets.size, 4)
  })

  it('binds the receiver when the selected assignment operator is in a later specialization', () => {
    const tree = dumpCpp('late-operator', `
      template<class T> struct Slot {
        T value;
        void operator=(decltype(nullptr)) { value = T{}; }
        template<class U> void clear(Slot<U>& other) { other = nullptr; }
      };
      void use(Slot<int>& first, Slot<float>& second) { first.clear(second); second.clear(first); }
    `, 'c++17', [], true)
    const calls = walk(tree,'CallExpression').filter(c => (c.callee.property || c.callee).name === 'operator=')
    assert.strictEqual(calls.length,2)
    for (const c of calls) {
      assert.strictEqual(c.callee.type,'MemberAccess')
      assert.strictEqual(c.callee.object.name,'other')
      assert.strictEqual(c.arguments.length,1)
      assert.strictEqual(c.arguments[0].value,null)
      const key = c.callee.property._meta.clangDeclarationId
      const selected = walk(tree,'FunctionDefinition').find(f => f._meta.clang?.id === key)
      assert.ok(selected)
      assert.strictEqual(c.callee._meta.clangDirectMethod,selected._meta.clang.mangledName)
    }
    assert.notStrictEqual(calls[0].callee._meta.clangDirectMethod,calls[1].callee._meta.clangDirectMethod)
  })

  it('keeps omitted functor arguments after moving the object to its receiver slot', () => {
    const tree = dumpCpp('functor-default', `
      int next();
      struct Get { int operator()(int b, int v = next()) const { return b + v; } };
      int run(Get &g) { return g(3)+g(4,7); }
    `, 'c++17', [], true)
    const calls = walk(tree,'CallExpression').filter(c => c.callee.property?.name === 'operator()')
      .sort((a,b) => a.loc.start.column - b.loc.start.column)
    assert.deepStrictEqual(calls.map(c => c.callee.object.name), ['g','g'])
    assert.deepStrictEqual(calls.map(c => c.arguments[0].value), [3,4])
    assert.strictEqual(calls[0].arguments[1].callee?.name,'next')
    assert.strictEqual(calls[1].arguments[1].value,7)
    assert.strictEqual(tree._meta.clangBackend.unsupported.CXXDefaultArgExpr,undefined)
  })

  it('retains both sides of assignment to a dependent temporary and binds the instantiated operator', () => {
    const ast = dumpCpp('proxy-write', `int target(); bool source();
      template<class T> struct Slot { T key; void operator=(bool value) {} };
      template<class T> void set(){ Slot<T>{target()} = source(); }
      void instantiate(){set<int>();}`)
    const deferred = walk(ast, 'TupleExpression').filter(n => n._meta?.clangDeferredAssignment?.operator === '=')
    assert.strictEqual(deferred.length, 1)
    assert.strictEqual(deferred[0].elements[0].type, 'NewExpression')
    assert.deepStrictEqual(walk(deferred[0].elements[0], 'CallExpression').map(n => n.callee.name), ['target'])
    assert.strictEqual(deferred[0].elements[1].callee.name, 'source')
    const calls = walk(ast, 'CallExpression').filter(n => (n.callee.property || n.callee).name === 'operator=')
    assert.strictEqual(calls.length, 1)
    const declaration = walk(ast, 'FunctionDefinition').find(n => n._meta.clang.id === (calls[0].callee.property || calls[0].callee)._meta.clangDeclarationId)
    assert.strictEqual(declaration.id.name, 'operator=')
    assert.strictEqual(ast._meta.clangBackend.unsupported.dependent_assignment_target, 1)
    assert.strictEqual(ast._meta.clangBackend.unsupported.BinaryOperator, undefined)
  })

  it('preserves both operands of dependent compound writes until Clang selects an overload', () => {
    const ast = dumpCpp('dependent-compound-write', `int amount(); int index();
      template<class T> struct Box { T n; explicit Box(T x):n(x) {}
        Box& operator+=(int x){ n+=x; return *this; } };
      template<class T> auto combine(T v){return Box<T>(v) += amount();}
      template<class T> auto update(T& v){return v.slot(index()) -= amount();}
      int instantiate(){return combine(3).n;} int ordinary(int a){return a *= amount();}`)
    const deferred = walk(ast, 'TupleExpression').filter(n => n._meta.clangDeferredAssignment)
    assert.deepStrictEqual(deferred.map(n => n._meta.clangDeferredAssignment.operator), ['+=', '-='])
    const [temporary, call] = deferred.map(n => n.elements[0])
    assert.strictEqual(temporary.type, 'NewExpression')
    assert.strictEqual(temporary.arguments[0].name, 'v')
    assert.strictEqual(call.callee.property.name, 'slot')
    assert.strictEqual(call.arguments[0].callee.name, 'index')
    assert.ok(deferred.every(n => n.elements[1].callee.name === 'amount'))
    const Analyzer = require('../../../src/engine/analyzer/c-family/c/c-analyzer')
    const { PrimitiveValue } = require('../../../src/engine/util/value-util').ValueUtil
    const order: string[] = []
    const analyzer = { processInstruction(_scope: any, expr: any) {
      if (expr.vtype) return expr
      order.push(expr === call ? 'target' : expr.callee.name)
      return new PrimitiveValue('scope', 'operand', expr === call ? 2 : 3)
    } }
    const value = Analyzer.prototype.processTupleExpression.call(analyzer, { qid: 'scope' }, deferred[1], {})
    assert.deepStrictEqual(order, ['amount', 'target'])
    assert.deepStrictEqual([value.operator, value.left.value, value.right.value], ['-=', 2, 3])
    const selected = walk(ast, 'CallExpression').filter(n => n.callee.name === 'operator+=')
    assert.strictEqual(selected.length, 1)
    const method = walk(ast, 'FunctionDefinition').find(n => n.id?.name === 'operator+=' && n._meta.clang.mangledName)
    assert.ok(method)
    assert.strictEqual(selected[0].callee._meta.clangDeclarationId, method._meta.clang.id)
    assert.ok(walk(ast, 'AssignmentExpression').some(n => n.operator === '*=' && n.left.name === 'a'))
    assert.strictEqual(ast._meta.clangBackend.unsupported.dependent_assignment_target, 2)
    assert.strictEqual(ast._meta.clangBackend.unsupported.CompoundAssignOperator, undefined)
  })

  it('exports C++20 three-way comparisons with both operands and the concrete result category', () => {
    const ast = dumpCpp('comparisons', `#include <compare>
      int left(); int right(); double floating();
      auto strong(){return left() <=> right();} auto partial(){return floating() <=> 1.0;}
      struct X {}; std::strong_ordering operator<=>(X,X);
      auto user(X a,X b){return a <=> b;}`, 'c++20')
    const comparisons = walk(ast, 'TupleExpression').filter(n => n._meta.clangThreeWayComparison)
    assert.deepStrictEqual(comparisons.map(n => n._meta.clangThreeWayComparison.resultType), ['std::strong_ordering','std::partial_ordering'])
    assert.deepStrictEqual(comparisons[0].elements.map((e:any) => e.callee.name), ['left','right'])
    const Analyzer = require('../../../src/engine/analyzer/c-family/c/c-analyzer')
    const evaluated: string[] = []
    const analyzer = { processInstruction(_scope: any, expr: any) { evaluated.push(expr.callee.name); return null } }
    const symbolic = Analyzer.prototype.processTupleExpression.call(analyzer, { qid: 'scope' }, comparisons[0], {})
    assert.strictEqual(symbolic.operator, '<=>')
    assert.deepStrictEqual(evaluated, ['left','right'])
    assert.strictEqual(walk(comparisons[1], 'CallExpression').length, 1)
    assert.ok(walk(ast, 'CallExpression').some(n => n.callee.name === 'operator<=>'))
    assert.strictEqual(ast._meta.clangBackend.unsupported.three_way_comparison_category, 2)
  })

  it('maps user-defined literals to the selected overload and Clang-provided operands', () => {
    const ast = dumpCpp('literal-operators', `int operator""_unit(unsigned long long);
      int operator""_unit(long double);
      int operator""_raw(const char*);
      int operator""_str(const char*,decltype(sizeof(0)));
      template<char... C> int operator""_digits() {return sizeof...(C);}
      void run(){3_unit; 2.5_unit; 10_raw; "a\\0b"_str; 123_digits;}`)
    const calls = walk(ast, 'CallExpression').filter(n => n._meta.clang?.kind === 'UserDefinedLiteral')
    assert.deepStrictEqual(calls.map(n => n.callee.name), ['operator""_unit','operator""_unit','operator""_raw','operator""_str','operator""_digits'])
    assert.ok(calls.every(n => n.callee._meta.clangDeclarationId))
    assert.notStrictEqual(calls[0].callee._meta.clangDeclarationId, calls[1].callee._meta.clangDeclarationId)
    assert.deepStrictEqual(calls.map(n => n.arguments.map((v: any) => v.value)), [[3],[2.5],['10'],['a\x00b',3],[]])
    assert.strictEqual(ast._meta.clangBackend.unsupported.UserDefinedLiteral, undefined)
  })

  it('retains dependent using declarations and targets of each instantiated overload set', () => {
    const ast = dumpCpp('using-overloads', `struct Base {int read(int); int read(double); using Number=int;};
      template<class Parent> struct Child:Parent {using Parent::read; using typename Parent::Number;};
      template struct Child<Base>;`)
    const declarations = walk(ast, 'Noop').map(n => n._meta.clangUsing).filter(Boolean)
    const patterns = declarations.filter(d => d.dependent)
    assert.deepStrictEqual(patterns.map(d => d.spelling), ['using Parent::read', 'using typename Parent::Number'])
    assert.ok(patterns.every(d => d.targets.length === 0))
    const methods = declarations.find(d => d.name === 'Base::read').targets
    assert.deepStrictEqual(methods.map((m: any) => m.type.qualType).sort(), ['int (double)', 'int (int)'])
    assert.strictEqual(new Set(methods.map((m: any) => m.id)).size, 2)
    assert.strictEqual(declarations.find(d => d.name === 'Base::Number').targets[0].kind, 'TypeAliasDecl')
    assert.strictEqual(ast._meta.clangBackend.unsupported.dependent_using_resolution, 2)
  })

  it('maps proven scalar direct initialization and retains class construction and reference binding gaps', () => {
    const ast = dumpCpp('direct-init', `template<class T> struct Bag {
      enum Tag { first=5 }; T* ptr; T* empty; T* nullp; T value; T& ref; Tag tag;
      Bag(T* input, T& x):ptr(input),empty(),nullp(nullptr),value(x),ref(x),tag(first){}
    }; template<class T> void local(T* input){ T* p(input); T* q(0); T unknown(*input); }`)
    const assignments = walk(ast, 'AssignmentExpression')
    const right = (name: string) => assignments.find(n => n.left.property?.name === name).right
    assert.strictEqual(right('ptr').name, 'input')
    for (const name of ['empty','nullp']) {
      assert.strictEqual(right(name).type, 'Literal')
      assert.strictEqual(right(name).value, null)
    }
    assert.strictEqual(right('tag').value, 5)
    for (const name of ['value','ref']) assert.strictEqual(right(name).type, 'TupleExpression')
    const vars = walk(ast, 'VariableDeclaration')
    assert.strictEqual(vars.find(n => n.id.name === 'p').init.name, 'input')
    assert.strictEqual(vars.find(n => n.id.name === 'q').init.value, null)
    assert.strictEqual(vars.find(n => n.id.name === 'unknown').init.type, 'TupleExpression')
    assert.strictEqual(ast._meta.clangBackend.unsupported.dependent_parenthesized_initialization, 3)
  })

  it('keeps empty and ordered template argument packs as distinct class owners', () => {
    for (const mode of ['auto', 'off'] as const) {
      const tree = dumpLanguage('pack-owners-' + mode, `
        template<class... Types> struct Group {
          template<class T> static T call(T x) { return x; }
        };
        template<int... X> struct Sizes { static int count() {return sizeof...(X);} };
        template<class T, class... More> struct Mix { T data; };
        int run() {
          Mix<int> a{1}; Mix<int, float, char> b{2};
          return Group<long, int>::call(3)+Group<int, long>::call(4)+Group<>::call(1)+
            Sizes<3,2,1>::count()+Sizes<0>::count()+Sizes<>::count()+a.data+b.data;
        }`, 'cpp', 'c++17', [], true, mode)
      const classes = walk(tree, 'ClassDefinition')
      const owners = (prefix: string) => classes.filter(d => d.id.name.startsWith(prefix))
      assert.deepStrictEqual(owners('Group').map(d => d.id.name),
        ['Group', 'Group<>', 'Group<int,long>', 'Group<long,int>'])
      assert.deepStrictEqual(owners('Sizes').map(d => d.id.name),
        ['Sizes', 'Sizes<0>', 'Sizes<3,2,1>', 'Sizes<>'])
      assert.deepStrictEqual(owners('Mix').map(d => d.id.name), ['Mix', 'Mix<int,float,char>', 'Mix<int>'])
      for (const record of owners('Group').slice(1)) {
        const fn = record.body.find((d: any) => d._meta?.clang?.mangledName)
        assert.strictEqual(fn._meta.qualifiedName, record.id.name + '::call')
      }
    }
  })

  it('uses Clang lengths, including zero, only for instantiated class pack sizes', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    const tree = dumpCpp('class-pack-sizes', `
      template<int... X> struct Sizes { static int count() {return sizeof...(X);} };
      int use() {return Sizes<>::count()+Sizes<4,5,6>::count();}`, 'c++17', [], true)
    const records = walk(tree, 'ClassDefinition')
    assert.strictEqual(walk(records.find(r => r.id.name === 'Sizes'), 'CallExpression')[0].callee.name, 'sizeof...')
    for (const [owner, length] of [['Sizes<>', 0], ['Sizes<4,5,6>', 3]]) {
      const body = records.find(r => r.id.name === owner)
      const size = walk(body, 'Literal').filter(x => x._meta?.clangSizeOfPack === 'X')
      assert.deepStrictEqual(size.map(x => x.value), [length])
    }
  })

  it('preserves symbolic pack sizes and reads exact zero and nonzero sizes from Clang specializations', () => {
    const ast = dumpCpp('pack-sizes', `template<class... T> unsigned count(T... values) {
      return sizeof...(T) + sizeof...(values);
    }
    template unsigned count<>();
    template unsigned count<char,long>(char,long);
    template<class... T> int match(unsigned long n){switch(n){case sizeof...(T):return 1;}return 0;}
    template int match<int>(unsigned long);
    template<class... Outer> int nested(Outer... args){return [](auto... args){return sizeof...(args);}(42);}
    template int nested<char,long>(char,long);`)
    const functions = walk(ast, 'FunctionDefinition')
    const counts = functions.filter(n => n.id?.name === 'count')
    assert.strictEqual(counts.length, 3)
    const sum = walk(counts[0], 'BinaryExpression')[0]
    assert.deepStrictEqual([sum.left, sum.right].map(n => [n.callee.name, n.arguments[0].name]), [['sizeof...','T'], ['sizeof...','values']])
    for (const [i, expected] of [[1,0], [2,2]]) {
      const addition = walk(counts[i], 'BinaryExpression')[0]
      const sizes = [addition.left, addition.right]
      assert.deepStrictEqual(sizes.map(n => [n._meta.clangSizeOfPack, n.value]), [['T',expected], ['values',expected]])
    }
    assert.ok(walk(ast, 'Literal').some(n => n._meta.clang?.kind === 'ConstantExpr' && n._meta.clangSizeOfPack === 'T' && n.value === 1))
    const lambdas = functions.filter(n => n._meta.cppLambda)
    assert.ok(lambdas.length && lambdas.every(fn => walk(fn, 'CallExpression').some(call =>
      call.callee.name === 'sizeof...' && call.arguments[0].name === 'args')))
    assert.strictEqual(ast._meta.clangBackend.unsupported.SizeOfPackExpr, undefined)
  })

  it('emits the allocator for no-argument C++11 construction and preserves uncertain argument ordering', () => {
    const ast = dumpCpp('old-new', `int arg();
      struct A { A() noexcept {} }; struct B { B(int x=arg()); };
      A* simple(){return new A;} B* defaults(){return new B;} B* effect(){return new B(arg());}`, 'c++11')
    const funcs = walk(ast, 'FunctionDefinition')
    const fn = (name: string) => funcs.find(n => n.id?.name === name)
    const allocation = walk(fn('simple'), 'Sequence').find(n => n._meta.clangAllocation)
    assert.strictEqual(allocation._meta.clangAllocation.lowering, 'resolved_constructor')
    assert.deepStrictEqual(walk(allocation, 'CallExpression').map(n => n.callee.name), ['operator new', 'sizeof'])
    assert.ok(walk(allocation, 'NewExpression')[0]._meta.clangConstructorSymbol)
    for (const name of ['defaults','effect']) {
      assert.strictEqual(walk(fn(name), 'Sequence').filter(n => n._meta.clangAllocation).length, 0)
      assert.strictEqual(walk(fn(name), 'CallExpression').filter(n => n.callee.name === 'arg').length, 1)
    }
    assert.strictEqual(ast._meta.clangBackend.unsupported.cpp_allocation_semantics, 2)
  })

  it('models allocation and scalar field writes when a constructor body proves cleanup is unreachable', () => {
    const ast = dumpCpp('scalar-ctor', `int read();
      struct Pair { int n; int* p; Pair(int v, int* q):n(v),p(q){} };
      struct Calls { int n; Calls():n(read()){} };
      struct Base { Base(); }; struct Derived:Base { Derived(){} };
      struct Member { Member(); }; struct HasMember { Member m; HasMember(){} };
      Pair* ok(int v,int* p){return new Pair(v,p);}
      Pair* argument(int* p){return new Pair(read(),p);}
      Calls* calls(){return new Calls;} Derived* base(){return new Derived;} HasMember* member(){return new HasMember;}`)
    const functions = walk(ast, 'FunctionDefinition')
    const allocation = (name: string) => walk(functions.find(n => n.id?.name === name), 'Sequence').find(n => n._meta.clangAllocation)
    assert.strictEqual(allocation('ok')._meta.clangAllocation.lowering, 'resolved_constructor')
    const init = walk(allocation('ok'), 'NewExpression')[0]
    const ctor = functions.find(n => n._meta.clang?.mangledName === init._meta.clangConstructorSymbol)
    assert.deepStrictEqual(walk(ctor, 'AssignmentExpression').map(n => [n.left.property.name,n.right.name]), [['n','v'], ['p','q']])
    for (const name of ['argument','calls','base','member']) assert.strictEqual(allocation(name)._meta.clangAllocation.lowering, 'normal_path')
    assert.strictEqual(walk(allocation('argument'), 'CallExpression').filter(n => n.callee.name === 'read').length, 1)
    assert.strictEqual(ast._meta.clangBackend.unsupported.cpp_allocation_semantics, 4)
  })

  it('retains dependent operator assignment operands and their side effects', () => {
    const source = path.join(directory, 'dependent-assignment.cpp')
    fs.writeFileSync(source, `struct Number {}; Number operator*(Number, Number); int input();
      template<class It> void write(It it){*it++=input();}
      void concrete(int* it){*it++=input();}`)
    const database = source + '.compile.json', report = source + '.json'
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang++', '-std=c++17', '-c', source] }]))
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'cpp', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    const assignments = walk(ast, 'AssignmentExpression')
    assert.strictEqual(assignments.length, 2)
    const dependent = assignments.find(node => node._meta.clangDependentAssignment)
    assert.ok(dependent)
    assert.strictEqual(dependent.left.type, 'CallExpression')
    assert.strictEqual(dependent.right.callee.name, 'input')
    assert.strictEqual(walk(dependent.left, 'UnaryExpression').filter(node => node.operator === '++').length, 1)
    assert.strictEqual(ast._meta.clangBackend.unsupported.dependent_assignment_target, 1)
    assert.ok(!ast._meta.clangBackend.unsupported.BinaryOperator)
    assert.strictEqual(ast._meta.clangBackend.status, 'partial')
  })

  it('keeps explicit call and subscript operator names in dependent stores without inventing a binding', () => {
    const ast = dumpCpp('dependent-named-operator', `template<class T> struct Table {
      T& operator()(int i, int j); const T& operator()(int i, int j) const;
      T& operator[](int i); const T& operator[](int i) const;
      void put(int x, int y, T value) { operator ()(x, y) = value; operator [] (x) = value; }
    };`)
    const calls = walk(ast, 'CallExpression')
    assert.deepStrictEqual(calls.map(c => c.callee.property.name), ['operator()', 'operator[]'])
    assert.deepStrictEqual(calls.map(c => c.arguments.map((a: any) => a.name)), [['x', 'y'], ['x']])
    assert.ok(calls.every(c => c.callee._meta.clangDependent && !c.callee.property._meta.clangDeclarationId))
    assert.strictEqual(ast._meta.clangBackend.unsupported.dependent_assignment_target, 2)
  })

  it('keeps dependent template arguments separate from the member and namespace being looked up', () => {
    const source = path.join(directory, 'dependent-names.cpp')
    fs.writeFileSync(source, `namespace detail {struct Arg{};}
      template<class A,class T> void visit(T); template<class T> int f(T* obj) {
        visit<detail::Arg>(*obj); obj->template row<detail::Arg>(1); return T::template count<detail::Arg>;
      }`)
    const database = source + '.compile.json', report = source + '.json'
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang++', '-std=c++17', '-c', source] }]))
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'cpp', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    const ids = walk(ast, 'Identifier').filter(n => n._meta.clangLookup)
    const count = ids.find(n => n.name === 'count'), visit = ids.find(n => n.name === 'visit')
    assert.strictEqual(count._meta.qualifier, 'T')
    assert.strictEqual(visit._meta.qualifier, undefined)
    assert.strictEqual(visit._meta.clangLookup.usesADL, true)
    assert.strictEqual(count._meta.clangLookup.argumentsText, '<detail::Arg>')
    const member = walk(ast, 'MemberAccess').find(n => n.property.name === 'row')
    assert.strictEqual(member._meta.pointer, true)
    assert.strictEqual(member._meta.clangLookup.argumentsText, '<detail::Arg>')
    assert.strictEqual(ast._meta.clangBackend.unsupported.dependent_name_resolution, 2)
    assert.strictEqual(ast._meta.clangBackend.unsupported.dependent_member_resolution, 1)
  })

  it('keeps fold seeds, patterns and associativity apart from concrete pack evaluations', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    const tree = dumpCpp('folds', `
      int item(int); int seed();
      template<class... T> int left(T... a) { return (seed() - ... - item(a)); }
      template<class... T> int right(T... a) { return (item(a) - ... - seed()); }
      template<class... T> bool both(T... a) { return (... && item(a)); }
      template<class... T> void for_each(T... a) { (item(a), ...); }
      int use() { for_each(); for_each(1,2); return left(1,2) + right(1,2) + both(); }
    `, 'c++17', [], true)
    const definitions = walk(tree, 'FunctionDefinition')
    const patterns = walk(tree, 'TupleExpression').filter(e => e._meta?.clangFoldExpression)
    assert.strictEqual(patterns.length, 4)
    for (const [name, operator, direction, count, index] of [
      ['left', '-', 'left', 2, 1], ['right', '-', 'right', 2, 0],
      ['both', '&&', 'left', 1, 0], ['for_each', ',', 'right', 1, 0],
    ] as const) {
      const bodies = definitions.filter(f => f.id?.name === name)
      const pattern = bodies.flatMap(f => walk(f, 'TupleExpression')).find(e => e._meta?.clangFoldExpression)
      assert.ok(pattern, name)
      assert.deepStrictEqual(pattern._meta.clangFoldExpression, { operator, direction, patternIndex: index, instantiated: false })
      assert.strictEqual(pattern.elements.length, count)
      const spread = pattern.elements[index]
      assert.strictEqual(spread.type, 'SpreadElement')
      assert.strictEqual(spread.argument.callee.name, 'item')
      if (count === 2) assert.strictEqual(pattern.elements[1 - index].callee.name, 'seed')
      const concrete = bodies.filter(f => f._meta?.clang?.mangledName)
      const calls = concrete.map(f => walk(f.body, 'CallExpression').filter(c => c.callee.name === 'item').length)
      assert.deepStrictEqual(calls.sort(), name === 'for_each' ? [0, 2] : name === 'both' ? [0] : [2])
    }
    assert.strictEqual(tree._meta.clangBackend.unsupported.CXXFoldExpr, 4)
  })

  it('preserves calls inside dependent pack expansion patterns without claiming complete semantics', () => {
    const source = path.join(directory, 'pack-pattern.cpp')
    fs.writeFileSync(source, `int transform(int); template<class... T> int sink(T...);
      template<class... T> int apply(T... values){return sink(transform(values)...);}`)
    const database = source + '.compile.json', report = source + '.json'
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang++', '-std=c++17', '-c', source] }]))
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'cpp', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    const packs = walk(ast, 'SpreadElement')
    assert.strictEqual(packs.length, 1)
    assert.strictEqual(packs[0].argument.type, 'CallExpression')
    assert.strictEqual(packs[0].argument.callee.name, 'transform')
    assert.strictEqual(packs[0]._meta.clangPackExpansion.instantiated, false)
    assert.strictEqual(ast._meta.clangBackend.unsupported.PackExpansionExpr, 1)
    assert.strictEqual(ast._meta.clangBackend.status, 'partial')
  })

  it('preserves C functions, macro calls and original source lines', () => {
    const ast = asts.get('c')
    assert.strictEqual(ast.language, 'c')
    assert.deepStrictEqual(walk(ast, 'FunctionDefinition').map(fn => fn.id.name), ['target', 'through_macro', 'through_pointer', 'flow', 'read_enum', 'read_switch', 'generic_selected'])
    const macro = walk(ast, 'FunctionDefinition').find(fn => fn.id.name === 'through_macro')
    const call = walk(macro, 'CallExpression')[0]
    assert.strictEqual(call.callee.name, 'target')
    assert.strictEqual(call._meta.originalLocation.start.line, 3)
    assert.strictEqual(call._meta.originalColumnKnown, false)
    assert.deepStrictEqual(ast._meta.parseErrors, [])
  })

  it('retains loop control, compound assignments and function pointer types', () => {
    const ast = asts.get('c')
    assert.strictEqual(walk(ast, 'ForStatement').length, 1)
    assert.strictEqual(walk(ast, 'WhileStatement').length, 2)
    assert.strictEqual(walk(ast, 'WhileStatement').filter(loop => loop.isPostTest).length, 1)
    assert.ok(walk(ast, 'AssignmentExpression').some(node => node.operator === '+='))
    const callback = walk(ast, 'FunctionDefinition').find(fn => fn.id.name === 'through_pointer')
    assert.strictEqual(callback.parameters[0].varType.type, 'PointerType')
    assert.strictEqual(callback.parameters[0].varType.element.type, 'FuncType')
  })

  it('preserves generic and instantiated template classes and their methods', () => {
    const classes = walk(asts.get('cpp'), 'ClassDefinition')
    assert.deepStrictEqual(classes.map(node => node.id.name), ['Box', 'Box<int>', 'Initialized'])
    assert.strictEqual(walk(classes[0], 'FunctionDefinition')[0]._meta.qualifiedName, 'Box::get')
    assert.strictEqual(walk(classes[1], 'FunctionDefinition')[0]._meta.qualifiedName, 'Box<int>::get')
  })

  it('preserves a captureless lambda body and its invocation through the closure variable', () => {
    const ast = asts.get('cpp')
    const [lambda] = walk(ast, 'FunctionDefinition').filter(fn => fn._meta.cppLambda)
    assert.strictEqual(lambda.parameters[0].id.name, 'offset')
    assert.strictEqual(walk(lambda, 'CallExpression')[0].callee.name, 'target')
    assert.ok(walk(ast, 'CallExpression').some(call => call.callee.name === 'lambda'))
    assert.strictEqual(ast._meta.clangBackend.status, 'converted')
  })

  it('preserves bitfield widths, designated initializer positions and enum values', () => {
    const ast = asts.get('c')
    const record = walk(ast, 'ClassDefinition').find(node => node.id.name === 'S')
    assert.strictEqual(record.body[0]._meta.bitfield.unnamed, true)
    assert.strictEqual(record.body[1].init, null)
    assert.strictEqual(record.body[1]._meta.bitfield.width.value, 2)
    assert.strictEqual(record.body[1]._meta.bitfield.width._meta.originalLocation.start.line, 13)
    assert.strictEqual(record.body[1]._meta.bitfield.width._meta.originalColumnKnown, false)
    const values = walk(ast, 'VariableDeclaration')
    assert.deepStrictEqual(values.find(node => node.id.name === 'record').init.properties.map((property: any) => [property.key.name, property.value.value]), [['value', 1], ['tail', 8]])
    assert.deepStrictEqual(values.find(node => node.id.name === 'array').init.properties.map((property: any) => property.value.value), [0, 0, 7, 0, 9])
    assert.strictEqual(walk(walk(ast, 'FunctionDefinition').find(fn => fn.id.name === 'read_enum'), 'ReturnStatement')[0].argument.value, 6)
    assert.strictEqual(walk(ast, 'SwitchStatement')[0].cases.length, 3)
  })

  it('binds constexpr variable template reads to the selected specialization without changing addresses', () => {
    const ast = dumpCpp('variable-templates', `#include <type_traits>
      template<class T> inline constexpr bool enabled=std::is_integral<T>::value;
      template<> inline constexpr bool enabled<float> = true;
      template<class T> inline constexpr bool enabled<T*> = false;
      template<class T> inline constexpr unsigned code=3;
      template<class T> inline constexpr unsigned width=sizeof(T);
      int read(){return enabled<int>+enabled<double>+enabled<float>+enabled<int*>+code<int>;}
      const bool *address(){return &enabled<int>;} unsigned width_three(){return width<char[3]>;}`)
    const fn = (name: string) => walk(ast,'FunctionDefinition').find(n => n.id?.name === name)
    const reads = walk(fn('read'),'Literal').filter(n => n._meta?.clangVariableTemplateRead)
      .sort((a,b) => a.loc.start.column - b.loc.start.column)
    assert.deepStrictEqual(reads.map(n => n.value), [true,false,true,false,3])
    const declarations = walk(ast,'VariableDeclaration').filter(n => n._meta?.clangVariableTemplate)
    const names = declarations.map(n => n.id.name)
    assert.strictEqual(new Set(names).size,6)
    assert.strictEqual(names.length,6)
    for (const r of reads) assert.ok(declarations.some(d => d.id.name === r._meta.clangVariableTemplateRead && d.init.value === r.value))
    assert.strictEqual(walk(fn('address'),'ReferenceExpression')[0].argument.name,reads[0]._meta.clangVariableTemplateRead)
    assert.strictEqual(walk(fn('width_three'),'Literal')[0].value,3)
    assert.strictEqual(ast._meta.clangBackend.unsupported.variable_template_constant_value,undefined)
  })

  it('uses compiler boolean predicates for resolved types and preserves dependent predicates', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    const ast = dumpCpp('compiler-type-traits', `
      struct A { int n; }; struct B: A {};
      static_assert(__is_base_of(A, B) && !__is_base_of(B, A));
      static_assert(!__is_assignable(const int&, int));
      bool forwards() { return __is_base_of(A, B); }
      bool backwards() { return __is_base_of(B, A); }
      bool writable() { return __is_assignable(const int&, int); }
      template<class T> bool predicate() { return __is_pointer(T); }
      bool both() { return predicate<A*>() || predicate<int>(); }
    `, 'c++17', [], true)
    const definitions = walk(ast, 'FunctionDefinition')
    for (const [name, value] of [['forwards', true], ['backwards', false], ['writable', false]]) {
      const fn = definitions.find(f => f.id?.name === name)
      const [ret] = walk(fn, 'ReturnStatement')
      assert.strictEqual(ret.argument.type, 'Literal')
      assert.strictEqual(ret.argument.value, value)
    }
    const calls = definitions.filter(f => f.id?.name === 'predicate').map(f => walk(f, 'ReturnStatement')[0].argument)
    assert.deepStrictEqual(calls.filter(n => n.type === 'Literal').map(n => n.value).sort(), [false, true])
    assert.strictEqual(calls.filter(n => n.type === 'Noop').length, 1)
    assert.strictEqual(ast._meta.clangBackend.unsupported.TypeTraitExpr, 1)
  })

  it('recovers concrete type predicates behind standard variable templates', () => {
    fs.writeFileSync(path.join(directory, 'deep-alias.h'), `#pragma GCC system_header
      namespace types { using A=int; using B=A; using C=B; using D=C; using E=D;
        inline constexpr bool match=__is_same(E,int); }`)
    const ast = dumpCpp('constant-traits', `#include <type_traits>
      #include "deep-alias.h"
      using Word = unsigned;
      struct Tag {}; enum class Flag { Set };
      template<class T> constexpr bool accepts = std::is_same_v<T, Word> || std::is_enum_v<T>;
      template<class T> constexpr bool numeric = std::is_arithmetic_v<T>;
      template<class T> constexpr bool from_alias = types::match;
      template<class T> constexpr bool large = sizeof(T) > 1;
      int check(){return accepts<unsigned>+accepts<const unsigned>+accepts<Tag>+accepts<Flag>+numeric<int>+numeric<Tag>+from_alias<void>;}
      bool sized(){return large<char[2]>;}
      bool direct(){return __is_same(const Word, unsigned);}
      template<class T> bool later(){return __is_enum(T);}`)
    const fn = (name: string) => walk(ast, 'FunctionDefinition').find(n => n.id?.name === name)
    const values = walk(fn('check'), 'Literal').filter(n => n._meta?.clangVariableTemplateRead)
      .sort((a, b) => a.loc.start.column - b.loc.start.column)
    assert.deepStrictEqual(values.map(n => n.value), [true, false, false, true, true, false, true])
    assert.strictEqual(walk(fn('direct'), 'Literal')[0]?.value, false)
    assert.strictEqual(walk(fn('sized'), 'Literal')[0].value, true)
    assert.strictEqual(ast._meta.clangBackend.unsupported.variable_template_constant_value, undefined)
    assert.ok(ast._meta.clangBackend.unsupported.TypeTraitExpr > 0)
  })

  it('reads compiler-instantiated constant method returns without guessing from a method name', () => {
    const ast = dumpCpp('constant-methods', `#include <array>
      template<class T> constexpr std::array<int, sizeof(T)> items{};
      template<class T> constexpr auto length = items<T>.size();
      struct Other { constexpr unsigned size() const { return 71u; } };
      struct Field { unsigned n; constexpr unsigned size() const { return n; } };
      struct Steps { constexpr unsigned size() const { unsigned x=3; return 71u; } };
      struct Base { virtual constexpr unsigned size() const { return 71u; } };
      struct Derived: Base { constexpr unsigned size() const override { return 88u; } };
      constexpr Derived derived{}; constexpr const Base& base=derived;
      template<class T> constexpr auto other = Other{}.size();
      template<class T> constexpr auto field = Field{5}.size();
      template<class T> constexpr auto steps = Steps{}.size();
      template<class T> constexpr auto dynamic = base.size();
      unsigned read(){return length<char> + length<char[4]> + other<int>;}
      unsigned resolved(){return field<int> + steps<int> + dynamic<int>;}`, 'c++20')
    const fn = (name: string) => walk(ast, 'FunctionDefinition').find(n => n.id?.name === name)
    const values = walk(fn('read'), 'Literal').filter(n => n._meta?.clangVariableTemplateRead)
      .sort((a, b) => a.loc.start.column - b.loc.start.column)
    assert.deepStrictEqual(values.map(n => n.value), [1, 4, 71])
    assert.deepStrictEqual(walk(fn('resolved'), 'Literal').sort((a,b) => a.loc.start.column-b.loc.start.column).map(n => n.value), [5, 71, 88])
    assert.strictEqual(ast._meta.clangBackend.unsupported.variable_template_constant_value, undefined)
  })

  it('reads the scalar returned by the exact constexpr conversion operator', () => {
    const ast = dumpCpp('constant-conversions', `#include <type_traits>
      template<class T> struct Flag: std::is_integral<T> {};
      struct Custom {
        static constexpr int token=17;
        constexpr operator int() const {return token;}
        constexpr operator bool() const {return false;}
      };
      struct Field { bool value; constexpr operator bool() const { return value; } };
      template<class T> constexpr bool accepted=Flag<T>{};
      template<class T> constexpr int number=Custom{};
      template<class T> constexpr bool choice=Custom{};
      template<class T> constexpr bool dependent=Field{true};
      int read(){return accepted<int> + accepted<float> + number<int> + choice<int>;}
      bool from_field(){return dependent<int>;}`)
    const fn = (name: string) => walk(ast, 'FunctionDefinition').find(n => n.id?.name === name)
    const values = walk(fn('read'), 'Literal').filter(n => n._meta?.clangVariableTemplateRead)
      .sort((a, b) => a.loc.start.column - b.loc.start.column)
    assert.deepStrictEqual(values.map(n => n.value), [true, false, 17, false])
    assert.strictEqual(walk(fn('from_field'), 'Literal')[0].value, true)
    assert.strictEqual(ast._meta.clangBackend.unsupported.variable_template_constant_value, undefined)
  })

  it('retains unresolved reads when auxiliary code generation would write a coverage file', () => {
    const ast = dumpCpp('coverage-constant', `template<class T> constexpr bool enabled=sizeof(T)>1;
      bool check(){return enabled<char[2]>;}`, 'c++17', ['-coverage'])
    const check = walk(ast, 'FunctionDefinition').find(n => n.id?.name === 'check')
    assert.strictEqual(walk(check, 'ReturnStatement')[0].argument.type, 'Identifier')
    assert.strictEqual(ast._meta.clangBackend.unsupported.variable_template_constant_value, 1)
    assert.ok(!fs.readdirSync(directory).some(file => file.endsWith('.gcno')))
  })

  it('keeps exact integral values, per-specialization identity, and unresolved wide values', () => {
    const ast = dumpCpp('evaluated-constants', `template<class T> constexpr int offset(){
        int x=sizeof(T); for(int i=0;i<2;++i) x+=i; return -x;
      }
      template<class T> constexpr int key=offset<T>();
      template<class T> constexpr unsigned char high=static_cast<unsigned char>(offset<T>());
      template<class T> constexpr unsigned long long wide=~0ULL - sizeof(T);
      template<class T> constexpr bool selected=offset<T>() < -2;
      int first(){struct Local{char a;}; return key<Local>;}
      int second(){struct Local{char a[3];}; return key<Local>;}
      int run(){if(selected<char[3]>) return high<char>; return 0;}
      auto address(){return &key<char>;}
      auto unrepresentable(){return wide<char>;}`)
    const fn = (name: string) => walk(ast, 'FunctionDefinition').find(n => n.id?.name === name)
    const reads = (name: string) => walk(fn(name), 'Literal').filter(n => n._meta?.clangVariableTemplateRead)
    assert.deepStrictEqual(reads('first').map(n => n.value), [-2])
    assert.deepStrictEqual(reads('second').map(n => n.value), [-4])
    assert.notStrictEqual(reads('first')[0]._meta.clangVariableTemplateRead, reads('second')[0]._meta.clangVariableTemplateRead)
    assert.strictEqual(walk(fn('run'), 'IfStatement')[0].test.value, true)
    assert.strictEqual(reads('run').find(n => n.value === 254)?.value, 254)
    assert.ok(walk(fn('address'), 'ReferenceExpression')[0].argument.name.includes('variable.template'))
    assert.deepStrictEqual(reads('unrepresentable'), [])
    assert.strictEqual(ast._meta.clangBackend.unsupported.variable_template_constant_value, 1)
  })

  it('copies simple structured bindings and projects lvalue bindings onto the original fields', () => {
    const ast = dumpCpp('projection', `
      struct Coordinates { int x,y; };
      int copy(int n) {
        Coordinates point{n,1};
        auto [a,b] = point;
        a = 2;
        return point.x + b;
      }
      int alias(int n) {
        Coordinates point{n,1};
        auto &[a,b] = point;
        b = a;
        return point.y;
      }`)
    const owners = walk(ast, 'VariableDeclaration').filter(d => d._meta.clangStructuredBinding)
    assert.deepStrictEqual(owners.map(d => d._meta.clangBindingMode), ['copy', 'alias'])
    assert.strictEqual(owners[0].init.type, 'ObjectExpression')
    assert.deepStrictEqual(walk(owners[0].init, 'MemberAccess').map(n => n.property.name), ['x','y'])
    const [copy, alias] = walk(ast, 'AssignmentExpression')
    assert.strictEqual(copy.left.name, 'a')
    assert.strictEqual(alias.left.object.name, 'point')
    assert.strictEqual(alias.left.property.name, 'y')
    assert.strictEqual(alias.right.property.name, 'x')
    assert.strictEqual(ast._meta.clangBackend.unsupported.structured_binding_reference_semantics, undefined)
  })

  it('retains uncertain structured bindings when owner lookup or copy construction is not trivial', () => {
    const ast = dumpCpp('projection-gap', `
      struct Item { int x; };
      struct Custom { int x; Custom(const Custom &other) : x(other.x+1) {} };
      int read(Custom &item) { auto [n] = item; return n; }
      int use() { Item a{1}; auto &[x] = a; {Item a{2}; x = 3;} return a.x; }`)
    assert.strictEqual(ast._meta.clangBackend.unsupported.structured_binding_reference_semantics, 2)
  })

  it('retains structured binding producers, selected getters and the body of a dependent range', () => {
    const ast = dumpCpp('structured-bindings', `#include <utility>
      struct Entry {long a,b;}; long source(); long consume(long);
      std::pair<long,long> make_pair();
      long local(){const auto [left,right]=Entry{source(),4}; return consume(right);}
      long tuple(){const auto [x,y]=make_pair(); return consume(x+y);}
      template<class R> void each(R& r){for (const auto& [key,value]:r) consume(value);}
      void concrete(Entry (&rows)[2]){ for (const auto& [key,value]: rows) consume(value); }
      struct It {Entry& operator*(); It& operator++(); bool operator!=(const It&) const;};
      struct Range {It begin(); It end();};
      void iter(Range& r){for (auto init=source(); const auto& [a,b]:r) consume(b);}`, 'c++20')
    const fn = (name: string) => walk(ast,'FunctionDefinition').find(n => n.id?.name === name)
    const decls = (name: string) => walk(fn(name),'VariableDeclaration')
    const local = decls('local'), owner = local.find(n => n._meta.clangStructuredBinding)
    assert.ok(owner)
    assert.deepStrictEqual(['left','right'].map(name => {
      const projection = local.find(n => n.id.name === name).init
      assert.strictEqual(projection.object.name, owner.id.name)
      return projection.property.name
    }), ['a','b'])
    assert.strictEqual(walk(fn('local'),'CallExpression').filter(n => n.callee.name === 'source').length,1)
    const tuple = decls('tuple'), pair = tuple.find(n => n._meta.clangStructuredBinding)
    assert.strictEqual(walk(fn('tuple'),'CallExpression').filter(n => n.callee.name === 'make_pair').length,1)
    const getters = ['x','y'].map(name => tuple.find(n => n.id.name === name).init)
    assert.ok(getters.every(n => n.callee.name === 'get' && n.arguments[0].name === pair.id.name))
    assert.notStrictEqual(getters[0].callee._meta.clangDeclarationId,getters[1].callee._meta.clangDeclarationId)
    for (const name of ['each','concrete']) {
      assert.ok(decls(name).some(n => n.id.name === 'value'))
      assert.strictEqual(walk(fn(name),'CallExpression').filter(n => n.callee.name === 'consume').length,1)
    }
    const protocol = walk(fn('iter'),'CallExpression').map(n => n.callee.name || n.callee.property?.name)
    for (const name of ['source','begin','end','operator!=','operator++','operator*','consume'])
      assert.strictEqual(protocol.filter(x => x === name).length, 1, name)
    assert.ok(ast._meta.clangBackend.unsupported.structured_binding_reference_semantics)
    assert.ok(ast._meta.clangBackend.unsupported.structured_binding_pattern)
  })

  it('binds array range references to the current element and keeps by-value iterations independent', () => {
    const ast = dumpCpp('array-range-references', `
      int paint() {
        int cells[4] = {1,2,3,4};
        for (auto &cell : cells) { cell = cell + 1; }
        for (auto cell : cells) { cell = 0; }
        return cells[2];
      }`)
    const [byReference] = walk(ast, 'ForStatement')
    const [byValue] = walk(ast, 'RangeStatement')
    assert.strictEqual(byReference.init.id._meta.clangSynthetic, true)
    assert.strictEqual(byReference.init.init.value, 0)
    assert.strictEqual(byReference.test.right.value, 4)
    assert.strictEqual(byReference.update.operator, '++')
    const [binding, originalBody] = byReference.body.body
    assert.strictEqual(binding.init.object.name, 'cells')
    const elements = walk(originalBody, 'MemberAccess')
    assert.strictEqual(elements.length, 2)
    for (const access of elements) {
      assert.strictEqual(access.object.name, 'cells')
      assert.strictEqual(access.computed, true)
      assert.strictEqual(access.property.name, byReference.init.id.name)
      assert.strictEqual(access._meta.clangBindingId, binding.id._meta.clangDeclarationId)
    }
    assert.strictEqual(byValue.key, null)
    assert.strictEqual(walk(byValue.body, 'AssignmentExpression')[0].left.name, 'cell')
  })

  it('stores the referent of a scalar reference field and reads or writes through that location', () => {
    const ast = dumpCpp('reference-fields', `
      struct Pair { int &ref; int value; };
      struct Copy { int ref; };
      int test() {
        int n = 3;
        Pair p{n, 7};
        Copy c{n};
        p.ref = p.value;
        c.ref = n;
        return p.ref;
      }`)
    const [binding] = walk(ast, 'ReferenceExpression')
    const [write, plain] = walk(ast, 'AssignmentExpression')
    assert.strictEqual(binding.argument.name, 'n')
    assert.ok(binding._meta.clangReferenceField)
    assert.strictEqual(write.left.type, 'DereferenceExpression')
    assert.strictEqual(write.left._meta.clangReferenceField, binding._meta.clangReferenceField)
    assert.strictEqual(write.left.argument.property.name, 'ref')
    assert.strictEqual(write.right.type, 'MemberAccess')
    assert.strictEqual(plain.left.type, 'MemberAccess')
    assert.strictEqual(walk(ast, 'ReturnStatement')[0].argument._meta.clangReferenceField, binding._meta.clangReferenceField)
  })

  it('runs automatic object cleanup after initialization in reverse order, excluding static and elided objects', () => {
    const ast = dumpCpp('automatic-destruction', `
      struct Guard { int &n; ~Guard() noexcept { ++n; } };
      Guard make(int &n) { Guard result{n}; return result; }
      int test(int &n) {
        static Guard persistent{n};
        thread_local Guard threaded{n};
        Guard first{n}, second{n};
        return n;
      }
      void nested(int &n) { { Guard local{n}; } ++n; }`)
    const fn = (name: string) => walk(ast, 'FunctionDefinition').find(f => f.id.name === name)
    const cleanups = walk(ast, 'CallExpression').filter(call => call._meta.clangAutomaticDestructor)
    assert.deepStrictEqual(cleanups.map(c => c.callee.object.name).sort(), ['first', 'local', 'second'])
    const outer = fn('test').body.body.at(-1)
    const inner = outer.body.body.at(-1)
    assert.strictEqual(outer.type, 'TryStatement')
    assert.strictEqual(inner.type, 'TryStatement')
    assert.strictEqual(outer.finalizer.expression.callee.object.name, 'first')
    assert.strictEqual(inner.finalizer.expression.callee.object.name, 'second')
    assert.strictEqual(inner.body.body[0].type, 'ReturnStatement')
    const destructor = fn('~Guard')._meta.clang.mangledName
    for (const call of cleanups) {
      assert.strictEqual(call.callee._meta.clangDestructorSymbol, destructor)
      assert.strictEqual(call.callee.object._meta.clangDeclarationId, call._meta.clangAutomaticDestructor)
    }
  })

  it('schedules cleanup for const pointers and known enum fields without guessing opaque layouts', () => {
    const code = `
      enum class Mode { Run };
      struct Counter { int *const p; const Mode m; ~Counter() { ++*p; } };
      struct Nested { Counter item; ~Nested() { } };
      void run(int* p) { Counter a{p,Mode::Run}; Nested b{{p,Mode::Run}}; }`
    for (const mode of ['auto', 'off'] as const) {
      const tree = dumpLanguage('enum-cleanup-' + mode, code, 'cpp', 'c++17', [], true, mode)
      const body = walk(tree, 'FunctionDefinition').find(f => f.id?.name === 'run').body
      const cleanup = walk(body, 'CallExpression').filter(call => call._meta.clangAutomaticDestructor)
      assert.deepStrictEqual(cleanup.map(c => c.callee.object.name), ['a'])
      assert.strictEqual(cleanup[0].callee._meta.clangDestructorOwner, 'Counter')
    }
  })

  it('distinguishes a hidden exception copy input from ordinary initializers and catch references', () => {
    const tree = dumpCpp('catch-copy', `
      struct Copy {
        int payload;
        Copy(int n): payload(n) {}
        Copy(const Copy& other): payload(other.payload + 1) {}
      };
      int run(int n) {
        Copy object(n), another(object);
        try { throw object; } catch (Copy e) { return e.payload; }
      }
      void unnamed() { try {} catch (Copy) {} }
      void by_ref() { try {} catch (const Copy& ref) {} }
      void scalar() { try {} catch (int i) {} }
      void other() { try {} catch (...) {} }`)
    const clauses = walk(tree, 'CatchClause')
    const params = clauses.flatMap(c => c.parameter)
    assert.strictEqual(clauses.length, 5)
    assert.strictEqual(params.length, 4)
    assert.strictEqual(clauses.filter(c => c._meta.cppCatchAll).length, 1)
    const marked = params.filter(p => p._meta.clangCatchCopy)
    assert.strictEqual(marked.length, 2)
    assert.strictEqual(walk(tree,'Identifier').filter(n => n._meta?.clangExceptionObject).length, 2)
    for (const param of marked) {
      assert.ok(param._meta.isCatchParam)
      assert.strictEqual(param._meta.clangCatchCopy.constructorType, 'void (const Copy &)')
      assert.strictEqual(param.init.type, 'NewExpression')
      assert.strictEqual(param.init.arguments.length, 1)
      const input = param.init.arguments[0]
      assert.strictEqual(input.type, 'Identifier')
      assert.ok(input._meta.clangSynthetic && input._meta.clangExceptionObject)
      assert.strictEqual(input._meta.clangExceptionObject.declarationId, param.id._meta.clangDeclarationId)
      assert.strictEqual(input._meta.clang.kind, 'OpaqueValueExpr')
      assert.strictEqual(input._meta.originalLocation.start.line, param.id._meta.originalLocation.start.line)
      assert.strictEqual(input._meta.clangDeclarationId, undefined)
    }
    const copy = walk(tree, 'VariableDeclaration').find(n => n.id.name === 'another')
    assert.strictEqual(copy.init.arguments[0].name, 'object')
    assert.strictEqual(params.find(p => p.id.name === 'ref')._meta.reference, 'lvalue')
    assert.strictEqual(tree._meta.clangBackend.unsupported.OpaqueValueExpr, undefined)
    assert.strictEqual(tree._meta.clangBackend.unsupported.catch_copy_semantics, 2)
  })

  it('retains C++ range and exception control flow', () => {
    const ast = asts.get('cpp')
    const [loop] = walk(ast, 'RangeStatement')
    assert.strictEqual(loop.value.id.name, 'value')
    assert.strictEqual(loop.right.name, 'values')
    assert.strictEqual(walk(loop, 'CallExpression')[0].callee.name, 'target')
    const handlers = walk(ast, 'TryStatement')[0].handlers
    assert.strictEqual(handlers.length, 2)
    assert.strictEqual(handlers[0].parameter[0]._meta.isCatchParam, true)
    assert.deepStrictEqual(handlers[1].parameter, [])
    assert.strictEqual(handlers[1]._meta.cppCatchAll, true)
    assert.strictEqual(walk(ast, 'ThrowStatement').length, 1)
  })

  it('retains generic lambda bodies and records capture and instantiation limits', () => {
    for (const [name, expression, issue] of [
      ['capture', '[&copy=value](int input){ return input + copy; }', 'lambda_capture_semantics'],
      ['generic', '[](auto input){ return input + 1; }', 'generic_lambda_instantiation'],
    ]) {
      const source = path.join(directory, name + '.cpp')
      fs.writeFileSync(source, `int f(int value) { auto lambda = ${expression}; return lambda(value); }`)
      const database = path.join(directory, name + '.compile.json')
      fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang++', '-std=c++17', '-c', source] }]))
      const report = path.join(directory, name + '.uast.json')
      const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
        '--language', 'cpp', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
      assert.strictEqual(child.status, 0, child.stdout + child.stderr)
      const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
      assert.strictEqual(ast._meta.compilerDump.status, 'partial_conversion')
      assert.strictEqual(ast._meta.clangBackend.unsupported[issue], 1)
      assert.strictEqual(walk(ast, 'FunctionDefinition').filter(fn => fn._meta.cppLambda).length, 1)
      assert.ok(walk(ast, 'BinaryExpression').length)
    }
  })

  it('keeps the compiler-selected generic association and constructor field initialization', () => {
    const selected = walk(asts.get('c'), 'FunctionDefinition').find(fn => fn.id.name === 'generic_selected')
    assert.deepStrictEqual(walk(selected, 'CallExpression').map(call => call.callee.name), ['target'])
    const constructor = walk(asts.get('cpp'), 'FunctionDefinition').find(fn => fn.id?.name === 'Initialized' && !fn._meta.clangTemplate)
    const assignment = walk(constructor, 'AssignmentExpression')[0]
    assert.strictEqual(constructor._meta.isConstructor, true)
    const owner = walk(asts.get('cpp'), 'ClassDefinition').find(record => record.id.name === 'Initialized')
    assert.ok(owner.body.includes(constructor))
    const template = owner.body.find((member: any) => member._meta?.clangTemplate)
    assert.strictEqual(template._meta.isConstructor, true)
    assert.strictEqual(template.body.body[0].expression.right.callee.name, 'target')
    const trailing = walk(asts.get('cpp'), 'FunctionDefinition').find(fn => fn.id?.name === 'trailing_return')
    assert.strictEqual(trailing.returnType.id.name, 'int')
    for (const name of ['while_declaration', 'for_declaration']) {
      const fn = walk(asts.get('cpp'), 'FunctionDefinition').find(node => node.id?.name === name)
      assert.strictEqual(walk(fn, 'VariableDeclaration').filter(node => node.id.name === 'value').length, 1)
      assert.deepStrictEqual(walk(fn, 'CallExpression').map(call => call.callee.name), ['condition_input'])
    }
    assert.strictEqual(assignment.left.property.name, 'member')
    assert.strictEqual(assignment.right.callee.name, 'target')
    assert.strictEqual(assignment.right.arguments[0].name, 'value')
  })

  it('locates each constructor field write at its initializer without borrowing an expression ID', () => {
    const source = [
      'struct Sample {',
      '  int first;',
      '  int second = 42;',
      '  Sample(int x) :',
      '    first(x) {}',
      '  Sample(const Sample &s) :',
      '    first(s.second),',
      '    second(s.first) {}',
      '};',
      'int run(int n) { Sample a(n), b(a); return b.first; }',
    ].join('\n')
    for (const mode of ['auto', 'off'] as const) {
      const name = 'constructor-origins-' + mode
      const ast = dumpLanguage(name, source, 'cpp', 'c++17', [], true, mode)
      const writes = walk(ast, 'FunctionDefinition').filter(f => f._meta.isConstructor && f.id.name === 'Sample')
        .flatMap(f => walk(f, 'AssignmentExpression'))
      assert.deepStrictEqual(writes.map(a => [a.left.property.name, a._meta.originalLocation?.start.line]),
        [['first', 5], ['second', 3], ['first', 7], ['second', 8]])
      for (const write of writes) {
        const meta = write._meta
        assert.strictEqual(meta.originalLocation.sourcefile, path.join(directory, name + '.cpp'))
        assert.strictEqual(meta.originalColumnKnown, false)
        assert.strictEqual(meta.clang.kind, 'CXXCtorInitializer')
        assert.ok(!meta.clang.id || meta.clang.id !== write.right._meta.clang.id)
        assert.deepStrictEqual(write.loc.start, write.right.loc.start)
        assert.ok(write.left.property._meta.clangDeclarationId)
      }
    }
  })

  it('preserves evaluated allocation operands while recording lifetime-model gaps', () => {
    const source = path.join(directory, 'allocation.cpp')
    fs.writeFileSync(source, `
      int target(int); struct Owner { Owner(int); };
      Owner *release(Owner *); void f() { Owner *p = new Owner(target(2)); delete release(p); }
      void throws() { throw Owner(target(3)); }
    `)
    const database = path.join(directory, 'allocation.compile.json')
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang++', '-c', source] }]))
    const report = path.join(directory, 'allocation.json')
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'cpp', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    assert.strictEqual(ast._meta.clangBackend.unsupported.cpp_allocation_semantics, 1)
    assert.ok(!ast._meta.clangBackend.unsupported.cpp_delete_semantics)
    const calls = walk(ast, 'CallExpression').map(call => call.callee.name)
    assert.deepStrictEqual(calls.filter(name => name !== 'sizeof'), ['operator new', 'target', 'release', 'operator delete', 'target'])
    const allocation = walk(ast, 'NewExpression')[0]
    assert.strictEqual(allocation.callee.name, 'Owner')
    const prototype = walk(ast, 'Noop').find(n => n._meta?.prototype === 'Owner' && n._meta.clang.type === 'void (int)')
    assert.ok(prototype?._meta.clang.mangledName)
    assert.strictEqual(allocation._meta.clangConstructorSymbol, prototype._meta.clang.mangledName)
    assert.strictEqual(walk(ast, 'ThrowStatement').length, 1)
    assert.strictEqual(walk(walk(ast, 'ThrowStatement')[0], 'CallExpression')[0].callee.name, 'target')
  })

  it('retains guarded and opaque deletes and distinguishes allocation operands', () => {
    const source = path.join(directory, 'delete-and-placement.cpp')
    fs.writeFileSync(source, `
      void *operator new(decltype(sizeof(0)), void*) noexcept;
      int n(); void *address(); struct Leaf { int field; ~Leaf() noexcept {} };
      struct Sealed final {virtual ~Sealed() noexcept {}}; struct Virtual { virtual ~Virtual(); }; struct Custom { static void operator delete(void*); };
      Leaf *next(); void drops(Virtual *v, Custom *c, Leaf *a, int *i, Sealed *sealed) {
        delete next(); delete v; delete c; delete[] a; delete[] i; delete (Leaf*)nullptr; delete sealed;
      }
      void allocate(){new(address()) int(n()); new int[n()]{n()}; new(address()) int; new int;}
    `)
    const database = source + '.compile.json', report = source + '.json'
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang++', '-std=c++17', '-c', source] }]))
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'cpp', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    const guarded = walk(ast, 'Sequence').filter(n => n._meta.clangDelete)
    const opaque = walk(ast, 'UnaryExpression').filter(n => n._meta.clangDelete)
    assert.strictEqual(guarded.length, 4)
    assert.strictEqual(opaque.length, 3)
    assert.strictEqual(ast._meta.clangBackend.unsupported.cpp_delete_semantics, 3)
    assert.ok(opaque.every(n => n.argument && n._meta.clangDelete.lowering === 'opaque'))
    for (const deletion of guarded) {
      const [saved, guard] = deletion.expressions
      assert.strictEqual(saved.type, 'VariableDeclaration')
      assert.strictEqual(guard.test.name, saved.id.name)
      assert.strictEqual(walk(guard.consequent, 'CallExpression').filter(call => call._meta.clangDeallocation).length, 1)
    }
    const destructor = walk(ast, 'FunctionDefinition').find(n => n.id.name === '~Leaf')
    const members = walk(ast, 'MemberAccess').filter(n => n._meta.clangDestructorSymbol)
    assert.strictEqual(members.length, 3)
    assert.strictEqual(members.filter(n => n._meta.clangDestructorSymbol === destructor._meta.clang.mangledName).length, 2)
    const sealed = walk(ast, 'FunctionDefinition').find(n => n.id.name === '~Sealed')
    assert.strictEqual(sealed._meta.clangVirtual.dispatch, 'final')
    assert.ok(members.some(n => n._meta.clangDestructorSymbol === sealed._meta.clang.mangledName))
    assert.strictEqual(walk(ast, 'CallExpression').filter(call => call.callee.name === 'next').length, 1)
    const allocations = walk(ast, 'NewExpression').filter(n => n._meta.clangAllocation)
    assert.deepStrictEqual(allocations.map(n => n._meta.clangAllocation.operandRoles),
      [['placement', 'initializer'], ['bound', 'initializer']])
    assert.deepStrictEqual(allocations[0].arguments.map((arg: any) => arg.callee.name), ['address', 'n'])
    assert.strictEqual(walk(allocations[1], 'CallExpression').filter(call => call.callee.name === 'n').length, 2)
    const lowered = walk(ast, 'CastExpression').filter(n => n._meta.clangAllocation)
    assert.deepStrictEqual(lowered.map(n => n._meta.clangAllocation.lowering), ['placement_address', 'allocator_call'])
    assert.deepStrictEqual(walk(lowered[0], 'CallExpression').map(n => n.callee.name), ['address'])
    assert.deepStrictEqual(walk(lowered[1], 'CallExpression').map(n => n.callee.name), ['operator new', 'sizeof'])
    assert.strictEqual(ast._meta.clangBackend.unsupported.cpp_allocation_semantics, 2)
  })

  it('initializes implicit scalar record storage and retains unsupported object construction', () => {
    const ast = dumpCpp('implicit-object-storage', `
      struct Plain { int value; bool active; int* next; };
      struct Defaults { void* handle = nullptr; int count = 3; };
      int compute();
      struct MayThrow { int count = compute(); };
      struct User { User() { compute(); } };
      Plain* zero() { return new Plain(); }
      Plain* uninitialized() { return new Plain; }
      Defaults* configured() { return new Defaults(); }
      MayThrow* unknown() { return new MayThrow(); }
      User* explicitBody() { return new User(); }
    `)
    const fn = (name: string) => walk(ast, 'FunctionDefinition').find(n => n.id?.name === name)
    for (const key of ['zero', 'configured']) {
      const lowered = walk(fn(key), 'Sequence').find(n => n._meta?.clangAllocation)
      assert.strictEqual(lowered?._meta.clangAllocation.lowering, 'initialized_storage')
      assert.deepStrictEqual(walk(lowered, 'CallExpression').map(n => n.callee.name), ['operator new', 'sizeof'])
      assert.strictEqual(walk(lowered, 'ReferenceExpression').length, 1)
    }
    const properties = (name: string) => walk(fn(name), 'ObjectExpression')[0].properties.map((p: any) =>
      [p.key.name, walk(p.value, 'Literal')[0]?.value])
    assert.deepStrictEqual(properties('zero'), [['value', 0], ['active', false], ['next', null]])
    assert.deepStrictEqual(properties('configured'), [['handle', null], ['count', 3]])
    for (const key of ['uninitialized', 'unknown', 'explicitBody']) {
      assert.strictEqual(walk(fn(key), 'ObjectExpression').length, 0)
    }
    assert.ok(ast._meta.clangBackend.unsupported.cpp_allocation_semantics)
  })

  it('lowers ordinary scalar array allocations with safe byte counts', () => {
    const source = path.join(directory, 'array-allocation.cpp')
    fs.writeFileSync(source, `
      #include <new>
      std::size_t bytes();
      int signedCount();
      unsigned char *raw() { return new unsigned char[bytes()]; }
      int *fixed() { return new int[3]; }
      unsigned char *signedBound() { return new unsigned char[signedCount()]; }
      int *overflowPossible() { return new int[bytes()]; }
      char *initialized() { return new char[3]{}; }
      int *throwingInitializer() { return new int[signedCount()]{signedCount()}; }
    `)
    const database = source + '.compile.json', report = source + '.json'
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang++', '-std=c++17', '-c', source] }]))
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'cpp', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    const lowered = walk(ast, 'CastExpression').filter(n => n._meta.clangAllocation?.array)
    assert.strictEqual(lowered.length, 2)
    assert.ok(lowered.every(n => n._meta.clangAllocation.lowering === 'allocator_call'))
    assert.deepStrictEqual(walk(lowered[0], 'CallExpression').map(n => n.callee.name), ['operator new[]', 'bytes'])
    assert.deepStrictEqual(walk(lowered[1], 'CallExpression').map(n => n.callee.name), ['operator new[]', 'sizeof'])
    assert.strictEqual(walk(lowered[1], 'BinaryExpression')[0].operator, '*')
    const initialized = walk(ast, 'Sequence').find(n => n._meta.clangAllocation?.lowering === 'initialized_storage')
    assert.ok(initialized)
    assert.strictEqual(walk(initialized, 'ObjectExpression')[0].properties.length, 3)
    assert.strictEqual(ast._meta.clangBackend.unsupported.cpp_allocation_semantics, 3)
  })

  it('evaluates noexcept array initializers once per slot after allocation and preserves the selected index', () => {
    const ast = dumpCpp('fixed-array-calls', `
      int first() noexcept;
      int second() noexcept(true);
      char *pointer() noexcept;
      int selected() { return (new int[4]{first(), second(), first()})[1]; }
      char **pair() { return new char*[2]{nullptr, pointer()}; }
    `)
    const returned = (name: string) =>
      walk(walk(ast, 'FunctionDefinition').find(fn => fn.id.name === name), 'ReturnStatement')[0].argument
    const selected = returned('selected')
    assert.strictEqual(selected.type, 'MemberAccess')
    assert.strictEqual(selected.property.value, 1)
    const array = selected.object
    assert.strictEqual(array._meta.clangAllocation.lowering, 'initialized_storage')
    assert.deepStrictEqual(walk(array, 'CallExpression').map(call => call.callee.name),
      ['operator new[]', 'sizeof', 'first', 'second', 'first'])
    const slots = (sequence: any) => sequence.expressions[1].properties.map((p: any) =>
      [p.key.value, p.value.callee?.name ?? p.value.value])
    assert.deepStrictEqual(slots(array), [[0, 'first'], [1, 'second'], [2, 'first'], [3, 0]])
    assert.deepStrictEqual(slots(returned('pair')), [[0, null], [1, 'pointer']])
    assert.strictEqual(ast._meta.clangBackend.unsupported.cpp_allocation_semantics, undefined)
  })

  it('keeps throwing, indirect and dynamic-bound array initializers partial', () => {
    const ast = dumpCpp('partial-array-calls', `
      int safe() noexcept;
      int unknown();
      int withDefault(int x = unknown()) noexcept;
      int *throws() { return new int[2]{safe(), unknown()}; }
      int *argument() { return new int[2]{withDefault()}; }
      int *indirect(int (*fn)() noexcept) { return new int[2]{fn()}; }
      int *dynamic(unsigned n) { return new int[n]{safe()}; }
    `)
    const allocations = walk(ast, 'NewExpression').filter(n => n._meta.clangAllocation?.array)
    assert.strictEqual(allocations.length, 4)
    assert.strictEqual(allocations[0]._meta.clangAllocation.failureCleanup, 'operator delete[]')
    assert.deepStrictEqual(walk(allocations[0], 'CallExpression').map(call => call.callee.name), ['safe', 'unknown'])
    assert.strictEqual(ast._meta.clangBackend.unsupported.cpp_allocation_semantics, 4)
  })

  it('preserves literal and immutable byte array bounds without trusting a shadowed or volatile variable', () => {
    const ast = dumpCpp('immutable-bounds', `
      static const int count = 8192;
      char *a(){ return new char[count]; }
      char *b(int count){ return new char[count]; }
      unsigned char *c(){ return new unsigned char[4096]; }
      char *d(){ const volatile int local=12; return new char[local]; }
      char *e(){ const int local=27; return new char[local]; }
      char *f(){ int local=27; return new char[local]; }
      unsigned char *g(){ const unsigned short n=2; return new unsigned char[n]; }
    `)
    const calls = walk(ast, 'CallExpression').filter(n => n.callee.name === 'operator new[]')
    assert.strictEqual(calls.length, 3)
    assert.deepStrictEqual(calls.map(n => walk(n, 'Identifier').map(v => v.name).filter(s => s === 'count' || s === 'local')),
      [['count'], [], ['local']])
    assert.strictEqual(ast._meta.clangBackend.unsupported.cpp_allocation_semantics, 4)
  })

  it('handles C++11 array bounds that were not converted to size_t by Clang', () => {
    const ast = dumpCpp('original-bounds', `
      static const int length=32768;
      char *a(){return new char[length];}
      unsigned char *b(){return new unsigned char[2048];}
      char *c(int n){return new char[n];}
    `, 'c++11')
    assert.strictEqual(walk(ast, 'CallExpression').filter(n => n.callee.name === 'operator new[]').length, 2)
    assert.strictEqual(ast._meta.clangBackend.unsupported.cpp_allocation_semantics, 1)
  })

  it('uses checked class enum values even when the member precedes their declaration', () => {
    const ast = dumpCpp('enum-buffer', `namespace storage { namespace {
      struct Pages {
        char* data(){ return new char[length]; }
        char* padded(){ return new char[extra]; }
        char* unknown(int length){ return new char[length]; }
        enum { length = 8 * 1024, extra };
      };
      const unsigned long width = 512;
      char* other(){ return new char[width]; }
    }}`, 'c++11')
    const calls = walk(ast, 'CallExpression').filter(n => n.callee.name === 'operator new[]')
    assert.strictEqual(calls.length, 3)
    assert.deepStrictEqual(calls.slice(0, 2).map(c => walk(c, 'Literal')[0]?.value), [8192, 8193])
    assert.strictEqual(ast._meta.clangBackend.unsupported.cpp_allocation_semantics, 1)
  })

  it('resolves delete this inside an anonymous namespace with another same-name record outside', () => {
    const ast = dumpCpp('anonymous-owner', `namespace storage {
      struct Item { ~Item() noexcept; };
      namespace { struct Item { ~Item() noexcept {} void release() {delete this;} }; }
    }`)
    assert.deepStrictEqual(walk(ast, 'MemberAccess').map(n => n._meta.clangDestructorOwner).filter(Boolean),
      ['storage::anonymous_namespace::Item'])
    assert.ok(!ast._meta.clangBackend.unsupported.cpp_delete_semantics)
  })

  it('uses the enclosing class for delete this without devirtualizing an open base', () => {
    const ast = dumpCpp('delete-this', `
      struct Item { ~Item() noexcept; };
      namespace items {
        struct Item { ~Item() noexcept {} void dispose(){delete this;} };
        struct Base { virtual ~Base() noexcept {} void dispose(){delete this;} };
      }
    `)
    const calls = walk(ast, 'MemberAccess').map(n => n._meta.clangDestructorOwner).filter(Boolean)
    assert.deepStrictEqual(calls, ['items::Item'])
    assert.strictEqual(walk(ast, 'UnaryExpression').find(n => n._meta.clangDelete)?._meta.clangDelete.dispatch, 'virtual')
    assert.strictEqual(ast._meta.clangBackend.unsupported.cpp_delete_semantics, 1)
  })

  it('separates placement storage from constructor arguments and preserves overload selection', () => {
    const ast = dumpCpp('placement-constructor', `
      void *operator new(decltype(sizeof(0)), void*) noexcept;
      struct S { int i; S(int x) : i(x) {} S(long x) : i(x) {} };
      void *address(); int n();
      S *a() {return new(address()) S(3);}
      S *b() {return new(address()) S(n());}
      struct Other { static void* operator new(decltype(sizeof(0)), void*); Other(int); };
      Other *c(void *p) {return new(p) Other(4);}
    `)
    const constructors = walk(ast, 'FunctionDefinition').filter(n => n._meta.isConstructor && n.id.name === 'S')
    const expected = constructors.find(n => n._meta.clang.type === 'void (int)')._meta.clang.mangledName
    const sequences = walk(ast, 'Sequence').filter(n => n._meta.clangAllocation?.lowering === 'placement_constructor')
    assert.strictEqual(sequences.length, 2)
    for (const sequence of sequences) {
      const [save, write, result] = sequence.expressions
      assert.deepStrictEqual(walk(save, 'CallExpression').map(n => n.callee.name), ['address'])
      assert.strictEqual(write.expression.left.type, 'DereferenceExpression')
      assert.strictEqual(write.expression.left.argument.name, save.id.name)
      assert.strictEqual(result.name, save.id.name)
      assert.strictEqual(write.expression.right._meta.clangConstructorSymbol, expected)
      assert.strictEqual(write.expression.right.arguments.length, 1)
    }
    assert.deepStrictEqual(walk(sequences[1], 'CallExpression').map(n => n.callee.name), ['address', 'n'])
    assert.strictEqual(ast._meta.clangBackend.unsupported.cpp_allocation_semantics, 2)
  })

  it('keeps the allocation call before the result of elided construction', () => {
    const source = path.join(directory, 'elided-allocation.cpp')
    fs.writeFileSync(source, `struct Box { ~Box(); }; Box make(int); int input();
      Box *f() { return new Box(make(input())); }`)
    const database = source + '.compile.json', report = source + '.json'
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang++', '-std=c++17', '-c', source] }]))
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'cpp', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    const [sequence] = walk(ast, 'Sequence').filter(n => n._meta.clangAllocation?.elidedConstruction)
    assert.ok(sequence)
    assert.deepStrictEqual(walk(sequence, 'CallExpression').map(n => n.callee.name), ['operator new', 'sizeof', 'make', 'input'])
    assert.strictEqual(walk(sequence, 'NewExpression').length, 0)
    assert.strictEqual(ast._meta.clangBackend.unsupported.cpp_allocation_semantics, 1)
  })

  it('recognizes empty implicit interface constructors without dropping real initialization', () => {
    const source = path.join(directory, 'empty-implicit-base.cpp')
    fs.writeFileSync(source, `
      struct WithMember;
      int init(WithMember*) noexcept;
      struct Interface { virtual ~Interface(); virtual void use() = 0; };
      struct Derived : Interface { Derived() : Interface() {} void use() override {} };
      struct WithMember { int value = init(this); virtual ~WithMember(); };
      struct KeepsInit : WithMember { KeepsInit() : WithMember() {} };
    `)
    const database = source + '.compile.json', report = source + '.json'
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang++', '-std=c++17', '-c', source] }]))
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'cpp', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    assert.deepStrictEqual(walk(ast, 'Noop').filter(n => n._meta.clangEmptyImplicitBaseConstructor)
      .map(n => n._meta.clangEmptyImplicitBaseConstructor), ['Interface'])
    assert.strictEqual(ast._meta.clangBackend.unsupported.base_or_delegating_constructor, 1)
  })

  it('resolves exact virtual destructor chains and keeps an unknown dynamic type open', () => {
    const source = path.join(directory, 'virtual-delete.cpp')
    fs.writeFileSync(source, `#include <new>
      namespace sample {
      struct First; struct First;
      struct Base {virtual ~Base() noexcept;};
      struct First final:Base {~First() noexcept;};
      struct Second final:Base {~Second() noexcept;};
      struct LocalDelete final:Base {static void operator delete(void*);};
      First* acquire(); void exact(){delete static_cast<Base*>(acquire());}
      void other(Second* p){delete p;}
      void fixed(){Base* const p=acquire(); delete p;}
      void changed(Base* external){Base* p=acquire(); p=external; delete p;}
      void nullable(){delete static_cast<First*>(nullptr);}
      void unknown(Base* p){delete p;} void knownNull(){delete static_cast<Base*>(nullptr);}
      void unsafe(LocalDelete* p){delete static_cast<Base*>(p);}
      struct Holder {void drop(Base* p){delete p;}}; }
      using sample::First; void imported(First* p){delete p;}
      namespace other {struct First {virtual ~First();}; void shadow(First* p){delete p;}}`)
    const database = source + '.compile.json', report = source + '.json'
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang++', '-std=c++17', '-c', source] }]))
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source, '--language', 'cpp',
      '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], {cwd: engine, encoding:'utf8'})
    assert.strictEqual(run.status, 0, run.stdout + run.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    const funcs = walk(ast, 'FunctionDefinition')
    const fn = (name: string) => funcs.find(f => f.id?.name === name)
    for (const [name, leaf] of [['exact', 'First'], ['other', 'Second'], ['nullable', 'First'], ['fixed', 'First'], ['imported', 'First']]) {
      const del = walk(fn(name), 'Sequence').find(n => n._meta.clangDelete)
      assert.strictEqual(del._meta.clangDelete.completeObject, 'sample::' + leaf)
      const guard = del.expressions[1]
      assert.strictEqual(guard.type, 'IfStatement')
      const effects = guard.consequent.body.map((s: any) => s.expression)
      assert.deepStrictEqual(effects.map((c: any) => c.callee.property?.name || c.callee.name), ['~'+leaf,'~Base','operator delete'])
      if (del._meta.clangDelete.signature.includes(',')) assert.strictEqual(effects[2].arguments[1]._meta.typeArguments[0]._meta.clangType.split('::').at(-1), leaf)
    }
    assert.strictEqual(walk(fn('exact'), 'CallExpression').filter(c => c.callee.name === 'acquire').length, 1)
    assert.strictEqual(walk(fn('fixed'), 'CallExpression').filter(c => c.callee.name === 'acquire').length, 1)
    for (const name of ['unknown','unsafe','drop','changed','shadow']) {
      const del = walk(fn(name), 'UnaryExpression').find(n => n._meta.clangDelete)
      assert.strictEqual(del._meta.clangDelete.target, 'dynamic_type_required')
      assert.strictEqual(walk(fn(name), 'MemberAccess').filter(n => n._meta.clangDestructorSymbol).length, 0)
    }
    assert.strictEqual(walk(fn('knownNull'), 'UnaryExpression')[0]._meta.clangDelete.lowering, 'null_operand')
    assert.strictEqual(ast._meta.clangBackend.unsupported.cpp_delete_semantics, 5)
  })

  it('resolves a nested subscript through two verified operators without skipping executable guards', () => {
    const ast = dumpCpp('nested-index', `int idx(); void touch();
      template<class T> struct Raw {
        T data[3];
        T& operator[](long i) {
          do { (void)sizeof(i >= 0 && i < 3); } while ((void)(42 == -1), false);
          return data[i];
        }
      };
      struct Plain : Raw<int> {};
      struct Shadow : Raw<int> { int data[3]; };
      struct Action { int data[3]; int& operator[](long i){do {touch();} while(false); return data[i];} };
      struct Wrap {
        Plain base;
        int& operator[](int i) { return base[i]; }
      };
      struct Alias { Raw<int> base; int& operator[](int i) { return base[i]; } };
      struct Alter { Raw<int> base; int& operator[](int i) { return base[i+1]; } };
      struct Effect { Action base; int& operator[](int i) { return base[i]; } };
      struct Hides { Shadow base; int& operator[](int i) { return base[i]; } };
      void use(Wrap& w, Alias& a, Alter& x, Effect& e, Hides& h) {
        w[idx()] += 1; a[0] = 2; x[0] = 3; e[0] = 4; h[1] = 5;
      }`)
    const use = walk(ast, 'FunctionDefinition').find(f => f.id?.name === 'use')
    const lefts = walk(use, 'AssignmentExpression').map(a => a.left)
    assert.deepStrictEqual(lefts.map(l => l._meta.clangIndexedReference), ['data','data',undefined,undefined,undefined])
    assert.deepStrictEqual(lefts.map(l => l._meta.clangIndexedOwner), ['base','base',undefined,undefined,undefined])
    assert.strictEqual(walk(use, 'CallExpression').filter(c => c.callee.name === 'idx').length, 1)
    assert.strictEqual(walk(ast, 'CallExpression').filter(c => c.callee.name === 'touch').length, 1)
    assert.strictEqual(ast._meta.clangBackend.unsupported.assignment_location_semantics, 3)
  })

  it('keeps the integral promotion of a boolean index, never a float or a narrowed key', () => {
    const tree = dumpCpp('boolean-index', `
      struct Slots { int data[2]; int& operator[](int i) { return data[i]; } };
      void set(Slots& s, bool key, int i, double d) {
        s[key] = 1;
        s[!key] = 2;
        s[i++ == 1] = 3;
        s[d] = 4;
        s[static_cast<unsigned char>(i)] = 5;
      }
    `, 'c++17', [], true)
    const set = walk(tree, 'FunctionDefinition').find(n => n.id?.name === 'set')
    const calls = walk(set, 'AssignmentExpression').map(n => n.left)
    assert.deepStrictEqual(calls.map(n => n._meta.clangIndexedReference), ['data','data','data',undefined,undefined])
    assert.deepStrictEqual(calls.map(n => n.arguments[0]._meta?.clangBooleanIndex), [true,true,true,undefined,undefined])
    assert.strictEqual(walk(set, 'UnaryExpression').filter(n => n.operator === '++').length, 1)
    assert.strictEqual(tree._meta.clangBackend.unsupported.index_conversion_semantics, 2)
    assert.strictEqual(tree._meta.clangBackend.unsupported.assignment_location_semantics, 2)
  })

  it('uses a target width proof for one index conversion without erasing an earlier narrowing', () => {
    const raw = `struct Slots { int data[4]; int& operator[](long i){return data[i];} };
      void set(Slots& slots, unsigned short u, int i) {
        slots[u] = 1; slots[static_cast<unsigned short>(i)] = 2;
      }`
    const source = path.join(directory, 'slots.cpp')
    fs.writeFileSync(source, raw)
    const clang = spawnSync('clang++', ['-std=c++17', '-fsyntax-only', '-Xclang', '-ast-dump=json', source],
      { encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 30000 })
    assert.strictEqual(clang.status, 0, clang.stderr)
    const tree = JSON.parse(clang.stdout)
    const convert = () => {
      const c = new ClangUastConverter({ language: 'cpp', sourcefile: 'slots.cpp', raw, sourceMap: [
        { generatedStartLine: 1, generatedEndLine: 4, origin: { file: 'slots.cpp', line: 1, system: false } },
      ] })
      for (const node of tree.inner) c.add(node)
      return c.finish()
    }
    assert.strictEqual(convert()._meta.clangBackend.unsupported.index_conversion_semantics, 2)
    let proofs = 0
    const annotate = (n: any) => {
      if (n.castKind === 'IntegralCast' && n.type.qualType === 'long' && n.inner[0].type.qualType === 'unsigned short') {
        n.yasaUnsignedWidening = true
        proofs++
      }
      n.inner?.forEach(annotate)
    }
    annotate(tree)
    assert.strictEqual(proofs, 2)
    const result = convert()
    assert.deepStrictEqual(walk(result, 'AssignmentExpression').map(n => n.left._meta.clangIndexedReference),
      ['data', undefined])
    assert.strictEqual(result._meta.clangBackend.unsupported.index_conversion_semantics, 1)
    assert.strictEqual(result._meta.clangBackend.unsupported.assignment_location_semantics, 1)
  })

  it('checks signedness on qualified and typedef spellings without accepting pointers or plain char', () => {
    const proof = (from: string, to: string, alias?: string, width = 32) => signedIndexWidth({
      kind: 'ImplicitCastExpr', castKind: 'IntegralCast', yasaSignedCastBits: width,
      type: { qualType: to, desugaredQualType: alias }, inner: [{ type: { qualType: from } }],
    })
    assert.strictEqual(proof('unsigned int', 'const int'), 32)
    assert.strictEqual(proof('const unsigned int', 'Index', 'const volatile int'), 32)
    assert.strictEqual(proof('unsigned int *', 'int'), undefined)
    assert.strictEqual(proof('unsigned int', 'const int *'), undefined)
    assert.strictEqual(proof('char', 'int'), undefined)
    assert.strictEqual(proof('float', 'int'), undefined)
    assert.strictEqual(proof('unsigned int', 'unsigned int'), undefined)
    assert.strictEqual(proof('unsigned char', 'signed char', undefined, 8), 8)
    assert.strictEqual(proof('unsigned short', 'short', undefined, 16), 16)
    assert.strictEqual(proof('unsigned short', 'short', undefined, 8), undefined)
    assert.strictEqual(proof('unsigned int', 'int', undefined, 8), undefined)
    assert.strictEqual(proof('unsigned int', 'long', undefined, 16), undefined)
    assert.strictEqual(proof('unsigned long', 'int', undefined, 16), undefined)
  })

  it('retains a signed index conversion with Clang width evidence and rejects preceding narrowing', () => {
    const raw = `struct Buffer { int data[8]; int& operator[](int i){ return data[i]; } };
      unsigned int next();
      void use(Buffer& a, unsigned int i, unsigned long long big) {
        a[i] = 1; a[next()] = 2; a[static_cast<unsigned int>(big)] = 3;
      }`
    const source = path.join(directory, 'signed-index.cpp')
    fs.writeFileSync(source, raw)
    const clang = spawnSync('clang++', ['-std=c++17', '-fsyntax-only', '-Xclang', '-ast-dump=json', source],
      { encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 30000 })
    assert.strictEqual(clang.status, 0, clang.stderr)
    const tree = JSON.parse(clang.stdout)
    const convert = () => {
      const c = new ClangUastConverter({ language: 'cpp', sourcefile: 'signed-index.cpp', raw, sourceMap: [
        { generatedStartLine: 1, generatedEndLine: 5, origin: { file: 'signed-index.cpp', line: 1, system: false } },
      ] })
      for (const node of tree.inner) c.add(node)
      return c.finish()
    }
    assert.strictEqual(convert()._meta.clangBackend.unsupported.index_conversion_semantics, 3)
    const prove = (n: any) => {
      if (n.castKind === 'IntegralCast' && n.type.qualType === 'int' && n.inner[0].type.qualType === 'unsigned int')
        n.yasaSignedCastBits = 32
      n.inner?.forEach(prove)
    }
    prove(tree)
    const result = convert()
    const writes = walk(result, 'AssignmentExpression').map(n => n.left)
    assert.deepStrictEqual(writes.map(l => l._meta.clangIndexedReference), ['data','data',undefined])
    assert.deepStrictEqual(writes.map(l => l.arguments[0]._meta?.clangSignedIndexBits), [32,32,undefined])
    assert.ok(writes.every(l => l.arguments[0].type === 'CastExpression' && l.arguments[0].as._meta.clangType === 'int'))
    assert.strictEqual(walk(result, 'CallExpression').filter(c => c.callee.name === 'next').length, 1)
    assert.strictEqual(result._meta.clangBackend.unsupported.index_conversion_semantics, 1)
    assert.strictEqual(result._meta.clangBackend.unsupported.assignment_location_semantics, 1)
  })

  it('does not bind an unconverted index when a project subscript changes its value', () => {
    const ast = dumpCpp('narrowed-index', `
      struct Inner { int data[3]; int& operator[](unsigned char i) {return data[i];} };
      struct Wrap { Inner items; int& operator[](unsigned char i) {return items[i];} };
      struct View { int data[3]; int& operator[](int i) {return data[i];} };
      void write(Wrap& w, View& v, int i, unsigned char byte) {
        w[256]=1; v[1.9]=2; w[i]=3; v[true]=4; w[byte]=5; w[1]=6;
        w[static_cast<unsigned char>(256)]=7; v[((unsigned char)i)]=8;
      }`)
    const fn = walk(ast,'FunctionDefinition').find(f => f.id?.name === 'write')
    const writes = walk(fn, 'AssignmentExpression').map(a => a.left)
    assert.deepStrictEqual(writes.map(w => w._meta.clangIndexedReference),
      [undefined, undefined, undefined, 'data', 'data', 'data', undefined, undefined])
    assert.deepStrictEqual(writes.slice(0,4).map(w => w.arguments[0].type), Array(4).fill('CastExpression'))
    // bool -> int has an exact result, unlike the narrowing and floating-point cases.
    assert.deepStrictEqual(writes.map(w => !!w.arguments[0]._meta?.clangBooleanIndex),
      [false, false, false, true, false, false, false, false])
    assert.strictEqual(writes[3].arguments[0].expression.value, true)
    assert.strictEqual(ast._meta.clangBackend.unsupported.assignment_location_semantics, 5)
  })

  it('binds array ownership and forwarding operators only with a proven unshifted raw index', () => {
    const ast = dumpCpp('owned-subscript', `#include <memory>
      template<class T> struct Buffer {
        struct Cleanup { void operator()(T* p) const { delete[] p; } };
        std::unique_ptr<T[], Cleanup> data;
        T& operator[](int i) const { return data[i]; }
      };
      struct Offset {
        std::unique_ptr<int[]> data;
        int& operator[](int i) { return data[i + 1]; }
      };
      struct Indirect {
        struct Handle {
          int *p;
          Handle(std::nullptr_t = nullptr) : p(nullptr) {}
          bool operator!=(Handle b) const {return p != b.p;}
          bool operator==(Handle b) const {return p == b.p;}
          explicit operator bool() const {return p != nullptr;}
          int& operator[](std::size_t i) const {return p[i+1];}
        };
        struct Cleanup { using pointer = Handle; void operator()(Handle) const; };
        std::unique_ptr<int[], Cleanup> data;
        int& operator[](int i) { return data[i]; }
      };
      int index(); int input();
      int use(Buffer<int>& b, Offset& o, Indirect& proxy, std::unique_ptr<int[]>& a) {
        b[index()] += input(); o[1] = 2; proxy[2] = 3; a[0] = 4;
        return b[1] + a[1];
      }`)
    const use = walk(ast, 'FunctionDefinition').find(fn => fn.id?.name === 'use')
    const writes = walk(use, 'AssignmentExpression')
    assert.deepStrictEqual(writes.map(a => a.left._meta.clangIndexedReference),
      ['data', undefined, undefined, '<std::unique_ptr.elements>'])
    assert.strictEqual(writes[3].left._meta.clangStdSubscript, 'unique_ptr')
    const calls = walk(use, 'CallExpression')
    for (const name of ['index', 'input']) assert.strictEqual(calls.filter(c => c.callee.name === name).length, 1)
    const sum = walk(use, 'ReturnStatement')[0].argument
    assert.strictEqual(sum.left._meta.clangIndexedReference, 'data')
    assert.strictEqual(sum.right._meta.clangIndexedReference, '<std::unique_ptr.elements>')
    assert.strictEqual(ast._meta.clangBackend.unsupported.assignment_location_semantics, 2)
  })

  it('binds a scalar std::array and a forwarding subscript to the same initialized elements', () => {
    const ast = dumpCpp('fixed-array-subscript', `#include <array>
      template<class T,unsigned N> struct Box {std::array<T,N> data; T& operator[](int i){return data[i];}};
      struct Shifted {std::array<long,2> data; long& operator[](int i){return data[i+1];}};
      long use(Shifted& shifted){ Box<long,2> b{{4,8}}; b[1]+=3; shifted[0]=4; return b.data[1]; }
      std::array<long,2> zeroed(){return {};} std::array<long,2> partlyFilled(){return {5};}
      std::array<char,4> fromLiteral(){return {"abc"};}`)
    const box = walk(ast, 'VariableDeclaration').find(n => n.id.name === 'b')
    assert.strictEqual(box.init.properties[0].key.name, 'data')
    const [init,zeroed,partlyFilled] = walk(ast, 'ObjectExpression').filter(n => n._meta.clangStdArray)
    assert.deepStrictEqual(init.properties.map((p: any) => [p.key.value,p.value.value]), [[0,4],[1,8]])
    assert.deepStrictEqual(zeroed.properties.map((p: any) => p.value.value), [0,0])
    assert.deepStrictEqual(partlyFilled.properties.map((p: any) => p.value.value), [5,0])
    const writes = walk(ast, 'AssignmentExpression')
    assert.strictEqual(writes.find(n => n.operator === '+=').left._meta.clangIndexedReference, 'data')
    assert.strictEqual(writes.find(n => n.operator === '=').left._meta.clangIndexedReference, undefined)
    assert.ok(walk(ast, 'CallExpression').some(n => n._meta.clangStdSubscript === 'array'))
    assert.strictEqual(ast._meta.clangBackend.unsupported.assignment_location_semantics, 1)
    assert.strictEqual(ast._meta.clangBackend.unsupported.std_array_initializer_layout, 1)
  })

  it('tags only compiler-resolved standard basic_string methods', () => {
    const ast = dumpCpp('string-methods', `#include <string>
      struct MyString { void assign(const char*); void append(const char*); const char* c_str(); char* data(); };
      void f(std::string& s, MyString& other) {
        s.assign("a"); s.append("b"); s.c_str(); s.data();
        other.assign("a"); other.append("b"); other.c_str(); other.data();
      }`)
    const calls = walk(ast, 'CallExpression').filter(n => n.callee.type === 'MemberAccess')
    assert.deepStrictEqual(calls.map(n => n._meta.clangCppBuiltin), [
      'basic_string.assign', 'basic_string.append', 'basic_string.c_str', 'basic_string.data',
      undefined, undefined, undefined, undefined,
    ])
  })

  it('resolves immutable string keys in standard map bases and preserves unknown key cases', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    const ast = dumpCpp('constant-map-key', `#include <map>
      #include <string>
      enum class State { Idle, Busy };
      using Table = std::map<std::string, State>;
      struct Derived : Table {};
      struct Different : Table { State& operator[](const std::string&); };
      struct Other {};
      struct Two : Other, Table {};
      struct Mixed : Other, std::map<std::string, int> {};
      struct Traits : std::char_traits<char> {};
      struct Compare { bool operator()(const std::string&, const std::string&) const; };
      const char* const globalKey = "alpha";
      const char* editable = "alpha";
      void f(Derived& a, Different& b, Two& c, Mixed& d, std::map<std::string, State, Compare>& other,
             std::map<std::basic_string<char, Traits>, State>& folded, const char* read) {
        const char fixed[] = "beta";
        const char* const localKey = "alpha";
        const char* const dynamic = read;
        a[globalKey] = State::Idle;
        (void)a[localKey];
        a[fixed] = State::Busy;
        a[""] = State::Busy;
        a[editable] = State::Idle;
        a[dynamic] = State::Busy;
        a[globalKey + 1] = State::Busy;
        a[std::string("alpha", 2)] = State::Busy;
        a["a\\0b"] = State::Busy;
        b["alpha"] = State::Idle;
        c["alpha"] = State::Busy;
        d["alpha"] = 2;
        other["alpha"] = State::Busy;
        folded["alpha"] = State::Busy;
      }`, 'c++17', [], true)
    const calls = walk(ast, 'CallExpression').filter(n => (n.callee.name || n.callee.property?.name) === 'operator[]')
    assert.deepStrictEqual(calls.slice(0, 4).map(n => n._meta.clangStringKey), ['alpha', 'alpha', 'beta', ''])
    assert.ok(calls.slice(0, 4).every(n => n._meta.clangStdSubscript === 'map' &&
      n.callee.object.name === 'a' && n.callee.property._meta.clangDeclarationId && n.arguments.length === 1))
    assert.strictEqual(walk(calls[0].arguments[0], 'Identifier').filter(n => n.name === 'globalKey').length, 1)
    assert.strictEqual(calls.length, 14)
    assert.ok(calls.slice(4).every(n => !n._meta.clangIndexedReference && n._meta.clangStringKey === undefined))
    assert.strictEqual(ast._meta.clangBackend.unsupported.assignment_location_semantics, 10)
  })

  it('keeps associative keys, implicit constructors and only proven standard map locations', () => {
    const ast = dumpCpp('map-keys', `#include <map>
      #include <string>
      #include <unordered_map>
      struct Custom { int& operator[](std::string); };
      struct Item { std::map<std::string, bool> flags; };
      void f(Item& it, std::map<std::string,bool,std::greater<std::string>>& other, Custom& custom,
             std::map<unsigned char,int>& small, std::map<unsigned,unsigned>& counts,
             std::unordered_map<std::string,char*>& names, const std::string &unknown, unsigned i) {
        it.flags["one"] = true;
        (void)it.flags[std::string("one")];
        names["__proto__"] = nullptr;
        counts[i] += 1;
        (void)counts[2];
        small[255] = 2;
        small[static_cast<unsigned char>(i)] = 4;
        other["one"] = false;
        custom["one"] = 0;
        it.flags[unknown] = true;
        it.flags[std::string("abcd", 2)] = true;
        it.flags["a\\0b"] = false;
      }`)
    const calls = walk(ast, 'CallExpression').filter(n =>
      (n.callee.name || n.callee.property?.name) === 'operator[]')
    assert.deepStrictEqual(calls.map(n => n._meta.clangStdSubscript),
      ['map', 'map', 'unordered_map', 'map', 'map', 'map', ...Array(6).fill(undefined)])
    assert.deepStrictEqual(calls.slice(0, 3).map(n => n._meta.clangStringKey), ['one', 'one', '__proto__'])
    assert.ok(calls.slice(3).every(n => n._meta.clangStringKey === undefined))
    assert.ok(calls.slice(0, 6).every(n => n.callee.property._meta.clangDeclarationId && n.arguments.length === 1))
    assert.strictEqual(calls[0].callee.object.property.name, 'flags')
    assert.strictEqual(walk(calls[0].arguments[0], 'NewExpression').length, 2)
    assert.strictEqual(ast._meta.clangBackend.unsupported.assignment_location_semantics, 6)
  })

  it('uses target widths for signed map keys without erasing a preceding narrowing', () => {
    const tree = dumpCpp('signed-keys', `
      #include <map>
      #include <unordered_map>
      unsigned key();
      void f(std::map<int,int>& t, std::unordered_map<int,int>& u, unsigned k, unsigned long long n) {
        t[k] = 4; u[key()] = 5;
        u[static_cast<unsigned>(n)] = 6;
      }`, 'c++17', [], true)
    const calls = walk(tree, 'AssignmentExpression').map(w => w.left)
    assert.strictEqual(calls.length, 3)
    const native = tree._meta.compilerDump.frontend.actual === 'native'
    assert.deepStrictEqual(calls.map(c => c._meta.clangStdSubscript),
      native ? ['map','unordered_map',undefined] : [undefined,undefined,undefined])
    if (native) {
      for (const c of calls.slice(0,2)) {
        const cast = c.arguments[0]
        assert.strictEqual(cast.type, 'CastExpression')
        assert.strictEqual(cast._meta.clangSignedIndexBits, 32)
        assert.strictEqual(cast.as._meta.clangType, 'int')
      }
    }
    assert.strictEqual(walk(tree, 'CallExpression').filter(c => c.callee.name === 'key').length, 1)
    assert.strictEqual(tree._meta.clangBackend.unsupported.assignment_location_semantics, native ? 1 : 3)
  })

  it('checks the system owner and actual element before modeling explicit sequence methods from plain JSON', () => {
    const tree = dumpLanguage('sequence-plain-json', `
      #include <array>
      #include <vector>
      #include <string>
      struct Box { int item; };
      struct Other { char *&at(unsigned long); char *&operator[](unsigned long); };
      namespace mine { template<class T> struct vector { T& at(unsigned long); }; }
      void f(std::vector<char*>& a, const std::vector<char*>& view, std::array<int,3>& b,
             std::string& s, std::vector<bool>& proxy, std::vector<Box>& objects,
             Other& other, mine::vector<char*>& local) {
        a.at(1)=view.at(0);
        a.operator[](2)=nullptr;
        b.at(0)=1;
        s.at(0)='b';
        proxy.at(0)=true;
        objects.at(0).item=2;
        other.at(0)=other.operator[](1);
        local.at(0)=nullptr;
      }`, 'cpp', 'c++17', [], true, 'off')
    const calls = walk(tree, 'CallExpression').filter(c => c._meta.clangStdSubscript)
    calls.sort((a, b) => a.loc.start.line - b.loc.start.line || a.loc.start.column - b.loc.start.column)
    assert.deepStrictEqual(calls.map(c => [c.callee.object.name, c.callee.property.name, c._meta.clangStdSubscript]), [
      ['a','at','vector'], ['view','at','vector'], ['a','operator[]','vector'],
      ['b','at','array'], ['s','at','basic_string'],
    ])
    assert.ok(calls.every(c => c._meta.clangIndexedReference === '<std::' + c._meta.clangStdSubscript + '.elements>'))
  })

  it('matches standard checked access to the selected scalar and pointer specializations only', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    const tree = dumpCpp('sequence-elements', `
      #include <array>
      #include <vector>
      #include <string>
      enum class Tone { light, dark };
      using Small = unsigned char;
      struct Custom { int& at(unsigned); };
      struct Box { int x; };
      unsigned next();
      void f(std::array<Tone, 3>& flags, std::array<std::vector<int>*, 2>& ptr,
             std::vector<Small>& bytes, std::vector<bool>& packed, const std::vector<Small>& view,
             std::vector<Box>& boxes, std::string& s, Custom& obj) {
        flags[0] = Tone::light;
        flags.at(1) = flags[0];
        ptr[1] = nullptr;
        bytes.at(next()) += view.at(1);
        packed.at(0) = true;
        boxes.at(1).x = 2;
        s.at(0) = 'a';
        obj.at(1) = 2;
      }`, 'c++17', [], true)
    const calls = walk(tree, 'CallExpression')
    const accesses = calls.filter(c => c._meta.clangStdSubscript)
    accesses.sort((a, b) => a.loc.start.line - b.loc.start.line || a.loc.start.column - b.loc.start.column)
    const update = walk(tree, 'AssignmentExpression').find(a => a.operator === '+=')
    assert.strictEqual(update.left.callee.object.name, 'bytes')
    assert.strictEqual(update.right.callee.object.name, 'view')
    assert.deepStrictEqual(accesses.map(c => [c.callee.object.name, c.callee.property.name, c._meta.clangStdSubscript]), [
      ['flags', 'operator[]', 'array'], ['flags', 'at', 'array'], ['flags', 'operator[]', 'array'],
      ['ptr', 'operator[]', 'array'], ['bytes', 'at', 'vector'], ['view', 'at', 'vector'],
      ['s', 'at', 'basic_string'],
    ])
    assert.ok(accesses.every(c => c.callee.property._meta.clangDeclarationId && c.arguments.length === 1))
    assert.strictEqual(calls.filter(c => c.callee.name === 'next').length, 1)
    for (const id of ['packed', 'boxes', 'obj']) {
      const call = calls.find(c => c.callee.object?.name === id && c.callee.property?.name === 'at')
      assert.ok(call && !call._meta.clangIndexedReference, id)
    }
    assert.strictEqual(tree._meta.clangBackend.unsupported.assignment_location_semantics, 1)
  })

  it('models real standard vector references while preserving proxy and custom subscript calls', () => {
    const source = path.join(directory, 'vector-references.cpp')
    fs.writeFileSync(source, `#include <vector>
      #include <string>
      int index(); int input();
      struct Custom { int &operator[](int i); };
      void f(std::vector<int>& values, const std::vector<int>& view, std::vector<bool>& flags, Custom& other, std::string& text) {
        values[index()] += input(); (void)view[0]; flags[0]=true; other[0]=2; text[1]='x'; (void)text[1];
      }`)
    const database = source + '.compile.json', report = source + '.json'
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang++', '-std=c++17', '-c', source] }]))
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'cpp', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    const calls = walk(ast, 'CallExpression')
    const standard = calls.filter(n => n._meta.clangStdSubscript === 'vector')
    assert.deepStrictEqual(standard.map(n => n.callee.object.name), ['values', 'view'])
    const characters = calls.filter(n => n._meta.clangStdSubscript === 'basic_string')
    assert.deepStrictEqual(characters.map(n => n.callee.object.name), ['text', 'text'])
    assert.ok(standard.every(n => n.callee.property.name === 'operator[]' && n.callee.property._meta.clangDeclarationId))
    assert.strictEqual(calls.filter(n => n.callee.name === 'index').length, 1)
    assert.strictEqual(calls.filter(n => n.callee.name === 'input').length, 1)
    assert.strictEqual(ast._meta.clangBackend.unsupported.assignment_location_semantics, 1)
  })

  it('preserves compound literals, variadic operand types and offsetof spelling', () => {
    const source = path.join(directory, 'c-values.c')
    fs.writeFileSync(source, `#include <stdarg.h>
      #include <stddef.h>
      struct Pair { int first; int second; };
      int target(int x) { return x; }
      int compound(int x) { return ((struct Pair){.second=target(x), .first=2}).second; }
      int variadic(int n, ...) { va_list args; va_start(args,n); int value=va_arg(args,int); va_end(args); return value; }
      unsigned long offset(void) { return offsetof(struct Pair, second); }
      enum Flags { first=1L<<0, second=1L<<1, negative=-2L, following };
      int enum_value(void) { return second; }
      int statement(int x) { return ({ int value=target(x); value+1; }); }
      int type_check(void) { return __builtin_types_compatible_p(int, long); }`)
    const database = path.join(directory, 'c-values.compile.json')
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang', '-c', source] }]))
    const report = path.join(directory, 'c-values.json')
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'c', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    assert.strictEqual(ast._meta.clangBackend.status, 'converted', JSON.stringify(ast._meta.clangBackend))
    const compound = walk(ast, 'CastExpression').find(node => node._meta.compoundLiteral)
    assert.ok(compound)
    assert.deepStrictEqual(walk(compound, 'ObjectProperty').map(node => node.key.name), ['first', 'second'])
    assert.deepStrictEqual(walk(compound, 'CallExpression').map(node => node.callee.name), ['target'])
    const calls = walk(ast, 'CallExpression')
    const variadic = calls.find(node => node.callee.name === '__builtin_va_arg')
    assert.strictEqual(variadic.arguments[0].name, 'args')
    assert.strictEqual(variadic._meta.typeArguments[0].id.name, 'int')
    assert.ok(calls.find(node => node.callee.name === 'offsetof')._meta.clangOffsetOf.includes('second'))
    const flags = walk(ast, 'ClassDefinition').find(node => node.id.name === 'Flags')
    assert.deepStrictEqual(flags.body.map((node: any) => node.init.value), [1, 2, -2, -1])
    const read = walk(ast, 'FunctionDefinition').find(node => node.id.name === 'enum_value')
    assert.strictEqual(walk(read, 'ReturnStatement')[0].argument.value, 2)
    const statement = walk(ast, 'FunctionDefinition').find(node => node.id.name === 'statement')
    const sequence = walk(statement, 'Sequence').find(node => node._meta.gnuStatementExpression)
    assert.ok(sequence)
    assert.strictEqual(sequence.expressions.at(-1).type, 'BinaryExpression')
    assert.deepStrictEqual(walk(sequence, 'CallExpression').map(node => node.callee.name), ['target'])
    const trait = calls.find(node => node.callee.name === '__builtin_types_compatible_p')
    assert.deepStrictEqual(trait._meta.typeArguments.map((type: any) => type.id.name), ['int', 'long'])
    assert.deepStrictEqual(trait.arguments, [])
  })

  for (const language of ['c', 'cpp']) it(`retains atomic builtin operands in source argument order for ${language}`, () => {
    const source = path.join(directory, 'atomic-operands.' + (language === 'c' ? 'c' : 'cpp'))
    fs.writeFileSync(source, `int *address(void); int delta(void); int order(void);
      #define UPDATE(p,d) __atomic_fetch_add(p,d,order())
      int old_value(void){return UPDATE(address(),delta());}
      int new_value(void){return __atomic_add_fetch(address(),delta(),5);}
      int load(void){return __atomic_load_n(address(),2);}
      void store(void){__atomic_store_n(address(),delta(),3);}
      int compare(int *expected){return __atomic_compare_exchange_n(address(),expected,delta(),0,5,2);}
      _Atomic(int) *atomic_address(void);
      int c11(void){return __c11_atomic_fetch_add(atomic_address(),delta(),4);}`)
    const database = source + '.compile.json', report = source + '.json'
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: [language === 'c' ? 'clang' : 'clang++', '-c', source] }]))
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', language, '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    const calls = walk(ast, 'CallExpression'), atomic = calls.filter(call => call._meta.clangAtomic)
    assert.strictEqual(atomic.length, 6)
    const fetch = atomic.find(call => call.callee.name === '__atomic_fetch_add')
    assert.deepStrictEqual(fetch.arguments.map((arg: any) => arg.callee.name), ['address', 'delta', 'order'])
    assert.strictEqual(fetch._meta.clangAtomic.result, 'previous_value')
    assert.strictEqual(fetch._meta.originalLocation.start.line, 3)
    const update = atomic.find(call => call.callee.name === '__atomic_add_fetch')
    assert.strictEqual(update._meta.clangAtomic.result, 'updated_value')
    assert.strictEqual(update.arguments[2].value, 5)
    const load = atomic.find(call => call.callee.name === '__atomic_load_n')
    const store = atomic.find(call => call.callee.name === '__atomic_store_n')
    assert.strictEqual(store.arguments[1].callee.name, 'delta')
    assert.strictEqual(store.arguments[2].value, 3)
    const compare = atomic.find(call => call.callee.name === '__atomic_compare_exchange_n')
    assert.strictEqual(compare.arguments[1].name, 'expected')
    assert.strictEqual(compare.arguments[2].callee.name, 'delta')
    assert.deepStrictEqual(compare.arguments.slice(4).map((arg: any) => arg.value), [5, 2])
    assert.strictEqual(calls.filter(call => call.callee.name === 'address').length, 5)
    assert.strictEqual(calls.filter(call => call.callee.name === 'delta').length, 5)
    const c11 = atomic.find(call => call.callee.name === '__c11_atomic_fetch_add')
    assert.strictEqual(c11.arguments[0].callee.name, 'atomic_address')
    assert.strictEqual(c11.arguments[1].callee.name, 'delta')
    assert.strictEqual(c11.arguments[2].value, 4)
    assert.strictEqual(ast._meta.clangBackend.unsupported.atomic_memory_semantics, 1)
    assert.deepStrictEqual(update._meta.clangAtomic.memoryOrder, [{ value: 5, name: 'seq_cst' }])
    assert.deepStrictEqual(load._meta.clangAtomic.memoryOrder, [{ value: 2, name: 'acquire' }])
    assert.deepStrictEqual(store._meta.clangAtomic.memoryOrder, [{ value: 3, name: 'release' }])
    assert.deepStrictEqual(compare._meta.clangAtomic.memoryOrder.map((o: any) => o.name), ['seq_cst', 'acquire'])
    assert.deepStrictEqual(c11._meta.clangAtomic.memoryOrder, [{ value: 4, name: 'acq_rel' }])
    assert.ok(!ast._meta.clangBackend.unsupported.AtomicExpr)
  })

  it('keeps atomic operands with explicit diagnostics when source argument order is unavailable', () => {
    const converter = new ClangUastConverter({ sourcefile: 'missing.c', language: 'c', raw: '', sourceMap: [] })
    const call = converter.visit({ kind: 'AtomicExpr', name: '__atomic_fetch_add', inner: [
      { kind: 'IntegerLiteral', value: '11' }, { kind: 'IntegerLiteral', value: '22' }, { kind: 'IntegerLiteral', value: '33' },
    ] })
    assert.strictEqual(call.callee.name, '__clang_atomic_expr')
    assert.deepStrictEqual(call.arguments.map((arg: any) => arg.value), [11, 22, 33])
    assert.strictEqual(call._meta.clangAtomic.argumentOrder, 'clang_ast')
    assert.strictEqual(converter.finish()._meta.clangBackend.unsupported.atomic_operand_mapping, 1)
  })

  it('retains C++ GNU statement expression scopes, nested values and lifetime boundaries', () => {
    const source = path.join(directory, 'cpp-statement-expressions.cpp')
    fs.writeFileSync(source, `int input(); void consume(int);
      int run(){int value=9; return ({int value=input(); value+=({int value=input();value;}); value;})+value;}
      void no_result(){({consume(input()); int local=1;});}
      struct Guard {Guard(); ~Guard(); int value;};
      int cleanup(){return ({Guard guard; guard.value;});}
      void remember(int&); void clean(int*);
      int by_reference(){return ({int local=0; remember(local); local;});}
      int temporary(){return ({Guard(); 1;});}
      int with_attribute(){return ({int local __attribute__((cleanup(clean)))=1; local;});}
      int *leaked; int external; int outer_address(){return ({int n=1; leaked=&external; n;});}
      int escape(){return ({int local=0; leaked=&local; 1;});}`)
    const database = source + '.compile.json', report = source + '.json'
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang++', '-std=gnu++17', '-c', source] }]))
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'cpp', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    const run = walk(ast, 'FunctionDefinition').find(fn => fn.id.name === 'run')
    const scopes = walk(run, 'Sequence').filter(node => node._meta.gnuStatementExpression)
    assert.strictEqual(scopes.length, 2)
    assert.ok(scopes.every(node => node.expressions.at(-1).name === 'value'))
    assert.strictEqual(walk(run, 'CallExpression').filter(call => call.callee.name === 'input').length, 2)
    const sum = walk(run, 'ReturnStatement')[0].argument
    assert.strictEqual(sum.right.name, 'value')
    const noResult = walk(ast, 'FunctionDefinition').find(fn => fn.id.name === 'no_result')
    const block = walk(noResult, 'Sequence').find(node => node._meta.gnuStatementExpression)
    assert.strictEqual(block._meta.clangStatementExpression.resultType, 'void')
    assert.ok(walk(block, 'CallExpression').some(call => call.callee.name === 'consume'))
    const cleanup = walk(ast, 'FunctionDefinition').find(fn => fn.id.name === 'cleanup')
    assert.ok(walk(cleanup, 'Sequence').some(node => node._meta.gnuStatementExpression))
    assert.ok(walk(cleanup, 'NewExpression').length > 0)
    assert.ok(scopes.every(node => node._meta.clangStatementExpression.lifetime === 'trivial'))
    assert.strictEqual(block._meta.clangStatementExpression.yieldsValue, false)
    assert.strictEqual(block._meta.clangStatementExpression.lifetime, 'trivial')
    const outer = walk(ast, 'FunctionDefinition').find(fn => fn.id.name === 'outer_address')
    assert.strictEqual(walk(outer, 'Sequence').find(node => node._meta.gnuStatementExpression)._meta.clangStatementExpression.lifetime, 'trivial')
    for (const name of ['cleanup', 'by_reference', 'temporary', 'with_attribute', 'escape']) {
      const fn = walk(ast, 'FunctionDefinition').find(fn => fn.id.name === name)
      assert.strictEqual(walk(fn, 'Sequence').find(node => node._meta.gnuStatementExpression)._meta.clangStatementExpression.lifetime, 'unmodeled', name)
    }
    assert.strictEqual(ast._meta.clangBackend.unsupported.cpp_statement_expression_lifetime, 5)
    assert.ok(!ast._meta.clangBackend.unsupported.StmtExpr)
  })

  it('fills scalar and nested array tails without unbounded expansion', () => {
    const converter = new ClangUastConverter({ sourcefile: 'arrays.c', language: 'c', raw: '', sourceMap: [] })
    const zero = (type: string) => ({ kind: 'ImplicitValueInitExpr', type: { qualType: type } })
    const make = (type: string, filler: any, values: any[]) => converter.visit({ kind: 'InitListExpr', type: { qualType: type }, array_filler: [filler, ...values] })
    const a = make('int[4]', zero('int'), [{ kind: 'IntegerLiteral', value: '7' }])
    assert.deepStrictEqual(a.properties.map((p: any) => p.value.value), [7, 0, 0, 0])
    const pointer = make('int *[2]', zero('int *'), [])
    assert.ok(pointer.properties.every((p: any) => p.value.value === null))
    const arrayPointers = make('int (*[2])[3]', zero('int (*)[3]'), [])
    assert.ok(arrayPointers.properties.every((p: any) => p.value.value === null))
    const matrix = make('int[2][3]', zero('int[3]'), [])
    assert.strictEqual(matrix.properties.length, 2)
    assert.ok(matrix.properties.every((p: any) => p.value.properties.length === 3))
    assert.ok(!converter.finish()._meta.clangBackend.unsupported.implicit_array_tail)
    const large = make('int[1000000]', zero('int'), [])
    assert.strictEqual(large.properties.length, 0)
    assert.strictEqual(large._meta.clangImplicitArrayTail.count, 1000000)
    const records = make('struct S[2]', zero('struct S'), [])
    assert.strictEqual(records.properties.length, 0)
    assert.strictEqual(records._meta.clangImplicitArrayTail.count, 2)
    assert.ok(!converter.finish()._meta.clangBackend.unsupported.implicit_array_tail)
  })

  it('preserves empty declarations, predefined names, constant choose expressions and aggregate array tails', () => {
    const source = path.join(directory, 'c-static-expressions.c')
    fs.writeFileSync(source, `struct Item { int value; };
      struct Item items[4] = {{1}};
      int marker;
      ;
      const char *current_name(void){ return __func__; }
      int chosen(void){ return __builtin_choose_expr(1, 11, 22); }
      int empty(void){ ; return 0; }`)
    const database = path.join(directory, 'c-static-expressions.compile.json')
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang', '-std=c99', '-c', source] }]))
    const report = path.join(directory, 'c-static-expressions.json')
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'c', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    const empty = walk(ast, 'Noop').filter(node => node._meta.emptyDeclaration)
    assert.ok(empty.length >= 1)
    const name = walk(ast, 'FunctionDefinition').find(fn => fn.id.name === 'current_name')
    const predefined = walk(name, 'Literal').find(node => node.value === 'current_name')
    assert.ok(predefined)
    assert.strictEqual(predefined._meta.clangPredefined, '__func__')
    const chosen = walk(ast, 'FunctionDefinition').find(fn => fn.id.name === 'chosen')
    assert.strictEqual(walk(chosen, 'ReturnStatement')[0].argument.value, 11)
    assert.strictEqual(walk(chosen, 'ReturnStatement')[0].argument._meta.clangChooseExpr.selected, 'true')
    const items = walk(ast, 'VariableDeclaration').find(node => node.id.name === 'items')
    assert.strictEqual(items.init.properties.length, 1)
    assert.strictEqual(items.init._meta.clangImplicitArrayTail.count, 3)
    assert.match(items.init._meta.clangImplicitArrayTail.elementType, /struct Item/)
    assert.strictEqual(ast._meta.clangBackend.status, 'converted')
    for (const key of ['EmptyDecl', 'PredefinedExpr', 'ChooseExpr', 'implicit_array_tail']) assert.strictEqual(ast._meta.clangBackend.unsupported[key], undefined)
  })

  it('lowers simple backward branches and preserves switch condition scope', () => {
    const source = path.join(directory, 'control-gaps.c')
    fs.writeFileSync(source, `int input(void); int step(int);
      int loop(int n){again: n=step(n); if(n>0) goto again; return n;}
      int selection(int x){switch(x){int x; case 1: x=input(); return x; default:return 0;}}
      int unsafe(int n){start: if(n--) goto start; return n;}
      int incoming(int n){if(n)goto again; again:n--;if(n>0)goto again;return n;}
      int unreachable(int n){switch(n){int x=input();case 1:return x;default:return 0;}}
      int arrays(void){int a[4]={1};int b[2][3]={{2}};return a[3]+b[1][2];}`)
    const database = source + '.compile.json', report = source + '.json'
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang', '-c', source] }]))
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'c', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    const fn = (name: string) => walk(ast, 'FunctionDefinition').find(node => node.id.name === name)
    const loop = walk(fn('loop'), 'WhileStatement')[0]
    assert.ok(loop?.isPostTest)
    assert.strictEqual(walk(loop, 'CallExpression').filter(call => call.callee.name === 'step').length, 1)
    assert.strictEqual(walk(fn('incoming'), 'WhileStatement').length, 0)
    const selection = fn('selection'), sw = walk(selection, 'SwitchStatement')[0]
    assert.ok(sw._meta.clangSwitchDeclarations)
    const declarations = walk(selection, 'VariableDeclaration').filter(node => !node._meta?.isParameter)
    assert.strictEqual(declarations[0].init.name, 'x')
    assert.strictEqual(declarations[1].id.name, 'x')
    assert.strictEqual(declarations[1].init, null)
    assert.strictEqual(ast._meta.clangBackend.unsupported.goto_control_flow, undefined)
    assert.ok(walk(ast, 'Noop').filter(node => node._meta.gotoKind).length >= 2)
    assert.strictEqual(ast._meta.clangBackend.unsupported.switch_pre_label_statement, 1)
    assert.ok(!ast._meta.clangBackend.unsupported.implicit_array_tail)
  })

  it('keeps unbraced, attributed, and nested switch targets without duplicating their calls', () => {
    const tree = dumpCpp('switch-shapes', `
      int key(); int work(); void step(); void next();
      int direct() { switch (key()) case 1: return work(); return 0; }
      int fallback(int n) { switch (n) default: return work(); }
      void hint(int n) { switch(n) { [[likely]] case 3: step(); break; [[unlikely]] default: next(); } }
      void nested(int n) { switch(n) { { step(); case 2: next(); break; } default: break; } }
      void control(int n) { switch(n) { top: step(); for (;n;) { next(); goto top; case 1: {} } work(); } }
      void loop(int n) { switch(n) { while(key()) { step(); case 1: next(); } work(); } }
      void single(int n) { switch(n) { if (key()) do { step(); case 4: next(); } while(0); work(); } }
      void separate(int x, int y) { switch(x) { case 2: { switch(y){case 3: step();} } } }
    `, 'c++20', [], true)
    const branch = (name: string) => walk(walk(tree, 'FunctionDefinition').find(fn => fn.id.name === name), 'SwitchStatement')[0]
    const calls = (name: string) => walk(branch(name), 'CallExpression').map(call => call.callee.name).sort()
    assert.deepStrictEqual(calls('direct'), ['key', 'work'])
    assert.deepStrictEqual(calls('fallback'), ['work'])
    assert.strictEqual(branch('direct').cases[0].test.value, 1)
    assert.strictEqual(branch('fallback').cases[0].test, null)
    assert.deepStrictEqual(calls('hint'), ['next', 'step'])
    assert.deepStrictEqual(branch('hint').cases.map((c: any) => c._meta.clangAttributes), [['LikelyAttr'], ['UnlikelyAttr']])
    assert.deepStrictEqual(calls('nested'), ['next', 'step'])
    const [holder, alternate, fallback] = branch('nested').cases
    assert.ok(holder._meta.clangSwitchPrefix && holder._meta.unreachable)
    assert.strictEqual(alternate._meta.cCaseOwner, 0)
    assert.strictEqual(alternate.test.value, 2)
    assert.strictEqual(alternate.body._meta.goto, walk(holder, 'LabeledStatement')[0].label.name)
    assert.strictEqual(fallback.test, null)
    assert.deepStrictEqual(calls('control'), ['next', 'step', 'work'])
    assert.deepStrictEqual(calls('loop'), ['key', 'next', 'step', 'work'])
    assert.ok(walk(branch('loop'), 'WhileStatement')[0]._meta.clangContainsCase)
    assert.strictEqual(branch('loop').cases[1].test.value, 1)
    assert.ok(walk(branch('control'), 'Noop').some(jump => jump._meta?.goto === 'top'))
    assert.ok(walk(branch('control'), 'LabeledStatement').some(label => label._meta?.clangNestedSwitchLabel))
    assert.deepStrictEqual(calls('single'), ['key', 'next', 'step', 'work'])
    assert.strictEqual(branch('single').cases[1].test.value, 4)
    assert.ok(walk(branch('single'), 'IfStatement')[0]._meta.clangContainsCase)
    assert.ok(walk(branch('single'), 'WhileStatement')[0]._meta.clangContainsCase)
    assert.strictEqual(tree._meta.clangBackend.unsupported.nested_switch_label_control_flow, 1)
    assert.strictEqual(branch('separate').cases.length, 1)
  })

  it('retains case clauses wrapped by ordinary labels and fills typedef array tails', () => {
    const source = path.join(directory, 'labelled-cases.c')
    fs.writeFileSync(source, `typedef long long Counter; typedef int *Pointer;
      int target(int); int inspect(int n){switch(n){outer:inner:case 0:case 2:target(n);break;case 1:goto outer;last:default:break;}return n;}
      struct Stats {Counter current[10];Counter peak[10];};
      struct Stats stats={{0},{0}};
      Pointer pointers[2]={0};`)
    const database = source + '.compile.json', report = source + '.json'
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang', '-c', source] }]))
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'c', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    const sw = walk(ast, 'SwitchStatement')[0]
    assert.strictEqual(sw.cases.length, 4)
    assert.deepStrictEqual(walk(sw, 'LabeledStatement').map(node => node.label.name), ['outer', 'inner', 'last'])
    assert.strictEqual(walk(sw, 'CallExpression').filter(node => node.callee.name === 'target').length, 1)
    assert.strictEqual(sw.cases[0].test.value, 0)
    assert.strictEqual(sw.cases[1].test.value, 2)
    const stats = walk(ast, 'VariableDeclaration').find(node => node.id.name === 'stats')
    for (const field of stats.init.properties) {
      assert.strictEqual(field.value.properties.length, 10)
      assert.ok(field.value.properties.every((item: any) => item.value.value === 0))
    }
    const pointers = walk(ast, 'VariableDeclaration').find(node => node.id.name === 'pointers')
    assert.strictEqual(pointers.init.properties.length, 2)
    assert.strictEqual(pointers.init.properties[1].value.value, null)
    assert.ok(!ast._meta.clangBackend.unsupported.implicit_array_tail)
    assert.ok(!ast._meta.clangBackend.unsupported.switch_pre_label_statement)
    assert.strictEqual(ast._meta.clangBackend.unsupported.goto_control_flow, undefined)
  })

  it('expands bounded GNU case ranges and retains unsupported nested label bodies', () => {
    const source = path.join(directory, 'switch-ranges.c')
    fs.writeFileSync(source, `int target(int); int range(int n){switch(n){case -2 ... 2:return target(n);default:return 0;}}
      int large(int n){switch(n){case 0 ... 10000:return target(n);default:return 0;}}
      int nested(int n){switch(n){case 0:{int local=3;case 1:return target(local);}default:return 0;}}`)
    const database = source + '.compile.json', report = source + '.json'
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang', '-c', source] }]))
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'c', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    const range = walk(ast, 'FunctionDefinition').find(fn => fn.id?.name === 'range')
    assert.deepStrictEqual(walk(range, 'CaseClause').map(clause => clause.test?.value), [-2, -1, 0, 1, 2, undefined])
    assert.strictEqual(walk(ast, 'CallExpression').filter(call => call.callee.name === 'target').length, 3)
    assert.strictEqual(ast._meta.clangBackend.unsupported.case_range_control_flow, 1)
    assert.strictEqual(ast._meta.clangBackend.unsupported.nested_switch_label_control_flow, 1)
    assert.ok(!ast._meta.clangBackend.unsupported.CaseStmt)
  })

  it('retains compiler-validated wide enumerator values without inventing dependent constants', () => {
    const source = path.join(directory, 'wide-enumerators.cpp')
    fs.writeFileSync(source, `enum Pixels { RGB=1, BGR=2, MASK=0xffff0000U, RGB2BGR=RGB|(BGR<<16), NEXT };
      enum class Narrow : unsigned char { Wrapped=(unsigned char)300 };
      enum class Huge : unsigned long long { Value=18446744073709551615ULL };
      template<int N> struct Dependent { enum { value=N+1 }; };
      unsigned read(){return RGB2BGR;}`)
    const database = source + '.compile.json', report = source + '.json'
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang++', '-std=c++17', '-c', source] }]))
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'cpp', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    const variables = walk(ast, 'VariableDeclaration')
    for (const [name, value] of [['MASK', 4294901760], ['RGB2BGR', 131073], ['NEXT', 131074], ['Wrapped', 44], ['Value', '18446744073709551615']]) {
      assert.strictEqual(variables.find(node => node.id.name === name)?.init.value, value, String(name))
    }
    assert.strictEqual(ast._meta.clangBackend.unsupported.dependent_enum_value, undefined)
  })

  it('models scalar value captures and simple inheritance while keeping complex cases partial', () => {
    const source = path.join(directory, 'capture-inheritance.cpp')
    fs.writeFileSync(source, `struct Base {int value;}; struct Derived:Base {}; struct Virtual:virtual Base {}; struct Hidden:Base {int value;}; struct Other {int other;}; struct Multiple:Base,Other {}; struct Chain:Virtual {};
      int f(int value){auto copy=[value](){return value;}; value=0;return copy();}`)
    const database = source + '.compile.json', report = source + '.json'
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang++', '-std=c++17', '-c', source] }]))
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'cpp', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    const derived = walk(ast, 'ClassDefinition').find(node => node.id.name === 'Derived')
    assert.strictEqual(derived.supers[0].name, 'Base')
    const lambda = walk(ast, 'FunctionDefinition').find(node => node._meta.cppLambda)
    assert.strictEqual(lambda._meta.cppLambda.captureSemantics, 'scalar_snapshot')
    assert.deepStrictEqual(lambda._meta.cppLambda.captures.map((capture: any) => capture.name), ['value'])
    assert.strictEqual(ast._meta.clangBackend.unsupported.cpp_baseclass_semantics, 3)
    const hidden = walk(ast, 'ClassDefinition').find(node => node.id.name === 'Hidden')
    assert.strictEqual(hidden.supers[0].name, 'Base')
    assert.strictEqual(walk(hidden,'VariableDeclaration')[0].id.name, '<field:Hidden::value>')
    assert.ok(!ast._meta.clangBackend.unsupported.lambda_capture_semantics)
  })

  it('resolves explicitly global bases without rebinding to a nearer namesake', () => {
    const ast = dumpCpp('global-base', `
      struct Parent { int root; };
      struct Abstract : virtual Parent {};
      namespace local {
        struct Parent { int nested; };
        struct Explicit : ::Parent { int f(){ return root; } };
        struct Near : Parent { int g(){ return nested; } };
        using Global = ::Parent;
        struct Alias : Global { int h(){ return root; } };
        struct Abstract { int nested; };
        struct Unknown : ::Abstract {};
      }
      namespace lib { struct Base { int x; }; }
      namespace project {
        namespace lib { struct Base { int y; }; }
        struct Far : ::lib::Base { int read(){return x;} };
        struct Close : lib::Base { int read(){return y;} };
      }`)
    const classes = walk(ast, 'ClassDefinition')
    const find = (name: string) => classes.find(n => n.id.name === name)
    for (const [name, parent, field] of [['Explicit','Parent','root'], ['Near','local::Parent','nested'],
      ['Alias','Parent','root'], ['Far','lib::Base','x'], ['Close','project::lib::Base','y']]) {
      const record = find(name)
      assert.deepStrictEqual(record.supers.map((n: any) => n.name), [parent], name)
      assert.strictEqual(record._meta.clangInheritance, 'single_nonvirtual')
      const read = walk(record,'MemberAccess').find(n => n.property.name === field)
      assert.strictEqual(read.object.type, 'ThisExpression')
    }
    // The global class's virtual base prevents a complete local summary.
    // This is not a license to bind local::Abstract instead.
    assert.deepStrictEqual(find('Unknown').supers, [])
    assert.strictEqual(find('Unknown')._meta.clangInheritanceGap, 'unresolved_base')
    assert.strictEqual(ast._meta.clangBackend.unsupported.cpp_baseclass_semantics, 2)
  })

  it('uses the selected overridden declaration through aliases, covariance and two base levels', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    const ast = dumpCpp('known-overrides', `
      namespace api { struct Token {}; }
      struct Root {
        int number;
        Root(int n) : number(n) {}
        virtual Root* self() { return this; }
        virtual api::Token* pass(api::Token* x) { return x; }
      };
      namespace api {
        struct First : Root {
          First(int n) : Root(n) {}
          First* self() override { return this; }
          Token* pass(Token* x) { return x; }
        };
      }
      using Alias = api::Token;
      struct Last : api::First {
        Last(int n) : First(n) {}
        Alias* pass(Alias* x) noexcept override { return x; }
      };
      void local(api::Token* x) {
        Last item(3);
        Root& base = item;
        (void)base.self();
        (void)base.pass(x);
      }
      Root* open(Root& base) { return base.self(); }`, 'c++17', [], true)
    const classes = walk(ast, 'ClassDefinition')
    const first = classes.find(n => n.id.name === 'First'), last = classes.find(n => n.id.name === 'Last')
    assert.deepStrictEqual([first, last].map(t => t.supers[0]?.name), ['Root', 'api::First'])
    assert.deepStrictEqual([first, last].map(t => walk(t, 'CallExpression')
      .find(c => c.callee._meta?.clangBaseConstructor)?.callee._meta.clangBaseConstructor), ['Root', 'api::First'])
    const calls = walk(ast, 'CallExpression').filter(c => ['pass','self'].includes(c.callee.property?.name))
    assert.deepStrictEqual(calls.map(c => c.callee._meta?.clangQualifiedMethod?.owner), ['api::First', 'Last', undefined])
    for (const c of calls.slice(0,2)) {
      assert.strictEqual(c.callee._meta.clangExactVirtual.receiver, 'Last')
      assert.strictEqual(c._meta.clangSameUnitMethod, c.callee._meta.clangQualifiedMethod.symbol)
      assert.notStrictEqual(c.callee._meta.clangExactVirtual.declared, c.callee._meta.clangExactVirtual.selected)
    }
    assert.strictEqual(ast._meta.clangBackend.unsupported.cpp_baseclass_semantics, undefined)
    assert.ok(ast._meta.clangBackend.unsupported.cpp_virtual_dispatch)
  })

  it('keeps distinct nonvirtual methods and copy operators without discarding base initialization', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    const ast = dumpCpp('hidden-nonvirtual', `
      struct Base {
        int n;
        Base(int x) : n(x) {}
        int read(bool alt = false) const { return alt ? 0 : n; }
      protected:
        Base& operator=(const Base&);
      };
      struct Mid : Base {
        Mid(int x) : Base(x) {}
      protected:
        Mid& operator=(const Mid&);
      };
      struct Leaf : Mid {
        Leaf(int x) : Mid(x) {}
        int read() const { return n + 1; }
      };
      int both() { Leaf v(3); Base& b = v; return b.read() + v.read(); }
      struct Conflict : Base { int read; };
      struct Data { int read; };
      struct HiddenField : Data { int read() const { return 0; } };
      struct Private : Base { static int read(); };`, 'c++17', [], true)
    const classes = walk(ast, 'ClassDefinition')
    const get = (name: string) => classes.find(c => c.id.name === name)
    for (const [owner, base, name] of [['Mid', 'Base', 'operator='], ['Leaf', 'Mid', 'read']]) {
      const t = get(owner)
      assert.deepStrictEqual(t.supers.map((s: any) => s.name), [base])
      const [info] = t._meta.clangHiddenMethods
      assert.strictEqual(info.name, name)
      assert.notStrictEqual(info.inherited, info.declared)
      const call = walk(t, 'CallExpression').find(c => c.callee._meta?.clangBaseConstructor === base)
      assert.strictEqual(call.callee.object.type, 'SuperExpression')
      assert.strictEqual(call.arguments[0].name, 'x')
    }
    const info = get('Leaf')._meta.clangHiddenMethods[0]
    const calls = walk(ast, 'CallExpression').filter(c => c.callee.property?.name === 'read')
    assert.strictEqual(calls.length, 2)
    assert.strictEqual(calls.find(c => c.callee.object.name === 'b').callee._meta.clangDirectMethod, info.inherited)
    assert.strictEqual(calls.find(c => c.callee.object.name === 'v').callee._meta.clangDirectMethod, info.declared)
    for (const name of ['Conflict', 'HiddenField', 'Private']) assert.strictEqual(get(name)._meta.clangInheritanceGap, 'hidden_member')
  })

  it('does not merge unrelated overloads with identically spelled nested names', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    const ast = dumpCpp('distinct-overloads', `
      struct Base {
        using Value = int;
        virtual int read(Value) { return 1; }
      };
      struct Separate : Base {
        using Value = long;
        virtual int read(Value) { return 2; }
      };
      struct Hidden : Base {
        using Value = short;
        int read(Value) { return 3; }
      };
      int local() { Separate x; Base &b = x; return b.read(2); }`, 'c++17', [], true)
    for (const name of ['Separate', 'Hidden']) {
      const t = walk(ast, 'ClassDefinition').find(n => n.id.name === name)
      assert.strictEqual(t._meta.clangInheritanceGap, 'hidden_member')
    }
    const call = walk(ast, 'CallExpression').find(c => c.callee?.property?.name === 'read')
    assert.ok(!call.callee._meta.clangExactVirtual)
    assert.strictEqual(ast._meta.clangBackend.unsupported.cpp_baseclass_semantics, 2)
  })

  it('selects a virtual override only for an exact local receiver, including a reference upcast', () => {
    const types = `
      struct A { virtual int read(int n) const {return n + 1;} };
      struct B : A { int read(int n) const override {return n + 2;} };
      struct C : B {};
      int local() {
        C item;
        const A &view = item;
        return view.read(3);
      }`
    const exact = dumpCpp('known-receiver', types)
    const [call] = walk(exact, 'CallExpression')
    assert.strictEqual(call.callee._meta.clangExactVirtual.receiver, 'C')
    assert.strictEqual(call.callee._meta.clangQualifiedMethod.owner, 'B')
    assert.strictEqual(call._meta.clangSameUnitMethod, call.callee._meta.clangQualifiedMethod.symbol)
    assert.strictEqual(exact._meta.clangBackend.unsupported.cpp_virtual_dispatch, undefined)
    const mixed = dumpCpp('mixed-receivers', types + 'int unknown(A &input) { return input.read(1); }')
    assert.strictEqual(walk(mixed, 'CallExpression').filter(n => n.callee._meta.clangExactVirtual).length, 1)
    assert.strictEqual(mixed._meta.clangBackend.unsupported.cpp_virtual_dispatch, 1)
  })

  it('separates hidden scalar fields by declaration, including explicitly qualified reads', () => {
    const ast = dumpCpp('field-slots', `
      namespace model {
        struct Root { int number = 1; };
        struct Next : Root { int number = 2; };
      }
      int select() {
        model::Next item;
        item.number = 7;
        return item.Root::number;
      }`)
    const fields = walk(ast, 'VariableDeclaration').map(n => n.id)
    const original = fields.find(n => n.name === 'number')
    const introduced = fields.find(n => n._meta?.clangFieldSpelling === 'number')
    assert.strictEqual(introduced.name, '<field:model::Next::number>')
    assert.notStrictEqual(original._meta.clangDeclarationId, introduced._meta.clangDeclarationId)
    assert.strictEqual(walk(ast,'AssignmentExpression')[0].left.property.name, introduced.name)
    assert.strictEqual(walk(ast,'ReturnStatement')[0].argument.property.name, original.name)
    assert.strictEqual(ast._meta.clangBackend.unsupported.cpp_baseclass_semantics, undefined)
  })

  it('matches top-level const on by-value overrides while preserving pointee and method qualifiers', () => {
    const code = `
      enum class Label { Run };
      struct Base {
        bool enabled;
        explicit Base(bool b): enabled(b) {}
        virtual void tick(const Label) {}
        virtual void tick(const Label*) {}
        virtual void read() const {}
      };
      struct Step : Base { Step():Base(false){} void tick(Label) override {} };
      struct Pointer : Base { Pointer():Base(false){} void tick(Label*) {} };
      struct Method : Base { Method():Base(false){} void read() {} };`
    for (const mode of ['auto', 'off'] as const) {
      const tree = dumpLanguage('override-by-value-' + mode, code, 'cpp', 'c++17', [], true, mode)
      const cls = (name: string) => walk(tree, 'ClassDefinition').find(c => c.id?.name === name)
      assert.strictEqual(cls('Step')._meta.clangInheritance, 'single_nonvirtual')
      const constructors = walk(cls('Step'), 'MemberAccess').filter(m => m._meta.clangBaseConstructor)
      assert.deepStrictEqual(constructors.map(m => m._meta.clangBaseConstructor), ['Base'])
      for (const name of ['Pointer', 'Method'])
        assert.strictEqual(cls(name)._meta.clangInheritanceGap, 'hidden_member')
    }
  })

  it('distinguishes virtual overrides from name hiding and preserves unresolved constructor diagnostics', () => {
    const source = path.join(directory, 'override-and-construct.cpp')
    fs.writeFileSync(source, `struct Base {virtual int f(int) const=0;};
      struct Good:Base {int f(int) const override{return 1;}};
      struct Hidden:Base {int f(double) const{return 2;}};
      struct Plain {int x; bool b; int *p;}; struct Zero:Plain {Zero():Plain(){}};
      struct Defaulted {int x; Defaulted()=default;}; struct ZeroDefaulted:Defaulted {ZeroDefaulted():Defaulted(){}};
      struct Multi {Multi();Multi(int);}; struct Child:Multi {Child():Multi(1){}};
      struct Generic {template<class T> Generic(T){} }; struct ViaTemplate:Generic {ViaTemplate():Generic(1){}};
      struct Deleg {Deleg():Deleg(0){} Deleg(int){} };`)
    const database = source + '.compile.json', report = source + '.json'
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang++', '-std=c++17', '-c', source] }]))
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'cpp', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    const classes = walk(ast, 'ClassDefinition')
    assert.strictEqual(classes.find(n => n.id.name === 'Good').supers[0].name, 'Base')
    assert.deepStrictEqual(classes.find(n => n.id.name === 'Hidden').supers, [])
    assert.strictEqual(classes.find(n => n.id.name === 'Hidden')._meta.clangInheritanceGap, 'hidden_member')
    assert.strictEqual(ast._meta.clangBackend.unsupported.cpp_baseclass_semantics, 1)
    const childClass = classes.find(n => n.id.name === 'Child')
    const call = walk(childClass, 'CallExpression').find(n => n.callee._meta?.clangBaseConstructor === 'Multi')
    const prototype = walk(classes.find(n => n.id.name === 'Multi'), 'Noop')
      .find(n => n._meta?.clang?.type === 'void (int)')
    assert.ok(prototype?._meta.clang.mangledName)
    assert.strictEqual(call.callee._meta.clangConstructorSymbol, prototype._meta.clang.mangledName)
    assert.strictEqual(call.callee.object.type, 'SuperExpression')
    assert.strictEqual(call.arguments[0].value, 1)
    assert.strictEqual(walk(childClass, 'NewExpression').length, 0)
    assert.ok(walk(classes.find(n => n.id.name === 'ViaTemplate'), 'NewExpression').length)
    const zeroed = walk(classes.find(n => n.id.name === 'Zero'), 'AssignmentExpression')
    assert.deepStrictEqual(zeroed.map(n => [n.left.property.name, n.right.value]), [['x', 0], ['b', false], ['p', null]])
    assert.strictEqual(walk(classes.find(n => n.id.name === 'ZeroDefaulted'), 'AssignmentExpression')[0].right.value, 0)
    const delegated = walk(classes.find(n => n.id.name === 'Deleg'), 'CallExpression')[0]
    assert.strictEqual(delegated.callee.object.type, 'ThisExpression')
    assert.ok(delegated.callee._meta.clangConstructorSymbol)
    assert.strictEqual(ast._meta.clangBackend.unsupported.base_or_delegating_constructor, 1)
  })

  it('binds only direct scalar element lvalues, preserving the evaluated index and excluding temporary copies', () => {
    const ast = dumpCpp('local-element-bindings', `
      struct Cells {
        int data[3];
        int& ref(int i) { return data[i]; }
        int copy(int i) { return data[i]; }
        int& other(int i);
      };
      void save(Cells &v, int *p, int i, volatile int *q) {
        auto &direct = p[i++];
        auto &method = v.ref(i);
        auto value = p[i];
        const int &temporary = v.copy(i);
        const double &converted = p[i];
        auto &unproved = v.other(i);
        auto &observed = q[i];
        static int &persistent = p[i];
        direct = method;
      }`)
    const save = walk(ast, 'FunctionDefinition').find(f => f.id.name === 'save')
    const locals = walk(save.body, 'VariableDeclaration')
    assert.strictEqual(locals.length, 8)
    assert.deepStrictEqual(locals.filter(v => v._meta.clangElementReference).map(v => v.id.name), ['direct', 'method'])
    assert.strictEqual(locals[0].init.type, 'MemberAccess')
    assert.strictEqual(walk(save.body, 'UnaryExpression').filter(n => n.operator === '++').length, 1)
    assert.strictEqual(locals[1].init.type, 'CallExpression')
    const [write] = walk(save.body, 'AssignmentExpression')
    assert.strictEqual(write.left._meta.clangDeclarationId, locals[0].id._meta.clangDeclarationId)
    assert.strictEqual(write.right._meta.clangDeclarationId, locals[1].id._meta.clangDeclarationId)
  })

  it('distinguishes scalar storage from snapshots and conversion temporaries in both Clang exports', () => {
    const code = `
      struct Item { char *slot; };
      char *value();
      void read(char *const &live, char *&slot, char *snapshot, int &&moved) {}
      void example(char *p, char **q, Item &box, char *volatile &changing) {
        auto &field=box.slot;
        auto &next=field;
        auto &indirect=*q;
        auto &parenthesized=(box.slot);
        auto copy=box.slot;
        const auto &live=box.slot;
        char *const &temporary=value();
        char *volatile &device=changing;
        const long &converted=42;
        read(p,p,p,0);
        read(value(),p,p,0);
      }`
    for (const mode of ['auto', 'off'] as const) {
      const tree = dumpLanguage('bound-storage-' + mode, code, 'cpp', 'c++17', [], true, mode)
      const [read, example] = walk(tree, 'FunctionDefinition')
      assert.deepStrictEqual(read.parameters.map((v: any) =>
        [!!v._meta.clangWritableReference, !!v._meta.clangReadOnlyReference]),
        [[false,true], [true,false], [false,false], [false,false]])
      const locals = walk(example.body, 'VariableDeclaration')
      assert.deepStrictEqual(locals.filter(v => v._meta.clangStorageReference).map(v => v.id.name),
        ['field','next','indirect','parenthesized','live'])
      const calls = walk(example.body, 'CallExpression').filter(c => c.callee.name === 'read')
      assert.deepStrictEqual(calls.map(c => !!c.arguments[0]._meta.clangReadOnlyLvalue), [true,false])
      assert.strictEqual(walk(example.body, 'CallExpression').filter(c => c.callee.name === 'value').length, 2)
    }
  })

  it('keeps ordinary constructors separate from a compiler-selected trivial copy', () => {
    const code = `
      struct Holder {
        int n;
        explicit Holder(int a):n(a){}
        explicit Holder(int *p):n(*p){}
      };
      struct Tailored { int n; Tailored(const Tailored& other):n(0){} };
      struct Vol { volatile int v; };
      void read(int *p, Tailored custom, Vol v){
        Holder a(12), b(p), c=b;
        Tailored d=custom;
        Vol e=v;
      }`
    for (const mode of ['auto','off'] as const) {
      const tree = dumpLanguage('constructed-copy-' + mode, code, 'cpp', 'c++17', [], true, mode)
      const fn = walk(tree,'FunctionDefinition').find(f => f.id?.name === 'read')
      const init = (name: string) => walk(fn.body, 'VariableDeclaration').find(n => n.id.name === name).init._meta
      assert.ok(init('a').clangConstructorSymbol && init('b').clangConstructorSymbol)
      assert.notStrictEqual(init('a').clangConstructorSymbol, init('b').clangConstructorSymbol)
      assert.strictEqual(init('c').clangTrivialCopy, 'copy')
      for (const name of ['a','b','d','e']) assert.strictEqual(init(name).clangTrivialCopy, undefined)
    }
  })

  it('identifies only proven implicit copies and moves of scalar aggregates', () => {
    const code = `
      struct Simple { char *x, *y; };
      struct Complex { Simple child; };
      struct HasRef { int &x; };
      struct User { char *p; User(const User &v):p(nullptr){} };
      struct Base { int n; };
      struct Derived : Base { int n; };
      union Overlap { int n; char *p; };
      Simple forward_value(Simple input){return input;}
      void use(Simple s, Complex c, HasRef r, User u, Derived d, Overlap o) {
        Simple copy=s; Complex nested=c; HasRef alias=r; User custom=u; Derived inherited=d; Overlap shared=o;
        forward_value(s);
      }`
    for (const mode of ['auto', 'off'] as const) {
      const tree = dumpLanguage('implicit-snapshot-' + mode, code, 'cpp', 'c++17', [], true, mode)
      const fn = (name: string) => walk(tree,'FunctionDefinition').find(v => v.id?.name === name)
      const locals = walk(fn('use').body,'VariableDeclaration')
      assert.strictEqual(locals.length,6)
      assert.deepStrictEqual(locals.filter(v => v.init?._meta.clangTrivialCopy).map(v => v.id.name), ['copy'])
      assert.strictEqual(locals[0].init.type, 'NewExpression')
      const [call] = walk(fn('use').body, 'CallExpression')
      assert.strictEqual(call.arguments[0]._meta.clangTrivialCopy, 'copy')
      assert.strictEqual(walk(fn('forward_value').body, 'NewExpression')[0]._meta.clangTrivialCopy, 'move')
    }
  })

  it('keeps the integer promotion of a C++ boolean separate from its truth conversion', () => {
    const code = `int result(int x, bool y) { int a = !x, b = y, c = x; return a+b+c; }`
    for (const mode of ['auto', 'off'] as const) {
      const tree = dumpLanguage('bool-value-' + mode, code, 'cpp', 'c++17', [], true, mode)
      const body = walk(tree, 'FunctionDefinition').find(f => f.id?.name === 'result').body
      const variables = walk(body, 'VariableDeclaration')
      assert.deepStrictEqual(variables.filter(v => v.init?._meta.clangBooleanToInteger).map(v => v.id.name), ['a', 'b'])
      assert.strictEqual(variables[0].init.expression.argument._meta.clangIntegralToBoolean, true)
      assert.strictEqual(variables[0].init.expression.operator, '!')
      assert.strictEqual(variables[1].init.expression.name, 'y')
      assert.strictEqual(variables[2].init.name, 'x')
    }
  })

  it('proves reference origins on concrete function template instances only', () => {
    const code = `
      template<class T> T& element(T& v) { return v; }
      template<class T> T copy(T& v) { return v; }
      template<class T> T& other(T&) { static T unrelated{}; return unrelated; }
      void use(int& n) {
        int& ref = element(n);
        int value = copy(n);
        int& independent = other(n);
      }`
    for (const mode of ['auto', 'off'] as const) {
      const tree = dumpLanguage('template-origin-' + mode, code, 'cpp', 'c++17', [], true, mode)
      const defs = walk(tree, 'FunctionDefinition')
      const concrete = defs.find(f => f.id?.name === 'element' && f.parameters[0]._meta.clangWritableReference)
      assert.ok(concrete)
      assert.deepStrictEqual(defs.filter(f => f._meta.clangReferenceResult).map(f => f._meta.clang.id),
        [concrete._meta.clang.id])
      const calls = walk(defs.find(f => f.id?.name === 'use').body, 'CallExpression')
      assert.deepStrictEqual(calls.map(n => n._meta.clangReferenceResult), ['parameter', undefined, undefined])
      assert.strictEqual(calls[0].callee._meta.clangDeclarationId, concrete._meta.clang.id)
    }
  })

  it('distinguishes direct, selected and displaced returned elements without substituting a fixed index', () => {
    const code = `
      char *&slot(int, char **);
      char *get(int i, char **p) { return p[i]; }
      char *&choose(int i, char **p) { return i ? p[1] : p[0]; }
      char *&shifted(int i, char **p) { return p[i+1]; }
      void use(char **p) {
        int n=0;
        char *&cell=slot(n++,p);
        slot(1,p)=get(0,p);
        choose(n,p)=nullptr;
        shifted(n,p)=nullptr;
      }
      char *&slot(int k, char **v) { return v[k]; }`
    for (const mode of ['auto','off'] as const) {
      const tree = dumpLanguage('return-index-' + mode, code, 'cpp', 'c++17', [], true, mode)
      const fn = (name: string) => walk(tree, 'FunctionDefinition').find(v => v.id?.name === name)
      assert.strictEqual(fn('get').returnType.type, 'PointerType')
      assert.strictEqual(fn('slot').returnType._meta.clangReference, 'lvalue')
      const use = fn('use')
      const calls = walk(use.body,'CallExpression')
      assert.strictEqual(calls.length, 5)
      assert.deepStrictEqual(calls.filter(c => c._meta.clangArrayResult).map(c => c.callee.name), ['slot','slot'])
      assert.deepStrictEqual(calls[0]._meta.clangArrayResult,{base:1,index:0})
      assert.ok(walk(use.body, 'VariableDeclaration').find(v => v.id.name === 'cell')._meta.clangElementReference)
      assert.strictEqual(walk(use.body, 'UnaryExpression').filter(v => v.operator === '++').length, 1)
      for (const [name, origin] of [['choose', 'conditional'], ['shifted', 'element']]) {
        assert.strictEqual(fn(name)._meta.clangReferenceResult, origin)
        const call = calls.find(c => c.callee.name === name)
        assert.strictEqual(call._meta.clangReferenceResult, origin)
        assert.strictEqual(call._meta.clangLvalueCall, true)
        assert.strictEqual(call._meta.clangArrayResult, undefined)
      }
      assert.strictEqual(walk(fn('choose').body, 'ConditionalExpression').length, 1)
      assert.strictEqual(walk(fn('shifted').body, 'BinaryExpression').filter(n => n.operator === '+').length, 1)
      assert.strictEqual(tree._meta.clangBackend.unsupported.assignment_location_semantics, undefined)
    }
  })

  it('binds constructors through record aliases and concrete member templates by declaration', () => {
    const code = `
      enum Mode { Primary, Secondary };
      template<Mode Which> struct Layer {
        template<class T> struct View {
          T *ptr;
          View(T *p) : ptr(p) {}
          T &cell(int i) { return ptr[i]; }
        };
        template<class V> void fill(V &v) { v.cell(0) = 6; }
      };
      using First = Layer<Primary>::View<int>;
      using Second = Layer<Secondary>::View<int>;
      struct Expose : Layer<Primary> { using Layer::fill; };
      struct Generic { template<class T> Generic(T *) {} };
      using Alias = Generic;
      void demo(int *a, int *b) {
        First x(a);
        Second y(b);
        Alias z(a);
        Expose obj;
        obj.fill(x);
        obj.fill(y);
      }
    `
    for (const mode of ['auto', 'off'] as const) {
      const tree = dumpLanguage('bound-record-' + mode, code, 'cpp', 'c++17', [], true, mode)
      const definitions = walk(tree, 'FunctionDefinition')
      const demo = definitions.find(v => v.id?.name === 'demo')
      const vars = walk(demo.body, 'VariableDeclaration')
      const ctor = (name: string) => vars.find(v => v.id.name === name).init._meta.clangConstructorSymbol
      assert.ok(ctor('x') && ctor('y'))
      assert.notStrictEqual(ctor('x'), ctor('y'))
      assert.strictEqual(ctor('z'), undefined)
      for (const key of ['x', 'y']) {
        const body = definitions.filter(v => v._meta?.isConstructor && v._meta.clang?.mangledName === ctor(key))
        assert.strictEqual(body.length, 1)
      }
      const calls = walk(demo.body, 'CallExpression').filter(v => v.callee?.property?.name === 'fill')
      assert.strictEqual(calls.length, 2)
      const selected = calls.map(c => c._meta?.clangSameUnitMethod)
      assert.ok(selected[0] && selected[1] && selected[0] !== selected[1])
      for (const call of calls) {
        assert.strictEqual(call.callee._meta.clangDirectMethod, call._meta.clangSameUnitMethod)
        assert.strictEqual(definitions.filter(v =>
          v._meta?.clangSameUnitMethodDefinition === call._meta.clangSameUnitMethod).length, 1)
      }
    }
  })

  it('distinguishes a proven row from a byte view and declines unrelated storage', () => {
    const code = `
      int *outside;
      int &row(int *p,int x,int y,int w) { return p[x+y*w]; }
      int &via(int *p,int x,int y,int w) { int *s=p+y*w; int *t=s+x; return *t; }
      int &bytes(char *p,int n) { int *t=(int*)(p+n); return *t; }
      int &direct(unsigned char *p,int n) { return *reinterpret_cast<int*>(p+n*sizeof(int)); }
      int &other(int *p) { int *q=outside; return *q; }
      int &changed(int *p,int &x) { int *q=p+x++; return *q; }
      int &cut(int *p,int x) { int *q=p+(unsigned char)x; return *q; }
      int &skipped(int *p,int *s) { int *q=p; int *r=s; return *r; }
      int &noisy(int *p,volatile int x) { int *q=p+x; return *q; }
      int &drop(const char *p) { int *q=(int*)p; return *q; }
      void update(int *p,char *b,int n) {
        row(p,n,1,3)=2; via(p,n,1,3)=3; bytes(b,n)=4;
      }`
    for (const mode of ['auto','off'] as const) {
      const tree = dumpLanguage('offset-proof-' + mode, code, 'cpp', 'c++17', [], true, mode)
      const meta = (name: string) => walk(tree, 'FunctionDefinition').find(f => f.id.name === name)._meta
      assert.strictEqual(meta('row').clangReferenceResult, 'element')
      assert.strictEqual(meta('via').clangReferenceResult, 'pointee')
      assert.strictEqual(meta('via').clangReturnedPointee, 'typed')
      for (const name of ['direct', 'bytes']) {
        assert.strictEqual(meta(name).clangReturnedPointee, 'byte-view')
        assert.strictEqual(meta(name).clangReferenceResult, undefined)
      }
      for (const name of ['other','changed','cut','skipped','noisy','drop']) {
        assert.strictEqual(meta(name).clangReturnedPointee, undefined, name)
        assert.strictEqual(meta(name).clangReferenceResult, undefined, name)
      }
      assert.strictEqual(tree._meta.clangBackend.unsupported.assignment_location_semantics, 1)
    }
  })

  it('retains byte units only for an associated field with compatible pointer assignment', () => {
    const code = `
      typedef unsigned char Unit;
      struct Row { Unit *data; int step; };
      struct Twin { Unit *data; };
      struct Block { unsigned short *data; };
      int *locate(struct Row r) { return (int*)(r.data+(&r)->step); }
      int *unknown(struct Twin r) { return (int*)(r.data+1); }
      int *words(struct Block r) { return (int*)(r.data+2); }
      void setup(struct Row *r, unsigned char *p) { r->data=p; }
      struct Row *address(struct Row *r) { return r; }
    `
    for (const mode of ['auto','off'] as const) {
      const tree = dumpLanguage('field-unit-' + mode, code, 'cpp', 'c++17', [], true, mode)
      const named = (name: string) => walk(tree, 'FunctionDefinition').find(f => f.id.name === name)
      const cast = (name: string) => walk(named(name), 'CastExpression').find(c => c._meta.clang.type === 'int *')
      assert.strictEqual(cast('locate')._meta.clangByteAlias, 'Unit *')
      for (const name of ['unknown','words']) {
        assert.strictEqual(cast(name)._meta.clangByteAlias, undefined)
        assert.strictEqual(cast(name)._meta.clangElementBytes, undefined)
      }
      assert.strictEqual(walk(named('locate'), 'ReferenceExpression')[0]._meta.clangDirectReceiver, true)
    }
  })

  it('distinguishes ordinary field updates from bitfields, volatile fields and overloaded address-of', () => {
    const code = `
      struct Fields { int count; unsigned int bits:3; volatile int state; };
      struct View { Fields *operator&(); };
      int run(Fields &f, View &v) {
        f.bits++; ++f.state; --f.count;
        Fields *address=&f;
        return (&f)->count + (&v)->count + address->count;
      }
    `
    for (const mode of ['auto','off'] as const) {
      const tree = dumpLanguage('field-write-' + mode, code, 'cpp', 'c++17', [], true, mode)
      const updates = walk(tree, 'UnaryExpression').filter(n => n._meta?.clangIntegerFieldUpdate)
      assert.deepStrictEqual(updates.map(n => n.argument.property.name), ['count'])
      assert.strictEqual(walk(tree, 'ReferenceExpression').filter(n => n._meta?.clangDirectReceiver).length, 1)
      assert.ok(walk(tree, 'CallExpression').some(n => n._meta?.clang?.kind === 'CXXOperatorCallExpr'))
    }
  })

  it('retains integer aliases per expression across nested scopes without losing qualifiers', () => {
    const code = `
      typedef unsigned int Count;
      typedef Count Index;
      typedef volatile long Sample;
      typedef double Rate;
      int choose(int *data, Index n, Sample signal, Rate rate) {
        int a=data[n-1];
        {
          typedef long Index;
          Index k=1;
          a+=data[k-1];
        }
        a+=(int)(rate+rate);
        return a+(int)signal;
      }
    `
    for (const lang of ['c','cpp'] as const) for (const mode of ['auto','off'] as const) {
      const tree = dumpLanguage('integer-scope-' + mode, code, lang, lang === 'c' ? 'c11' : 'c++17', [], true, mode)
      const arithmetic = walk(tree,'BinaryExpression')
      const sub = arithmetic.filter(e => e.operator === '-').map(e => e._meta.clang)
      assert.deepEqual(sub.map(c => c.type), ['Index','Index'])
      assert.deepEqual(sub.map(c => c.integerType).sort(), ['long','unsigned int'])
      const ids = walk(tree,'Identifier')
      assert.ok(ids.some(i => i.name === 'signal' && i._meta?.clang?.integerType === 'volatile long'))
      assert.ok(ids.some(i => i.name === 'rate' && i._meta?.clang?.type === 'Rate'))
      assert.ok(ids.every(i => i.name !== 'rate' || !i._meta?.clang?.integerType))
    }
  })

  it('keeps literal tables compact and retains narrowing casts that can change values', () => {
    const code = `
      static const unsigned short words[]={127,128,32768,65535u};
      static const unsigned char bytes[]={128,255};
      static const short values[]={128,32767};
      unsigned char truncate(unsigned n) { unsigned char b=n; return b; }
      unsigned char over(void) { return 256; }
      int get(void) { return words[1]+bytes[1]+values[0]; }
    `
    for (const mode of ['auto','off'] as const) {
      const tree = dumpLanguage('literal-bounds-' + mode, code, 'c', 'c11', [], true, mode)
      const decls = walk(tree, 'VariableDeclaration')
      for (const [name, values] of [['words',[127,128,32768,65535]],['bytes',[128,255]],['values',[128,32767]]]) {
        const entries = decls.find(d => d.id.name === name).init.properties
        assert.ok(entries.every((item: any) => item.value.type === 'Literal'))
        assert.deepStrictEqual(entries.map((item: any) => item.value.value), values)
      }
      const casts = walk(tree, 'CastExpression').filter(c => c._meta.clang.type === 'unsigned char')
      assert.strictEqual(casts.length, 2)
      assert.ok(casts.some(c => c.expression.value === 256))
    }
  })

  it('separates compiler data models for the same source and ignores user size macros', async function () {
    const driver = spawnSync('clang', ['--version'], { encoding: 'utf8' })
    const read = (flag: string) => scalarLayoutFor({ compilerId: driver.stdout, context: {
      argv: ['clang',flag,'-D__SIZEOF_LONG__=2','-c','a.c'], language: 'c',
      directory, sourceFile: path.join(directory,'a.c'),
    } } as any)
    const target = await read('--target=x86_64-unknown-linux-gnu')
    if (!target) this.skip() // A wrapper cannot establish a stable driver identity.
    assert.strictEqual(target.bytes.get('long'), 8)
    const small = await read('--target=i386-unknown-linux-gnu')
    assert.strictEqual(small?.bytes.get('long'), 4)
    assert.strictEqual(await read('--target=x86_64-unknown-linux-gnu'), target)
    assert.strictEqual(await read('-unknown-flag'), undefined)
    assert.strictEqual(parseScalarLayout('#define __CHAR_BIT__ 8\n'), undefined)
    assert.strictEqual(parseScalarLayout('#define __clang__ 1\n#define __CHAR_BIT__ 8\n#define __CHAR_BIT__ 16\n'), undefined)
  })

  it('keeps sizeof, byte widths and unsigned narrowing distinct in the C tree', () => {
    const code = `void store(char *p, unsigned long n, int v) {
      unsigned char small=n;
      *(long*)(p+small)=v;
      *(int*)(p+sizeof(int))=(unsigned char)n;
    }`
    for (const mode of ['auto','off'] as const) {
      const tree = dumpLanguage('scalar-layout-' + mode, code, 'c', 'c11', [], true, mode)
      const casts = walk(tree, 'CastExpression')
      const widths = casts.map(c => c._meta.clangIntegerCast).filter(c => c?.unsigned).map(c => c.bits)
      const sizes = walk(tree, 'CallExpression').filter(c => c.callee.name === 'sizeof')
      assert.strictEqual(sizes.length, 1)
      const bytes = sizes[0]._meta.clangSizeBytes
      if (!bytes) {
        assert.ok(casts.every(c => !c._meta.clangElementBytes && !c._meta.clangIntegerCast))
        continue
      }
      assert.strictEqual(widths.length, 2)
      assert.strictEqual(widths[0], widths[1])
      assert.strictEqual(casts.find(c => c._meta.clang.type === 'int *')._meta.clangElementBytes, bytes)
      assert.ok(casts.find(c => c._meta.clang.type === 'long *')._meta.clangElementBytes >= bytes)
    }
  })

  it('requires a proven reference origin and separates an alias from a converted temporary', () => {
    const code = `
      struct Box { int first, second; };
      int &same(int &n);
      int &relay(int &x) { return same(x); }
      int &same(int &n) { return n; }
      int &member(Box &b) { return b.second; }
      int &deref(int *p) { return *p; }
      int &one(int *p) { return p[1]; }
      int &external(int &);
      int &unknown(int &a) { return external(a); }
      int &cycle(int &);
      int &again(int &a) { return cycle(a); }
      int &cycle(int &a) { return again(a); }
      int &narrow(int *p,int i) { return p[(unsigned char)i]; }
      int &changing(int *p,int &k) { ++k; return p[k]; }
      int &other(int &n) { static int saved=n; return saved; }
      void use(int &n, Box &b, int *p) {
        const int &live=relay(n);
        const long &copy=relay(n);
        relay(n)=0; member(b)=1; deref(p)=2; one(p)=3;
        external(n)=4; unknown(n)=5; cycle(n)=6; narrow(p,n)=7; changing(p,n)=8; other(n)=9;
      }`
    for (const mode of ['auto','off'] as const) {
      const tree = dumpLanguage('origins-' + mode, code, 'cpp', 'c++17', [], true, mode)
      const use = walk(tree, 'FunctionDefinition').find(v => v.id?.name === 'use')
      const locals = walk(use.body, 'VariableDeclaration')
      assert.strictEqual(locals.find(v => v.id.name === 'live')._meta.clangStorageReference, true)
      assert.strictEqual(locals.find(v => v.id.name === 'copy')._meta.clangStorageReference, undefined)
      const targets = walk(use.body, 'AssignmentExpression').map(n => n.left)
      assert.deepStrictEqual(targets.map(t => t._meta.clangReferenceResult), [
        'forward', 'field', 'pointee', 'element', undefined, undefined, undefined, undefined, undefined, undefined,
      ])
      for (const t of targets.slice(4)) assert.strictEqual(t._meta.clangArrayResult, undefined)
      assert.strictEqual(tree._meta.clangBackend.unsupported.assignment_location_semantics, 6)
    }
  })

  it('keeps local lvalue references on the original scalar storage without merging copies or shadowed names', () => {
    const ast = dumpCpp('scalar-references', `
      int use(int input) {
        int n = input;
        auto &alias = n;
        auto copy = n;
        alias = 7;
        copy = 8;
        return alias;
      }
      void shadow() { int n = 1; int &alias = n; { int n = 0; alias = 3; } }
      void temporary() { const int &result = 3; int n = result; }`)
    const [use, shadow, temporary] = walk(ast, 'FunctionDefinition')
    const [n, alias, copy] = walk(use.body, 'VariableDeclaration')
    const [write, independent] = walk(use, 'AssignmentExpression')
    assert.ok(alias._meta.clangReferenceTarget)
    assert.strictEqual(alias._meta.clangReferenceTarget, n.id._meta.clangDeclarationId)
    assert.strictEqual(write.left.name, 'n')
    assert.strictEqual(write.left._meta.clangBindingId, alias.id._meta.clangDeclarationId)
    assert.strictEqual(walk(use, 'ReturnStatement')[0].argument.name, 'n')
    assert.strictEqual(independent.left.name, copy.id.name)
    assert.strictEqual(walk(shadow, 'AssignmentExpression')[0].left.name, 'alias')
    assert.ok(!walk(temporary, 'VariableDeclaration')[0]._meta.clangReferenceTarget)
  })

  it('separates the implicit receiver from explicit arguments for functors and user conversions', () => {
    const ast = dumpCpp('callable-receivers', `
      struct Adder {
        int base;
        int operator()(int value) const { return base + value; }
        operator int() const { return base; }
      };
      int use() { Adder a{7}; int first = a(3); int second = a; return first + second; }`)
    const methods = walk(ast, 'FunctionDefinition')
    const calls = walk(methods.find(f => f.id.name === 'use'), 'CallExpression')
    assert.deepStrictEqual(calls.map(c => c.callee.property.name), ['operator()', 'operator int'])
    assert.deepStrictEqual(calls.map(c => c.arguments.map((arg: any) => arg.value)), [[3], []])
    for (const call of calls) {
      const method = methods.find(f => f.id.name === call.callee.property.name)
      assert.strictEqual(call.callee.object.name, 'a')
      assert.strictEqual(call.callee._meta.clangQualifiedMethod.owner, 'Adder')
      assert.ok(call._meta.clangSameUnitMethod)
      assert.strictEqual(call._meta.clangSameUnitMethod, method._meta.clangSameUnitMethodDefinition)
    }
  })

  it('preserves evaluation order and the call when assigning through a returned reference', () => {
    const ast = dumpCpp('reference-result', `
      int source();
      int &identity(int &n) { return n; }
      int &unknown(int &n);
      int &different(int &n) { static int m = 0; return m; }
      int use() {
        int a = 0;
        identity(a) = source();
        different(a) = 1;
        unknown(a) = 2;
        return a;
      }`)
    const use = walk(ast, 'FunctionDefinition').find(f => f.id?.name === 'use')
    const calls = walk(use, 'CallExpression').map(c => c.callee.name)
    assert.deepStrictEqual(calls, ['source', 'identity', 'different', 'unknown'])
    const [write, other, unresolved] = walk(use, 'AssignmentExpression')
    assert.strictEqual(write.left.name, 'a')
    const saved = walk(use, 'VariableDeclaration').find(v => v.init?.callee?.name === 'source')
    assert.strictEqual(write.right.name, saved.id.name)
    assert.strictEqual(saved.id._meta.clangSynthetic, true)
    assert.strictEqual(write.right._meta.clangSynthetic, true)
    assert.strictEqual(other.left.type, 'CallExpression')
    assert.strictEqual(unresolved.left.type, 'CallExpression')
    assert.strictEqual(ast._meta.clangBackend.unsupported.assignment_location_semantics, 2)
  })

  it('binds constant local member pointers by declaration, preserving address escapes and reassignment as dynamic', () => {
    const ast = dumpCpp('member-targets', `
      struct Item { int x, y; int read() const { return x; } };
      int project(Item &a, Item *b) {
        int Item::*field = &Item::x;
        auto method = &Item::read;
        return a.*field + b->*&Item::y + (a.*method)();
      }
      int changed(Item &a, bool branch) {
        auto field = &Item::x;
        if (branch) field = &Item::y;
        return a.*field;
      }
      void adjust(int Item::*&);
      int escaped(Item &a) {
        auto field = &Item::y;
        adjust(field);
        return a.*field;
      }`)
    const accesses = walk(ast, 'MemberAccess').filter(n => n._meta?.cppMemberPointer)
    assert.deepStrictEqual(accesses.map(n => n.computed), [false, false, false, true, true])
    assert.deepStrictEqual(accesses.slice(0, 3).map(n => n.property.name).sort(), ['read', 'x', 'y'])
    assert.ok(accesses.find(n => n.property.name === 'y')._meta.pointer)
    const call = walk(ast, 'CallExpression').find(n => n.callee.property?.name === 'read')
    assert.ok(call._meta.clangSameUnitMethod)
    assert.strictEqual(call._meta.clangSameUnitMethod, call.callee._meta.clangDirectMethod)
    assert.strictEqual(ast._meta.clangBackend.unsupported.member_pointer_resolution, 2)
  })

  it('exports member-pointer operands and records unresolved member-pointer semantics', () => {
    const source = path.join(directory, 'member-pointers.cpp')
    fs.writeFileSync(source, 'struct S { int value; int method(){return value;} }; int read(S *p, int S::*data, int(S::*method)()){return p->*data+(p->*method)();} int object(S s,int S::*data){return s.*data;}')
    const database = source + '.compile.json'
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang++', '-std=c++17', '-c', source] }]))
    const report = source + '.json'
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'cpp', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    assert.strictEqual(ast._meta.compilerDump.status, 'partial_conversion')
    assert.strictEqual(ast._meta.clangBackend.unsupported.member_pointer_resolution, 3)
    const accesses = walk(ast, 'MemberAccess').filter(node => node._meta.cppMemberPointer)
    assert.deepStrictEqual(accesses.map(node => node._meta.cppMemberPointer).sort(), ['->*', '->*', '.*'])
    assert.ok(accesses.every(node => node.computed))
    assert.ok(walk(ast, 'CallExpression').some(node => node.callee._meta?.cppMemberPointer === '->*'))
  })

  it('retains calls in standard initializer lists, alias defaults and dependent parenthesized initialization', () => {
    const source = path.join(directory, 'initializer-calls.cpp')
    fs.writeFileSync(source, `#include <initializer_list>
      int target(int x){return x;}
      struct Box { Box(int x=target(3)){} }; using Alias=Box;
      void consume(std::initializer_list<int>);
      void run(){Alias value; consume({target(1),target(2)});}
      template<class T> void dependent(){T value(target(4),target(5));}`)
    const database = source + '.compile.json'
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang++', '-std=c++17', '-c', source] }]))
    const report = source + '.json'
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'cpp', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    const run = walk(ast, 'FunctionDefinition').find(fn => fn.id?.name === 'run')
    assert.deepStrictEqual(walk(run, 'CallExpression').filter(call => call.callee.name === 'target').map(call => call.arguments[0].value).sort(), [1, 2, 3])
    const list = walk(run, 'CastExpression').find(node => node._meta.clangStdInitializerList)
    assert.ok(list)
    assert.strictEqual(walk(list, 'ObjectProperty').length, 2)
    const dependent = walk(ast, 'FunctionDefinition').find(fn => fn.id?.name === 'dependent')
    assert.deepStrictEqual(walk(dependent, 'CallExpression').map(call => call.arguments[0].value), [4, 5])
    assert.ok(ast._meta.clangBackend.unsupported.dependent_parenthesized_initialization)
    assert.ok(!ast._meta.clangBackend.unsupported.CXXDefaultArgExpr)
  })

  it('preserves calls on both sides of assignments to reference-returning expressions', () => {
    const source = path.join(directory, 'reference-assignment.cpp')
    fs.writeFileSync(source, 'int index(); int input(); struct Array {int &operator[](int);}; int &ref(); void run(Array &array){array[index()]=input();ref()+=input();}')
    const database = source + '.compile.json'
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang++', '-std=c++17', '-c', source] }]))
    const report = source + '.json'
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'cpp', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    const run = walk(ast, 'FunctionDefinition').find(fn => fn.id?.name === 'run')
    const names = walk(run, 'CallExpression').map(call => call.callee.property?.name || call.callee.name)
    assert.strictEqual(names.filter(name => name === 'input').length, 2)
    for (const name of ['index', 'ref', 'operator[]']) assert.ok(names.includes(name), name)
    assert.strictEqual(ast._meta.clangBackend.unsupported.assignment_location_semantics, 2)
    assert.deepStrictEqual(walk(run, 'AssignmentExpression').map(node => node.operator), ['=', '+='])
    assert.ok(walk(run, 'AssignmentExpression').every(node => node.left.type === 'CallExpression'))
  })

  it('proves a derived accessor over a stateless base without aliasing virtual, hidden or indirect fields', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    const ast = dumpCpp('interface-accessor', `
      struct Interface { virtual void tag() = 0; virtual int& lookup() = 0; };
      template<class T> struct Wrapper : Interface {
        T value;
        T& direct();
        void tag() override {}
        int& lookup() override { return value; }
        T& effect() { tag(); return value; }
      };
      template<class T> T& Wrapper<T>::direct() { return this->value; }
      struct Values { int value; };
      struct Shadow : Values { int value; int& select() { return value; } };
      struct Other : Interface { int &ref; int& select() { return ref; } };
      struct Virtual : virtual Interface { int own; int& select() { return own; } };
      void store(Wrapper<int>& w, Shadow& h, Other& a, Virtual& v) {
        w.direct() = 1;
        w.lookup() = 2;
        w.effect() = 3;
        h.select() = 4;
        a.select() = 5;
        v.select() = 6;
      }`, 'c++17', [], true)
    const body = walk(ast, 'FunctionDefinition').find(fn => fn.id?.name === 'store')
    const writes = walk(body, 'AssignmentExpression')
    assert.deepStrictEqual(writes.map(a => a.left._meta.clangStoragePath),
      [['value'], undefined, undefined, undefined, undefined, undefined])
    assert.strictEqual(ast._meta.clangBackend.unsupported.assignment_location_semantics, 5)
  })

  it('binds an exact returned field while leaving indirect, virtual and effectful methods unresolved', () => {
    const ast = dumpCpp('named-location', `
      void record();
      struct Values {
        int first, second, &ref;
        int& item();
        int item() const { return second; }
        int& direct() { return (second); }
        int& side() { record(); return first; }
        int& alias() { return ref; }
        int& chosen() { return first ? first : second; }
        virtual int& late() { return first; }
      };
      int write(Values& v, const Values& other) {
        v.item() = 1; v.direct() += 2; v.side() = 3; v.alias() = 4;
        v.chosen() = 5; v.late() = 6; return other.item();
      }
      int& Values::item() { return first; }`)
    const body = walk(ast, 'FunctionDefinition').find(fn => fn.id?.name === 'write')
    const targets = walk(body, 'AssignmentExpression').map(n => n.left)
    assert.deepStrictEqual(targets.map(n => n._meta.clangStoragePath),
      [['first'], ['second'], undefined, undefined, undefined, undefined])
    assert.ok(targets.every(n => n.type === 'CallExpression' && n.callee.object.name === 'v'))
    assert.strictEqual(walk(body, 'ReturnStatement')[0].argument._meta.clangStoragePath, undefined)
    assert.strictEqual(walk(ast,'CallExpression').filter(n => n.callee.name === 'record').length, 1)
    assert.strictEqual(ast._meta.clangBackend.unsupported.assignment_location_semantics, 4)
  })

  it('keeps a live pointer subscript distinct from an owned array or a shifted address', () => {
    const source = `
      template<class T> struct View {
        T *ptr;
        T& cell(int position) const;
        T& moved(int i) { return ptr[i+i]; }
        T& nested(int i) { return (ptr+1)[i]; }
        T& bounded(unsigned char i) { return ptr[i]; }
        T& resets(int i) { ptr = nullptr; return ptr[i]; }
      };
      template<class T> T& View<T>::cell(int position) const { return ptr[position]; }
      int next();
      void store(View<int>& a, View<int>& b, int i) {
        a.cell(next()) = b.cell(i);
        a.moved(i) = 2; a.nested(i) = 3; b.bounded(i) = 4; b.resets(i) = 5;
      }
    `
    for (const native of ['auto','off'] as const) {
      const tree = dumpLanguage('named-view-' + native, source, 'cpp', 'c++17', [], true, native)
      const use = walk(tree, 'FunctionDefinition').find(fn => fn.id.name === 'store')
      const writes = walk(use, 'AssignmentExpression')
      assert.strictEqual(writes.length, 5)
      const first = writes[0]
      assert.deepStrictEqual([first.left, first.right].map(call =>
        [call.callee.object.name, call._meta.clangIndexedReference]), [['a','ptr'],['b','ptr']])
      assert.strictEqual(walk(use,'CallExpression').filter(c => c.callee.name === 'next').length, 1)
      for (const w of writes.slice(1))
        assert.ok(!w.left._meta.clangStoragePath && !w.left._meta.clangIndexedReference)
      assert.strictEqual(tree._meta.clangBackend.unsupported.assignment_location_semantics, 4)
    }
  })

  it('requires a verified vector element for both spellings of a subscript accessor', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    const tree = dumpCpp('vector-subscript-accessor', `
      #include <vector>
      struct Similar { double& operator[](int); };
      struct Buffer {
        std::vector<double> values;
        std::vector<double>& external;
        Similar similar;
        double& at(int i);
        double& operator[](int i) { return values.operator[](i); }
        double& shifted(int i) { return values[i+1]; }
        double& other(int i) { return external[i]; }
        double& named(int i) { return similar.operator[](i); }
        double& truncated(int i) { return values[(unsigned char)i]; }
      };
      int next();
      void store(Buffer& a, int i) {
        a[next()] = a.at(i);
        a.shifted(i) = 1; a.other(i) = 2; a.named(i) = 3; a.truncated(i) = 4;
      }
      double& Buffer::at(int i) { return values[i]; }
      void late(Buffer& b, int i) { b.at(i) = b[i]; }
    `, 'c++17', [], true)
    const use = walk(tree,'FunctionDefinition').find(fn => fn.id.name === 'store')
    const writes = walk(use,'AssignmentExpression')
    assert.strictEqual(writes.length, 5)
    for (const call of [writes[0].left, writes[0].right]) {
      assert.deepStrictEqual(call._meta.clangStoragePath, ['values','<std::vector.elements>',0])
      assert.ok(call.callee._meta.clangDirectMethod)
    }
    const late = walk(tree,'FunctionDefinition').find(fn => fn.id.name === 'late')
    assert.deepStrictEqual(walk(late,'CallExpression').map(c => c._meta.clangStoragePath),
      [['values','<std::vector.elements>',0],['values','<std::vector.elements>',0]])
    assert.strictEqual(walk(use,'CallExpression').filter(c => c.callee.name === 'next').length, 1)
    for (const w of writes.slice(1))
      assert.ok(!w.left._meta.clangStoragePath && !w.left._meta.clangIndexedReference)
    assert.strictEqual(tree._meta.clangBackend.unsupported.assignment_location_semantics, 4)
  })

  it('resolves an inherited subscript by field identity and the actual reference result', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    const ast = dumpCpp('inherited-subscript', `
      template<class T> struct Base {
        using view = const T&;
        const T* data;
        Base(T* p) : data(p) {}
        view operator[](int i) const { return data[i]; }
      };
      template<class T> struct View : Base<T> {
        using slot = T&;
        View(T* p) : Base<T>(p) {}
        slot operator[](int i) { return const_cast<slot>(Base<T>::data[i]); }
        const T& operator[](int i) const { return Base<T>::data[i]; }
      };
      struct Copy {
        using slot = int;
        int* data;
        slot operator[](int i) { return data[i]; }
      };
      struct Shadow : Base<int> {
        int* data;
        int& operator[](int i) { return const_cast<int&>(Base<int>::data[i]); }
      };
      struct V : virtual Base<int> {
        int& operator[](int i) { return const_cast<int&>(data[i]); }
      };
      void store(View<int>& w, const View<int>& r, const Base<int>& b, Copy& c, Shadow& s, V& v) {
        w[1] = r[0]; w[0] = b[1]; (void)c[0]; s[0] = 4; v[1] = 5;
      }
      int probe(int* p) { View<int> w(p); return w[0]; }
    `, 'c++17', [], true)
    const view = walk(ast,'ClassDefinition').find(c => c.id.name === 'View<int>')
    assert.deepStrictEqual(view.supers.map((s: any) => s.name), ['Base<int>'])
    assert.ok(walk(view,'CallExpression').some(c => c.callee._meta?.clangBaseConstructor === 'Base<int>'))
    const use = walk(ast,'FunctionDefinition').find(fn => fn.id.name === 'store')
    const accesses = walk(use,'CallExpression').filter(c => c.callee.property?.name === 'operator[]')
    assert.strictEqual(accesses.length, 7)
    const names = accesses.filter(c => c._meta.clangIndexedReference === 'data')
      .map(c => c.callee.object.name).sort()
    assert.deepStrictEqual(names, ['b','r','w','w'])
    assert.ok(accesses.every(c => !c._meta.clangStoragePath))
    assert.strictEqual(ast._meta.clangBackend.unsupported.assignment_location_semantics, 2)
  })

  it('projects checked vector access through a same-object const overload by declaration ID', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    const tree = dumpCpp('checked-reference', `
      #include <vector>
      struct Store {
        std::vector<unsigned char> v;
        const unsigned char& read(int i) const;
        unsigned char& read(int i) {
          return const_cast<unsigned char&>(static_cast<const Store*>(this)->read(i));
        }
      };
      unsigned char use(Store& s, int i) {
        s.read(i) = 7;
        return static_cast<const Store&>(s).read(i);
      }
      const unsigned char& Store::read(int i) const { return v.at(i); }
    `, 'c++17', [], true)
    const use = walk(tree, 'FunctionDefinition').find(fn => fn.id.name === 'use')
    const calls = walk(use,'CallExpression')
    assert.strictEqual(calls.length, 2)
    assert.notStrictEqual(calls[0].callee._meta.clangDirectMethod, calls[1].callee._meta.clangDirectMethod)
    for (const call of calls) {
      assert.deepStrictEqual(call._meta.clangStoragePath, ['v','<std::vector.elements>',0])
      assert.strictEqual(call.arguments[0].name, 'i')
    }
    assert.strictEqual(walk(tree, 'CallExpression').filter(c => c.callee.property?.name === 'at').length, 1)
    assert.ok(!tree._meta.clangBackend.unsupported.assignment_location_semantics)
  })

  it('keeps ambiguous checked vector accesses separate from verified element references', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    const tree = dumpCpp('checked-ref-unresolved', `
      #include <vector>
      struct Other { int& at(int); };
      struct Table {
        std::vector<int> v;
        Other other;
        Table* peer;
        int& shift(int i) { return v.at(i+1); }
        int& narrow(int i) { return v.at((unsigned char)i); }
        int& overwrite(int i) { v[0]=0; return v.at(i); }
        int& named(int i) { return other.at(i); }
        const int& read(int i) const { return v.at(i); }
        int& wrong(int i) { return const_cast<int&>(static_cast<const Table*>(peer)->read(i)); }
        int& changed(int i) { return const_cast<int&>(static_cast<const Table*>(this)->read(i+1)); }
        virtual int& dynamic(int i) { return v.at(i); }
      };
      void set(Table& t, int i) {
        t.shift(i)=1; t.narrow(i)=2; t.overwrite(i)=3; t.named(i)=4;
        t.wrong(i)=5; t.changed(i)=6; t.dynamic(i)=7;
      }
    `, 'c++17', [], true)
    const use = walk(tree,'FunctionDefinition').find(fn => fn.id.name === 'set')
    const calls = walk(use,'CallExpression')
    assert.strictEqual(calls.length,7)
    assert.ok(calls.every(c => !c._meta.clangStoragePath))
    assert.ok(tree._meta.clangBackend.unsupported.assignment_location_semantics >= 7)
  })

  it('binds reference-returning methods to one proven array index including out-of-line overloads', () => {
    const code = `
      int next_index(); int sample();
      struct Rack {
        int slots[4], other[4];
        int& cell(const int i);
        auto cell(int i) const -> const int& { return slots[i]; }
        int& cell(long n) { return other[n]; }
      };
      int write(Rack& r, const Rack& from, unsigned short small, short signedIndex) {
        r.cell(next_index()) = sample();
        r.cell(2L) += 5;
        r.cell(signedIndex) = 6;
        r.cell(small) = 7;
        return from.cell(1);
      }
      int& Rack::cell(const int position) { (static_cast<void>(0)); return (slots[position]); }
    `
    for (const unified of [true, false]) {
      const ast = dumpCpp('reference-index-' + unified, code, 'c++17', [], unified)
      const use = walk(ast, 'FunctionDefinition').find(fn => fn.id?.name === 'write')
      const writes = walk(use, 'AssignmentExpression')
      // Only the native extractor supplies the ABI proof for unsigned short -> int.
      const proven = ast._meta.compilerDump.frontend.actual === 'native'
      assert.deepStrictEqual(writes.map(n => n.left._meta.clangStoragePath),
        [['slots', 0], ['other', 0], ['slots', 0], proven ? ['slots', 0] : undefined])
      assert.deepStrictEqual(walk(use, 'ReturnStatement')[0].argument._meta.clangStoragePath, ['slots', 0])
      assert.ok(writes.every(n => n.left.type === 'CallExpression' && n.left.callee.object.name === 'r' &&
        n.left.arguments.length === 1 && n.left.callee._meta.clangDirectMethod))
      for (const name of ['next_index', 'sample'])
        assert.strictEqual(walk(use, 'CallExpression').filter(n => n.callee.name === name).length, 1)
      assert.strictEqual(ast._meta.clangBackend.unsupported.assignment_location_semantics, proven ? undefined : 1)
    }
  })

  it('binds strong indices by declarations and keeps the underlying vector calls', () => {
    const tree = dumpCpp('projected-index', `
      #include <vector>
      template<class T> struct Tag {
        T slot;
        T read() const;
      };
      template<class T> T Tag<T>::read() const { return slot; }
      template<class K, class V> struct Rows {
        using cell = typename std::vector<V>::reference;
        std::vector<V> data;
        cell operator[](const K& k) { return data[k.read()]; }
        const V& operator[](const K& k) const { return data[k.read()]; }
      };
      using Index = Tag<unsigned>;
      using Table = Rows<Index,int>;
      Index next();
      int use(Table& t, const Table& r, Index k) {
        t[k] += 1;
        t[next()] = 3;
        return r[k];
      }`, 'c++17', [], true)
    const f = walk(tree, 'FunctionDefinition').find(n => n.id.name === 'use')
    const calls = walk(f, 'CallExpression')
    assert.strictEqual(calls.filter(c => c.callee.name === 'next').length, 1)
    const indices = calls.filter(c => c.callee.property?.name === 'operator[]')
    assert.strictEqual(indices.length, 3)
    for (const c of indices) {
      assert.deepStrictEqual(c._meta.clangStoragePath, ['data', '<std::vector.elements>', 0])
      assert.strictEqual(c._meta.clangIndexProjection.field, 'slot')
      assert.strictEqual(c.arguments.length, 1)
      const wrapper = walk(tree, 'FunctionDefinition').find(fn => fn._meta.clang.mangledName === c._meta.clangSameUnitMethod)
      const nested = walk(wrapper, 'CallExpression')
      assert.ok(nested.some(n => n._meta.clangStdSubscript === 'vector'))
      assert.ok(nested.some(n => n._meta.clangSameUnitMethod === c._meta.clangIndexProjection.getter))
    }
    assert.strictEqual(tree._meta.clangBackend.unsupported.assignment_location_semantics, undefined)
  })

  it('rejects unproved strong indices, reference fields, proxy elements and shifted reads', () => {
    const tree = dumpCpp('invalid-projection', `
      #include <vector>
      void touch();
      struct Key {
        unsigned n;
        unsigned read() const { return n; }
        unsigned moved() const { return n+1; }
        unsigned effect() const { touch(); return n; }
        virtual unsigned dyn() const { return n; }
        int sign() const { return n; }
        unsigned char small() const { return n; }
      };
      std::vector<int> external;
      struct Box {
        std::vector<int> data, &borrowed;
        Key alt;
        int& operator[](const Key& k) { return data[k.moved()]; }
        int& operator[](Key& k) const { return external[k.read()]; }
      };
      struct A { std::vector<int> v; int& operator[](const Key& k) { return v[k.effect()]; } };
      struct B { std::vector<int> v; int& operator[](const Key& k) { return v[k.dyn()]; } };
      struct C { std::vector<int> v; int& operator[](const Key& k) { return v[k.sign()]; } };
      struct D { std::vector<int> v; int& operator[](const Key& k) { return v[k.small()]; } };
      struct E { std::vector<int> v; Key alt; int& operator[](const Key&) { return v[alt.read()]; } };
      struct F { std::vector<int>& v; int& operator[](const Key& k) { return v[k.read()]; } };
      struct G { std::vector<int> v; int& operator[](const Key& k) { touch(); return v[k.read()]; } };
      struct H { std::vector<bool> v; auto operator[](const Key& k) { return v[k.read()]; } };
      struct I { std::vector<int> v; int operator[](const Key& k) { return v[k.read()]; } };
      void use(Box& x, const Box& y, const Key& k, Key& m, A& a, B& b, C& c, D& d, E& e, F& f, G& g, H& h, I& i) {
        x[k]=1; y[m]=2; a[k]=3; b[k]=4; c[k]=5; d[k]=6; e[k]=7; f[k]=8; g[k]=9;
        (void)h[k]; (void)i[k];
      }`, 'c++17', [], true)
    const use = walk(tree, 'FunctionDefinition').find(fn => fn.id.name === 'use')
    const calls = walk(use, 'CallExpression').filter(c => c.callee.property?.name === 'operator[]')
    assert.strictEqual(calls.length, 11)
    assert.ok(calls.every(c => !c._meta.clangStoragePath && !c._meta.clangIndexProjection))
    assert.strictEqual(tree._meta.clangBackend.unsupported.assignment_location_semantics, 9)
  })

  it('refuses uncertain aliases for one-index methods and preserves calls and conversions', () => {
    const ast = dumpCpp('uncertain-index', `
      int tick(); extern int external[3];
      struct Rack {
        int slots[3], (&ref)[3], *ptr, *&borrowed;
        int& offset(int n) { return slots[n + 1]; }
        int& effect(int i) { static_cast<void>(tick()); return slots[i]; }
        int& aliased(int i) { return ref[i]; }
        int& indirect(int i) { return ptr[i]; }
        int& rebound(int i) { return borrowed[i]; }
        int& different(int i) { return external[i]; }
        virtual int& late(int i) { return slots[i]; }
        int& narrow(unsigned char i) { return slots[i]; }
        int& fixed(int) { return slots[0]; }
        int& runtime(int i) { return slots[i + tick()]; }
        int& converted(int i) { return slots[static_cast<unsigned char>(i) + 1]; }
        int copy(int i) { return slots[i]; }
      };
      int use(Rack& v, int index) {
        v.offset(1) = 1; v.effect(1) = 2; v.aliased(1) = 3; v.indirect(1) = 4;
        v.different(1) = 5; v.late(1) = 6; v.narrow(index) = 7; v.fixed(index) = 8;
        v.rebound(1) = 9;
        v.runtime(1) = 10; v.converted(index) = 11;
        return v.copy(1);
      }`)
    const use = walk(ast, 'FunctionDefinition').find(fn => fn.id?.name === 'use')
    const calls = walk(use, 'CallExpression')
    assert.strictEqual(walk(use, 'AssignmentExpression').length, 11)
    assert.deepStrictEqual(calls.filter(c => c._meta.clangStoragePath)
      .map(c => [c.callee.property.name, c._meta.clangStoragePath]), [
      ['offset', ['slots', { argument: 0, offset: 1 }]], ['fixed', ['slots', { constant: 0 }]],
    ])
    assert.deepStrictEqual(calls.filter(c => c._meta.clangIndexedReference)
      .map(c => [c.callee.property.name, c._meta.clangIndexedReference]), [['indirect', 'ptr']])
    assert.strictEqual(walk(ast, 'CallExpression').filter(n => n.callee.name === 'tick').length, 2)
    assert.strictEqual(ast._meta.clangBackend.unsupported.assignment_location_semantics, 8)
  })

  it('binds two-dimensional reference calls to their declared axes without replaying arguments', () => {
    const ast = dumpCpp('matrix-address', `
      int step(); int input();
      struct Row { int cells[3]; operator int*() { return &cells[0]; } };
      struct Grid {
        Row rows[2]; int other[2][3];
        int& operator()(int i, int j);
        int& operator()(long i, long j) { return other[j][i]; }
      };
      int use(Grid& a) {
        a(step(), 1) = input();
        a(2L, 1L) += 5;
        return a.operator()(0, 2);
      }
      int& Grid::operator()(int r, int c) { return rows[r][c]; }
    `)
    const use = walk(ast, 'FunctionDefinition').find(f => f.id.name === 'use')
    const writes = walk(use, 'AssignmentExpression')
    assert.deepStrictEqual(writes.map(w => w.left._meta.clangStoragePath), [['rows', 0, 'cells', 1], ['other', 1, 0]])
    assert.deepStrictEqual(walk(use, 'ReturnStatement')[0].argument._meta.clangStoragePath, ['rows', 0, 'cells', 1])
    assert.ok(writes.every(w => w.left.callee.object.name === 'a' && w.left.arguments.length === 2))
    for (const name of ['step', 'input'])
      assert.strictEqual(walk(use, 'CallExpression').filter(call => call.callee.name === name).length, 1)
    assert.strictEqual(ast._meta.clangBackend.unsupported.assignment_location_semantics, undefined)
  })

  it('keeps offset, repeated, narrowing and effectful matrix accessors unresolved', () => {
    const ast = dumpCpp('matrix-unresolved', `
      void tick();
      struct Row { int cells[3]; operator int*() { return &cells[1]; } };
      struct Offset { Row a[2]; int& operator()(int i, int j) { return a[i][j]; } };
      struct Shift { int a[2][2]; int& operator()(int i, int j) { return a[i][j+1]; } };
      struct Twice { int a[2][2]; int& operator()(int i, int j) { return a[i][i]; } };
      struct Effects { int a[2][2]; int& operator()(int i, int j) { tick(); return a[i][j]; } };
      struct Narrow { int a[2][2]; int& operator()(unsigned char i, int j) { return a[i][j]; } };
      struct Virtual { int a[2][2]; virtual int& operator()(int i, int j) { return a[i][j]; } };
      void use(Offset& a, Shift& b, Twice& c, Effects& d, Narrow& e, Virtual& f, int x) {
        a(0,0)=1; b(0,0)=2; c(0,1)=3; d(0,1)=4; e(x,1)=5; f(1,0)=6;
      }
    `)
    const use = walk(ast, 'FunctionDefinition').find(f => f.id.name === 'use')
    const writes = walk(use, 'AssignmentExpression')
    assert.strictEqual(writes.length, 6)
    assert.ok(writes.every(w => w.left.type === 'CallExpression' && !w.left._meta.clangStoragePath))
    assert.strictEqual(ast._meta.clangBackend.unsupported.assignment_location_semantics, 6)
    assert.strictEqual(walk(ast, 'CallExpression').filter(c => c.callee.name === 'tick').length, 1)
  })

  it('proves trailing-reference subscript bodies and rejects shifted, static and virtual storage', () => {
    const ast = dumpCpp('template-reference', `
      template<class T> struct View {
        T *data;
        template<class I> auto operator[](I i) -> T& { return (data[i]); }
        template<class I> auto operator[](I i) const -> const T& { return data[i]; }
      };
      struct Shift { int *data; auto operator[](int i) -> int& {return data[i+1];} };
      struct Other { static int data[2]; auto operator[](int i) -> int& {return data[i];} };
      struct Base { int *data; virtual auto operator[](int i) -> int& {return data[i];} };
      int run(View<int>& v, const View<int>& read, Shift& shifted, Other& other, Base& base) {
        v[0]=1; shifted[0]=2; other[0]=3; base[0]=4; return read[1];
      }`)
    const run = walk(ast, 'FunctionDefinition').find(fn => fn.id?.name === 'run')
    const locations = walk(run, 'AssignmentExpression').map(a => a.left._meta.clangIndexedReference)
    assert.deepStrictEqual(locations, ['data', undefined, undefined, undefined])
    assert.strictEqual(walk(run, 'ReturnStatement')[0].argument._meta.clangIndexedReference, 'data')
    assert.strictEqual(ast._meta.clangBackend.unsupported.assignment_location_semantics, 3)
  })

  it('distinguishes pointer snapshots, renamed captures, references and this from object copies', () => {
    const ast = dumpCpp('capture-bindings', `
      struct Holder {char *field;
        void make(char *p, char *&out){
          auto mixed=[p,&out,this](){out=p;return field;};
          auto copy=[alias=p](){return alias;};
          auto object=[*this](){return field;};
        }
      };`)
    const lambdas = walk(ast, 'FunctionDefinition').map(n => n._meta?.cppLambda).filter(Boolean)
    assert.strictEqual(lambdas.length, 3)
    const mixed = lambdas.find(lambda => lambda.capturesThis)
    assert.deepStrictEqual(mixed.captures.map((capture: any) => [capture.name, capture.pointer]), [['p', true]])
    assert.deepStrictEqual(mixed.lexicalReferences, ['out'])
    assert.deepStrictEqual(mixed.referenceParameters, ['out'])
    const copy = lambdas.find(lambda => lambda.captures?.[0]?.name === 'alias')
    assert.strictEqual(copy.captureSemantics, 'scalar_snapshot')
    assert.strictEqual(copy.captures[0].value.name, 'p')
    assert.strictEqual(copy.captures[0].pointer, true)
    assert.strictEqual(lambdas.filter(lambda => lambda.captureSemantics === 'recorded_only').length, 1)
    assert.strictEqual(ast._meta.clangBackend.unsupported.lambda_capture_semantics, 1)
  })

  it('binds scalar init-captures with nested arguments to the compiler-selected fields', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    const tree = dumpCpp('lambda-inits', `
      struct Config { int index() const; };
      int choose(int, int);
      struct Box { int n; };
      int run(Config c, int *a, int i, Box box) {
        auto next = [v = choose(c.index(), i), p = a + i] { return v + *p; };
        auto fixed = [j = a[i++]] { return j; };
        auto ignored = [&renamed = i] { return renamed; };
        auto object = [item = box] { return item.n; };
        return next() + fixed();
      }`, 'c++17', [], true)
    const lambdas = walk(tree,'FunctionDefinition').map(f => f._meta.cppLambda).filter(Boolean)
    const [next,fixed,alias,copy] = lambdas
    assert.strictEqual(next.captureSemantics, 'scalar_snapshot')
    assert.deepStrictEqual(next.captures.map((v:any) => [v.name, !!v.pointer]), [['v',false],['p',true]])
    assert.deepStrictEqual(walk(next.captures[0].value,'CallExpression').map(c => c.callee.name || c.callee.property.name), ['choose','index'])
    assert.strictEqual(fixed.captures[0].name,'j')
    assert.strictEqual(walk(fixed.captures[0].value,'UnaryExpression').filter(n=>n.operator==='++').length,1)
    assert.strictEqual(alias.captureSemantics,'recorded_only')
    assert.strictEqual(copy.captureSemantics,'recorded_only')
    assert.strictEqual(tree._meta.clangBackend.unsupported.lambda_capture_semantics, 2)
  })

  it('uses each init-capture name while evaluating the original declaration in the outer scope', () => {
    const ast = dumpCpp('capture-names', `
      int run(int a, int b) {
        auto sum = [first = b, second = a] { return first + second; };
        return sum();
      }`)
    const fn = walk(ast, 'FunctionDefinition').find(n => n._meta.cppLambda)
    const copies = fn._meta.cppLambda.captures
    assert.deepStrictEqual(copies.map((c: any) => [c.name, c.value.name]), [['first', 'b'], ['second', 'a']])
    assert.strictEqual(ast._meta.clangBackend.unsupported.lambda_capture_semantics, undefined)
  })


  it('binds only proven indexed storage to the selected overload, including a later definition', () => {
    const source = path.join(directory, 'indexed-accessor.cpp')
    fs.writeFileSync(source, `struct Box {void *data; int &operator[](int); int &operator[](long);};
      struct Base {int entries[2]; virtual int &operator[](int i){return entries[i];}};
      struct Static {static int entries[2]; int &operator[](int i){return this->entries[i];}};
      int index(); int input();
      void run(Box &b, Base &v, Static &s){b[index()]=input(); b[0L]=1; v[0]=2; s[0]=3; b[0]+=4; b[0]|=4;}
      int &Box::operator[](int i){return ((int*)data)[i];}
      int &Box::operator[](long i){return ((int*)data)[i+1];}`)
    const database = source + '.compile.json', report = source + '.json'
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang++', '-std=c++17', '-c', source] }]))
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'cpp', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8')), run = walk(ast, 'FunctionDefinition').find(fn => fn.id.name === 'run')
    const assignments = walk(run, 'AssignmentExpression')
    assert.deepStrictEqual(assignments.map(a => a.left._meta.clangIndexedReference), ['data', undefined, undefined, undefined, 'data', 'data'])
    assert.strictEqual(ast._meta.clangBackend.unsupported.assignment_location_semantics, 3)
    const call = assignments[0].left
    assert.strictEqual(call.callee.object.name, 'b')
    assert.strictEqual(call.callee.property.name, 'operator[]')
    assert.strictEqual(call.arguments[0].callee.name, 'index')
    assert.strictEqual(walk(run, 'CallExpression').filter(node => node.callee.name === 'input').length, 1)
  })

  it('keeps offsetof index evaluation visibly partial', () => {
    const source = path.join(directory, 'indexed-offset.c')
    fs.writeFileSync(source, '#include <stddef.h>\nstruct Array { int values[8]; }; int index(void); unsigned long offset(void) { return offsetof(struct Array, values[index()]); }')
    const database = path.join(directory, 'indexed-offset.compile.json')
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang', '-c', source] }]))
    const report = path.join(directory, 'indexed-offset.json')
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'c', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    assert.strictEqual(ast._meta.compilerDump.status, 'partial_conversion')
    assert.strictEqual(ast._meta.clangBackend.unsupported.offsetof_index_evaluation, 1)
    assert.ok(walk(ast, 'CallExpression').some(call => call.callee.name === 'index'))
  })

  it('retains dependent enum expressions and extended floating values without invented constants', () => {
    const source = path.join(directory, 'dependent-values.cpp')
    fs.writeFileSync(source, 'template<int N> struct Values { enum { value = N + 1, next }; }; long double wide = 1.0e400L; const char32_t packed[] = U"\\x9999999A\\x8000002B"; int throwing(int value) { return value ? value : throw 1; }')
    const database = path.join(directory, 'dependent-values.compile.json')
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang++', '-c', source] }]))
    const report = path.join(directory, 'dependent-values.json')
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'cpp', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    assert.strictEqual(ast._meta.clangBackend.unsupported.dependent_enum_value, undefined)
    assert.ok(walk(ast, 'VariableDeclaration').some(node => node._meta?.dependentEnumValue || node.init?._meta?.dependentEnumValue))
    assert.strictEqual(ast._meta.clangBackend.unsupported.expression_lowering_CXXThrowExpr, 1)
    const value = walk(ast, 'VariableDeclaration').find(node => node.id.name === 'value')
    assert.strictEqual(value.init.type, 'BinaryExpression')
    const wide = walk(ast, 'VariableDeclaration').find(node => node.id.name === 'wide')
    assert.strictEqual(typeof wide.init.value, 'string')
    assert.ok(wide.init.value.includes('E+400'))
    const packed = walk(ast, 'VariableDeclaration').find(node => node.id.name === 'packed')
    assert.deepStrictEqual(packed.init.properties.map((property: any) => property.value.value), [0x9999999a, 0x8000002b, 0])
  })

  it('keeps the chosen in-class initializer when its declaration was in a system include', function () {
    const sdk = path.join(directory, 'external')
    fs.mkdirSync(sdk, { recursive: true })
    fs.writeFileSync(path.join(sdk, 'external.h'), `
      struct Box {
        char *first = read_local();
        char *other = nullptr;
        Box();
        explicit Box(char *p);
      };`)
    const tree = dumpCpp('external-ctor', `char *read_local();
      #include <external.h>
      Box::Box() {}
      Box::Box(char *p): first(p) {}
    `, 'c++17', ['-isystem', sdk], true)
    assert.ok(!walk(tree,'ClassDefinition').some(n => n.id.name === 'Box'))
    const writes = walk(tree,'AssignmentExpression')
    assert.strictEqual(writes.length,4)
    assert.deepStrictEqual(writes.map(n => n.left.property.name),['first','other','first','other'])
    assert.strictEqual(writes[0].right.callee?.name,'read_local')
    assert.strictEqual(writes[2].right.name,'p')
    for (const i of [1,3]) assert.strictEqual(writes[i].right.value, null)
    assert.strictEqual(walk(tree,'CallExpression').filter(n => n.callee.name === 'read_local').length,1)
    assert.strictEqual(tree._meta.clangBackend.unsupported.CXXDefaultInitExpr,undefined)
  })

  it('bounds count parameters only for unmodified, unaliased declarations and a single step', () => {
    const code = `
      void forward(int n, int *x){ for(int i=0;i<n;++i) x[i]++; }
      void down(unsigned n, int *x){ while(n--) *x++=7; }
      void cast(int n,int *x){ typedef unsigned char U; int b=*((const U*) (const unsigned char*)x); }
      void alias(int n){ int *p=&n; while(n--) *p=4; }
      void bind(int n){ for(int i=0;i<n;i++) { n--; } }
      void mutate(int n){ for(int i=0;i<n;i++) { ++i; } }
      void increment(int n){ for(int i=0;i<n;i+=2){} }
      void escape(int n){ while(n--){if(n==2) break;} }
      void prefix(int n){ while(--n){} }
      void observe(volatile int n){ while(n--){} }
      void early(int n){ if(n>1) n=1; while(n--){} }
    `
    for (const mode of ['auto', 'off'] as const) {
      const tree = dumpLanguage('parameter-guard-' + mode, code, 'c', 'c11', [], true, mode)
      const loops = [...walk(tree, 'ForStatement'), ...walk(tree, 'WhileStatement')]
      assert.strictEqual(loops.length, 10)
      const matched = loops.filter(n => n._meta.clangParameterLoop)
      assert.deepStrictEqual(matched.map(n => n._meta.clangParameterLoop.down), [false, true])
      assert.strictEqual(matched[0]._meta.clangParameterLoop.id, matched[0].test.right._meta.clangDeclarationId)
      const binding = matched[0].test.left._meta.clangDeclarationId
      assert.ok(binding)
      assert.strictEqual(matched[0].init.expressions[0].id._meta.clangDeclarationId, binding)
      assert.strictEqual(matched[0].update.argument._meta.clangDeclarationId, binding)
      assert.deepStrictEqual(Object.keys(matched[0]._meta.clangParameterLoop).sort(), ['down', 'id'])
      assert.strictEqual(matched[1]._meta.clangParameterLoop.id, matched[1].test.argument._meta.clangDeclarationId)
      assert.ok(matched[1]._meta.clangParameterLoop.bits >= 16)
      const pointers = walk(tree, 'CastExpression').filter(n => n._meta.clang?.kind === 'CStyleCastExpr')
      assert.strictEqual(pointers.length, 2)
      assert.deepStrictEqual(pointers.filter(n => n._meta.clangNoOpPointer).map(n => n._meta.clang.type), ['const U *'])
    }
  })

  it('keeps returned receiver fields distinct from values, foreign references and narrowing index conversions', () => {
    const code = `
      struct Pair{
        int first,second;
        int &operator[](int i){ switch(i){case 3:return second; default:return first;} }
        int &choose(int i){if(i==3) return second; return first;}
        int &changing(int i){ ++first; if(i==3) return second; return first; }
        int &action(int i){ if(copy(i)) return second; return first; }
        int copy(int i){ if(i) return first; return second; }
        int &other(int &x){ if(x) return first; return x; }
      };
      int read(Pair &p,int &x,double k){
        p[3]=x; p.choose(3)=x; p.other(x)=7; p.changing(x)=8; p.action(x)=9;
        return p.copy(x)+p[k];
      }
    `
    for (const mode of ['auto', 'off'] as const) {
      const tree = dumpLanguage('return-storage-' + mode, code, 'cpp', 'c++17', [], true, mode)
      const selected = walk(tree, 'FunctionDefinition').filter(n => n._meta.clangReceiverReference)
      assert.deepStrictEqual(selected.map(n => n.id.name).sort(), ['choose', 'operator[]'])
      const calls = walk(tree, 'CallExpression').filter(n => n._meta.clangLvalueCall)
      assert.deepStrictEqual(calls.map(n => n.callee.property.name).sort(), ['choose', 'operator[]'])
      const writes = walk(tree, 'AssignmentExpression').map(w => w.left._meta.clangReferenceResult)
      assert.deepStrictEqual(writes, ['field', 'field', undefined, undefined, undefined])
      assert.strictEqual(tree._meta.clangBackend.unsupported.assignment_location_semantics, 3)
    }
  })

  it('keeps nested angle includes from a user search root under a warning-only pragma', () => {
    const user = path.join(directory, 'project-api')
    const pkg = path.join(user, 'pkg')
    const sdk = path.join(directory, 'outside-api')
    fs.mkdirSync(pkg, { recursive: true })
    fs.mkdirSync(sdk, { recursive: true })
    fs.writeFileSync(path.join(pkg, 'wrapper.h'),
      '#pragma GCC system_header\n#include <pkg/middle.h>\n#include <foreign.h>\n')
    fs.writeFileSync(path.join(pkg, 'middle.h'), '#include "leaf.inl"\n')
    fs.writeFileSync(path.join(pkg, 'leaf.inl'), 'static inline int local_fn(int x){return x+4;}\n')
    fs.writeFileSync(path.join(sdk, 'foreign.h'), 'static inline int foreign_fn(int x){return x+5;}\n')
    const code = '#include <pkg/wrapper.h>\nint entry(int x){ return local_fn(x); }'
    for (const lang of ['c', 'cpp'] as const) {
      const flags = lang === 'c' ? ['-I' + user] : ['-I', path.relative(directory, user)]
      for (const mode of ['auto','off'] as const) {
        const tree = dumpLanguage('angle-include-' + mode, code, lang, lang === 'cpp' ? 'c++17' : 'c11',
          [...flags, '-isystem', sdk, '-I' + sdk], true, mode)
        const defs = walk(tree, 'FunctionDefinition').filter(n => n.body)
        assert.deepEqual(defs.map(n => n.id.name).sort(), ['entry', 'local_fn'])
        const fn = defs.find(n => n.id.name === 'local_fn')
        assert.strictEqual(fn._meta.originalLocation.physicalFile, path.join(pkg, 'leaf.inl'))
        const call = walk(tree, 'CallExpression').find(n => n.callee?.name === 'local_fn')
        assert.strictEqual(call.callee._meta.clangDeclarationId, fn._meta.clang.id)
      }
    }
  })

  it('preserves a quoted project header nested under a warning-only pragma in C and C++', () => {
    const sys = path.join(directory, 'vendor-sys')
    fs.mkdirSync(sys, { recursive: true })
    fs.writeFileSync(path.join(sys, 'foreign-api.h'), 'struct Outside { int exclude_this; };\n')
    fs.writeFileSync(path.join(directory, 'wrapper-api.h'),
      '#pragma GCC system_header\n#include "nested-api.h"\n#include <foreign-api.h>\n')
    fs.writeFileSync(path.join(directory, 'nested-api.h'),
      '#pragma GCC system_header\nstruct Box { int datum; };\n')
    for (const lang of ['c', 'cpp'] as const) {
      const tree = dumpLanguage('local-include', '#include "wrapper-api.h"\nint inspect(struct Box *p){return p->datum;}',
        lang, lang === 'cpp' ? 'c++17' : 'c11', ['-isystem', sys])
      const fields = walk(tree, 'VariableDeclaration').filter(d => d._meta?.clang?.kind === 'FieldDecl')
      assert.deepStrictEqual(fields.map(f => f.id.name), ['datum'])
      const member = walk(tree, 'MemberAccess').find(m => m.property?.name === 'datum')
      assert.strictEqual(member.property._meta.clangDeclarationId, fields[0]._meta.clang.id)
      assert.strictEqual(fields[0]._meta.originalLocation.physicalFile, path.join(directory, 'nested-api.h'))
    }
  })

  it('retains user definitions after a system_header pragma without absorbing system includes', () => {
    fs.writeFileSync(path.join(directory, 'local-box.h'), `
      #pragma GCC system_header
      inline int local_value() { return 3; }
      struct Box { int field=local_value(); Box(); };
    `)
    const tree = dumpCpp('local-ctor', `
      #include "local-box.h"
      Box::Box() {}
      int run() { return Box().field; }
    `, 'c++17', [], true)
    assert.strictEqual(walk(tree,'FunctionDefinition').filter(n => n.id?.name === 'local_value').length,1)
    const box = walk(tree,'ClassDefinition').find(n => n.id.name === 'Box')
    assert.ok(box)
    assert.strictEqual(walk(box,'AssignmentExpression')[0].right.callee.name,'local_value')
    assert.strictEqual(tree._meta.clangBackend.unsupported.CXXDefaultInitExpr,undefined)
  })

  it('binds location builtins to the concrete use, including nested defaults and logical lines', function () {
    if (!process.env.YASA_NATIVE_TEST_HELPER) this.skip()
    const tree = dumpCpp('location-builtins', `
      void note(const char* file=__builtin_FILE(), const char* fn=__builtin_FUNCTION(),
                unsigned line=__builtin_LINE(), unsigned col=__builtin_COLUMN());
      struct Tag { unsigned line; constexpr Tag(unsigned value=__builtin_LINE()):line(value){} };
      void nested(Tag value=Tag());
      struct Part { unsigned field=__builtin_LINE(); Part(); };
      #line 74 "model.cpp"
      Part::Part() {}
      struct Aggregate { unsigned field=__builtin_LINE(); };
      #line 90 "client.cpp"
      void caller() {
        note();
        nested();
        note("explicit","chosen",6,17);
        Aggregate a{};
      }
      #line 110 "second.cpp"
      void second() { note(); nested(); }
      #line 188 "direct.cpp"
      const char* direct() { return __builtin_FUNCTION(); }
      unsigned direct_line() { return __builtin_LINE(); }
    `, 'c++17', [], true)
    const fn = (name: string) => walk(tree, 'FunctionDefinition').find(f => f.id?.name === name && f.body)
    for (const [name, file, line, nested] of [['caller', 'client.cpp', 91, 92], ['second', 'second.cpp', 110, 110]] as const) {
      const calls = walk(fn(name), 'CallExpression')
      const result = calls.find(c => c.callee.name === 'note' && c.arguments[0]._meta?.clang?.kind === 'SourceLocExpr')
      assert.ok(result)
      assert.deepStrictEqual(result.arguments.slice(0, 3).map((a: any) => a.value), [file, name, line])
      assert.strictEqual(result.arguments[3].type, 'Noop') // -E need not preserve columns
      const tag = calls.find(c => c.callee.name === 'nested').arguments[0]
      assert.strictEqual(tag.arguments[0].value, nested)
    }
    const explicit = walk(fn('caller'), 'CallExpression').find(c => c.callee.name === 'note' && c.arguments[0].value === 'explicit')
    assert.deepStrictEqual(explicit.arguments.map((e: any) => e.value), ['explicit', 'chosen', 6, 17])
    assert.strictEqual(walk(fn('caller'), 'ObjectProperty').find(p => p.key?.name === 'field')?.value?.value, 94)
    const init = walk(tree,'AssignmentExpression').find(e => e.left?.property?.name === 'field')
    assert.strictEqual(init.right.value, 74)
    assert.strictEqual(walk(fn('direct'), 'ReturnStatement')[0].argument.value, 'direct')
    assert.strictEqual(walk(fn('direct_line'), 'ReturnStatement')[0].argument.value, 189)
    const params = walk(tree,'VariableDeclaration').filter(n => n._meta?.isParameter)
    assert.ok(params.some(p => p.init?._meta?.clang?.kind === 'SourceLocExpr'))
    assert.ok(params.every(p => !walk(p.init,'Literal').some(l => l._meta?.clang?.kind === 'SourceLocExpr')))
  })

  it('uses the presumed line and original marker spelling for direct source builtins only', () => {
    const code = `#define CURRENT() __builtin_LINE()
#line 401 "stage/../named.c"
unsigned first(void) { return CURRENT(); }
const char *where(void) { return __builtin_FILE(); }
unsigned col(void) { return __builtin_COLUMN(); }
`
    for (const language of ['c','cpp'] as const) for (const mode of ['auto','off'] as const) {
      const tree = dumpLanguage('presumed-' + mode, code, language, language === 'c' ? 'c11' : 'c++17', [], true, mode)
      const value = (name: string) => walk(walk(tree, 'FunctionDefinition').find(f => f.id.name === name), 'ReturnStatement')[0].argument
      assert.strictEqual(value('first').value, 401)
      assert.strictEqual(value('first')._meta.clangSourceLocation, 'line')
      assert.strictEqual(value('where').value, 'stage/../named.c')
      assert.strictEqual(value('where')._meta.clangSourceLocation, 'file')
      assert.strictEqual(value('col').type, 'Noop')
      assert.strictEqual(tree._meta.clangBackend.unsupported.SourceLocExpr, 1)
    }
  })

  it('does not substitute the declaration line for an unknown caller in CLI JSON', () => {
    const tree = dumpLanguage('deferred-source', `
      unsigned f(unsigned n=__builtin_LINE()) { return n; }
      struct S { unsigned line=__builtin_LINE(); S() {} };
      unsigned test() {
        struct Local { unsigned line=__builtin_LINE(); Local() {} };
        Local value;
        S s;
        return f()+s.line+value.line;
      }`, 'cpp', 'c++17', [], true, 'off')
    const sites = (kind: string) => walk(tree, kind).filter(x => x._meta?.clang?.kind === 'SourceLocExpr')
    assert.ok(sites('Noop').length >= 2)
    assert.strictEqual(sites('Literal').length, 0)
    assert.ok(tree._meta.clangBackend.unsupported.SourceLocExpr >= 2)
  })

  it('restores inherited defaults, constructor defaults and in-class field initializers', () => {
    const source = path.join(directory, 'default-values.cpp')
    fs.writeFileSync(source, `int input(){return 5;} int forward(int value=input()); int forward(int value){return value;}
      struct Box { int field=input(); Box(){} int get(int value=input()){return value;} };
      struct WithDefault { int field; WithDefault(int value=input()): field(value){} };
      int main(){ Box box; WithDefault other; return forward()+box.get()+other.field; }`)
    const database = path.join(directory, 'default-values.compile.json')
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang++', '-c', source] }]))
    const report = path.join(directory, 'default-values.json')
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'cpp', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    assert.strictEqual(ast._meta.clangBackend.status, 'converted', JSON.stringify(ast._meta.clangBackend))
    const main = walk(ast, 'FunctionDefinition').find(fn => fn.id?.name === 'main')
    const forward = walk(main, 'CallExpression').find(call => call.callee.name === 'forward')
    const member = walk(main, 'CallExpression').find(call => call.callee.type === 'MemberAccess')
    const constructor = walk(main, 'NewExpression').find(call => call.callee.name === 'WithDefault')
    for (const call of [forward, member, constructor]) assert.strictEqual(call.arguments[0].callee.name, 'input')
    const box = walk(ast, 'ClassDefinition').find(record => record.id.name === 'Box')
    const body = box.body.find((member: any) => member._meta?.isConstructor).body
    assert.strictEqual(walk(body, 'AssignmentExpression')[0].right.callee.name, 'input')
  })

  it('preserves GNU assembly operands and source metadata without unsupported diagnostics', () => {
    const source = path.join(directory, 'assembly.c')
    fs.writeFileSync(source, 'void empty(void){ __asm__(""); } void active(int value){ __asm__ volatile("nop %0" : "+r"(value) : : "memory"); }')
    const database = path.join(directory, 'assembly.compile.json')
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang', '-c', source] }]))
    const report = path.join(directory, 'assembly.json')
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'c', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    const empty = walk(ast, 'FunctionDefinition').find(fn => fn.id.name === 'empty')
    assert.strictEqual(walk(empty, 'Noop')[0]._meta.emptyInlineAssembly, true)
    const active = walk(ast, 'FunctionDefinition').find(fn => fn.id.name === 'active')
    const assembly = walk(active, 'Sequence').find(node => node._meta.gnuAsm)
    assert.ok(assembly)
    assert.strictEqual(assembly._meta.gnuAsm.volatile, true)
    assert.strictEqual(assembly._meta.gnuAsm.modeled, false)
    assert.match(assembly._meta.gnuAsm.text, /"nop %0"/)
    assert.match(assembly._meta.gnuAsm.text, /"memory"/)
    assert.ok(walk(assembly, 'Identifier').some(identifier => identifier.name === 'value'))
    assert.strictEqual(ast._meta.clangBackend.unsupported.GCCAsmStmt, undefined)
    assert.strictEqual(ast._meta.clangBackend.status, 'converted')
  })

  it('records general goto direction without treating control flow as unsupported', () => {
    const source = path.join(directory, 'general-goto.c')
    fs.writeFileSync(source, 'int forward(int n){ if(n) goto done; n++; done: return n; } int backward(int n){ start: if(n > 0) goto start; else n = 2; return n; }')
    const database = path.join(directory, 'general-goto.compile.json')
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang', '-c', source] }]))
    const report = path.join(directory, 'general-goto.json')
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'c', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    const jumps = walk(ast, 'Noop').filter(node => node._meta.gotoKind)
    const forward = jumps.find(node => node._meta.goto === 'done')
    const backward = jumps.find(node => node._meta.goto === 'start')
    assert.ok(forward)
    assert.ok(backward)
    assert.strictEqual(forward._meta.gotoKind, 'forward')
    assert.strictEqual(backward._meta.gotoKind, 'backward')
    assert.ok(Number.isInteger(forward._meta.gotoTargetOffset))
    assert.ok(Number.isInteger(backward._meta.gotoTargetOffset))
    assert.strictEqual(ast._meta.clangBackend.unsupported.goto_control_flow, undefined)
    assert.strictEqual(ast._meta.clangBackend.status, 'converted')
  })

  it('preserves unresolved dependent enum initializers as explicit metadata', () => {
    const source = path.join(directory, 'dependent-enum.cpp')
    fs.writeFileSync(source, 'template<class T> struct Limits { enum E { bytes = sizeof(T), next }; };')
    const database = path.join(directory, 'dependent-enum.compile.json')
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang++', '-std=c++17', '-c', source] }]))
    const report = path.join(directory, 'dependent-enum.json')
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'cpp', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    const enumeration = walk(ast, 'ClassDefinition').find(node => node._meta.kind === 'enum')
    assert.ok(enumeration)
    assert.deepStrictEqual(enumeration.body.map((node: any) => node.id.name), ['bytes', 'next'])
    assert.ok(enumeration.body.every((node: any) => node.init._meta.dependentEnumValue === true))
    assert.strictEqual(ast._meta.clangBackend.unsupported.dependent_enum_value, undefined)
    assert.strictEqual(ast._meta.clangBackend.status, 'converted')
  })

  it('records native batch failures and keeps later entries after goto lowering', () => {
    const input = path.join(directory, 'batch')
    fs.mkdirSync(input)
    const sources = [
      ['broken.c', '#include "missing.h"'],
      ['partial.c', 'int f(int n) { start: if(n--) goto start; return 0; }'],
      ['valid.c', 'int valid(void) { return 1; }'],
    ]
    const records = sources.map(([name, code]) => {
      const file = path.join(input, name)
      fs.writeFileSync(file, code)
      return { directory: input, file, arguments: ['clang', '-c', file] }
    })
    const database = path.join(input, 'compile_commands.json')
    fs.writeFileSync(database, JSON.stringify(records))
    const report = path.join(directory, 'batch-report')
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', input,
      '--language', 'c', '--dumpAllAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 2, child.stdout + child.stderr)
    const manifest = JSON.parse(fs.readFileSync(path.join(report, 'manifest.json'), 'utf8'))
    assert.strictEqual(manifest.astBackend, 'clang')
    assert.strictEqual(manifest.completed, 3)
    assert.deepStrictEqual(manifest.results.map((row: any) => row.status), ['failed', 'no_syntax_errors', 'no_syntax_errors'])
    assert.deepStrictEqual(manifest.results[1].conversionDiagnostics, {})
    assert.strictEqual(manifest.results[0].output, null)
  })

  it('rejects incompatible compiler drivers and unknown backend names visibly', () => {
    const source = path.join(directory, 'invalid-backend.c')
    fs.writeFileSync(source, 'int f(void){return 0;}')
    const database = path.join(directory, 'invalid-backend.compile.json')
    for (const [driver, backend, message] of [['gcc', 'clang', /clang/i], ['clang', 'unknown', /Unknown --cAstBackend/]] as const) {
      fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: [driver, '-c', source] }]))
      const report = path.join(directory, driver + '-invalid.json')
      const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
        '--language', 'c', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', backend, '--report', report], { cwd: engine, encoding: 'utf8' })
      assert.strictEqual(child.status, 2)
      assert.match(child.stderr, message)
      assert.ok(!fs.existsSync(report))
    }
  })

  it('produces identical metadata and UAST with one-pass and two-pass readers', async () => {
    const source = path.join(directory, 'equivalence.cpp')
    fs.writeFileSync(source, `namespace N { template<class T> struct Box { T value; T get(){ return value; } }; }
      int input(){return 2;} int f(int value=input()){return value;} int main(){ N::Box<int> box{1}; return f()+box.get(); }`)
    const rawFile = path.join(directory, 'equivalence.ii')
    const preprocessed = spawnSync('clang++', ['-std=c++17', '-E', source, '-o', rawFile], { encoding: 'utf8' })
    assert.strictEqual(preprocessed.status, 0, preprocessed.stderr)
    const dump = spawnSync('clang++', ['-x', 'c++-cpp-output', '-std=c++17', '-fsyntax-only', '-Xclang', '-ast-dump=json', rawFile], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
    assert.strictEqual(dump.status, 0, dump.stderr)
    const file = path.join(directory, 'equivalence.ast.json')
    fs.writeFileSync(file, dump.stdout)
    const raw = fs.readFileSync(rawFile, 'utf8')
    const options = { raw, sourceMap: decodeLineMarkers(raw, directory).sourceMap, sourcefile: source, language: 'cpp' as const }
    const normal = await readCompilerDeclarations(file)
    const expected = await convertClangAstFile(file, options)
    const converter = new ClangUastConverter(options)
    const actual = await readCompilerDeclarations(file, { shouldRetain: node => converter.includesDeclaration(node), consume: node => converter.add(node) })
    assert.deepStrictEqual(actual, normal)
    assert.deepStrictEqual(converter.finish(), expected)
  })

  it('rejects malformed compiler AST input', async () => {
    const file = path.join(directory, 'bad-ast.json')
    fs.writeFileSync(file, '{"kind":"TranslationUnitDecl","inner":[')
    await assert.rejects(convertClangAstFile(file, { sourcefile: 'bad.c', language: 'c', raw: '', sourceMap: [] }))
  })
})
