import * as assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { spawnSync } from 'node:child_process'
import { after, before, describe, it } from 'mocha'
import { countedLoopTest, exactIterations, fitsLoopBudget, foldConstant, maxExactIterations, maxTailSteps, proveTailSteps } from '../../../src/engine/analyzer/c-family/c/c-const-eval'
import CFamilyAnalyzer = require('../../../src/engine/analyzer/c-family/c-family-analyzer')
import { joinTargets } from '../../../src/engine/analyzer/c-family/c/storage-location'
import { CTypeIndex } from '../../../src/engine/analyzer/c-family/c/c-types'
import { impliedArm, indexCondition, type IndexCondition } from '../../../src/engine/analyzer/c-family/c/integer-choice'
import { byteCount, elementSteps, integerCastOperand } from '../../../src/engine/analyzer/c-family/c/element-offset'
const Analyzer = require('../../../src/engine/analyzer/common/analyzer')

describe('C expression and storage semantics', function () {
  it('keeps the same array cells when a single-level pointer adds const', () => {
    const analyzer = Object.create(CFamilyAnalyzer.prototype)
    analyzer.addresses = new WeakMap()
    const node = (type: string) => ({ _meta: { clang: { type } } })
    const data = { vtype: 'object', ast: { node: { _meta: { isArray: true, clang: { type: 'Word[6]' } } } } }
    const source = analyzer.arrayCursor(data, node('Word *'))
    const view = analyzer.arrayCursor(data, node('const Word *'))
    assert.deepEqual(view, { ...source, type: 'const Word*' })
    assert.equal(view.array, data)
    const base = {}
    analyzer.arrayCursors = new WeakMap([[base, { ...source, offset: 2 }]])
    const next = analyzer.shiftedCursor({}, base, node('const Word *'), 3, {})
    assert.deepEqual(analyzer.arrayCursor(next, node('const Word *')), { ...view, offset: 5 })
    assert.equal(analyzer.arrayCursor(base, node('Word *')).offset, 2)
    assert.equal(analyzer.arrayCursor(next, node('Word *')), undefined)
    assert.equal(analyzer.shiftedCursor({}, next, node('const Word *'), 2, {}), undefined)
    const end = analyzer.shiftedCursor({}, next, node('const Word *'), 1, {})
    assert.equal(analyzer.arrayPointee(end, node('const Word *'), {}), undefined)
  })

  it('rejects removing qualifiers, volatile reads, other types and unsafe nested qualifications', () => {
    const analyzer = Object.create(CFamilyAnalyzer.prototype)
    analyzer.addresses = new WeakMap()
    const match = (element: string, pointer: string) => {
      const data = { vtype: 'object', ast: { node: { _meta: { isArray: true, clang: { type: element + '[3]' } } } } }
      return analyzer.arrayCursor(data, { _meta: { clang: { type: pointer } } })
    }
    for (const [element, pointer] of [
      ['const unsigned int', 'unsigned int *'], ['int', 'const unsigned int *'],
      ['int', 'const volatile int *'], ['volatile int', 'const int *'], ['int *', 'const int **'],
      ['int *', 'int *const *'], ['int', 'const void *'], ['long', 'const int *'],
    ]) assert.equal(match(element, pointer), undefined)
    assert.equal(match('const int', 'const int *').type, 'const int*')
  })

  it('recovers byte steps only with a known layout and checks each intermediate offset', () => {
    const meta = (type: string, kind = 'DeclRefExpr') => ({ _meta: { clang: { kind, type } } })
    const pointer = meta('unsigned char *')
    const target = { expression: pointer,
      _meta: { ...meta('int *', 'CStyleCastExpr')._meta, clangElementBytes: 4 } }
    const base = { type: 'Object' }
    const step = (v: any, operator: string, n: number) => ({
      type: 'BinaryExpression', operator, left: v, right: { type: 'Literal', value: n },
      ast: { node: { ...meta('unsigned char *', 'BinaryOperator'), operator, left: pointer, right: meta('int') } },
    })
    const path = step(step(base, '+', 12), '-', 8)
    assert.deepEqual(elementSteps(target, path), { base, steps: [3, -2] })
    assert.deepEqual(elementSteps({ ...target, _meta: { ...target._meta, clangElementBytes: 2 } }, path),
      { base, steps: [6, -4] })
    assert.equal(elementSteps({ ...meta('int *','CStyleCastExpr'), expression: pointer }, path), undefined)
    assert.equal(elementSteps({ ...target, expression: meta('void *') }, path), undefined)
    assert.equal(elementSteps(target, step(step(base, '+', 3), '+', 1)), undefined)
    assert.equal(elementSteps(target, step(base, '+', 4.5)), undefined)
    assert.equal(elementSteps(target, step(base, '+', 32768)), undefined)
    assert.equal(elementSteps(target, step({ ...base, cNumericTaint: true }, '+', 8)), undefined)
    assert.equal(elementSteps(target, { ...path, right: { ...path.right, taint: { isTaintedRec: true } } }), undefined)
  })

  it('checks the byte alias on the cast and the evaluated steps', () => {
    const expr = (type: string) => ({ _meta: { clang: { type, kind: 'BinaryOperator' } } })
    const base = { type: 'Object' }
    const offset = { type: 'BinaryExpression', operator: '+', left: base, right: { type: 'Literal', value: 4 },
      ast: { node: { ...expr('Pixel *'), operator: '+', left: expr('Pixel *'), right: expr('int') } } }
    const cast = { expression: expr('Pixel *'),
      _meta: { clang: { kind: 'CStyleCastExpr', type: 'int *' }, clangElementBytes: 4, clangByteAlias: 'Pixel *' } }
    assert.deepEqual(elementSteps(cast, offset), { base, steps: [1] })
    assert.equal(elementSteps({ ...cast, _meta: { ...cast._meta, clangByteAlias: undefined } }, offset), undefined)
    assert.equal(elementSteps({ ...cast, expression: expr('Word *') }, offset), undefined)
    const other = { node: { ...offset.ast.node, ...expr('Word *') } }
    assert.equal(elementSteps(cast, { ...offset, ast: other }), undefined)
  })

  it('permits an exact wide literal before conversion without relaxing offset bounds', () => {
    const expr = { _meta: { clang: { type: 'unsigned int' } } }
    const operand = { type: 'Literal', value: 65544 }
    assert.equal(integerCastOperand(expr, operand), 65544)
    assert.equal(byteCount(expr, operand), undefined)
    for (const value of [NaN, 1.25, Infinity, Number.MAX_SAFE_INTEGER + 1])
      assert.equal(integerCastOperand(expr, { ...operand, value }), undefined)
    assert.equal(integerCastOperand(expr, { ...operand, cNumericTaint: true }), undefined)
    assert.equal(integerCastOperand({ _meta: { clang: { type: 'volatile int' } } }, operand), undefined)
  })

  it('uses saved numeric operands for byte arithmetic without re-evaluating a call', () => {
    const n = (value: number) => ({ type: 'Literal', value })
    const expr = { operator: '*', _meta: { clang: { type: 'int', kind: 'BinaryOperator' } } }
    const product = { type: 'BinaryExpression', ast: { node: expr }, operator: '*', left: n(4), right: n(3) }
    assert.equal(byteCount({ type: 'Identifier' }, product), 12)
    assert.equal(byteCount({ _meta: { clang: { type: 'volatile int' } } }, product), undefined)
    assert.equal(byteCount(expr, { ...product, right: n(32767) }), undefined)
    assert.equal(byteCount(expr, { ...product, right: n(-3) }), -12)
    expr._meta.clang.type = 'unsigned long'
    assert.equal(byteCount(expr, { ...product, right: n(-3) }), undefined)
    assert.equal(byteCount(expr, { ...product, operator: '+', right: n(2) }), undefined)
    assert.equal(byteCount(expr, { ...product, right: { type: 'Symbol' } }), undefined)
    const loop: any = { ...product }
    loop.left = loop
    assert.equal(byteCount(expr, loop), undefined)
  })

  it('does not execute a dependent fold pattern as if the parameter pack contained one value', () => {
    const analyzer = Object.create(CFamilyAnalyzer.prototype)
    analyzer.processInstruction = () => { throw new Error('uninstantiated operand was evaluated') }
    const value = analyzer.processTupleExpression({ qid: 'abstract' }, {
      type: 'TupleExpression', elements: [{ type: 'SpreadElement' }], loc: { start: { line: 3, column: 8 } },
      _meta: { clangFoldExpression: { operator: ',', instantiated: false } },
    }, {})
    assert.ok(value)
  })

  this.timeout(60_000)
  let dir: string
  let ast: any
  const fn = (name: string) => ast.body.find((n: any) => n.type === 'FunctionDefinition' && n.id.name === name)
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-c-expression-'))
    const file = path.join(dir, 'expressions.c')
    const db = path.join(dir, 'compile_commands.json')
    const out = path.join(dir, 'unit.json')
    fs.writeFileSync(file, `
      union Number { int left; int right; };
      union Other { double left; int right; };
      struct Pair { int left; int right; };
      int shared(void) { union Number u = {.right = 7}; return u.right; }
      int separate(struct Pair p) { return p.right; }
      int mixed(union Other v) { return v.right; }
      int first(int *p);
      int array(void) { int a[4] = {2}; return first(a); }
      int pointer(int *p) { return first(p); }
      int side(void);
      int order(int n) { return (side(), n); }
      int logic(int n) { return (n && 0) || (n || 1); }
      int effect(void) { return side() && 0; }
      int observed(volatile int x) { return x && 0; }
      void change(int *p);
      void bounds(int stop) {
        for (int j=7; j<7; ++j) side();
        for (int j=5; j>=5; j--) side();
        for (int j=0; j<stop; ++j) side();
        for (int j=0; j<1; ++j) change(&j);
        for (int j=0; j<1; ++j) j -= 2;
        for (int j=0; j<1; ++j) stop += j;
        for (int j=0; j<2; ++j) side();
        for (int j=0; j<3; ++j) side();
      }
      int down(int i) { if(i <= 2) return i; return down(i - 2); }
      int up(int i) { if(i > 2) return i; return up(i + 1); }
      int divergent(int i) { if(i <= 0) return i; return divergent(i + 1); }
      int nonTail(int i) { if(i <= 0) return i; return 1 + nonTail(i - 1); }
    `)
    fs.writeFileSync(db, JSON.stringify([{ file, directory: dir, arguments: ['clang', '-std=c11', '-c', file] }]))
    const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--language', 'c-cpp',
      '--dumpAST', '--sourcePath', file, '--compileCommands', db, '--report', out],
    { cwd: path.resolve(__dirname, '../../..'), encoding: 'utf8' })
    assert.equal(child.status, 0, child.stdout + child.stderr)
    ast = JSON.parse(fs.readFileSync(out, 'utf8'))
  })
  after(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }) })

  it('shares a homogeneous union slot without renaming declarations or unrelated fields', () => {
    const record = ast.body.find((n: any) => n.type === 'ClassDefinition' && n.id.name === 'Number')
    assert.deepEqual(record.body.map((field: any) => field.id.name), ['left', 'right'])
    const [local, read] = fn('shared').body.body
    assert.equal(local.init.properties[0].key.name, 'left')
    assert.equal(read.argument.property.name, 'left')
    assert.equal(read.argument.property._meta.clangFieldSpelling, 'right')
    for (const name of ['mixed', 'separate']) assert.equal(fn(name).body.body[0].argument.property.name, 'right')
  })

  it('distinguishes an array decay from an existing pointer argument', () => {
    const [local, ret] = fn('array').body.body
    const arg = ret.argument.arguments[0]
    assert.equal(arg._meta.clangArrayDecay.declaration, local.id._meta.clangDeclarationId)
    assert.equal(arg._meta.clangArrayDecay.type, 'int *')
    assert.equal(fn('pointer').body.body[0].argument.arguments[0]._meta.clangArrayDecay, undefined)
  })

  it('visits each coroutine operand once without returning it as a regular function result', () => {
    const analyzer = Object.create(CFamilyAnalyzer.prototype)
    analyzer.flow = { dead: false }
    const seen: string[] = []
    const scope = { qid: 'test' }
    analyzer.processInstruction = (_: any, value: any) => { seen.push(value.name); return value }
    for (const name of ['yield', 'await']) {
      const operand = { type: 'Identifier', name }
      const result = analyzer.processYieldExpression(scope, {
        type: 'YieldExpression', argument: operand, _meta: { clangSuspension: name },
      }, {})
      assert.notEqual(result, operand)
      assert.equal(analyzer.flow.dead, false)
    }
    const payload = { type: 'Identifier', name: 'payload' }
    const result = analyzer.processReturnStatement(scope, {
      type: 'ReturnStatement', argument: payload, _meta: { clangCoroutineReturn: true },
    }, {})
    assert.notEqual(result, payload)
    assert.notEqual(analyzer.lastReturnValue, payload)
    assert.equal(analyzer.flow.dead, true)
    assert.deepEqual(seen, ['yield','await','payload'])
  })

  it('prunes a scalar conditional only for a proven read and never repeats the test', () => {
    const analyzer = Object.create(CFamilyAnalyzer.prototype)
    analyzer.flow = {}
    const read = (type: string) => ({
      type: 'Identifier', name: 'which', _meta: { clang: { kind: 'DeclRefExpr', type }, clangDeclarationId: 'n' },
    })
    const lit = (value: number | boolean) => ({ type: 'Literal', value })
    const n = read('int')
    assert.equal(analyzer.conditionalChoice(n, lit(-1), {}), true)
    assert.equal(analyzer.conditionalChoice(read('const unsigned int'), lit(0), {}), false)
    for (const expr of [read('volatile int'), read('float'), read('char'), read('int *'), { type: 'Identifier' },
      { ...n, _meta: { ...n._meta, cFamilySymbol: 'global' } }, { type: 'CastExpression', expression: n }])
      assert.equal(analyzer.conditionalChoice(expr, lit(1), {}), undefined)
    for (const value of [undefined, { type: 'UnionValue' }, lit(65536), lit(1.5),
      { ...lit(0), taint: { isTainted: true } }, { ...lit(1), taint: { isTaintedRec: true } }])
      assert.equal(analyzer.conditionalChoice(n, value, {}), undefined)
    assert.equal(analyzer.conditionalChoice(read('unsigned int'), lit(-1), {}), undefined)
    assert.equal(analyzer.conditionalChoice(n, lit(0), { einfo: { loop_stack: [{}] } }), undefined)
    analyzer.flow.uncertainWrites = new Set(['n'])
    assert.equal(analyzer.conditionalChoice(n, lit(0), {}), undefined)
    analyzer.flow.uncertainWrites.clear()
    const other = read('long'), chosen = read('short')
    const calls: any[] = []
    analyzer.processInstruction = (_: any, expr: any) => {
      calls.push(expr)
      if (expr === n) return lit(0)
      assert.equal(expr, chosen)
      return lit(28)
    }
    const node = { test: n, consequent: other, alternative: chosen, _meta: { clang: { kind: 'ConditionalOperator' } } }
    assert.equal(analyzer.processConditionalExpression({}, node, {}).value, 28)
    assert.deepEqual(calls, [n, chosen])
  })

  it('chooses a comparison only when all possible local integers agree', () => {
    const analyzer = Object.create(CFamilyAnalyzer.prototype)
    analyzer.flow = {}
    const id = (name: string) => ({
      type: 'Identifier', name, _meta: { clang: { kind: 'DeclRefExpr', type: 'int' }, clangDeclarationId: name },
    })
    const primitive = (value: number) => ({ type: 'Literal', vtype: 'primitive', value })
    const choices = (...values: number[]) => ({ vtype: 'union', value: values.map(primitive) })
    const choose = (operator: string, left: any, right: any, state = {}, a: any = id('x'), b: any = id('y')) =>
      analyzer.conditionalChoice(
        { type: 'BinaryExpression', operator, left: a, right: b, _meta: { clang: { kind: 'BinaryOperator', type: 'bool' } } },
        { type: 'BinaryExpression', operator, left, right }, state)
    assert.equal(choose('<', choices(-1, 2), choices(3, 4)), true)
    assert.equal(choose('>=', primitive(2), choices(3, 4)), false)
    assert.equal(choose('==', choices(1, 3), choices(2, 4)), false)
    assert.equal(choose('!=', choices(2, 2), primitive(2)), false)
    assert.equal(choose('>', choices(-1, 3), primitive(2)), undefined)
    // Equal sets do not mean the two variables always take equal values.
    assert.equal(choose('==', choices(1, 2), choices(1, 2)), undefined)
    assert.equal(choose('<=', choices(0, 1), primitive(1)), true)
    assert.equal(choose('<', primitive(1), primitive(2), { einfo: { loop_stack: [{}] } }), undefined)
    const x = id('x')
    for (const expr of [
      { ...x, _meta: { ...x._meta, cFamilySymbol: { global: true } } },
      { ...x, type: 'CallExpression' }, { ...x, _meta: { ...x._meta, clangDeclarationId: undefined } },
      ...['volatile int', 'double', 'int *', 'T'].map(type => ({ ...x, _meta: { ...x._meta, clang: { ...x._meta.clang, type } } })),
    ]) assert.equal(choose('<', primitive(1), primitive(2), {}, expr), undefined)
    for (const v of [
      { ...primitive(0), vtype: 'symbol' }, { ...primitive(1), cNumericTaint: true },
      { ...primitive(0), taint: { isTaintedRec: true } }, { ...primitive(0), taint: { isTainted: true } },
      primitive(1.5), primitive(65536), choices(), { ...choices(1), isTuple: true },
      choices(...Array(17).fill(0)), { vtype: 'union', value: [primitive(0), undefined] },
      { vtype: 'union', value: [primitive(0), { ...primitive(1), cNumericTaint: true }] },
    ]) assert.equal(choose('<', v, primitive(2)), undefined)
    analyzer.flow.uncertainWrites = new Set(['y'])
    assert.equal(choose('<', primitive(1), primitive(2)), undefined)
  })

  it('uses evaluated nested integer selections without guessing through effects or conversions', () => {
    const analyzer = Object.create(CFamilyAnalyzer.prototype)
    analyzer.flow = {}
    const local = (name: string, type = 'int') => ({
      type: 'Identifier', name, _meta: { clang: { kind: 'DeclRefExpr', type }, clangDeclarationId: name },
    })
    const primitive = (value: number) => ({ type: 'Literal', vtype: 'primitive', value })
    const comparison = (left: any, right: any) => ({
      type: 'BinaryExpression', operator: '<', left, right, _meta: { clang: { kind: 'BinaryOperator', type: 'int' } },
    })
    const x = local('x'), y = local('y'), z = local('z', 'const int')
    const selection = (left: any, right: any) => ({
      type: 'ConditionalExpression', test: comparison(left, right), consequent: left, alternative: right,
      _meta: { clang: { kind: 'ConditionalOperator', type: 'int' } },
    })
    const choose = (expr: any, value: any) =>
      analyzer.conditionalChoice(comparison(expr, z), comparison(value, primitive(7)), {})
    const inner = selection(x, y)
    assert.equal(choose(inner, primitive(4)), true)
    assert.equal(choose(selection(inner, z), primitive(7)), false)
    let deep = inner
    for (let i = 0; i < 6; i++) deep = selection(deep, z)
    assert.equal(choose(deep, primitive(4)), undefined)
    assert.equal(choose(inner, { vtype: 'union', value: [primitive(2), primitive(6)] }), true)
    assert.equal(choose(inner, { vtype: 'union', value: [primitive(4), primitive(8)] }), undefined)
    assert.equal(choose(inner, { ...primitive(4), cNumericTaint: true }), undefined)
    for (const alternative of [
      local('y', 'volatile int'), local('y', 'unsigned int'), { ...y, type: 'CallExpression' },
      { ...y, type: 'UpdateExpression' }, { ...y, _meta: { ...y._meta, cFamilySymbol: {} } },
    ]) assert.equal(choose({ ...inner, alternative }, primitive(4)), undefined)
    assert.equal(choose({ ...inner, test: { ...inner.test, operator: '+' } }, primitive(4)), undefined)
    assert.equal(choose({ ...inner, test: { ...inner.test, type: 'CallExpression' } }, primitive(4)), undefined)
    analyzer.flow.uncertainWrites = new Set(['y'])
    assert.equal(choose(inner, primitive(4)), undefined)
  })

  it('proves implications only between stable comparisons of the same input', () => {
    const parameter = {}
    const literal = (value: number) => ({ type: 'Literal', value, vtype: 'primitive',
      _meta: { clang: { kind: 'IntegerLiteral', type: 'int' } } })
    const earlier = literal(1), later = literal(3)
    const order = { vtype: 'union', value: [earlier, later] }
    const create = (operator: string, bound: number, input: object, result: any = order) => {
      const test = { type: 'BinaryExpression', operator, left: { vtype: 'uninitialized' }, right: literal(bound) }
      return indexCondition({ test, consequent: earlier, alternative: later }, test, result, input)
    }
    const ops = ['<', '<=', '>', '>=', '==', '!=']
    const guards: IndexCondition[] = []
    for (const op of ops) for (const n of [0, 1, 2, 5]) guards.push(create(op, n, parameter)!)
    // Enumerate a whole domain on both sides of all test boundaries. No
    // general implication follows where the previous result can be either.
    for (const prior of guards) for (const current of guards) for (const select of [false, true]) {
      const possible = new Set<boolean>()
      for (let i = -20; i <= 20; ++i)
        if (current.compare(i, current.bound) === select) possible.add(prior.compare(i, prior.bound))
      assert.equal(impliedArm(prior, current, select), possible.size === 1 ? [...possible][0] : undefined)
    }
    assert.equal(impliedArm(guards[0], { ...guards[0], input: {} }, true), undefined)
    assert.equal(create('==', 2, parameter, { ...order, value: [later, earlier] }), undefined)
    assert.equal(create('==', 2, parameter, { ...order, value: [later] }), undefined)
    assert.equal(create('==', 2, parameter, { ...order, cNumericTaint: true }), undefined)
  })

  it('rejects a mutable, escaping or volatile parameter as a shared guard', () => {
    const id = () => ({ type: 'Identifier', name: 'k', _meta: { clangDeclarationId: 'p' } })
    const test = () => ({ type: 'BinaryExpression', operator: '>', left: id(),
      _meta: { clang: { kind: 'BinaryOperator' } }, right: { type: 'Literal', value: 1 } })
    const stable = (type: string, extra?: any) => {
      const index = new CTypeIndex()
      const a = test(), b = test()
      index.annotate({ body: [{ type: 'FunctionDefinition', parameters: [
        { id: id(), _meta: { clang: { kind: 'ParmVarDecl', type, id: 'p' } } },
      ], body: [a, extra, b] }] })
      assert.equal(index.stableComparisons.has(a), index.stableComparisons.has(b))
      return index.stableComparisons.has(a)
    }
    assert.equal(stable('int'), true)
    assert.equal(stable('const int'), true)
    for (const t of ['int &', 'volatile int', 'double', 'int *']) assert.equal(stable(t), false)
    for (const use of [{ type: 'AssignmentExpression', left: id() }, { type: 'ReferenceExpression', argument: id() },
      { type: 'UnaryExpression', operator: '++', argument: id() }, { type: 'CallExpression', arguments: [id()] }])
      assert.equal(stable('int', use), false)
  })

  it('bounds evaluated index arithmetic and preserves labelled, wrapping and target-specific results', () => {
    const analyzer = Object.create(CFamilyAnalyzer.prototype)
    analyzer.processInstruction = () => { throw new Error('an index was replayed') }
    const lit = (value: number) => ({ type: 'Literal', value })
    const binary = (left: any, operator: string, right: any, type = 'int') => ({
      qid: 'test.index', type: 'BinaryExpression', operator, left, right, _meta: { clang: { kind: 'BinaryOperator', type } },
    })
    const sum = binary(lit(1), '+', lit(2))
    const product = binary(sum, '*', lit(3))
    assert.equal(analyzer.cellIndex(product, product).value, 9)
    const negative = binary(lit(1), '-', lit(2))
    assert.equal(analyzer.cellIndex(negative, negative).value, -1)
    const large = binary(lit(20000), '+', lit(20000))
    const marked = { ...lit(2), taint: { isTaintedRec: true } }
    for (const input of [
      binary(lit(0), '-', lit(1), 'unsigned int'), binary(lit(-1), '+', lit(2), 'unsigned long'),
      binary(large, '-', lit(20000)), binary(lit(2), '/', lit(1)), binary(lit(0), '+', marked),
      binary(sum, '*', lit(1), 'double'), binary({ type: 'Identifier', name: 'i' }, '-', lit(2)),
      binary({ ...lit(1), _meta: { clang: { type: 'volatile int' } } }, '+', lit(2)),
      binary({ ...sum, taint: { isTaintedRec: true } }, '+', lit(2)),
    ]) assert.equal(analyzer.cellIndex(input, input), input)
  })

  it('folds saved index arithmetic only when a resolved integer type and captured operands agree', () => {
    const analyzer = Object.create(CFamilyAnalyzer.prototype)
    analyzer.processInstruction = () => { throw new Error('do not replay the saved expression') }
    const meta = (kind: string, integerType?: string) => ({ clang: { kind, type: 'Count', integerType } })
    const lit = (value: number) => ({ type: 'Literal', value })
    const index = (integerType?: string) => ({ type: 'Identifier', _meta: meta('DeclRefExpr', integerType) })
    const source = { type: 'BinaryExpression', operator: '*', left: lit(2), right: lit(2),
      _meta: meta('BinaryOperator', 'unsigned long') }
    const product = { ...source, ast: { node: source } }
    assert.equal(analyzer.indexNumber(index('unsigned long'), product), 4)
    assert.equal(analyzer.indexNumber(index('const unsigned long'), product), 4)
    assert.equal(byteCount(source,product), 4)
    for (const type of [undefined, 'unsigned short', 'long', 'volatile unsigned long', 'double'])
      assert.equal(analyzer.indexNumber(index(type), product), undefined)
    const wrap = { ...source, operator: '-', left: lit(0), right: lit(1) }
    assert.equal(analyzer.indexNumber(wrap, wrap), undefined)
    assert.equal(byteCount(wrap, wrap), undefined)
    for (const invalid of [{ ...product, taint: { isTainted: true } }, { ...product, cNumericTaint: true },
      { ...product, operator: '+' }, { ...product, right: { type: 'Symbol' } }]) {
      assert.equal(analyzer.indexNumber(index('unsigned long'), invalid), undefined)
      assert.equal(byteCount(source, invalid), undefined)
    }
  })

  it('evaluates a built-in sign once and preserves uncertain or non-integral operands', () => {
    const analyzer = Object.create(CFamilyAnalyzer.prototype)
    const run = (value: number, type: string, options: any = {}) => {
      let visits = 0
      analyzer.processInstruction = () => {
        visits++
        return { type: 'Literal', value, ...options.operand }
      }
      const kind = type === 'int' ? 'IntegerLiteral' : 'FloatingLiteral'
      const node = {
        type: 'UnaryExpression', operator: '-', loc: { start: { line: 4, column: 7 } },
        _meta: { clang: { kind: 'UnaryOperator', type } },
        argument: { type: 'Literal', value, _meta: { clang: { kind, type } }, ...options.argument },
      }
      const result = analyzer.processUnaryExpression({ qid: 'local' }, node, options.state || {})
      assert.equal(visits, 1)
      return result
    }
    assert.equal(run(7, 'int').value, -7)
    assert.equal(run(2, 'double').value, -2)
    assert.equal(run(1, 'float').value, -1)
    for (const v of [
      run(0, 'float'), run(0.5, 'double'), run(32768, 'int'), run(3, 'unsigned int'),
      run(3, 'float', { argument: { type: 'Identifier' } }),
      run(3, 'int', { operand: { cNumericTaint: true } }),
      run(3, 'int', { state: { einfo: { loop_stack: [{}] } } }),
    ]) assert.equal(v.type, 'UnaryExpression')
  })

  it('preserves non-integral, labelled, out-of-range and uncertain compound results', () => {
    const analyzer = Object.create(CFamilyAnalyzer.prototype)
    analyzer.flow = {}
    const read = (type: string) => ({
      type: 'Identifier', _meta: { clang: { kind: 'DeclRefExpr', type }, clangDeclarationId: 'target' },
    })
    const lit = (value: number) => ({ type: 'Literal', value })
    const node = { _meta: { clang: { kind: 'CompoundAssignOperator', type: 'int' } },
      left: read('int'), operator: '+=', cOriginalRight: read('int') }
    const value = { type: 'BinaryExpression', qid: 'scope', operator: '+', left: lit(11), right: lit(7) }
    const apply = (n: any, v: any, s = {}) => analyzer.compoundAssignmentResult(n, v, s)
    assert.equal(apply(node, value).value, 18)
    for (const v of [
      { ...value, left: lit(32767) }, { ...value, left: lit(0.25) }, { ...value, left: { type: 'UnionValue' } },
      { ...value, left: { ...lit(11), taint: { isTaintedRec: true } } },
      { ...value, right: { ...lit(7), cNumericTaint: true } }, { ...value, taint: { isTainted: true } },
      { ...value, right: lit(32768) }, { ...value, operator: '/' },
    ]) assert.equal(apply(node, v), v)
    for (const n of [
      { ...node, left: read('unsigned int') }, { ...node, left: read('volatile int') },
      { ...node, cOriginalRight: read('float') }, { ...node, _meta: {} }, { ...node, operator: '-=' },
    ]) assert.equal(apply(n, value), value)
    assert.equal(apply(node, value, { einfo: { loop_stack: [{}] } }), value)
    analyzer.flow.uncertainWrites = new Set(['target'])
    assert.equal(apply(node, value), value)
    analyzer.flow = { optionalWrites: new Set() }
    assert.equal(apply(node, value), value)
    assert.equal(Analyzer.prototype.compoundAssignmentResult.call({}, node, value, {}), value)
  })

  it('forwards only observed storage and restores nested return observations on failure', () => {
    const analyzer = Object.create(CFamilyAnalyzer.prototype)
    const call = { type: 'CallExpression' }, leaf = { type: 'Identifier' }
    const location = { scope: {}, node: leaf }
    const result = { type: 'Literal', value: 77 }
    analyzer.withLocations([call], () => {
      assert.equal(analyzer.forwardLocation(call, leaf, {}, () => result), result)
      assert.equal(analyzer.evaluatedLocation(call, {}), undefined)
      assert.equal(analyzer.forwardLocation(call, leaf, {}, () => {
        analyzer.rememberLocation(leaf, location)
        assert.throws(() => analyzer.forwardLocation(call, leaf, {}, () => {
          analyzer.rememberLocation(leaf, { scope: {}, node: leaf })
          throw new Error('nested')
        }), /nested/)
        assert.equal(analyzer.evaluatedLocation(leaf, {}), location)
        return result
      }), result)
      assert.equal(analyzer.evaluatedLocation(call, {}), location)
      assert.equal(analyzer.watchingLocation(leaf), false)
    })
    assert.equal(analyzer.evaluatedLocations, undefined)
  })

  it('joins only complete sets of concrete destinations, not equal values', () => {
    const owner = {}
    const at = (value: number, scope = owner) => ({ scope, member: true, node: { type: 'Literal', value } })
    const a = at(2), b = at(3), other = at(2, {})
    assert.equal(joinTargets(a, at(2)), a)
    assert.deepEqual(joinTargets(a, other), [a, other])
    assert.deepEqual(joinTargets([a, b], [other, at(3)]), [a, b, other])
    assert.equal(joinTargets(a), undefined)
    assert.equal(joinTargets(a, { scope: owner, member: true, node: { type: 'BinaryExpression' } }), undefined)
    assert.equal(joinTargets(a, { ...b, node: { ...b.node, taint: { isTainted: true } } }), undefined)
    assert.equal(joinTargets(Array.from({ length: 16 }, (_, i) => at(i)), at(16)), undefined)
  })

  it('tracks a saved finite index by identity and resolves all candidate array offsets', () => {
    const analyzer = Object.create(CFamilyAnalyzer.prototype)
    analyzer.arrayStorage = new WeakMap()
    analyzer.arrayCursors = new WeakMap()
    const array = () => ({ qid: 'arr', vtype: 'object',
      ast: { node: { _meta: { isArray: true, clang: { type: 'int[5]' } } } } })
    const arr = array(), ptr = {}
    analyzer.arrayCursors.set(ptr, { array: arr, offset: 2, length: 5, type: 'int*' })
    const union = (...ns: number[]) => ({ vtype: 'union', value: ns.map(value => ({
      type: 'Literal', vtype: 'primitive', value,
    })) })
    const saved = union(0, 2)
    const slots = (scope: any, key: any) => analyzer.indexTargets(scope, key, {})
    const cells = slots(arr, saved)
    assert.deepEqual(cells.map((c: any) => c.node.value), [0, 2])
    assert.equal(slots(arr, saved), cells)
    assert.notEqual(slots(arr, union(0, 2)), cells)
    assert.notEqual(slots(array(), saved), cells)
    assert.deepEqual(slots(ptr, saved).map((c: any) => c.node.value), [2, 4])
    assert.deepEqual(slots(ptr, union(-2, 0)).map((c: any) => c.node.value), [0, 2])
    assert.equal(slots(arr, union(1, 1)).node.value, 1)
    assert.equal(slots(arr, union(-1, 1)), undefined)
    assert.equal(slots(ptr, union(0, 3)), undefined)
    assert.equal(slots({}, saved), undefined)
    assert.equal(slots(arr, { ...saved, isTuple: true }), undefined)
    saved.value[0].value = 1
    assert.notEqual(slots(arr, saved), cells)
  })

  it('keeps a weak store at either cell, but a precise read through that same saved reference', () => {
    const registry = require('../../../src/util/global-registry')
    const SymbolTable = require('../../../src/engine/analyzer/common/symbol-table-manager')
    const previous = registry.getGlobalSymbolTable()
    registry.setGlobalSymbolTable(new SymbolTable())
    try {
      const { PrimitiveValue } = require('../../../src/engine/analyzer/common').valueUtil.ValueUtil
      const analyzer = Object.create(CFamilyAnalyzer.prototype)
      analyzer.possibleWrites = new WeakMap()
      analyzer.referenceSequence = 0
      const id = (name: string) => ({ type: 'Identifier', name })
      const literal = (n: number) => new PrimitiveValue('frame', 'v' + n, n, 'number', 'Literal')
      const store = new Map([['x', literal(14)], ['y', literal(16)]])
      const cells = ['x','y'].map(name => ({ scope: store, node: id(name) }))
      analyzer.readLocation = (cell: any) => cell.scope.get(cell.node.name)
      analyzer.writePointee = (cell: any, v: any) => cell.scope.set(cell.node.name, v)
      const read = (targets = cells) => analyzer.readChoices(targets, {}, id('r'))
      const values = (unit: any) => Array.from(unit.value, (v: any) => v.value).sort((a,b) => a-b)
      assert.deepEqual(values(read()), [14,16])
      analyzer.writeTarget(cells, literal(37), {}, id('r'))
      assert.equal(read().value, 37)
      assert.deepEqual(values(store.get('x')), [14,37])
      assert.deepEqual(values(store.get('y')), [16,37])
      // An independent choice between the same candidates must not inherit r's last write.
      assert.deepEqual([...new Set(values(read([...cells])))], [14,16,37])
      analyzer.writeTarget(cells, literal(29), {}, id('r'))
      assert.equal(read().value, 29)
      assert.deepEqual(values(store.get('x')), [14,29])
      assert.deepEqual(values(store.get('y')), [16,29])
      store.set('x', literal(41))
      assert.deepEqual(values(read()), [29,41])
    } finally {
      registry.setGlobalSymbolTable(previous)
    }
  })

  it('reads the first selected element after a second possibly overlapping store', () => {
    const registry = require('../../../src/util/global-registry')
    const SymbolTable = require('../../../src/engine/analyzer/common/symbol-table-manager')
    const previous = registry.getGlobalSymbolTable()
    registry.setGlobalSymbolTable(new SymbolTable())
    try {
      const { PrimitiveValue } = require('../../../src/engine/analyzer/common').valueUtil.ValueUtil
      const analyzer = Object.create(CFamilyAnalyzer.prototype)
      analyzer.referenceSequence = 0
      analyzer.possibleWrites = new WeakMap()
      analyzer.indexConditions = new WeakMap()
      const literal = (n: number) => new PrimitiveValue('frame', 'v' + n, n, 'number', 'Literal')
      const store = [literal(17), literal(19), literal(23)]
      analyzer.readLocation = (cell: any) => cell.scope[cell.node.value]
      analyzer.writePointee = (cell: any, v: any) => { cell.scope[cell.node.value] = v }
      const input = {}
      const guard = (bound: number, yes: number, no: number) => {
        const cells = [yes, no].map(n => ({ scope: store, member: true, node: literal(n) }))
        analyzer.indexConditions.set(cells, { input, bound, yes, no, compare: (a: number, b: number) => a < b })
        return cells
      }
      const i = guard(5, 0, 1)
      const j = guard(2, 0, 1)
      const node = { type: 'Identifier', name: 'index' }
      const read = (cells: any[]) => {
        const v = analyzer.readChoices(cells, {}, node)
        return v.vtype === 'union' ? [...new Set(v.value.map((p: any) => p.value))].sort() : [v.value]
      }
      analyzer.writeTarget(i, literal(41), {}, node)
      analyzer.writeTarget(j, literal(53), {}, node)
      // Same slot for n < 2 and n >= 5, different slots for 2 <= n < 5.
      assert.deepEqual(read(i), [41, 53])
      assert.deepEqual(read(j), [53])
      assert.deepEqual(read(guard(5, 0, 2)), [23, 41, 53])
      store[0] = literal(67)
      assert.deepEqual(read(i), [53, 67])
      assert.deepEqual(read(j), [53, 67])
    } finally {
      registry.setGlobalSymbolTable(previous)
    }
  })

  it('never invokes an unresolved reference-returning call twice to store a result', () => {
    const analyzer = Object.create(CFamilyAnalyzer.prototype)
    const call = { type: 'CallExpression', _meta: { clangLvalueCall: true } }
    const arg = { type: 'Literal', value: 37 }
    analyzer.indexedWrite = { call }
    analyzer.resolveIndices = () => { throw new Error('call evaluated again') }
    assert.equal(analyzer.saveVarInScope({}, call, arg, {}), arg)
  })

  it('restores pending locations across re-entry, duplicate targets and an exceptional return', () => {
    const analyzer = Object.create(CFamilyAnalyzer.prototype)
    const expr = { type: 'MemberAccess' }, first = {}, other = {}
    const key = { type: 'Literal', value: 0 }
    analyzer.withLocations([expr], () => {
      analyzer.withLocations([expr], () => {
        analyzer.rememberElement(expr, other, key)
        assert.equal(analyzer.evaluatedLocation(expr, {}).scope, other)
      })
      assert.equal(analyzer.evaluatedLocation(expr, {}), undefined)
      analyzer.rememberElement(expr, first, key)
      assert.throws(() => analyzer.withLocations([expr, expr], () => {
        analyzer.rememberElement(expr, other, key)
        throw new Error('test unwind')
      }), /test unwind/)
      assert.equal(analyzer.evaluatedLocation(expr, {}).scope, first)
    })
    assert.equal(analyzer.evaluatedLocation(expr, {}), undefined)
    assert.equal(analyzer.evaluatedLocations, undefined)
  })

  it('leaves an unknown or labelled boolean index symbolic and evaluates it only once', () => {
    const analyzer = Object.create(CFamilyAnalyzer.prototype)
    let visits = 0
    analyzer.processInstruction = (_scope: any, expression: any) => { visits++; return expression }
    const key = { type: 'Literal', value: true }
    const convert = (expression: any) => analyzer.processCastExpression({ qid: 'test' }, {
      type: 'CastExpression', expression, _meta: { clangBooleanIndex: true },
    }, {})
    assert.equal(convert(key).value, 1)
    const labelled = { ...key, taint: { isTaintedRec: true } }
    const unknown = { type: 'Identifier', name: 'flag' }
    const negated = { type: 'UnaryExpression', operator: '!', argument: unknown }
    for (const input of [labelled, unknown, negated]) assert.equal(convert(input), input)
    assert.equal(visits, 4)
  })

  it('interprets a proven same-width unsigned index once without changing its input', () => {
    const analyzer = Object.create(CFamilyAnalyzer.prototype)
    let visits = 0
    analyzer.processInstruction = (_: any, expr: any) => { visits++; return expr }
    const convert = (expression: any, bits?: number) => analyzer.processCastExpression({ qid: 'test' }, {
      type: 'CastExpression', expression, _meta: { clangSignedIndexBits: bits },
    }, {})
    for (const [bits, positive, expected] of [
      [8, 127, 127], [8, 128, -128], [8, 255, -1], [16, 32768, -32768], [16, 65535, -1],
      [32, 0, 0], [32, 2147483647, 2147483647], [32, 2147483648, -2147483648], [32, 4294967295, -1],
    ]) {
      const input = { type: 'Literal', value: positive }
      const seen = visits
      assert.equal(convert(input, bits).value, expected)
      assert.equal(input.value, positive)
      assert.equal(visits, seen + 1)
    }
    const symbolic = { type: 'Identifier', name: 'idx' }
    assert.equal(convert(symbolic, 32), symbolic)
    const plain = { type: 'Literal', value: 255 }
    assert.equal(convert(plain), plain)
    assert.equal(convert(plain, 64), plain)
  })

  it('evaluates the comma operands once, in order, and returns the last value', () => {
    const analyzer = Object.create(CFamilyAnalyzer.prototype)
    const visits: string[] = []
    analyzer.processInstruction = (_: any, expr: any) => { visits.push(expr.type); return expr }
    const expr = fn('order').body.body[0].argument
    assert.equal(analyzer.processBinaryExpression({}, expr, {}), expr.right)
    assert.deepEqual(visits, ['CallExpression', 'Identifier'])
  })

  it('folds nested short-circuit identities without eliminating calls', () => {
    const expr = fn('logic').body.body[0].argument
    assert.equal(foldConstant(expr.left), 0)
    assert.equal(foldConstant(expr.right), 1)
    assert.equal(foldConstant(fn('effect').body.body[0].argument), undefined)
    assert.equal(foldConstant(fn('observed').body.body[0].argument), undefined)
    assert.equal(foldConstant({ type: 'Sequence', expressions: [{ type: 'CallExpression' }, expr.left] }), undefined)
  })

  it('checks ascending and descending loops and declines an escaping or unknown counter', () => {
    const [empty, once, unknown, escape, modified, readOnly] = fn('bounds').body.body
    assert.equal(countedLoopTest(empty, 0), 0)
    assert.equal(countedLoopTest(once, 0), 1)
    assert.equal(countedLoopTest(once, 1), 0)
    assert.equal(countedLoopTest(unknown, 0), undefined)
    assert.equal(countedLoopTest(escape, 1), undefined)
    assert.equal(countedLoopTest(modified, 1), undefined)
    assert.deepEqual(fn('bounds').body.body.map(fitsLoopBudget),
      [true, true, false, false, false, true, true, false])
    assert.deepEqual(fn('bounds').body.body.map(exactIterations),
      [0, 1, undefined, undefined, undefined, 1, 2, 3])
    const loop = fn('bounds').body.body.at(-1)
    const changed = (assign: object) => ({ ...loop, _meta: { clangIntCounter: { ...loop._meta.clangIntCounter, ...assign } } })
    assert.equal(exactIterations(changed({ bound: maxExactIterations })), maxExactIterations)
    for (const change of [{ id: 'other' }, { bound: maxExactIterations + 1 }, { initial: NaN },
        { bound: 65536 }, { step: 0 }, { step: -1 }, { step: 2 }])
      assert.equal(exactIterations(changed(change)), undefined)
    assert.equal(exactIterations({ ...loop, update: { ...loop.update, operator: '--' } }), undefined)
    Object.defineProperty(readOnly.body, 'runtimeState', { enumerable: true, get() { throw Error('unexpected state traversal') } })
    assert.equal(countedLoopTest(readOnly, 1), 0)
  })

  it('bounds tail recursion in either direction and rejects unproved cases', () => {
    const steps = (name: string, value: number) => {
      const def = fn(name)
      return proveTailSteps(def, def.body.body[0], { vtype: 'primitive', type: 'Literal', value })?.remaining
    }
    assert.equal(steps('down', 9), 4)
    assert.equal(steps('up', 0), 3)
    assert.equal(steps('up', 5), 0)
    assert.equal(steps('down', 4 + maxTailSteps * 2), undefined)
    assert.equal(steps('divergent', 3), undefined)
    assert.equal(steps('nonTail', 3), undefined)
  })

  it('admits re-entry only for the proved C function, call site and depth', () => {
    const def = fn('down')
    const tail = proveTailSteps(def, def.body.body[0], { vtype: 'primitive', type: 'Literal', value: 7 })
    assert.ok(tail)
    const generic = Object.create(Analyzer.prototype)
    assert.equal(generic.allowRecursiveCall(def, tail.call, 1), false)
    const analyzer = Object.create(CFamilyAnalyzer.prototype)
    analyzer.languageId = 'c'
    analyzer.flow = { tail }
    assert.equal(analyzer.allowRecursiveCall(def, tail.call, 1), true)
    assert.equal(analyzer.allowRecursiveCall(def, tail.call, maxTailSteps + 1), false)
    assert.equal(analyzer.allowRecursiveCall(fn('up'), tail.call, 1), false)
    assert.equal(analyzer.allowRecursiveCall(def, { ...tail.call }, 1), false)
    analyzer.languageId = 'cpp'
    assert.equal(analyzer.allowRecursiveCall(def, tail.call, 1), false)
  })
})
