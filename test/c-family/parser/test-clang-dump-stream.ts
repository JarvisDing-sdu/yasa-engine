import * as assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { readClangDeclarations } from '../../../src/engine/parser/c/clang-dump-stream'

function stream(text: string, width: number) {
  const bytes = Buffer.from(text)
  return Readable.from((function* () {
    for (let i = 0; i < bytes.length; i += width) yield bytes.subarray(i, i + width)
  })())
}

const source = '/project/主文件.c'
const header = '/project/回调.h'
const system = '/sdk/system.h'
const location = (offset: number, file?: string) => ({ offset, file })
const decl = (name: string, loc: any, inner?: any[]) => ({ kind: 'FunctionDecl', name, loc, inner })

describe('Clang raw C declaration reader', () => {
  // Only the physical spelling/expansion fields advance Clang's file elision state.
  const nodes = [
    decl('systemStart', location(2, system), [
      { kind: 'ParmVarDecl', loc: { ...location(7), includedFrom: { file: source } } },
    ]),
    decl('stillSystem', location(11)),
    decl('macro', { spellingLoc: location(3, header), expansionLoc: location(14, source) }, [
      { kind: 'StringLiteral', value: '中文 🙂 } "file": [\\n' },
    ]),
    decl('skipBody', location(16), [
      { kind: 'InitListExpr', array_filler: [{ kind: 'IntegerLiteral',
        range: { begin: location(4, system), end: { ...location(5), includedFrom: { file: source } } } }] },
    ]),
    decl('fromSkippedBody', location(18)),
    decl('header', location(4, header)),
    { kind: 'FunctionDecl', name: 'rangeOnly', loc: {}, range: {
      begin: { spellingLoc: location(5, header), expansionLoc: location(19, source) }, end: location(22),
    } },
    decl('afterRange', location(23)),
  ]
  for (const format of ['pretty', 'compact'] as const) {
    it(`preserves file elision, macro expansion and declaration order in ${format} JSON`, async () => {
      const text = JSON.stringify({ kind: 'TranslationUnitDecl', inner: nodes }, null, format === 'pretty' ? 2 : 0)
      const owners: Array<string | undefined> = []
      const retained: any[] = []
      await readClangDeclarations(stream(text, 3), (node, owner) => {
        owners.push(owner)
        return owner !== system && node.name !== 'skipBody'
      }, node => retained.push(node))
      assert.deepEqual(owners, [system, system, source, source, system, header, source, source])
      assert.deepEqual(retained, JSON.parse(JSON.stringify([nodes[2], nodes[5], nodes[6], nodes[7]])))
    })

    it(`rejects truncated ${format} output after a skipped or retained declaration`, async () => {
      const text = JSON.stringify({ kind: 'TranslationUnitDecl', inner: nodes }, null, format === 'pretty' ? 2 : 0)
      for (const end of [text.indexOf('skipBody') + 10, text.lastIndexOf(']') + 1]) {
        await assert.rejects(readClangDeclarations(stream(text.slice(0, end), 9),
          node => node.name === 'macro', () => {}), /Truncated|Invalid/)
      }
    })
  }

  it('handles a large declaration spanning many chunks and preserves string whitespace', async () => {
    const literal = 'a  b\t'.repeat(2 * 1024 * 1024)
    const inner = [decl('large', location(1, source), [{ kind: 'StringLiteral', value: literal }]),
      decl('next', location(2))]
    const text = JSON.stringify({ kind: 'TranslationUnitDecl', inner }, null, 2)
    const result: string[] = []
    await readClangDeclarations(stream(text, 31 * 1024), () => true, (node, owner) => {
      assert.equal(owner, source)
      if (node.name === 'large') assert.equal(node.inner[0].value, literal)
      result.push(node.name)
    })
    assert.deepEqual(result, ['large', 'next'])
  })

  it('accepts an empty translation unit and rejects unrelated JSON roots', async () => {
    await readClangDeclarations(Readable.from(['{"kind":"TranslationUnitDecl","inner":[]}']),
      () => { throw new Error('unexpected declaration') }, () => {})
    await assert.rejects(readClangDeclarations(Readable.from(['{"kind":"Unexpected","inner":[]}']),
      () => true, () => {}), /Unexpected Clang AST root/)
  })
})
