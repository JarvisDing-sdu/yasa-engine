import { memoryRelations, type FieldInfo } from './c-summary-memory'
import { foldConstant } from './c-const-eval'
import { summaryCondition, summaryFlow, summaryInteger, type SummaryBlock } from './c-summary-flow'

// A reference denotes a possible function address, not a symbolic runtime value.
// Only @names are constants. All other references name slots in this link domain.
// Compiler declaration IDs are local to a TU and never escape the local environment.
export interface SummaryCall {
  site: string
  callee: string
  args: string[]
  result: string
}

export interface FunctionSummary {
  key: string
  hash: string
  copies: [string, string][]
  calls: SummaryCall[]
  // Member expression hash -> receiver value in this CFG block.
  receivers?: [string, string][]
  // A field read with a known reaching definition, keyed by its UAST site.
  localReads?: [string, string][]
  // Pointer members whose addresses escape or whose writes lack a source.
  opaquePointers?: string[]
}

const skipped = new Set(['_meta', 'parent', 'loc', 'varType', 'returnType', 'as'])
const unevaluated = new Set([
  'sizeof',
  'sizeof...',
  'alignof',
  '__alignof',
  '_Alignof',
  '__alignof__',
  'offsetof',
  '__builtin_types_compatible_p',
])
// Numbers stay local to this pass. They are never emitted as function facts.
interface Guard {
  id: string
  truth: boolean
}
interface StoredField {
  field: string
  // An empty source in a *present* binding denotes explicit zero. An
  // unmodeled write drops the binding entirely, so a join cannot hide it.
  source: string
}
const explicitZero = (rhs: any): boolean => {
  let node = rhs
  while (node?.type === 'CastExpression') node = node.expression
  return node?.type === 'Literal' && node.value === 0
}
type Binding = string | number | StoredField
type Locals = Map<string, Binding>
const reference = (value: Binding | undefined) => (typeof value === 'string' ? value : '')
const local = (id: any): string => id?._meta?.clangDeclarationId || id?.name
const formal = (key: string, index: number) => `param:${key}:${index}`
const returns = (key: string) => `return:${key}`

/** Lower a bound C UAST function to value copies and call constraints.
 * The empty reference cannot contribute a known function address.
 * @param def A bound function or initialized global.
 * @returns {FunctionSummary} Symbolic copies and call constraints.
 */
function summarize(def: any): FunctionSummary {
  const key =
    def.type === 'FunctionDefinition'
      ? def.id?._meta?.cFamilySymbol?.key || def.id.name
      : `global:${def.id?.name ?? ''}`
  const hash = def._meta.nodehash
  const result: FunctionSummary = { key, hash, copies: [], calls: [] }
  let locals: Locals = new Map()
  const integers = new Set<string>()
  // Preserve one correlation between a callback and an unchanged int
  // parameter. Writes or taking its address invalidate the guard.
  let guards: Set<string> | undefined
  let choices: Map<string, Guard & { left: string; right: string }> | undefined
  const escaped = new Set<string>()
  const fixed = new Set<string>()
  let records: Set<string> | undefined
  let aliases: Map<string, string> | undefined
  let sequence = 0
  const temporary = () => `${hash}:${sequence++}`
  for (const [i, p] of (def.parameters || []).entries()) {
    if (local(p.id)) locals.set(local(p.id), formal(key, i))
    if (p._meta?.clang?.type === 'int' && p.id?._meta?.clangDeclarationId) (guards ??= new Set()).add(local(p.id))
  }

  // Keep receiver paths only where a constraint consumes the access. Most
  // record reads in an ordinary C function will never carry a callback.
  let receivers: Map<string, string> | undefined
  const retain = (slot: string): void => {
    if (!receivers) return
    let ref = slot
    while (ref.startsWith('read:') || ref.startsWith('write:')) {
      const site = ref.slice(ref[0] === 'r' ? 5 : 6)
      const base = receivers.get(site)
      if (!base) break
      receivers.delete(site)
      result.receivers ??= []
      result.receivers.push([site, base])
      ref = base
    }
  }
  const copy = (from: string, to: string): void => {
    if (!from || !to || from === to) return
    result.copies.push([from, to])
    if (from.startsWith('read:')) retain(from)
    if (to.startsWith('write:')) retain(to)
  }

  const union = (a: string, b: string): string => {
    if (!a || a === b) return b
    if (!b) return a
    const slot = temporary()
    copy(a, slot)
    copy(b, slot)
    return slot
  }

  // The field must be defined on every incoming edge. Each object tracks
  // only its last direct member write, so potentially overlapping members
  // (including unions) cannot retain a stale binding.
  const join = (a: Locals, b: Locals, guard?: Guard): Locals => {
    const merged = new Map(a)
    for (const [name, value] of a) {
      if (typeof value === 'object') {
        const other = b.get(name)
        if (typeof other !== 'object' || other.field !== value.field) merged.delete(name)
        else if (other !== value) merged.set(name, { field: value.field, source: union(value.source, other.source) })
      } else if (typeof value === 'number' && b.get(name) !== value) merged.set(name, '')
    }
    for (const [name, value] of b) {
      if (typeof value === 'object') continue
      const left = a.get(name)
      if (left === value) continue
      const first = reference(left)
      const second = reference(value)
      const slot = union(first, second)
      merged.set(name, slot)
      if (guard && first.startsWith('@') && second.startsWith('@')) {
        choices ??= new Map()
        choices.set(slot, { ...guard, left: first, right: second })
      }
    }
    return merged
  }

  // Use declaration identity, never a variable's spelling, to refine an index
  // or guard. A pointer to the local can outlive the assignment being visited.
  const localValue = (node: any): number | undefined => {
    const name = node._meta?.clangDeclarationId
    const value = locals.get(name)
    return typeof value === 'number' && !escaped.has(name) ? value : undefined
  }
  const constant = (node: any, simple = false): number | undefined => {
    if (node?.type !== 'Identifier') {
      if (simple) return summaryInteger(node)
      const literal = foldConstant(node)
      if (literal !== undefined || !integers.size || node?.type !== 'BinaryExpression') return literal
      return summaryCondition(node, localValue)
    }
    return localValue(node)
  }

  // Local aliases hold the location, so a later store through **p updates
  // the same binding. Clang declaration IDs are scoped to this summary.
  const load = (ref: string): string => {
    return ref.startsWith('&') ? reference(locals.get(ref.slice(1))) : ref
  }

  const element = (base: string, index: number | undefined): string => {
    return base ? `element:${base}:${index ?? '*'}` : ''
  }

  const readIdentifier = (node: any, memberBase = false): string => {
    const original = !memberBase && aliases?.get(local(node))
    if (original) escaped.add(original)
    const sym = node._meta?.cFamilySymbol
    if (sym?.kind === 'function') return `@${sym.key}`
    if (sym?.kind === 'variable') return `global:${sym.key}`
    return reference(locals.get(local(node)))
  }
  let visit: (node: any) => string
  const member = (node: any): string => {
    const { object } = node
    const base = load(object?.type === 'Identifier' ? readIdentifier(object, true) : visit(object))
    const site = node._meta.nodehash
    if (base) (receivers ??= new Map()).set(site, base)
    return site
  }
  // Keep the aggregate's identity in the ordinary environment. Its field
  // snapshot has a separate key and is copied by value with the aggregate.
  const record = (node: any): string | undefined => {
    if (!records || node?.type !== 'Identifier') return
    const id = node._meta?.clangDeclarationId
    const name = aliases?.get(id) || id
    return records.has(name) && !escaped.has(name) ? `#${name}` : undefined
  }
  const storeField = (node: any, value: string, rhs?: any): void => {
    if (!records) return
    let root = node.object
    while (root?.type === 'MemberAccess') root = root.object
    const slot = record(root)
    if (!slot) return
    const field = node.property?._meta?.clangDeclarationId
    if (root === node.object && field && (value.startsWith('@') || value.startsWith('obj:') || explicitZero(rhs)))
      locals.set(slot, { field, source: value })
    else locals.delete(slot)
  }
  const invalidatePointer = (node: any): void => {
    if (node?.type !== 'MemberAccess' || node.computed || !node.property?.name) return
    if (/\*\s*(?:const\s*)?$/.test(node._meta?.clang?.type || ''))
      (result.opaquePointers ??= []).push(node.property.name)
  }
  const readField = (node: any): string => {
    const site = member(node)
    const slot = record(node.object)
    const binding = slot && locals.get(slot)
    if (typeof binding === 'object' && binding.field === node.property?._meta?.clangDeclarationId) {
      result.localReads ??= []
      result.localReads.push([site, binding.source])
    }
    return `read:${site}`
  }
  const assignLocal = (lhs: any, value: string, rhs: any): void => {
    const name = local(lhs)
    guards?.delete(name)
    const original = aliases?.get(name)
    if (original) escaped.add(original)
    const destination = record(lhs)
    if (destination) {
      const from = record(rhs)
      const field = from && locals.get(from)
      if (typeof field === 'object') locals.set(destination, field)
      else locals.delete(destination)
    }
    // Restrict new facts to simple, representable int stores. In particular
    // do not assume JS arithmetic implements signedness or truncating casts.
    const number = integers.has(name) && !escaped.has(name) ? constant(rhs, true) : undefined
    locals.set(name, number ?? value)
  }
  const assign = (lhs: any, value: string, rhs?: any): void => {
    if (lhs?.type === 'Identifier') {
      const sym = lhs._meta?.cFamilySymbol
      if (sym?.kind === 'variable') copy(load(value), `global:${sym.key}`)
      else if (local(lhs)) {
        assignLocal(lhs, value, rhs)
      }
    } else if (lhs?.type === 'DereferenceExpression') {
      const ref = visit(lhs.argument)
      if (ref.startsWith('&')) locals.set(ref.slice(1), value)
    } else if (lhs?.type === 'MemberAccess' && lhs.computed) {
      const base = visit(lhs.object)
      visit(lhs.property)
      const index = constant(lhs.property)
      // A dynamic write can reach every constant read. Keep it separate
      // from the all-elements join used for reads of an unknown index.
      if (base) copy(value, index === undefined ? `dynamic:${base}` : element(base, index))
      copy(value, element(base, undefined))
    } else if (lhs?.type === 'MemberAccess') {
      if (!value) invalidatePointer(lhs)
      copy(value, `write:${member(lhs)}`)
      storeField(lhs, value, rhs)
    } else {
      // Evaluate address/index side effects even for unsupported stores.
      visit(lhs)
    }
  }

  // Keep an object's identity independent of its fields. A nested record
  // occupies a subregion of its parent, including inside an array.
  const initialize = (init: any, bases: string[]): void => {
    for (const property of init?.properties || []) {
      const name = property.key?.name
      if (name && property.value?.type === 'ObjectExpression') {
        initialize(
          property.value,
          bases.map((base) => `${base}.${name}`)
        )
      } else {
        const source = visit(property.value)
        if (name && source) for (const base of bases) copy(source, `mem:${base}.${name}`)
      }
    }
  }
  const declareAggregate = (node: any, array: boolean): void => {
    const sym = node.id?._meta?.cFamilySymbol
    const base = sym ? `global:${sym.key}` : `obj:${temporary()}`
    if (!sym) {
      fixed.add(local(node.id))
      assign(node.id, base)
    }
    if (!array) {
      if (node.init) initialize(node.init, [base])
      return
    }
    for (const property of node.init?.properties || []) {
      const indexed = element(base, foldConstant(property.key))
      const all = element(base, undefined)
      if (property.value?.type === 'ObjectExpression') initialize(property.value, [indexed, all])
      else {
        const target = visit(property.value)
        copy(target, indexed)
        copy(target, all)
      }
    }
  }

  const automaticObject = (node: any): boolean =>
    !!node.id?._meta?.clangDeclarationId &&
    !node.id._meta.cFamilySymbol &&
    !node._meta?.storage?.length &&
    !/\b(?:volatile|_Atomic)\b/.test(node._meta?.clang?.type || '')
  // Only direct member accesses preserve this private alias. Passing it
  // to another function or taking its address invalidates the snapshot.
  const declareAlias = (node: any): boolean => {
    if (node.init?.type !== 'ReferenceExpression' || !automaticObject(node)) return false
    const target = node.init.argument
    if (target?.type !== 'Identifier' || !records?.has(local(target)) || !record(target)) return false
    const id = local(node.id)
    locals.set(id, visit(target))
    aliases ??= new Map()
    aliases.set(id, local(target))
    return true
  }
  const declare = (node: any): string => {
    const kind = node.varType?.type
    if (kind === 'ScopedType' && automaticObject(node)) (records ??= new Set()).add(local(node.id))
    if (kind === 'PointerType' && declareAlias(node)) return ''
    if ((kind === 'ArrayType' || kind === 'ScopedType') && (!node.init || node.init.type === 'ObjectExpression')) {
      declareAggregate(node, kind === 'ArrayType')
    } else {
      const name = node.id?._meta?.clangDeclarationId
      if (
        name &&
        !node.id._meta.cFamilySymbol &&
        !node._meta?.storage?.length &&
        /^(?:const )?int$/.test(node._meta?.clang?.type)
      )
        integers.add(name)
      assign(node.id, visit(node.init), node.init)
    }
    return ''
  }
  const conditional = (node: any): string => {
    visit(node.test)
    const truth = constant(node.test)
    if (truth !== undefined) return visit(truth ? node.consequent : node.alternative)
    const entry = new Map(locals)
    const yes = visit(node.consequent)
    const left = locals
    locals = entry
    const no = visit(node.alternative)
    locals = join(left, locals)
    return union(yes, no)
  }
  const binary = (node: any): string => {
    visit(node.left)
    if (node.operator === '&&' || node.operator === '||') {
      const value = foldConstant(node.left)
      if (value !== undefined && (node.operator === '&&') === (value === 0)) return ''
      const entry = value === undefined && new Map(locals)
      visit(node.right)
      if (entry) locals = join(entry, locals)
    } else visit(node.right)
    return ''
  }
  const callExpression = (node: any): string => {
    if (node.callee?.type === 'Identifier' && !node.callee._meta?.cFamilySymbol && unevaluated.has(node.callee.name)) {
      if (node._meta?.clangVlaSize) visit(node.arguments)
      return ''
    }
    const callee = visit(node.callee)
    const args = (node.arguments || []).map((arg: any) => load(visit(arg)))
    const slot = temporary()
    if (receivers) {
      retain(callee)
      for (const arg of args) retain(arg)
    }
    result.calls.push({ site: node._meta.nodehash, callee, args, result: slot })
    return slot
  }
  const scoped = (node: any): string => {
    let stopped = false
    for (const statement of node.body || []) {
      if (stopped && !statement._meta?.label && statement.type !== 'LabeledStatement') continue
      visit(statement)
      stopped = statement.type === 'ReturnStatement'
    }
    return ''
  }
  const visitStructure = (node: any): string => {
    switch (node.type) {
      case 'Literal':
      case 'Noop':
      case 'FunctionDefinition':
      case 'ClassDefinition':
        return ''
      case 'ExpressionStatement':
        return visit(node.expression)
      case 'Sequence':
        return visit(node.expressions)
      case 'ScopedStatement':
        return scoped(node)
      case 'ReturnStatement':
        copy(load(visit(node.argument)), returns(key))
        return ''
      case 'VariableDeclaration':
        return declare(node)
      default:
        for (const name in node) {
          if (!skipped.has(name) && typeof node[name] === 'object') visit(node[name])
        }
        return ''
    }
  }
  const visitExpression = (node: any): string => {
    switch (node.type) {
      case 'AssignmentExpression': {
        const source = visit(node.right)
        const value = node.operator === '=' ? source : ''
        assign(node.left, value, node.operator === '=' ? node.right : undefined)
        return value
      }
      case 'MemberAccess': {
        if (!node.computed) return readField(node)
        const base = visit(node.object)
        visit(node.property)
        const index = constant(node.property)
        const value = element(base, index)
        if (base && index !== undefined) copy(`dynamic:${base}`, value)
        return value
      }
      case 'IfStatement':
      case 'ConditionalExpression':
        return conditional(node)
      case 'BinaryExpression':
        return binary(node)
      case 'CallExpression':
        return callExpression(node)
      default:
        return visitStructure(node)
    }
  }
  const updateOperand = (arg: any): void => {
    if (arg?.type === 'Identifier') {
      guards?.delete(local(arg))
      locals.set(local(arg), '')
    } else if (arg?.type === 'MemberAccess') {
      invalidatePointer(arg)
      storeField(arg, '')
    }
  }
  const unary = (node: any): string => {
    switch (node.type) {
      case 'ReferenceExpression': {
        invalidatePointer(node.argument)
        let root = node.argument
        while (root?.type === 'MemberAccess') root = root.object
        if (root?.type === 'Identifier' && records) {
          const owner = aliases?.get(local(root)) || local(root)
          if (records.has(owner)) escaped.add(owner)
        }
        if (node.argument?.type === 'Identifier' && !node.argument._meta?.cFamilySymbol && local(node.argument)) {
          const name = local(node.argument)
          if (fixed.has(name)) return reference(locals.get(name))
          escaped.add(name)
          return `&${name}`
        }
        return visit(node.argument)
      }
      case 'UnaryExpression':
        visit(node.argument)
        if (node.operator === '++' || node.operator === '--') updateOperand(node.argument)
        return ''
      default:
        return load(visit(node.argument))
    }
  }
  visit = (node) => {
    if (!node || typeof node !== 'object') return ''
    if (Array.isArray(node)) {
      let last = ''
      for (const item of node) last = visit(item)
      return last
    }
    switch (node.type) {
      case 'Identifier':
        return readIdentifier(node)
      case 'CastExpression':
        return visit(node.expression)
      case 'ReferenceExpression':
      case 'UnaryExpression':
      case 'DereferenceExpression':
        return unary(node)
      default:
        return visitExpression(node)
    }
  }

  const analyze = (body: any): void => {
    const first = summaryFlow(body)
    if (!first.successors.length) {
      for (const statement of first.statements) visit(statement)
      return
    }
    const ready = [first]
    const incoming = new Map<SummaryBlock, Locals>([[first, locals]])
    const waiting = new Set<SummaryBlock>()
    const headers = new Map<SummaryBlock, Map<string, string>>()
    const paths = new Map<SummaryBlock, Guard>()
    const refine = (guard?: Guard): Locals => {
      let state = locals
      if (guard && choices && guards?.has(guard.id) && !escaped.has(guard.id)) {
        for (const [name, value] of locals) {
          const choice = typeof value === 'string' && choices.get(value)
          if (!choice || choice.id !== guard.id) continue
          if (state === locals) state = new Map(locals)
          state.set(name, choice.truth === guard.truth ? choice.left : choice.right)
        }
      }
      return state
    }
    const send = (target: SummaryBlock, guard?: Guard): void => {
      const header = headers.get(target)
      if (header) {
        // The existing domain worklist closes cycles. Never emit a second
        // copy of a call site just because its block has a back edge.
        for (const [name, slot] of header) copy(reference(locals.get(name)), slot)
      } else {
        const state = refine(guard)
        const prior = incoming.get(target)
        const other = paths.get(target)
        const opposite = other && guard && other.id === guard.id && other.truth !== guard.truth
        if (!prior && guard) paths.set(target, guard)
        else if (!guard || other?.id !== guard.id || other.truth !== guard.truth) paths.delete(target)
        incoming.set(target, prior ? join(prior, state, opposite ? other : undefined) : state)
        if (target.loopEntry) waiting.add(target)
      }
    }
    const openHeader = (block: SummaryBlock, entry: Locals): void => {
      const slots = new Map<string, string>()
      for (const [name, value] of entry) {
        if (typeof value === 'object') {
          // The back edge can contain an assignment or escape not yet seen.
          locals.delete(name)
          continue
        }
        if (fixed.has(name)) continue
        if (integers.has(name)) {
          locals.set(name, '')
          continue
        }
        const slot = temporary()
        copy(reference(value), slot)
        slots.set(name, slot)
        locals.set(name, slot)
      }
      headers.set(block, slots)
    }
    const evaluate = (block: SummaryBlock): SummaryBlock | undefined => {
      for (const statement of block.statements) visit(statement)
      const value = block.test && constant(block.test, !!block.fallback)
      if (value === undefined) return undefined
      if (!block.fallback) return block.successors[value ? 0 : 1]
      return block.cases ? (block.cases.get(value) ?? block.fallback) : undefined
    }
    const guardFor = (block: SummaryBlock, target: SummaryBlock): Guard | undefined => {
      const test = !block.fallback && block.test?.type === 'Identifier' && local(block.test)
      const split = test && guards?.has(test) && !escaped.has(test)
      if (split) return { id: test, truth: target === block.successors[0] }
      return block.pending ? undefined : paths.get(block)
    }
    // Drain acyclic paths before opening a loop. In particular, a backward
    // goto need not form a cycle or arrive after its destination was visited.
    while (ready.length || incoming.size) {
      const block: SummaryBlock = ready.pop() ?? waiting.values().next().value ?? incoming.keys().next().value!
      waiting.delete(block)
      const entry = incoming.get(block)
      incoming.delete(block)
      let chosen: SummaryBlock | undefined
      if (entry) {
        locals = new Map(entry)
        if (block.pending) openHeader(block, entry)
        chosen = evaluate(block)
      }
      for (const target of block.successors) {
        if (entry && (!chosen || chosen === target)) send(target, guardFor(block, target))
        if (--target.pending === 0 && !headers.has(target)) ready.push(target)
      }
    }
  }
  if (def.type === 'FunctionDefinition') analyze(def.body)
  else visit(def)
  return result
}

/**
 * Collect summaries for a batch of declarations.
 * @param body Top-level UAST nodes in source order.
 * @returns {FunctionSummary[]} One summary per definition or initialized global.
 */
export function summarizeDeclarations(body: any[]): FunctionSummary[] {
  const out: FunctionSummary[] = []
  for (const def of body) {
    if (def.type === 'FunctionDefinition' && def.body && def.id?.name) out.push(summarize(def))
    else if (def.type === 'VariableDeclaration' && def.init) out.push(summarize(def))
    else if (def.type === 'Sequence') out.push(...summarizeDeclarations(def.expressions))
  }
  return out
}

/** Each slot/target pair is enqueued once. New constraints installed by an
 * indirect call also receive facts that were discovered before the call.
 * @param summaries Function and global constraints in this domain.
 * @param field Resolve a member expression by its UAST hash.
 * @param candidates Additional candidates at a call site.
 * @param limits Complete per-call proofs from bounded symbolic execution.
 * @returns {object} Resolved calls and counts of constraints and propagated facts.
 */
export function solveSummaries(
  summaries: FunctionSummary[],
  field: (hash: string) => FieldInfo,
  candidates: (site: string) => string[],
  limits?: ReadonlyMap<SummaryCall, ReadonlySet<string>>
) {
  const targets = new Map<string, Set<string>>()
  const copies = new Map<string, Set<string>>()
  const calls = new Map<string, SummaryCall[]>()
  const resolved = new Map<SummaryCall, Set<string>>()
  const queue: [string, string][] = []
  let constraints = 0
  const add = (slot: string, name: string): void => {
    let facts = targets.get(slot)
    if (!facts) targets.set(slot, (facts = new Set()))
    if (facts.has(name)) return
    facts.add(name)
    queue.push([slot, name])
  }
  const memory = memoryRelations(summaries, field)
  const fields = new Map<string, string>()
  let link: (source: string, sink: string) => void
  const normalize = (slot: string): string => {
    const read = slot.startsWith('read:')
    if (!read && !slot.startsWith('write:')) return slot
    const known = fields.get(slot)
    if (known !== undefined) return known
    const site = slot.slice(read ? 5 : 6)
    const info = memory.info(site)
    if (read && !info.exact) {
      const regions = memory.read(site)
      if (regions) {
        fields.set(slot, slot)
        for (const region of regions) link(region, slot)
        return slot
      }
    }
    // Candidate lists may be object-specific even when writes go through a typed field.
    fields.set(slot, read ? slot : info.key || '')
    if (!read) return info.key || ''
    for (const name of info.candidates) add(slot, name)
    if (info.key) link(info.key, slot)
    return slot
  }
  link = (source, sink) => {
    if (!source || !sink) return
    const from = normalize(source)
    const to = normalize(sink)
    if (!from || !to || from === to) return
    if (from.startsWith('@')) {
      add(to, from.slice(1))
      return
    }
    let next = copies.get(from)
    if (!next) copies.set(from, (next = new Set()))
    if (next.has(to)) return
    next.add(to)
    constraints++
    const known = targets.get(from)
    if (known) for (const name of known) add(to, name)
  }
  const bind = (call: SummaryCall, name: string): void => {
    const names = resolved.get(call)!
    if (names.has(name)) return
    names.add(name)
    for (let i = 0; i < call.args.length; i++) link(call.args[i], formal(name, i))
    const sources = memory.instantiate(name, call)
    if (sources) for (const source of sources) link(source, call.result)
    else link(returns(name), call.result)
  }
  const register = (call: SummaryCall): void => {
    resolved.set(call, new Set())
    const proven = limits?.get(call)
    if (call.callee.startsWith('@')) bind(call, call.callee.slice(1))
    else if (proven !== undefined) {
      // Replace the generic binding, including for a known null callback.
      // The graph writer still emits a placeholder at an empty site.
      for (const name of proven) bind(call, name)
    } else {
      const slot = normalize(call.callee)
      if (slot) {
        let uses = calls.get(slot)
        if (!uses) calls.set(slot, (uses = []))
        uses.push(call)
      }
      if (!memory.precise(call.callee)) for (const name of candidates(call.site)) bind(call, name)
    }
  }
  for (const [source, cell] of memory.stores) link(source, cell)
  for (const summary of summaries) {
    for (const [from, to] of summary.copies) link(from, to)
    for (const call of summary.calls) register(call)
  }
  for (let i = 0; i < queue.length; ++i) {
    const [slot, name] = queue[i]
    const next = copies.get(slot)
    if (next) for (const dest of next) add(dest, name)
    const sites = calls.get(slot)
    if (sites) for (const call of sites) bind(call, name)
  }
  return { resolved, constraints, facts: queue.length }
}
