import * as assert from 'assert'
import { afterEach, beforeEach, describe, it } from 'mocha'
import { Scoped } from '../../../src/engine/analyzer/common/value/scoped'

const registry = require('../../../src/util/global-registry')
const ASTManager = require('../../../src/engine/analyzer/common/ast-manager')
const SymbolTable = require('../../../src/engine/analyzer/common/symbol-table-manager')
const Analyzer = require('../../../src/engine/analyzer/c-family/c-family-analyzer')

function prepare() {
  const analyzer = Object.create(Analyzer.prototype)
  analyzer.options = { cgAlgo: 'SUMMARY' }
  analyzer.languageId = 'c'
  analyzer.graphTransfer = true
  analyzer.funcSymbolTable = {}
  const scope = Object.assign(new Scoped({ sid: 'module', qid: 'module', parent: null, decls: {} }), { isCModule: true })
  const node = {
    type: 'FunctionDefinition', id: { type: 'Identifier', name: 'callback' }, parameters: [],
    parent: { type: 'CompileUnit' }, body: { type: 'ScopedStatement', body: [] }, _meta: { nodehash: 'callback' },
  }
  registry.getGlobalASTManager().register(node)
  analyzer.preprocessState = true
  const original = analyzer.preProcessFunctionDefinition(scope, node, {})
  delete analyzer.preprocessState
  return { analyzer, scope, node, original }
}

describe('C summary module registration', () => {
  let previousAST: any, previousTable: any
  beforeEach(() => {
    previousAST = registry.getGlobalASTManager()
    previousTable = registry.getGlobalSymbolTable()
    registry.setGlobalASTManager(new ASTManager())
    registry.setGlobalSymbolTable(new SymbolTable())
  })
  afterEach(() => {
    registry.setGlobalASTManager(previousAST)
    registry.setGlobalSymbolTable(previousTable)
  })

  it('uses the predeclared closure once and preserves its symbol identity', () => {
    const { analyzer, scope, node, original } = prepare()
    assert.strictEqual(original.__preprocess, true)
    const result = analyzer.createFuncScope(node, scope)
    assert.strictEqual(result, original)
    assert.strictEqual(result.__preprocess, false)
    assert.strictEqual(Object.values(analyzer.funcSymbolTable)[0], original)
    assert.strictEqual(result.overloaded.length, 1)
  })

  it('keeps normal resolution for different definitions, scopes and modes', () => {
    for (const change of [
      ({ analyzer }: any) => { analyzer.options.cgAlgo = 'DEFAULT' },
      ({ analyzer }: any) => { analyzer.languageId = 'cpp' },
      ({ analyzer }: any) => { analyzer.graphTransfer = false },
      ({ scope }: any) => { scope.isCModule = false },
      ({ node }: any) => { node.parent.type = 'ScopedStatement' },
      ({ node }: any) => { node._meta.conditional = true },
      ({ node }: any) => { node._meta.decorators = [{}] },
      (fixture: any) => { fixture.node = { ...fixture.node, _meta: { nodehash: 'other' } } },
      ({ original, node }: any) => { original.overloaded.push({ ...node, _meta: { nodehash: 'overload' } }) },
    ]) {
      const fixture = prepare()
      change(fixture)
      const { analyzer, node, scope, original } = fixture
      const result = analyzer.createFuncScope(node, scope)
      assert.notStrictEqual(result, original, String(change))
      assert.strictEqual(original.__preprocess, true)
    }
  })
})
