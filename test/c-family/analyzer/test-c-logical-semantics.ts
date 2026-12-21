import * as assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'mocha'
import CFamilyAnalyzer = require('../../../src/engine/analyzer/c-family/c-family-analyzer')
import { comparisonChoice, correlatedIntegers, indexCondition } from '../../../src/engine/analyzer/c-family/c/integer-choice'
import { foldConstant } from '../../../src/engine/analyzer/c-family/c/c-const-eval'
import { PrimitiveValue } from '../../../src/engine/analyzer/common/value/primitive'
import { Scoped } from '../../../src/engine/analyzer/common/value/scoped'

const MemState = require('../../../src/engine/analyzer/common/memState')
const SymbolTable = require('../../../src/engine/analyzer/common/symbol-table-manager')
const registry = require('../../../src/util/global-registry')

const local = (id: string, type = 'int') => ({
  type: 'Identifier', name: id, _meta: { clang: { type, kind: 'DeclRefExpr' }, clangDeclarationId: id },
})
const literal = (n: number) => new PrimitiveValue('scope', String(n), n, 'number', 'Literal', undefined)
const binary = (operator: string, type: string, left: any, right: any) => ({
  type: 'BinaryExpression', operator, left, right, _meta: { clang: { kind: 'BinaryOperator', type } },
})

describe('C and C++ built-in logical operators', () => {
  for (const type of ['int', 'bool']) {
    for (const operator of ['&&', '||']) {
      it(`evaluates only required operands in order for ${type} ${operator}`, () => {
        for (const input of [0, -2]) {
          for (const rhs of [0, 7]) {
            const analyzer = Object.create(CFamilyAnalyzer.prototype)
            analyzer.flow = {}
            const visits: string[] = []
            const left = local('l')
            const right = local('r')
            const op = binary(operator, type, left, right)
            const takeRight = (operator === '&&') === Boolean(input)
            let notified = 0
            analyzer.processInstruction = (_: any, node: any) => {
              visits.push(node.name)
              assert.ok(node === left || node === right)
              return literal(node === left ? input : rhs)
            }
            analyzer.checkerManager = {
              checkAtBinaryOperation(_: any, _scope: any, expr: any, _state: any, data: any) {
                assert.equal(expr, op)
                assert.equal(data.newNode.left.value, input)
                assert.equal(data.newNode.right.value, rhs)
                notified++
              },
            }
            const result = analyzer.processBinaryExpression({ qid: 'scope' }, op, {})
            assert.deepEqual(visits, takeRight ? ['l', 'r'] : ['l'])
            assert.equal(notified, Number(takeRight))
            const value = Boolean(takeRight ? rhs : input)
            assert.equal(result.value, type === 'int' ? Number(value) : value)
          }
        }
      })
    }
  }
})

const integer = (n: number) => ({
  type: 'Literal', value: n, _meta: { clang: { type: 'int', kind: 'IntegerLiteral' } },
})

const relations: Record<string, (a: number, b: number) => boolean> = {
  '<': (a, b) => a < b, '<=': (a, b) => a <= b, '==': (a, b) => a === b,
  '>': (a, b) => a > b, '>=': (a, b) => a >= b, '!=': (a, b) => a !== b,
}

function choice(input: object, operator: string, bound: number, yes: number, no: number) {
  const test = binary(operator, 'int', local('arg'), integer(bound))
  const value = { vtype: 'union', value: [literal(yes), literal(no)] }
  const condition = indexCondition({ test, consequent: integer(yes), alternative: integer(no) },
    { ...test, left: { vtype: 'symbol' }, right: literal(bound) }, value, input)
  assert.ok(condition)
  return { value, condition }
}

describe('joint values of two integer selections', () => {
  it('matches direct enumeration for all 36 ordered operator pairs at five nearby boundaries', () => {
    const input = {}
    for (const [op1, cmp1] of Object.entries(relations)) {
      for (const [op2, cmp2] of Object.entries(relations)) {
        for (const bound of [0, 1, 2, 3, 4]) {
          const first = choice(input, op1, 2, 10, 20)
          const second = choice(input, op2, bound, 1, 2)
          const guards = new WeakMap([[first.value, first.condition], [second.value, second.condition]])
          const expr = binary('+', 'int', local('x'), local('y'))
          const result = { ...expr, left: first.value, right: second.value }
          const pairs = correlatedIntegers(expr, result, guards)
          // Independent exhaustive domain for these thresholds, including the
          // interval strictly below the smallest and above the largest one.
          const expected = new Set<number>()
          for (let n = -2; n <= 6; n++) expected.add((cmp1(n, 2) ? 10 : 20) + (cmp2(n, bound) ? 1 : 2))
          assert.ok(pairs)
          assert.deepEqual(pairs.map(([x, y]) => x + y).sort(), [...expected].sort(), op1 + '/' + op2 + '/' + bound)
        }
      }
    }
  })

  it('only eliminates impossible pairs while both variables keep the original choices', () => {
    const input = {}
    const a = choice(input, '<', 3, 10, 20)
    const b = choice(input, '>=', 3, 20, 10)
    const op = binary('==', 'bool', local('x'), local('y'))
    const saved = { ...op, left: a.value, right: b.value }
    const guards = new WeakMap([[a.value, a.condition], [b.value, b.condition]])
    assert.equal(comparisonChoice(op, saved, undefined, guards), true)
    assert.equal(comparisonChoice(op, saved), undefined)
    assert.equal(comparisonChoice(op, saved, new Set(['y']), guards), undefined)
    assert.equal(correlatedIntegers(op, { ...saved, operator: '!=' }, guards), undefined)
    assert.equal(correlatedIntegers(op, { ...saved, cNumericTaint: true }, guards), undefined)
    for (const left of [local('x', 'volatile int'), local('x', 'unsigned int'), { ...local('x'), _meta: {} }])
      assert.equal(correlatedIntegers({ ...op, left }, saved, guards), undefined)
    guards.set(b.value, { ...b.condition, input: {} })
    assert.equal(comparisonChoice(op, saved, undefined, guards), undefined)
    guards.set(b.value, b.condition)
    b.value.value.reverse()
    assert.equal(correlatedIntegers(op, saved, guards), undefined)
    b.value.value.reverse()
    Object.assign(b.value.value[0], { cNumericTaint: true })
    assert.equal(correlatedIntegers(op, saved, guards), undefined)
  })
})

describe('C and C++ conditional expression stores', () => {
  let previous: any
  beforeEach(() => {
    previous = registry.getGlobalSymbolTable()
    registry.setGlobalSymbolTable(new SymbolTable())
  })
  afterEach(() => registry.setGlobalSymbolTable(previous))

  function fork(state: any): any[] {
    const pair = MemState.forkStates(state)
    for (const arm of pair) arm.expressionArm = true
    return pair
  }

  for (const side of [0, 1]) {
    it(`starts both arms from the original value, even after a second store on arm ${side}`, () => {
      const scope = new Scoped('', { sid: 'test', qid: 'test', parent: null })
      scope.value.n = literal(7)
      const pair = fork({ brs: '', br_index: 0, pcond: [] })
      MemState.writeValue(scope.value, 'n', literal(9), pair[side], scope)
      MemState.writeValue(scope.value, 'n', literal(11), pair[side], scope)
      assert.equal(MemState.loadForkedValue(scope.value.n, pair[side]).value, 11)
      assert.equal(MemState.loadForkedValue(scope.value.n, pair[1 - side]).value, 7)
      MemState.unionValues([scope, scope], pair, '')
      assert.deepEqual(scope.value.n.value.map((v: any) => v.value).sort((a: number, b: number) => a - b), [7, 11])
    })

    it(`joins only the inner expression and preserves the enclosing sibling on arm ${side}`, () => {
      const scope = new Scoped('', { sid: 'test', qid: 'test', parent: null })
      scope.value.n = literal(7)
      const pair = fork({ brs: '', br_index: 0, pcond: [] })
      const inner = fork(pair[side])
      MemState.writeValue(scope.value, 'n', literal(10), inner[0], scope)
      assert.equal(MemState.loadForkedValue(scope.value.n, inner[1]).value, 7)
      MemState.writeValue(scope.value, 'n', literal(6), inner[1], scope)
      MemState.unionValues([scope, scope], inner, pair[side].brs)
      assert.equal(MemState.loadForkedValue(scope.value.n, pair[1 - side]).value, 7)
      MemState.writeValue(scope.value, 'n', literal(11), pair[1 - side], scope)
      MemState.unionValues([scope, scope], pair, '')
      assert.deepEqual(scope.value.n.value.map((v: any) => v.value).sort((a: number, b: number) => a - b), [6, 10, 11])
    })
  }
})

describe('scalar conversions and receiver identity', () => {
  const scope = { qid: 'same-scope' }

  it('applies the target width before folding a guard or skipping an operand', () => {
    for (const bits of [8, 16, 32]) {
      const cast = (n: number, unsigned = true) => ({
        type: 'CastExpression', expression: integer(n), _meta: { clangIntegerCast: { bits, unsigned } },
      })
      const modulus = 2 ** bits
      assert.equal(foldConstant(cast(modulus)), 0)
      assert.equal(foldConstant(cast(modulus + 1)), 1)
      assert.equal(foldConstant(cast(-1)), modulus - 1)
      assert.equal(foldConstant(cast(modulus - 1, false)), -1)
      assert.equal(foldConstant(binary('&&', 'int', cast(modulus), { type: 'CallExpression' })), 0)
      assert.equal(foldConstant(binary('||', 'int', cast(modulus), { type: 'CallExpression' })), undefined)
      assert.equal(foldConstant(cast(Number.MAX_SAFE_INTEGER + 1)), undefined)
      assert.equal(foldConstant({ ...cast(9), expression: { type: 'CallExpression' } }), undefined)
    }
    assert.equal(foldConstant({ type: 'CastExpression', expression: integer(256),
      _meta: { clangIntegerCast: { bits: 7, unsigned: true } } }), undefined)
  })

  it('does not alias different conversions within one scope or evaluate their operands twice', () => {
    const analyzer = Object.create(CFamilyAnalyzer.prototype)
    let visits = 0
    let current: any
    analyzer.processInstruction = (_: any, node: any) => {
      assert.equal(node.name, 'x')
      visits++
      return current
    }
    const cast = (meta: any, value: any, type = 'int') => {
      current = value
      return analyzer.processCastExpression(scope, {
        type: 'CastExpression', expression: local('x', type), _meta: meta,
      }, {})
    }
    const byte = { clangIntegerCast: { bits: 8, unsigned: true } }
    const values = [257, 259, 257].map(n => cast(byte, literal(n)))
    assert.deepEqual(values.map(v => v.value), [1, 3, 1])
    assert.notEqual(values[0].qid, values[1].qid)
    const flags = [42, 0].map(n => cast({ clangIntegralToBoolean: true }, literal(n)))
    assert.deepEqual(flags.map(v => v.value), [true, false])
    assert.notEqual(flags[0].qid, flags[1].qid)
    const numbers = flags.map(v => cast({ clangBooleanToInteger: true }, v, 'bool'))
    assert.deepEqual(numbers.map(v => v.value), [1, 0])
    assert.notEqual(numbers[0].qid, numbers[1].qid)
    assert.equal(visits, 7)
    const labelled = Object.assign(literal(257), { cNumericTaint: true })
    assert.equal(cast(byte, labelled), labelled)
    assert.equal(cast(byte, labelled, 'volatile int'), labelled)
    const volatile = literal(258)
    assert.equal(cast(byte, volatile, 'volatile int'), volatile)
    const flag = Object.assign(flags[0], { cNumericTaint: true })
    assert.equal(cast({ clangBooleanToInteger: true }, flag, 'bool'), flag)
  })

  it('preserves the target of a nested object access but still binds an actual method', () => {
    const analyzer = Object.create(CFamilyAnalyzer.prototype)
    const outer = { vtype: 'object' }
    const inner = { vtype: 'object', _this: {} }
    const initial = inner._this
    const node = { object: local('box'), _meta: { clang: { kind: 'MemberExpr' } } }
    assert.equal(analyzer.bindMemberReceiver(inner, outer, node), inner)
    assert.equal(inner._this, initial)
    const method = { vtype: 'fclos', _this: undefined }
    assert.equal(analyzer.bindMemberReceiver(method, inner, node), method)
    assert.equal(method._this, inner)
  })

  it('uses the result of an indexed compound guard without evaluating the index again', () => {
    const analyzer = Object.create(CFamilyAnalyzer.prototype)
    analyzer.flow = {}
    analyzer.processInstruction = () => assert.fail('a saved guard must not read or increment the index again')
    const assignment = (object: any) => ({
      type: 'AssignmentExpression', operator: '+=',
      left: { type: 'MemberAccess', computed: true, object,
        property: { type: 'UnaryExpression', operator: '++', argument: local('i'), isSuffix: true },
        _meta: { clang: { kind: 'ArraySubscriptExpr', type: 'int' } } },
      _meta: { clang: { kind: 'CompoundAssignOperator', type: 'int' } },
    })
    const array = assignment(local('a', 'int[3]'))
    assert.equal(analyzer.conditionalChoice(array, literal(6), {}), true)
    assert.equal(analyzer.conditionalChoice(array, literal(0), {}), false)
    assert.equal(analyzer.conditionalChoice(assignment(local('p', 'int *')), literal(7), {}), undefined)
    assert.equal(analyzer.conditionalChoice(assignment(local('b', 'volatile int[3]')), literal(7), {}), undefined)
    analyzer.flow.uncertainWrites = new Set(['a'])
    assert.equal(analyzer.conditionalChoice(array, literal(7), {}), undefined)
  })

  it('does not make a definite choice from a missing owner, uncertain write, library call or labelled value', () => {
    const analyzer = Object.create(CFamilyAnalyzer.prototype)
    analyzer.flow = { uncertainWrites: new Set(['stale', 'box.flag']) }
    const read = (expr: any, value: any = literal(1), state: any = {}) => analyzer.conditionalChoice(expr, value, state)
    const member = {
      type: 'MemberAccess', object: local('box', 'Item'), property: local('flag'),
      _meta: { clang: { kind: 'MemberExpr', type: 'int' } },
    }
    assert.equal(read(local('i')), true)
    assert.equal(read(local('stale')), undefined)
    assert.equal(read(local('i', 'volatile int')), undefined)
    assert.equal(read(local('i'), Object.assign(literal(1), { cNumericTaint: true })), undefined)
    assert.equal(read(local('i'), literal(1), { einfo: { loop_stack: [{}] } }), undefined)
    assert.equal(read(member), undefined)
    assert.equal(read({ ...member, object: local('other', 'Item') }), true)
    assert.equal(read({ ...member, object: { type: 'Identifier', name: 'unknown' } }), undefined)
    const call = {
      type: 'CallExpression', callee: { _meta: { cFamilySymbol: { kind: 'function', library: true } } },
      _meta: { clang: { kind: 'CallExpr', type: 'int' } },
    }
    assert.equal(read(call), undefined)
    assert.equal(read({ ...call, callee: {} }), undefined)
  })
})

describe('lexical lookup in C and C++ aggregate initializers', () => {
  const analyzer = Object.assign(Object.create(CFamilyAnalyzer.prototype), {
    referenceBindings: new WeakMap(), lexicalBlocks: [], topScope: {},
  })
  const outer = { vtype: 'scope', value: { x: literal(1) } }
  const temp = (parent: any) => ({
    vtype: 'scope', parent, value: { x: literal(9) },
    ast: { node: { type: 'ObjectExpression', _meta: { clang: { kind: 'InitListExpr' }, initializerList: true } } },
  })
  const resolve = (scope: any, node: any = local('x')) => analyzer.resolveLocal(scope, null, node, [])?.scope

  it('keeps the address of the lexical variable when later fields have the same spelling', () => {
    const inner = temp(temp(outer))
    assert.equal(resolve(inner), outer)
    assert.equal(resolve({ ...inner, value: {} }), outer)
    const block = { parent: outer, vtype: 'scope', value: { x: literal(12) } }
    assert.equal(resolve(temp(block)), block)
  })

  it('keeps actual member lookups, explicit aliases and unrelated object scopes intact', () => {
    const obj = temp(outer)
    assert.equal(resolve(obj, { type: 'Identifier', name: 'x', _meta: { clang: { kind: 'MemberExpr' } } }), obj)
    assert.equal(resolve(obj, { type: 'Identifier', name: 'x' }), obj)
    const existing = { ...obj, vtype: 'object' }
    assert.equal(resolve(existing), existing)
    const other = { ...obj, ast: { node: { type: 'ObjectExpression' } } }
    assert.equal(resolve(other), other)
    const binding = { value: { y: literal(2) } }
    analyzer.referenceBindings.set(obj, new Map([['x', { scope: binding, name: 'y' }]]))
    assert.equal(resolve(obj), binding)
  })
})

describe('captured signed arithmetic before a write', () => {
  const term = (name: string, type = 'int') => local(name, type)
  function evaluate(op: string, l: number, r: number, options: any = {}) {
    const analyzer = Object.create(CFamilyAnalyzer.prototype)
    analyzer.flow = options.flow ?? {}
    const left = options.left ?? term('x')
    const right = options.right ?? term('y')
    const n = binary(op, options.type ?? 'int', left, right)
    const before = Object.assign(literal(l), options.labels)
    const second = literal(r)
    const calls: any[] = []
    analyzer.processInstruction = (_scope: unknown, node: any) => {
      calls.push(node)
      return node === left ? before : second
    }
    let notified = 0
    analyzer.checkerManager = {
      checkAtBinaryOperation(_: any, _scope: any, node: any, _state: any, event: any) {
        assert.equal(node, n)
        assert.equal(event.newNode.left, before)
        assert.equal(event.newNode.right, second)
        notified++
      },
    }
    const v = analyzer.processBinaryExpression({ qid: 'frame' }, n, options.state ?? {})
    assert.deepEqual(calls, [left, right])
    assert.equal(notified, 1)
    return v
  }

  it('uses the value before the store and evaluates both operands and the hook once', () => {
    const pointer = { type: 'DereferenceExpression', argument: local('p', 'int *'),
      _meta: { clang: { kind: 'UnaryOperator', type: 'int' } } }
    const read = evaluate('*', 1, 10, { left: pointer })
    assert.equal(read.value, 10)
    assert.equal(evaluate('+', read.value, 8).value, 18)
    assert.equal(evaluate('-', -13, 2).value, -15)
    assert.equal(evaluate('*', -17, -23).value, 391)
    assert.equal(evaluate('-', 32767, 32767).value, 0)
  })

  it('does not fold uncertain locations, non-portable arithmetic or unknown conversions', () => {
    const member = { type: 'MemberAccess', object: local('base', 'Box'), property: term('id'),
      _meta: { clang: { kind: 'MemberExpr', type: 'int' } } }
    for (const options of [
      { left: term('x', 'unsigned int') }, { right: term('y', 'volatile int') }, { type: 'long' },
      { left: { type: 'Literal', value: 3 } }, { labels: { cNumericTaint: true } },
      { state: { einfo: { loop_stack: [{}] } } }, { flow: { optionalWrites: new Set() } },
      { flow: { uncertainWrites: new Set(['y']) } },
      { left: member, flow: { uncertainWrites: new Set(['base']) } },
      { left: member, flow: { uncertainWrites: new Set(['base.id']) } },
      { left: { ...term('x'), type: 'DereferenceExpression' }, flow: { uncertainWrites: new Set(['unknown']) } },
    ]) assert.equal(evaluate('+', 3, 6, options).type, 'BinaryExpression')
    for (const [op, a, b] of [
      ['+', 32767, 1], ['-', -32767, 1], ['*', 300, 300], ['/', 7, 2], ['+', 1.5, 2], ['+', 32768, -1],
    ] as const) assert.equal(evaluate(op, a, b).type, 'BinaryExpression')
  })
})
