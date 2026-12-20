import * as assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { spawnSync } from 'node:child_process'
import { after, before, describe, it } from 'mocha'
import { countedLoopTest, exactIterations, fitsLoopBudget, foldConstant, maxExactIterations, maxTailSteps, proveTailSteps } from '../../../src/engine/analyzer/c-family/c/c-const-eval'
import CFamilyAnalyzer = require('../../../src/engine/analyzer/c-family/c-family-analyzer')
const Analyzer = require('../../../src/engine/analyzer/common/analyzer')

describe('C expression and storage semantics', function () {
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
