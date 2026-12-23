import * as assert from 'assert'
import { afterEach, beforeEach, describe, it } from 'mocha'
import { ValueBase } from '../../src/engine/analyzer/common/value/value-base'
import { PrimitiveValue } from '../../src/engine/analyzer/common/value/primitive'
import { UndefinedValue } from '../../src/engine/analyzer/common/value/undefine'
import { VoidValue } from '../../src/engine/analyzer/common/value/void'
import { UninitializedValue } from '../../src/engine/analyzer/common/value/uninit'
import { BinaryExprValue } from '../../src/engine/analyzer/common/value/binary-expr'
import { IdentifierRefValue } from '../../src/engine/analyzer/common/value/identifier-ref'

const registry = require('../../src/util/global-registry')
const ASTManager = require('../../src/engine/analyzer/common/ast-manager')
const SymbolTable = require('../../src/engine/analyzer/common/symbol-table-manager')

describe('Fixed-argument value construction', () => {
  let previousAST: any, previousTable: any, table: any
  beforeEach(() => {
    previousAST = registry.getGlobalASTManager()
    previousTable = registry.getGlobalSymbolTable()
    registry.setGlobalASTManager(new ASTManager())
    table = new SymbolTable()
    registry.setGlobalSymbolTable(table)
  })
  afterEach(() => {
    registry.setGlobalASTManager(previousAST)
    registry.setGlobalSymbolTable(previousTable)
  })

  it('preserves sentinel ownership, qualification and registration before attaching an uninitialized AST', () => {
    const first = new UndefinedValue('scope', 'x')
    const second = new UndefinedValue('scope', 'scope.x')
    assert.strictEqual(first.qid, 'scope.x')
    assert.strictEqual(first.uuid, second.uuid)
    assert.strictEqual(table.get(first.uuid), second)
    assert.notStrictEqual(first._field, second._field)
    assert.ok(!Object.prototype.hasOwnProperty.call(first, 'loc'))
    assert.strictEqual(new VoidValue().qid, '<void>')
    const ast = { _meta: { nodehash: 'param' } }
    const before = new UninitializedValue('scope', 'p')
    const after = new UninitializedValue('scope', 'p', ast)
    assert.strictEqual(after.uuid, before.uuid)
    assert.strictEqual(after.ast.node, ast)
    assert.notStrictEqual(table.calculateUUID(after), before.uuid)
  })

  it('registers primitive and expression ASTs before calculating the UUID', () => {
    const loc = { start: { line: 1, column: 3 }, end: { line: 1, column: 4 } }
    const ast = { _meta: { nodehash: 'lit' }, loc }
    const literal = new PrimitiveValue('s', 'n', 0, 'number', undefined, loc, ast)
    assert.strictEqual(literal.value, 0)
    assert.strictEqual(literal.type, 'Literal')
    assert.strictEqual(literal.loc, loc)
    assert.strictEqual(literal.ast.node, ast)
    assert.strictEqual(literal.uuid, table.calculateUUID(literal))
    assert.strictEqual(new PrimitiveValue('', 'x', null).value, null)
    const missing = new PrimitiveValue('', '', undefined)
    assert.ok(!Object.prototype.hasOwnProperty.call(missing, 'raw_value'))
    assert.ok(Object.prototype.hasOwnProperty.call(missing, 'loc'))
    const expression = new BinaryExprValue('s', '+', literal, null, { _meta: { nodehash: 'expr' } }, loc)
    assert.strictEqual(expression.uuid, table.calculateUUID(expression))
    assert.strictEqual(expression.exprKind, 'binary')
    assert.strictEqual(expression.left, literal)
    assert.strictEqual(expression.type, 'BinaryExpression')
    assert.strictEqual(new IdentifierRefValue('s', 'name', ast, loc).name, 'name')
  })

  it('keeps the generic options spread, getters, explicit callsite and skipped registration', () => {
    let reads = 0
    const opts = Object.freeze({
      sid: 'x', qid: 'scope.x', _skipRegister: true, _callsite: 'site',
      get value() { reads++; return 7 },
    })
    const value = new ValueBase('primitive', 'scope', opts)
    assert.strictEqual(reads, 1)
    assert.strictEqual(value.value, 7)
    assert.strictEqual(value._callsite, 'site')
    assert.strictEqual(value.uuid, '')
    assert.strictEqual(table.size(), 0)
  })
})
