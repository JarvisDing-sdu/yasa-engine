import * as assert from 'assert'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { spawnSync } from 'child_process'
import { describe, it, before, after } from 'mocha'
import { readCompilerDeclarations } from '../../../src/engine/parser/c-family/compiler-declarations'
import { decodeLineMarkers } from '../../../src/engine/parser/c-family/source-map'
import { ClangUastConverter, convertClangAstFile } from '../../../src/engine/parser/c-family/clang-uast'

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

  function dumpCpp(name: string, code: string, standard = 'c++17', extraFlags: string[] = []) {
    const source = path.join(directory, name + '.cpp')
    const database = source + '.compile.json', report = source + '.json'
    fs.writeFileSync(source, code)
    fs.writeFileSync(database, JSON.stringify([{ directory, file: source, arguments: ['clang++', '-std=' + standard, ...extraFlags, '-c', source] }]))
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'cpp', '--dumpAST', '--cCompileCommands', database, '--cAstBackend', 'clang', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(child.status, 0, child.stdout + child.stderr)
    return JSON.parse(fs.readFileSync(report, 'utf8'))
  }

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
    assert.strictEqual(ast._meta.clangBackend.unsupported.template_default_binding, 1)
    assert.strictEqual(walk(ast, 'CallExpression').length, 0)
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
