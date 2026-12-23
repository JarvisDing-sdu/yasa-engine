import * as assert from 'assert'
import { it } from 'mocha'
import { summaryMetadata } from '../../../src/engine/parser/c-family/c-graph-layout'

const { processParsedAst } = require('../../../src/engine/parser/parser-core')
const { readGraphAst } = require('../../../src/util/ast-util')
const file = '/project/unit.c'
const loc = () => ({ start: { line: 1, column: 0 }, end: { line: 1, column: 1 } })
const id = (name: string) => ({ type: 'Identifier', name, loc: loc(), _meta: { clangDeclarationId: name } })

function transfer(summary: boolean, mode = 'graph') {
  const call = {
    type: 'CallExpression', loc: loc(), arguments: [id('arg')],
    callee: { type: 'MemberAccess', loc: loc(), object: id('ops'), property: id('invoke') },
  }
  const fn = {
    type: 'FunctionDefinition', loc: loc(), id: id('test'),
    parameters: [{ type: 'VariableDeclaration', id: id('arg'), varType: { type: 'ScopedType', id: id('T') } }],
    returnType: { type: 'VoidType' },
    body: { type: 'ScopedStatement', loc: loc(), body: [
      { type: 'VariableDeclaration', id: id('ops'), loc: loc(), init: { type: 'ObjectExpression', properties: [] } },
      { type: 'ReturnStatement', loc: loc(), argument: {
        type: 'ConditionalExpression', loc: loc(), test: id('flag'), consequent: call, alternative: id('fallback'),
      } },
    ] },
  }
  // The global initializer can also be interpreted by the normal Engine.
  const root = { type: 'CompileUnit', loc: loc(), body: [
    { type: 'VariableDeclaration', id: id('global'), init: id('handler'), loc: loc() }, fn,
  ] }
  const tree = processParsedAst(root, 'f', {
    sourcefile: file, graphMetadata: summary ? summaryMetadata : undefined,
  }, { unit: 'file' }, false, mode)
  return JSON.parse(JSON.stringify(tree))
}

it('keeps exact hash paths, call ranges, compiler IDs and global initializers in summary UASTs', () => {
  const plain = transfer(false)
  const lean = transfer(true)
  assert.deepStrictEqual(lean.body[0], plain.body[0])
  const original = plain.body[1]
  const fn = lean.body[1]
  const cond = fn.body.body[1].argument
  const ref = original.body.body[1].argument
  assert.ok(ref.consequent._meta.nodehash)
  assert.ok(ref.consequent.callee._meta.nodehash)
  assert.strictEqual(fn._meta.nodehash, original._meta.nodehash)
  assert.strictEqual(cond._meta.nodehash, ref._meta.nodehash)
  assert.strictEqual(cond.consequent._meta.nodehash, ref.consequent._meta.nodehash)
  assert.strictEqual(cond.consequent.callee._meta.nodehash, ref.consequent.callee._meta.nodehash)
  assert.deepStrictEqual(cond.consequent.loc, ref.consequent.loc)
  assert.strictEqual(cond.consequent.arguments[0]._meta.clangDeclarationId, 'arg')
  assert.strictEqual(cond.consequent.arguments[0]._meta.nodehash, undefined)
  assert.strictEqual(cond.alternative.loc, undefined)
  assert.ok(ref.alternative.loc.start)
  assert.ok(ref.alternative._meta.nodehash)
  assert.strictEqual(fn.parameters[0].varType.id.name, 'T')
  assert.strictEqual(fn.parameters[0].varType._meta?.nodehash, undefined)
  assert.deepStrictEqual(transfer(true, 'serialize'), transfer(false, 'serialize'))
})

it('indexes in breadth-first order after restoring each direct child, including local table IDs', () => {
  const seen: string[] = []
  const ast = readGraphAst(JSON.stringify(transfer(true)), file, undefined, (node: any) => {
    if (node.type === 'VariableDeclaration') {
      assert.strictEqual(node.id.parent, node)
      assert.strictEqual(node.id.loc.sourcefile, file)
      seen.push(node.id.name)
    }
    if (node.type === 'MemberAccess' || node.type === 'CallExpression') seen.push(node.type)
  })
  assert.deepStrictEqual(seen, ['global', 'arg', 'ops', 'CallExpression', 'MemberAccess'])
  const branch = ast.body[1].body.body[1].argument
  assert.strictEqual(branch.consequent.callee.parent.parent, branch)
  assert.strictEqual(branch.consequent.loc.sourcefile, file)
  assert.strictEqual(branch.alternative.loc.sourcefile, file)
})
