/** Post-call summaries keyed by the Clang-verified library declaration, never by source spelling. */
import type CAnalyzer = require('../../../c/common/c-analyzer')
import type { CallArgs } from '../../../common/call-args'

import { stringContent as content, stringElements as elements } from '../../../../parser/c-family/indexed-reference'

const { valueUtil: { ValueUtil: { UnionValue } } } = require('../../../common')

export function applyCppLibraryModel(analyzer: CAnalyzer, node: any, scope: any, state: any, call: CallArgs): any {
  const { receiver, args } = call
  if (!receiver) return undefined
  // Reading an absent field of a tainted value can synthesize a symbolic member.
  // Only stored string fields are content; a plain pointer is itself the input.
  const member = (object: any, field: typeof content | typeof elements) =>
    Object.prototype.hasOwnProperty.call(object?.value || {}, field.name) ? analyzer.getMemberValueNoCreate(object, field, state) : undefined
  const contentsOf = (object: any): any[] => {
    const storage = member(object, elements)
    return [member(object, content), ...Object.keys(storage?.value || {}).map(name =>
      analyzer.getMemberValueNoCreate(storage, { type: 'Identifier', name }, state))]
  }
  const snapshot = (sources: any[]) => {
    const tainted = [...new Set(sources.filter(source => source?.taint?.isTaintedRec))]
    if (!tainted.length) return analyzer.newCValue(scope, '<string content>', node)
    if (tainted.length === 1) return tainted[0]
    const union = new UnionValue(undefined, undefined, `${scope.qid}.<string@${node.loc?.start?.line}>`, node)
    for (const source of tainted) union.appendValue(source)
    return union
  }

  switch (node._meta.clangCppBuiltin) {
    case 'basic_string.c_str':
    case 'basic_string.data': return snapshot(contentsOf(receiver))
    case 'basic_string.assign':
    case 'basic_string.append': {
      const source = args[0]?.value
      if (!source || args.length !== 1) return undefined
      const append = node._meta.clangCppBuiltin === 'basic_string.append'
      const input = contentsOf(source)
      const value = snapshot([...(append ? [member(receiver, content)] : []), ...(input.some(Boolean) ? input : [source])])
      analyzer.saveVarInCurrentScope(receiver, content, value, state)
      if (!append) analyzer.saveVarInCurrentScope(receiver, elements, analyzer.newCValue(receiver, elements.name, node), state)
      return receiver // basic_string&; the next call in a chain uses the same receiver.
    }
  }
}
