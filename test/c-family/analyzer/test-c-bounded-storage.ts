import * as assert from 'node:assert/strict'
import { describe, it } from 'mocha'
import CFamilyAnalyzer = require('../../../src/engine/analyzer/c-family/c-family-analyzer')
import { maxExactIterations } from '../../../src/engine/analyzer/c-family/c/c-const-eval'
import { comparisonChoice } from '../../../src/engine/analyzer/c-family/c/integer-choice'

const read = (id: string, type = 'int') => ({
  type: 'Identifier', name: id, _meta: { clang: { kind: 'DeclRefExpr', type }, clangDeclarationId: id },
})
const lit = (value: number) => ({ type: 'Literal', vtype: 'primitive', value })
const count = (type = 'int') => ({
  type: 'WhileStatement',
  test: { type: 'UnaryExpression', operator: '--', isSuffix: true, argument: read('n', type) },
  _meta: { clangParameterLoop: { id: 'n', down: true } },
})
const fresh = () => Object.assign(Object.create(CFamilyAnalyzer.prototype), { flow: {} })

describe('C-family concrete storage and bounded iteration', () => {
  it('reads each bound on its own invocation, including zero, without re-evaluating the expression', () => {
    const a = fresh()
    let current: any
    const loop = count()
    a.getMemberValueNoCreate = (_: any, arg: any) => {
      assert.equal(arg, loop.test.argument)
      return current
    }
    for (const n of [0, 2, 1, maxExactIterations, 0]) {
      current = lit(n)
      assert.equal(a.parameterTrips({}, loop, {}), n)
    }
    for (const invalid of [undefined, lit(-1), lit(1.5), lit(maxExactIterations + 1), { ...lit(2), vtype: 'symbol' },
      { ...lit(2), cNumericTaint: true }, { ...lit(2), taint: { isTaintedRec: true } }, { ...lit(2), taint: { isTainted: true } },
      { vtype: 'union', value: [lit(0), lit(2)] }]) {
      current = invalid
      assert.equal(a.parameterTrips({}, loop, {}), undefined)
    }
    current = lit(3)
    a.flow.uncertainWrites = new Set(['n'])
    assert.equal(a.parameterTrips({}, loop, {}), undefined)
    a.flow = { optionalWrites: new Set() }
    assert.equal(a.parameterTrips({}, loop, {}), undefined)
  })

  it('requires a matching Clang declaration and target width before the terminal unsigned decrement', () => {
    const a = fresh()
    a.getMemberValueNoCreate = () => lit(2)
    const loop = count('unsigned int')
    for (const bits of [undefined, 8, 16, 32, 64]) {
      const info = { ...loop._meta.clangParameterLoop, bits }
      const guard = { ...loop, _meta: { clangParameterLoop: info } }
      assert.equal(a.parameterTrips({}, guard, {}), bits === 16 || bits === 32 ? 2 : undefined)
    }
    for (const changed of [{ operator: '++' }, { isSuffix: false }, { argument: read('other') },
      { argument: read('n', 'volatile int') }, { argument: { ...read('n'), type: 'CallExpression' } }]) {
      const guard = count()
      assert.equal(a.parameterTrips({}, { ...guard, test: { ...guard.test, ...changed } }, {}), undefined)
    }
  })

  it('rejects a changed initializer, predicate, or destination even with a retained proof', () => {
    const a = fresh()
    a.getMemberValueNoCreate = () => lit(2)
    const init = { type: 'VariableDeclaration', id: read('i'), init: lit(0) }
    const test = { type: 'BinaryExpression', operator: '<', left: read('i'), right: read('n') }
    const update = { type: 'UnaryExpression', operator: '++', argument: read('i') }
    const node = { type: 'ForStatement', init, test, update, _meta: { clangParameterLoop: { id: 'n', down: false } } }
    assert.equal(a.parameterTrips({}, node, {}), 2)
    for (const edit of [{ init: { ...init, init: lit(1) } }, { init: { ...init, id: read('j') } },
      { test: { ...test, operator: '<=' } }, { test: { ...test, right: read('other') } },
      { update: { ...update, argument: read('j') } }, { update: { ...update, operator: '--' } }])
      assert.equal(a.parameterTrips({}, { ...node, ...edit }, {}), undefined)
  })

  it('evaluates the final false condition and restores proof state on normal and exceptional exits', () => {
    const a = fresh(), prior = {}, node = count()
    a.flow.exactLoop = prior
    const state = { einfo: { loop_stack: [node] } }
    for (const n of [0, 1, 3, 8]) {
      a.getMemberValueNoCreate = () => lit(n)
      let checks = 0, bodies = 0
      a.processInstruction = (_: any, expr: any) => {
        assert.equal(a.flow.exactLoop, node)
        if (expr === node.test) checks++
        else bodies++
      }
      a.runLoop({}, node, state, false)
      assert.deepEqual([checks, bodies], [n + 1, n])
      assert.equal(a.flow.exactLoop, prior)
    }
    a.processInstruction = () => { throw Error('test guard') }
    assert.throws(() => a.runLoop({}, node, state, false), /test guard/)
    assert.equal(a.flow.exactLoop, prior)
  })

  it('uses current storage through an explicit address and stops at a cyclic alias', () => {
    const a = fresh(), scope = {}, binding = read('item', 'Record')
    const pointer = {}, location = { scope, node: binding }
    a.pointees = new WeakMap([[pointer, location]])
    a.resolvingPointees = new Set()
    let record = {}
    a.processInstruction = (s: any, n: any) => {
      assert.equal(s, scope)
      assert.equal(n, binding)
      assert.equal(a.readPointee(pointer, {}, {}), pointer)
      return record
    }
    assert.equal(a.readPointee(pointer, {}, {}), record)
    record = {}
    assert.equal(a.readPointee(pointer, {}, {}), record)
    assert.equal(a.resolvingPointees.size, 0)
  })

  it('keeps uncertain or labelled array pointers symbolic', () => {
    const a = fresh(), ptr = read('p', 'const int *')
    a.addresses = new WeakMap()
    const array = { vtype: 'object', ast: { node: { _meta: { isArray: true, clang: { type: 'int[3]' } } } } }
    assert.equal(a.conditionalChoice(ptr, array, {}), true)
    for (const v of [{ vtype: 'object' }, { ...array, cNumericTaint: true }, { ...array, taint: { isTainted: true } }])
      assert.equal(a.conditionalChoice(ptr, v, {}), undefined)
    assert.equal(a.conditionalChoice(read('p', 'volatile int *'), array, {}), undefined)
    assert.equal(a.conditionalChoice(read('p', 'long *'), array, {}), undefined)
    a.flow.uncertainWrites = new Set(['p'])
    assert.equal(a.conditionalChoice(ptr, array, {}), undefined)
  })

  it('declines overflow, negative unsigned operands and out-of-range or negative shifts', () => {
    const a = fresh()
    assert.equal(a.smallArithmetic('<<', 2, 8, true), 512)
    assert.equal(a.smallArithmetic('<<', 1, 14), 16384)
    for (const [left, right] of [[1,15], [1,16], [1,32], [-1,2], [2,-1], [257,8]])
      assert.equal(a.smallArithmetic('<<', left, right), undefined)
    assert.equal(a.smallArithmetic('-', 0, 1, true), undefined)
    assert.equal(a.smallArithmetic('+', 4, -1, true), undefined)
    assert.equal(a.smallArithmetic('*', 256, 256, true), undefined)
  })

  it('distinguishes proved unsigned values from equal magnitudes without a width proof', () => {
    const expr = { type: 'BinaryExpression', operator: '>', left: read('n', 'unsigned int'), right: read('b'),
      _meta: { clang: { kind: 'BinaryOperator', type: 'int' } } }
    const left = lit(4294967295), result = { ...expr, left, right: lit(100) }
    const typed = new WeakSet([left])
    const compare = (v: any) => comparisonChoice(expr, v, undefined, undefined, typed)
    assert.equal(compare(result), true)
    assert.equal(compare({ ...result, left: { ...left } }), undefined)
    assert.equal(compare({ ...result, right: lit(-1) }), undefined)
    Object.assign(left, { cNumericTaint: true })
    assert.equal(compare(result), undefined)
  })
})
