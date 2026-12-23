import type TaggedDispatch from './c-summary-dispatch'
import { changedArguments, type Pair } from './c-summary-dispatch'
import { summaryInteger } from './c-summary-flow'

type FieldKey = (field: any) => string | undefined
type Lookup = (key: string) => any
type Bound = [number, number]
const unknown: Bound = [-Infinity, Infinity]
const join = (a: Bound | undefined, b: Bound): Bound => (a ? [Math.min(a[0], b[0]), Math.max(a[1], b[1])] : b)
const sym = (n: any) => n?._meta?.cFamilySymbol
const id = (n: any) => n?.type === 'Identifier' && n._meta?.clangDeclarationId
const type = (n: any): string => n?._meta?.clang?.type || ''
const field = (n: any) => n?.type === 'MemberAccess' && !n.computed && n.property?.name
const deref = (n: any) => n?.type === 'DereferenceExpression' && id(n.argument)
const assign = (n: any) => n?.type === 'AssignmentExpression' && n.operator === '='
const owner = (n: any) => {
  let f = n?.parent
  while (f && f.type !== 'FunctionDefinition') f = f.parent
  return f
}

const samePath = (a: any, b: any): boolean => {
  if (!a || !b || /volatile|_Atomic/.test(type(a))) return false
  if (id(a)) return id(a) === id(b)
  return !!field(a) && field(a) === field(b) && samePath(a.object, b.object)
}

const orderedTest = (test: any, cursor: string, item: string, store: any) => {
  if (!['<', '<=', '>', '>='].includes(test?.operator)) return
  const reversed = id(test.left?.object) === item
  const [at, tag] = reversed ? [test.right, test.left] : [test.left, test.right]
  if (deref(at?.object) !== cursor || id(tag?.object) !== item || !field(at) || field(at) !== field(tag)) return
  if (type(at) !== type(tag) || type(store.object) !== type(store) || type(store) !== type(tag.object)) return
  return { tag, ascending: (test.operator[0] === '<') !== reversed }
}

const cursorStep = (loop: any, cursor: string, store: any) => {
  if (
    loop?.type !== 'WhileStatement' ||
    loop.isPostTest ||
    loop.test?.operator !== '&&' ||
    deref(loop.test.left) !== cursor
  )
    return
  const body = loop.body?.type === 'ScopedStatement' && loop.body.body.length === 1 ? loop.body.body[0] : loop.body
  const step = body?.expression
  if (!assign(step) || id(step.left) !== cursor || step.right?.type !== 'ReferenceExpression') return
  const next = step.right.argument
  if (deref(next?.object) === cursor && field(next) === field(store) && type(next) === type(store)) return next
}

// The only permitted address of the link is the private cursor. It
// must die after publishing. Reject a jump past the search.
const privateCursor = (body: any[], idx: number, cursor: string) => {
  const head = body[idx - 2]
  if (head?.type !== 'VariableDeclaration' || id(head.id) !== cursor || head.init?.type !== 'ReferenceExpression')
    return false
  if (body.some((s: any) => s._meta?.label || s.type === 'LabeledStatement')) return false
  return body
    .slice(idx + 2)
    .every(
      (s: any) =>
        s.type === 'ReturnStatement' &&
        ['Literal', 'Identifier'].includes(s.argument?.type) &&
        id(s.argument) !== cursor
    )
}

// A sorted insertion creates two links. The exit guard orders the new
// node before the old suffix. The last iteration orders its predecessor
// before the new node. Both imply a non-strict relation, even on ties.
const insertion = (store: any, fields: any[]) => {
  const write = store.parent
  const block = write.parent?.parent
  if (!assign(write) || block?.type !== 'ScopedStatement' || block.parent?.type !== 'FunctionDefinition') return
  const idx = block.body.indexOf(write.parent)
  const loop = block.body[idx - 1]
  const publish = block.body[idx + 1]?.expression
  const cursor = deref(write.right)
  const item = id(store.object)
  if (!item || !cursor || !assign(publish) || deref(publish.left) !== cursor || id(publish.right) !== item) return
  if (!privateCursor(block.body, idx, cursor)) return
  const next = cursorStep(loop, cursor, store)
  if (!next || fields.length !== 2 || !fields.includes(next)) return
  return orderedTest(loop.test.right, cursor, item, store)
}

const bounds = (arg: any, allowLocal = true): Bound => {
  const literal = summaryInteger(arg)
  if (literal !== undefined && literal >= 0 && literal <= 127) return [literal, literal]
  if (arg?.type === 'ConditionalExpression') return join(bounds(arg.consequent, false), bounds(arg.alternative, false))
  const local = id(arg)
  if (allowLocal && local) {
    const body = owner(arg)?.body
    const def = body?.body?.find((s: any) => s.type === 'VariableDeclaration' && id(s.id) === local)
    if (
      def?.init &&
      !def._meta?.storage?.length &&
      (type(def) === 'int' || /^enum /.test(def.varType?._meta?.clangType || '')) &&
      !changedArguments(body, new Set([local]))
    )
      return bounds(def.init, false)
  }
  return unknown
}

const skip = new Set(['parent', 'loc', '_meta', 'as', 'varType', 'returnType'])
const everyUse = (n: any, variable: string, accept: (use: any) => boolean): boolean => {
  if (!n || typeof n !== 'object') return true
  if (id(n) === variable) return accept(n)
  return Object.keys(n).every((k) => skip.has(k) || everyUse(n[k], variable, accept))
}

// A table whose address is also passed to a comparison-only lookup does
// not thereby escape to arbitrary constructor arguments.
const comparedOnly = (call: any, arg: any, lookup: Lookup): boolean => {
  const fn = lookup(sym(call.callee)?.key)
  const param = id(fn?.parameters?.[call.arguments.indexOf(arg)]?.id)
  if (!param || !fn?.body) return false
  return everyUse(
    fn.body,
    param,
    (n) => n.parent?.type === 'BinaryExpression' && ['==', '!='].includes(n.parent.operator)
  )
}

const hookUse = (n: any) => {
  const p = n.parent
  if (p?.type === 'CallExpression' && p.callee === n) return true
  if (!assign(p) || p.left !== n) return false
  const value = p.right?.type === 'CastExpression' ? p.right.expression : p.right
  if (sym(value)?.library && sym(value).key === 'calloc') return true
  return !!id(value) && owner(n)?.parameters.some((a: any) => id(a.id) === id(value))
}

// A user-supplied replacement for a standard allocator has the same
// freshness contract. A known ordinary function or a captured alias
// assigned to the hook cannot be assumed to satisfy that contract.
const zeroAllocator = (index: TaggedDispatch, call: any): boolean => {
  const fn = sym(call?.callee)
  if (!fn) return false
  if (fn.library && fn.key === 'calloc') return true
  if (!index.allocators.has(fn.key)) return false
  return (index.references.get(fn.key) || []).every(hookUse)
}

const uncast = (n: any) => (n?.type === 'CastExpression' ? n.expression : n)
const zero = (n: any) => summaryInteger(uncast(n)) === 0

// Require one automatic local and one definition. A second, nested
// assignment or a writable address makes even a straight-line copy unsafe.
const sourceOf = (body: any, variable: string) => {
  const decl = body.body.find((s: any) => s.type === 'VariableDeclaration' && id(s.id) === variable)
  if (!decl || decl._meta?.storage?.length) return
  const writes = body.body.map((s: any) => s.expression).filter((n: any) => assign(n) && id(n.left) === variable)
  const initialized = decl.init && !zero(decl.init)
  if (writes.length !== (initialized ? 0 : 1)) return
  const write = writes[0]
  const valid = everyUse(body, variable, (n) => {
    const p = n.parent
    if (p?.type === 'AssignmentExpression' && p.left === n) return p === write
    if (p?.type === 'UnaryExpression') return p.operator !== '++' && p.operator !== '--'
    return p?.type !== 'ReferenceExpression'
  })
  if (valid) return uncast(initialized ? decl.init : write.right)
}

// A unique member store does not exclude reconfiguring a linked node.
// Trace the receiver to a fresh zeroed allocation in the same invocation.
const fresh = (index: TaggedDispatch, body: any, receiver: string): boolean => {
  let ref = receiver
  const seen = new Set<string>()
  while (ref && !seen.has(ref) && seen.size < 8) {
    seen.add(ref)
    const val = sourceOf(body, ref)
    if (val?.type === 'CallExpression') return zeroAllocator(index, val)
    ref = id(val)
  }
  return false
}

// Transferring the table to a global or another argument could feed it
// back to the constructor at any of the dynamic tag values.
const privateTable = (fn: any, pair: Pair, member: string) => {
  const param = id(fn.parameters[pair.table]?.id)
  return (
    param &&
    everyUse(fn.body, param, (n) => {
      const p = n.parent
      if (field(p) && p.object === n && p.parent?.type !== 'ReferenceExpression') return true
      return assign(p) && p.right === n && id(p.left?.object) === pair.receiver && field(p.left) === member
    })
  )
}

const allowedTableUse = (use: any, pair: Pair, lookup: Lookup): boolean => {
  const ref = use.parent
  const p = ref?.parent
  if (ref?.type === 'MemberAccess' && ref.object === use && p?.type !== 'ReferenceExpression') return true
  if (ref?.type !== 'ReferenceExpression') return false
  if (p?.type === 'BinaryExpression' && ['==', '!='].includes(p.operator)) return true
  if (p?.type !== 'CallExpression') return false
  if (sym(p.callee)?.key === pair.ctor && p.arguments[pair.table] === ref) return true
  return comparedOnly(p, ref, lookup)
}

// Keep all tag values at which the same table may be installed, including
// dynamic constructor arguments for tables whose addresses have escaped.
const tableBounds = (index: TaggedDispatch, pair: Pair, lookup: Lookup, member: string) => {
  const fn = lookup(pair.ctor)
  if (!fn?.body || !fresh(index, fn.body, pair.receiver)) return
  const direct = new Map<string, Bound>()
  let dynamic: Bound | undefined
  const calls = index.callers(pair.ctor)
  if (!calls?.length) return
  for (const call of calls) {
    const table = call.arguments[pair.table]
    const key = table?.type === 'ReferenceExpression' && sym(table.argument)?.key
    const range = bounds(call.arguments[pair.tag])
    if (key) direct.set(key, join(direct.get(key), range))
    else dynamic = join(dynamic, range)
  }
  const escapes = dynamic && !privateTable(fn, pair, member)
  return (key: string): Bound => {
    let result = direct.get(key)
    const uses = index.references.get(key)
    if (dynamic && (escapes || !uses || !uses.every((u) => allowedTableUse(u, pair, lookup))))
      result = join(result, dynamic)
    return result || unknown
  }
}

// The target function must occur only in the selected method slot of
// immutable named objects. Other uses retain the full range.
const methodBounds = (index: TaggedDispatch, tableType: string, method: string, range: (key: string) => Bound) => {
  const cache = new Map<string, Bound>()
  return (fn: string): Bound => {
    const cached = cache.get(fn)
    if (cached) return cached
    let result: Bound | undefined
    for (const use of index.references.get(fn) || []) {
      const prop = use.parent
      const decl = prop?.parent?.parent
      const key = sym(decl?.id)?.key
      if (
        prop?.type !== 'ObjectProperty' ||
        prop.value !== use ||
        prop.key?.name !== method ||
        decl?.type !== 'VariableDeclaration' ||
        type(decl) !== tableType ||
        !key
      )
        return unknown
      result = join(result, range(key))
    }
    cache.set(fn, result || unknown)
    return result || unknown
  }
}

const formal = (fn: any, arg: any) => {
  const key = id(arg)
  if (!key || !sym(fn?.id)?.internal || changedArguments(fn.body, new Set([key]))) return -1
  return fn.parameters.findIndex((p: any) => id(p.id) === key)
}

// Resolve one forwarding layer on demand. Every incoming argument must
// be null or the successor of an unchanged callback receiver.
const sources = (index: TaggedDispatch, receiver: any): any[] | undefined => {
  if (field(receiver)) return [receiver]
  if (!id(receiver)) return
  const fn = owner(receiver)
  const i = formal(fn, receiver)
  if (i < 0) return
  const calls = index.callers(sym(fn.id).key)
  if (!calls?.length || calls.length > 32) return
  const out = []
  for (const call of calls) {
    const arg = call.arguments[i]
    if (zero(arg)) continue
    if (!field(arg)) return
    out.push(arg)
  }
  return out
}

const orderedPair = (current: Bound, next: Bound, ascending: boolean) =>
  ascending ? current[0] <= next[1] : current[1] >= next[0]

// Prefer the type index. Some nested receivers lose their inferred
// type across translation units but still carry a Clang record spelling.
const matches = (a: any, b: any, key: FieldKey) => {
  if (!field(a) || field(a) !== field(b)) return false
  const left = key(a)
  if (left && key(b)) return left === key(b)
  return !!type(b.object) && type(a.object) === type(b.object)
}

const tableUse = (n: any) => {
  const p = n.parent
  if (p?.type === 'MemberAccess' && p.object === n) return true
  if (p?.type === 'BinaryExpression' && ['==', '!='].includes(p.operator)) return true
  return assign(p) && p.left === n
}

// Verify x->ops->run(x) at all uses. A mismatched receiver or a
// method pointer copied out of the table invalidates this relation.
const consistent = (sites: Map<string, any>, key: FieldKey, method: any, table: any, position: number) => {
  if (!key(method) || !key(table)) return false
  for (const n of sites.values()) {
    if (matches(n, method, key)) {
      const p = n.parent
      if (
        p?.type !== 'CallExpression' ||
        p.callee !== n ||
        !matches(n.object, table, key) ||
        !samePath(n.object.object, p.arguments[position])
      )
        return false
    }
    if (matches(n, table, key) && !tableUse(n)) return false
  }
  return true
}

/** Infer a relation between adjacent nodes from typed list updates.
 * @param index Link-domain mutation and reference index.
 * @param sites Bound member expressions and calls.
 * @param key Field identity resolved by the type index.
 * @param lookup Unique function definition for a linked key.
 * @returns {Function} An optional strict restriction for each ambiguous call.
 */
export default function orderedDispatch(index: TaggedDispatch, sites: Map<string, any>, key: FieldKey, lookup: Lookup) {
  const model = (link: any, table: any, method: any, position: number) => {
    const record = /^struct (\w+) \*$/.exec(type(link))?.[1]
    if (!record || index.initialized.has(record) || type(table.object) !== type(link)) return
    const writes = index.mutations.filter(
      (n) => field(n) === field(link) && (type(n) === type(link) || key(n) === key(link))
    )
    const store = writes.find((n) => n.parent?.left === n)
    const order = store && insertion(store, writes)
    if (!order || key(store) !== key(link)) return
    const pair = index.initializer(table, order.tag, key)
    if (!pair) return
    const ranges = tableBounds(index, pair, lookup, field(table))
    if (!ranges) return
    if (!consistent(sites, key, method, table, position)) return
    const range = methodBounds(index, type(table).slice(0, -2), field(method), ranges)
    return { range, ascending: order.ascending }
  }
  const models = new Map<string, ReturnType<typeof model>>()
  const sourceModel = (link: any, table: any, method: any) => {
    const fn = owner(link)
    const position = formal(fn, link.object)
    if (position < 0 || !key(link)) return
    const identity = JSON.stringify([key(link), key(table), key(method), position])
    if (!models.has(identity)) models.set(identity, model(link, table, method, position))
    const info = models.get(identity)
    if (!info) return
    return { info, current: info.range(sym(fn.id).key) }
  }
  return (site: any, candidates: Set<string>): Set<string> | undefined => {
    const method = site?.callee
    const table = method?.object
    if (!field(method) || !field(table) || !/^const struct \w+ \*$/.test(type(table))) return
    const inputs = sources(index, table.object)
    if (!inputs?.length) return
    const selected = new Set<string>()
    for (const link of inputs) {
      const origin = sourceModel(link, table, method)
      if (!origin) return
      const { info, current } = origin
      for (const name of candidates) {
        const next = info.range(name)
        if (orderedPair(current, next, info.ascending)) selected.add(name)
      }
    }
    if (selected.size && selected.size < candidates.size) return selected
  }
}
