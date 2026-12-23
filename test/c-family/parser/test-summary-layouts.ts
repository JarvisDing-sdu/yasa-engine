import * as assert from 'assert'
import { it } from 'mocha'
import { compactSummaryLayout, isCLayout, PublishedLayouts } from '../../../src/engine/parser/c-family/c-graph-layout'
import { CTypeIndex } from '../../../src/engine/analyzer/c-family/c/c-types'
import { CCallbackIndex } from '../../../src/engine/analyzer/c-family/c/c-callbacks'

const id = (name: string) => ({ type: 'Identifier', name })
const field = (name: string) => ({ type: 'VariableDeclaration', id: id(name), varType: { type: 'FuncType' } })
const record = (name: string, body: any[], kind = 'RecordDecl'): any => ({
  type: 'ClassDefinition', id: id(name), body, _meta: { clang: { kind } },
})

it('keeps nested fields with their owners and preserves positional callback registrations', () => {
  const nested = record('Inner', [field('read'), field('write')])
  nested._meta.clangUnionStorage = 'read'
  const skipped = { type: 'Noop', _meta: {} }
  const outer = record('Outer', [field('write'), skipped, nested, field('read')])
  const callbacks = (declaration: any) => {
    const varType = { type: 'ScopedType', id: id('Outer') }
    const unit = {
      language: 'c',
      body: [declaration, {
        type: 'VariableDeclaration', id: id('ops'), varType,
        init: { type: 'TupleExpression', elements: [id('first'), id('second')], _meta: { initializerList: true } },
      }],
    }
    const types = new CTypeIndex(true)
    types.annotate(unit)
    const targets = new CCallbackIndex(types)
    targets.collect(unit, 'ops.c')
    return ['read', 'write'].map(name => targets.candidatesFor({
      type: 'MemberAccess', object: { ...id('ops'), _meta: { cType: varType } }, property: id(name),
    }).map(target => target.name))
  }
  const before = callbacks(outer)
  assert.deepStrictEqual(before, [['second'], ['first']])
  assert.strictEqual(isCLayout(outer, false), false)
  compactSummaryLayout(outer)
  assert.deepStrictEqual(outer.body, [skipped, nested])
  assert.deepStrictEqual(outer._meta.cGraphFields.map(([name]: [string]) => name), ['write', 'read'])
  assert.deepStrictEqual(nested._meta.cGraphFields.map(([name]: [string]) => name), ['read', 'write'])
  assert.strictEqual(nested._meta.clangUnionStorage, 'read')
  const copy = JSON.parse(JSON.stringify(outer))
  compactSummaryLayout(copy)
  assert.deepStrictEqual(copy, outer)
  assert.deepStrictEqual(callbacks(copy), before)
})

it('leaves the complete record intact if a nested declaration could execute', () => {
  for (const member of [
    { ...field('slot'), init: { type: 'CallExpression', callee: id('make') } },
    { type: 'Noop', _meta: { goto: 'target' } },
    record('Values', [], 'EnumDecl'),
    record('Other', [], 'CXXRecordDecl'),
    { type: 'FunctionDefinition', id: id('run') },
    { type: 'Unknown' },
  ]) {
    const outer = record('Outer', [field('before'), record('Inner', [field('inside'), member]), field('after')])
    const prior = JSON.stringify(outer)
    assert.strictEqual(isCLayout(outer, true), false)
    compactSummaryLayout(outer)
    assert.strictEqual(JSON.stringify(outer), prior)
  }
})

it('only prunes inert repeats after a successful publish in the same domain', () => {
  const layouts = new PublishedLayouts()
  const otherDomain = new PublishedLayouts()
  const alias = { type: 'Noop', _meta: { typedef: { name: 'Alias', type: id('Ops') } } }
  const passive = record('Ops', [field('send')])
  const unit = () => ({ type: 'CompileUnit', body: [alias, passive] })
  const failed = unit()
  assert.strictEqual(layouts.project(failed), 0)
  // A failed TU never calls publish(). Its successor must keep both types.
  const first = unit()
  assert.strictEqual(layouts.project(first), 0)
  layouts.publish(first)
  assert.strictEqual(otherDomain.project(unit()), 0)
  const active = record('Ops', [{ ...field('send'), init: id('callback') }])
  const jump = { type: 'Noop', _meta: { ...alias._meta, goto: 'done' } }
  const next = { type: 'CompileUnit', body: [active, alias, passive, jump, record('New', [])] }
  assert.strictEqual(layouts.project(next), 2)
  assert.deepStrictEqual(next.body, [active, jump, record('New', [])])
})
