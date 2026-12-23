import { summaryInteger } from './c-summary-flow'

const decl = (node: any) => node?.type === 'Identifier' && node._meta?.clangDeclarationId
const symbol = (node: any) => node?._meta?.cFamilySymbol
const type = (node: any): string => node?._meta?.clang?.type || ''
type FieldKey = (field: any) => string | undefined
type Lookup = (table: any, member: string) => string | undefined

// On exit from while (p && p->tag != K), a subsequent non-null test on
// that same p implies p->tag == K. Only accept a loop without break or goto.
const searchExit = (owner: any, id: string): any => {
  const statement = owner.parent
  if (statement?.type !== 'ReturnStatement' || statement.argument !== owner) return
  const body = statement.parent?.body
  if (!Array.isArray(body)) return
  const loop = body[body.indexOf(statement) - 1]
  if (loop?.type !== 'WhileStatement' || loop.isPostTest || loop.body?.type !== 'ExpressionStatement') return
  const guard = loop.test
  if (guard?.operator !== '&&' || decl(guard.left) !== id || guard.right?.operator !== '!=') return
  if (decl(guard.right.left?.object) === id) return guard.right
}

const enclosingBranch = (call: any): any => {
  let owner = call.parent
  if (owner?.type === 'ExpressionStatement' || owner?.type === 'ReturnStatement') owner = owner.parent
  if (
    (owner?.type === 'IfStatement' && owner.consequent === call.parent) ||
    (owner?.type === 'ConditionalExpression' && owner.consequent === call)
  )
    return owner
}

/** Find a tag equality that must hold at the dispatch.
 * @param field A table field used as a callee.
 * @returns {any} A scalar comparison on the same object, if proven.
 */
function tagTest(field: any): any {
  const call = field.parent
  if (call?.type !== 'CallExpression' || call.callee !== field) return
  const id = decl(field.object.object)
  if (!id) return
  const owner = enclosingBranch(call)
  const test = owner?.test
  if (!test) return
  if (test.operator === '==' && decl(test.left?.object) === id) return test
  if (decl(test) === id && owner.type === 'ConditionalExpression') return searchExit(owner, id)
}

export interface Pair {
  receiver: string
  ctor: string
  table: number
  tag: number
}

const plainStore = (a: any, receiver: string): boolean =>
  a?.type === 'AssignmentExpression' &&
  a.operator === '=' &&
  a.left.type === 'MemberAccess' &&
  decl(a.left.object) === receiver &&
  a.right.type === 'Identifier'

const uninterrupted = (block: any, table: any, tag: any, receiver: string): boolean => {
  const before = block.body.indexOf(table.parent)
  const after = block.body.indexOf(tag.parent)
  if (before < 0 || after < 0) return false
  for (const stmt of block.body.slice(Math.min(before, after) + 1, Math.max(before, after))) {
    // A plain store to another field cannot change either argument.
    if (!plainStore(stmt.expression, receiver)) return false
  }
  return true
}

const skipped = new Set(['parent', '_meta', 'loc', 'varType', 'returnType', 'as'])
export const changedArguments = (block: any, args: Set<string>): boolean => {
  const visited = new Set<object>()
  const changed = (n: any): boolean => {
    if (!n || typeof n !== 'object' || visited.has(n)) return false
    visited.add(n)
    if (n.type === 'AssignmentExpression' && args.has(decl(n.left))) return true
    if (['ReferenceExpression', 'UnaryExpression'].includes(n.type) && args.has(decl(n.argument))) return true
    for (const k in n) {
      if (!skipped.has(k) && changed(n[k])) return true
    }
    return false
  }
  return changed(block)
}

const formalPair = (fn: any, ctor: string, table: any, tag: any): Pair | undefined => {
  if (!decl(table.right) || !decl(tag.right)) return
  const indices = [table, tag].map((store) => fn.parameters.findIndex((p: any) => decl(p.id) === decl(store.right)))
  if (indices.includes(-1) || indices[0] === indices[1]) return
  const formal = fn.parameters[indices[1]]
  if (
    type(tag.left) !== type(formal) ||
    (type(formal) !== 'int' && !/^enum /.test(formal.varType?._meta?.clangType || ''))
  )
    return
  return { ctor, receiver: decl(table.left.object), table: indices[0], tag: indices[1] }
}

// Require a single, uninterrupted initialization of both members from two
// distinct formals. An unrelated write to either member invalidates the pair.
const parameters = (table: any, tag: any): Pair | undefined => {
  const block = table?.parent?.parent
  if (!block || block.type !== 'ScopedStatement' || tag?.parent?.parent !== block) return
  const fn = block.parent
  const ctor = symbol(fn?.id)?.key
  if (!ctor || fn.type !== 'FunctionDefinition') return
  const receiver = decl(table.left.object)
  if (!receiver || decl(tag.left.object) !== receiver) return
  const pair = formalPair(fn, ctor, table, tag)
  if (!pair || !uninterrupted(block, table, tag, receiver)) return
  if (changedArguments(block, new Set([decl(table.right), decl(tag.right)]))) return
  return pair
}

const isMutation = (node: any): boolean => {
  const p = node.parent
  return (
    (p?.left === node && p.type === 'AssignmentExpression') ||
    p?.type === 'ReferenceExpression' ||
    (p?.type === 'UnaryExpression' && ['++', '--'].includes(p.operator))
  )
}

const dispatchTest = (node: any) => {
  const table = node?.object
  if (table?.type !== 'MemberAccess' || table.computed || !/^const struct \w+ \*$/.test(type(table))) return
  const test = tagTest(node)
  if (!test || test.left?.type !== 'MemberAccess' || test.left.computed) return
  const target = summaryInteger(test.right)
  const owner = /^struct (\w+) \*$/.exec(type(table.object))?.[1]
  if (!owner || target === undefined || /volatile/.test(type(test.left))) return
  return { table, tag: test.left, owner, target }
}

/** Recover tag/table pairs from direct callers of a record initializer.
 * This is a refinement of an existing set, never a source of new targets. */
export default class TaggedDispatch {
  private escaped = new Set<string>()

  readonly initialized = new Set<string>()

  readonly mutations: any[] = []

  private calls: any[] = []

  readonly bitfields = new Set<string>()

  readonly allocators = new Set<string>()

  // References other than the declaration itself. Keep the use site so
  // a query can distinguish an immutable table entry from an escape.
  readonly references = new Map<string, any[]>()

  private byTarget?: Map<string, any[]>

  /** Collect potential struct initializations outside member stores.
   * @param node Bound declaration, initializer or assignment.
   */
  private recordInitializer(node: any): void {
    if (node.type === 'VariableDeclaration' && node.init) {
      const init = node.init.type === 'CastExpression' ? node.init.expression : node.init
      if (symbol(init)?.library && symbol(init).key === 'calloc' && symbol(node.id)?.key)
        this.allocators.add(symbol(node.id).key)
      let value = node.varType
      while (value?.type === 'ArrayType') value = value.element
      if (value?.type === 'ScopedType') this.initialized.add(value.id?.name)
    } else if (node.type === 'ObjectExpression' || node.type === 'AssignmentExpression') {
      const record = /^(?:const )?struct (\w+)$/.exec(type(node))?.[1]
      if (record) this.initialized.add(record)
    }
  }

  /** A field's declared integer type does not encode bit-field truncation.
   * @param node Full or compact C record layout.
   */
  private layout(node: any): void {
    const owner = node.id?.name
    if (!owner) return
    for (const name of node._meta?.cGraphBitFields || []) this.bitfields.add(`${owner}.${name}`)
    for (const member of node.body || []) {
      if (member._meta?.bitfield) this.bitfields.add(`${owner}.${member.id?.name}`)
    }
  }

  /** Record a bound use separately from the declaration.
   * @param node Identifier visited by the domain reader.
   */
  private reference(node: any): void {
    const sym = symbol(node)
    const p = node.parent
    if (!sym?.key || !p || p.id === node) return
    if (sym.kind === 'function' && p.callee !== node) this.escaped.add(sym.key)
    if (sym.kind !== 'function' && sym.kind !== 'variable') return
    const uses = this.references.get(sym.key)
    if (uses) uses.push(node)
    else this.references.set(sym.key, [node])
  }

  /** Index calls and possible mutations before dispatch resolution.
   * @param node A bound UAST node.
   */
  record(node: any): void {
    if (node.type === 'CallExpression') {
      if (symbol(node.callee)?.kind === 'function') this.calls.push(node)
    } else if (node.type === 'Identifier') {
      this.reference(node)
    } else if (node.type === 'MemberAccess') {
      if (isMutation(node)) this.mutations.push(node)
    } else if (node.type === 'ClassDefinition') this.layout(node)
    else this.recordInitializer(node)
  }

  /** Return every direct invocation only for a non-escaping function.
   * @param key Linked function identity.
   * @returns {any[] | undefined} Candidate caller contexts in this domain.
   */
  callers(key: string): any[] | undefined {
    if (this.escaped.has(key)) return
    if (!this.byTarget) {
      this.byTarget = new Map()
      for (const call of this.calls) {
        const target = symbol(call.callee).key
        const group = this.byTarget.get(target)
        if (group) group.push(call)
        else this.byTarget.set(target, [call])
      }
    }
    return this.byTarget.get(key)
  }

  /** Find a unique initializer that writes both fields.
   * @param table Access to the immutable table.
   * @param tag Access to the discriminator.
   * @param key Field identity resolver.
   * @returns {Pair | undefined} Matching formal parameters, if proven.
   */
  initializer(table: any, tag: any, key: FieldKey): Pair | undefined {
    const first = key(table)
    const second = key(tag)
    if (!first || !second || first === second || this.bitfields.has(second)) return
    const writers = new Map<string, any>()
    for (const field of this.mutations) {
      if (field.property?.name !== table.property.name && field.property?.name !== tag.property.name) continue
      const identity = key(field)
      if (!identity) return
      if (identity !== first && identity !== second) continue
      if (writers.has(identity) || field.parent.operator !== '=') return
      writers.set(identity, field.parent)
    }
    return parameters(writers.get(first), writers.get(second))
  }

  /** Resolve all the direct initializer calls, including other tag values.
   * @param pair Matched formal parameters of the initializer.
   * @param target Required tag value.
   * @param node Dispatch member expression.
   * @param lookup Immutable table lookup.
   * @returns {object | undefined} All candidates and the ones selected by the tag.
   */
  private select(pair: Pair, target: number, node: any, lookup: Lookup) {
    const all = new Set<string>()
    const selected = new Set<string>()
    for (const call of this.calls) {
      if (symbol(call.callee)?.key !== pair.ctor) continue
      const tag = summaryInteger(call.arguments[pair.tag])
      const argument = call.arguments[pair.table]
      if (tag === undefined || tag < 0 || tag > 127 || argument?.type !== 'ReferenceExpression') return
      const fn = lookup(argument.argument, node.property.name)
      if (!fn) return
      all.add(fn)
      if (tag === target) selected.add(fn)
    }
    if (!selected.size || all.size === selected.size) return
    return { all, selected }
  }

  /** Narrow a dispatch only if every candidate has an accounted-for source.
   * @param node Dispatch member expression.
   * @param key Field identity resolver.
   * @param candidates Existing field candidates.
   * @param lookup Immutable table lookup.
   * @returns {string[] | undefined} Selected functions when safe to narrow.
   */
  read(node: any, key: FieldKey, candidates: (n: any) => string[], lookup: Lookup): string[] | undefined {
    const test = dispatchTest(node)
    if (!test || this.initialized.has(test.owner)) return
    const pair = this.initializer(test.table, test.tag, key)
    if (!pair || this.escaped.has(pair.ctor)) return
    const matches = this.select(pair, test.target, node, lookup)
    if (!matches) return
    const existing = candidates(node)
    const { all, selected } = matches
    // Never prune when the field index contains any unmodeled source.
    if (all.size === new Set(existing).size && existing.every((name) => all.has(name))) return [...selected]
  }
}
