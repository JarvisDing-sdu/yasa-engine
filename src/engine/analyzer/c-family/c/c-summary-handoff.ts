import type TaggedDispatch from './c-summary-dispatch'
import { changedArguments } from './c-summary-dispatch'
import { summaryFieldIdentity } from './c-summary-memory'
import { summaryInteger } from './c-summary-flow'
import { foldConstant } from './c-const-eval'

type Key = (node: any) => string | undefined
type Lookup = (name: string) => any
const sym = (n: any) => n?._meta?.cFamilySymbol
const id = (n: any) => n?.type === 'Identifier' && n._meta?.clangDeclarationId
const member = (n: any) => n?.type === 'MemberAccess' && !n.computed && n.property?.name
const assignment = (n: any) => n?.type === 'AssignmentExpression' && n.operator === '='
const literal = (n: any) => {
  while (n?.type === 'CastExpression' && n.expression) n = n.expression
  return summaryInteger(n)
}
const position = (fn: any, value: any): number =>
  id(value) ? fn.parameters.findIndex((p: any) => id(p.id) === id(value)) : -1
const owner = (node: any) => {
  while (node && node.type !== 'FunctionDefinition') node = node.parent
  return node
}
const child = (node: any, parent: any) => {
  while (node && node.parent !== parent) node = node.parent
  return node
}
const skip = new Set(['parent', '_meta', 'loc', 'varType', 'returnType', 'as'])
const contains = (node: any, test: (n: any) => boolean): boolean => {
  if (!node || typeof node !== 'object') return false
  if (test(node)) return true
  for (const k in node) if (!skip.has(k) && contains(node[k], test)) return true
  return false
}
const jump = (n: any) => !!n._meta?.goto || !!n._meta?.label || /Goto|Label|Switch|While|ForStatement/.test(n.type)
const effect = (n: any) =>
  jump(n) || n.type === 'CallExpression' || n.type === 'AssignmentExpression' || ['++', '--'].includes(n.operator)

// A conditional enclosing a statement constrains the statement. A write
// inside the condition itself is not guarded by the value it is writing.
const guards = (node: any) => {
  const result: any[] = []
  for (let p = node; p?.parent && p.parent.type !== 'FunctionDefinition'; p = p.parent) {
    const branch = p.parent
    if (branch.type !== 'IfStatement' || branch.test === p) continue
    let yes = p === branch.consequent
    let { test } = branch
    while (test?.operator === '!') {
      yes = !yes
      test = test.argument
    }
    result.push({ branch, body: p, test, yes })
  }
  return result
}

// Recover a single, dominating load of the current frame. Reject rebinds,
// address escapes and pointer chasing through another frame.
const framePath = (field: any) => {
  let root = field
  const path: string[] = []
  while (member(root)) {
    if (/volatile|_Atomic/.test(root._meta?.clang?.type)) return
    path.unshift(member(root))
    if (root._meta?.pointer || /\*\s*$/.test(root.object?._meta?.clang?.type)) break
    root = root.object
  }
  const local = root?.object
  if (!id(local)) return
  return { local, path: path.join('.') }
}

const frame = (field: any, fn: any, key: Key) => {
  const receiver = framePath(field)
  if (!receiver) return
  const { local, path } = receiver
  const { body } = fn.body
  if (!Array.isArray(body)) return
  const before = body.indexOf(child(field, fn.body))
  const load = body
    .slice(0, before)
    .find(
      (s: any) =>
        (s.type === 'VariableDeclaration' && id(s.id) === id(local) && s.init) ||
        (assignment(s.expression) && id(s.expression.left) === id(local))
    )
  const source = load?.init || load?.expression?.right
  if (
    !member(source) ||
    /volatile|_Atomic/.test(source._meta?.clang?.type) ||
    !key(source) ||
    position(fn, source.object) < 0
  )
    return
  const host = id(source.object)
  if (contains(fn.body, jump) || changedArguments(fn.body, new Set([host]))) return
  if (body.some((s: any) => s !== load && changedArguments(s, new Set([id(local)])))) return
  if (
    contains(
      fn.body,
      (n) => member(n) && key(n) === key(source) && (n.parent?.left === n || n.parent?.type === 'ReferenceExpression')
    )
  )
    return
  return { host, local: id(local), slot: key(source)!, path, load }
}

const bit = (guard: any, local: string, key: Key) => {
  const { test } = guard
  if (test.operator !== '&' || !member(test.left) || id(test.left.object) !== local) return
  const mask = foldConstant(test.right)
  const name = key(test.left)
  if (!name || mask === undefined || mask < 1 || mask > 32767) return
  return JSON.stringify([name, mask, guard.yes])
}

const branchValue = (g: any) => (g.test?.operator === '==' && g.yes) || (g.test?.operator === '!=' && !g.yes)

type Frame = NonNullable<ReturnType<typeof frame>>

const checked = (check: any, field: any, ref: Frame, key: Key) => {
  const comparison = ['==', '!='].includes(check.test.operator)
  if (comparison ? branchValue(check) || literal(check.test.right) !== 0 : !check.yes) return false
  const value = comparison ? check.test.left : check.test
  const receiver = framePath(value)
  return key(value) === key(field) && id(receiver?.local) === ref.local && receiver?.path === ref.path
}

// Capture the entry state before its reset. In an inequality branch the
// exact active state still needs a guard in every caller.
const transition = (phase: any, ref: Frame, key: Key) => {
  const state = phase.test.left
  if (!Array.isArray(phase.body?.body) || !member(state) || id(state.object) !== ref.host) return
  if (/volatile|_Atomic/.test(state._meta?.clang?.type) || !['==', '!='].includes(phase.test.operator)) return
  const tested = summaryInteger(phase.test.right)
  const reset = phase.body.body.find((s: any) => assignment(s.expression))?.expression
  if (!reset || !key(state) || key(reset.left) !== key(state) || id(reset.left.object) !== ref.host) return
  const idle = summaryInteger(reset.right)
  if (idle === undefined || tested === undefined || (branchValue(phase) ? tested === idle : tested !== idle)) return
  return { state: key(state)!, reset, idle, active: branchValue(phase) ? tested : undefined }
}

const cleanPrefix = (site: any, blocks: any[], reset: any, load: any) => {
  for (const block of blocks) {
    if (!Array.isArray(block.body)) continue
    const before = block.body.slice(0, block.body.indexOf(child(site, block)))
    if (before.some((s: any) => s !== reset.parent && s !== load && contains(s, effect))) return false
    if (block === reset.parent.parent && !before.includes(reset.parent)) return false
  }
  return !site.arguments.some((n: any) => contains(n, effect))
}

const consumer = (site: any, fn: any, key: Key) => {
  const field = site.callee?.type === 'DereferenceExpression' ? site.callee.argument : site.callee
  if (!member(field) || !sym(fn.id)?.internal || !key(field)) return
  const conditions = guards(site)
  if (conditions.length !== 3 || conditions.some((g) => !g.test)) return
  const [check, kind, phase] = conditions
  const ref = frame(field, fn, key)
  if (!ref || !checked(check, field, ref, key)) return
  const mask = bit(kind, ref.local, key)
  const entry = transition(phase, ref, key)
  if (!mask || !entry || !site.arguments.some((n: any) => id(n) === ref.host)) return
  if (!cleanPrefix(site, [fn.body, phase.body, kind.body, check.body], entry.reset, ref.load)) return
  return { field: key(field)!, ref, mask, ...entry }
}
type Consumer = NonNullable<ReturnType<typeof consumer>>

// A synchronous handoff must be adjacent on *every* incoming edge. Do not
// assume that two unrelated routines execute in their source file order.
const adjacent = (call: any, hostIndex: number, writer: any, receiver: number) => {
  const body = call.parent?.parent?.body
  if (!Array.isArray(body) || call.parent.type !== 'ExpressionStatement') return false
  const obj = id(call.arguments[hostIndex])
  const accepts = (s: any): boolean => {
    if (!s) return false
    if (s.type === 'IfStatement') return !contains(s.test, effect) && accepts(s.consequent) && accepts(s.alternative)
    const invoke = s.expression
    return (
      invoke?.type === 'CallExpression' &&
      sym(invoke.callee)?.key === sym(writer.id).key &&
      !!obj &&
      id(invoke.arguments[receiver]) === obj
    )
  }
  return (
    accepts(body[body.indexOf(call.parent) - 1]) &&
    !call.arguments.some((arg: any) => contains(arg, effect)) &&
    !contains(owner(call)?.body, jump)
  )
}

// For a non-local transfer the protected trampoline must pass the same
// object to the internal consumer. Check both ends of the setjmp boundary.
const onFirstReturn = (invoke: any, save: any) =>
  guards(invoke).some((g) => {
    const first = g.body.body?.[0] || g.body
    return (
      !!save &&
      g.test?.left === save &&
      branchValue(g) &&
      summaryInteger(g.test.right) === 0 &&
      first.expression === invoke
    )
  })

const forwardedArgument = (wrapper: any, arg: any, call: any) => {
  const pos = position(wrapper, arg)
  if (pos < 0 || changedArguments(wrapper.body, new Set([id(arg)]))) return
  return call.arguments[pos]
}

const isSave = (n: any) => /^_*(?:sig)?setjmp$/.test(sym(n.callee)?.displayName || n.callee?.name)

const invocation = (n: any) => {
  const ref = n.parent?.type === 'DereferenceExpression' ? n.parent : n
  const call = ref.parent
  if (call?.type === 'CallExpression' && call.callee === ref) return call
}

const forwardedHost = (wrapper: any, formal: any, call: any, hostIndex: number) => {
  let input: any
  let save: any
  const invalid = contains(wrapper.body, (n) => {
    if (!save && n.type === 'CallExpression') {
      if (!isSave(n)) return true
      save = n
    }
    if (id(n) !== id(formal)) return false
    const invoke = invocation(n)
    if (input || !invoke) return true
    input = forwardedArgument(wrapper, invoke.arguments[hostIndex], call)
    return !id(input) || !onFirstReturn(invoke, save)
  })
  if (!invalid && input) return { host: id(input), call }
}

const forwards = (use: any, hostIndex: number, lookup: Lookup) => {
  const call = use.parent
  if (call?.type !== 'CallExpression' || !sym(call.callee)?.key) return
  const wrapper = lookup(sym(call.callee).key)
  const formal = wrapper?.parameters?.[call.arguments.indexOf(use)]?.id
  if (!id(formal) || !wrapper.body) return
  return forwardedHost(wrapper, formal, call, hostIndex)
}

const validatedEntry = (use: any, hostIndex: number, read: Consumer, active: number, key: Key, lookup: Lookup) => {
  const { state, idle } = read
  const entry = forwards(use, hostIndex, lookup)
  if (!entry) return
  const fn = owner(entry.call)
  const block = fn?.body?.body
  if (!Array.isArray(block) || contains(fn.body, jump)) return
  const same = (n: any, value: number) =>
    member(n?.left) && key(n.left) === state && id(n.left.object) === entry.host && summaryInteger(n.right) === value
  const before = block.slice(0, block.indexOf(child(entry.call, fn.body)))
  const start = before.find((s: any) => s.type === 'IfStatement' && s.test.operator === '==' && same(s.test, idle))
  const gate = start?.alternative
  if (
    !gate ||
    gate.test?.operator !== '!=' ||
    !same(gate.test, active) ||
    gate.consequent?.type !== 'ReturnStatement' ||
    gate.alternative
  )
    return
  // A call in a returning error branch cannot affect the dispatch.
  const touches = (n: any) => {
    if (n.type === 'CallExpression') return n.parent.type !== 'ReturnStatement'
    if (!member(n) || n.parent.left !== n) return false
    return key(n) === state || key(n) === read.ref.slot
  }
  const interval = before.slice(before.indexOf(start) + 1)
  if (contains(interval, touches) || changedArguments(interval, new Set([entry.host]))) return
  return fn
}

// An error state written by the entry routine is not another registration.
// Model result codes as representable in the declared state type. This is
// a protocol assumption for non-local transfers, not a C range proof.
const exceptional = (write: any, active: number) => {
  if (!assignment(write)) return false
  const rhs = write.right.type === 'CastExpression' ? write.right.expression : write.right
  if (!id(rhs)) return false
  return guards(write).some((g) => {
    let { test, yes } = g
    if (test.type === 'CallExpression' && (sym(test.callee)?.displayName || test.callee.name) === '__builtin_expect')
      [test] = test.arguments
    if (test.operator === '!=' && summaryInteger(test.right) === 0) test = test.left
    if (test.operator === '!') {
      test = test.argument
      yes = !yes
    }
    return (
      yes &&
      test.operator === '>' &&
      id(test.left) === id(rhs) &&
      summaryInteger(test.right) === active &&
      g.body.body?.[0] === write.parent
    )
  })
}

const jumpsWithCode = (end: any, out: any, active: number) => {
  const jumpCall = (n: any) =>
    n?.type === 'CallExpression' && /^_*(?:sig)?longjmp$/.test(sym(n.callee)?.displayName || n.callee?.name)
  // Follow a direct jump, optionally protected by a handler check and
  // preceded by a single store of the event code into the jump record.
  const first = end?.body?.body?.[0]
  if (!first) return false
  if (jumpCall(first.expression || first)) return true
  const arm = first.consequent?.body
  if (first.type !== 'IfStatement' || !Array.isArray(arm) || contains(first.test, effect)) return false
  const store = arm[0]?.expression
  if (!assignment(store) || !member(store.left) || !member(store.left.object)) return false
  const param = position(end, store.right)
  return param >= 0 && summaryInteger(out.arguments[param]) === active && jumpCall(arm[1]?.expression || arm[1])
}

const nonlocalExit = (g: any, host: string, active: number, lookup: Lookup) => {
  const { body } = g.body
  if (!Array.isArray(body)) return false
  const out = body[body.length - 1]?.expression
  if (
    out?.type !== 'CallExpression' ||
    !out.arguments.some((arg: any) => id(arg) === host) ||
    !out.arguments.some((arg: any) => summaryInteger(arg) === active)
  )
    return false
  const end = lookup(sym(out.callee)?.key)
  return jumpsWithCode(end, out, active)
}

// Bind the callback formal at every registration. Zero is a known absence,
// while an unknown argument, escaped writer or missing definition aborts.
const bindings = (index: TaggedDispatch, write: any, lookup: Lookup) => {
  const def = owner(write)
  if (!def || lookup(sym(def.id)?.key) !== def || !assignment(write)) return
  const pos = position(def, write.right)
  if (pos < 0 || changedArguments(def.body, new Set([id(write.right)]))) return
  const calls = index.callers(sym(def.id).key)
  if (!calls?.length) return
  const values = new Set<string>()
  for (const call of calls) {
    const arg = call.arguments[pos]
    if (literal(arg) === 0) continue
    const address = arg?.type === 'ReferenceExpression' ? arg.argument : arg
    const func = sym(address)
    if (func?.kind !== 'function' || !func.internal || !lookup(func.key)) return
    values.add(func.key)
  }
  return { def, pos, values }
}

// Model a write in the first statement or in its controlling comparison.
// A second guard could allow the old callback to survive publication.
const writesFirst = (body: any, write: any) => {
  const first = body.body?.[0] || body
  return (
    write.parent === first ||
    (first.type === 'IfStatement' &&
      first.test?.left === write &&
      first.test.operator === '!=' &&
      literal(first.test.right) === 0)
  )
}

// Calls between a frame load and the state change invalidate the snapshot.
// A guarded error path is exempt only if every exit transfers control away.
// Bound the search to short tail-call chains, rejecting early returns.
const terminates = (stmt: any, lookup: Lookup, depth = 0): boolean => {
  if (!stmt || depth > 12) return false
  const next = (s: any) => terminates(s, lookup, depth + 1)
  if (stmt.type === 'ScopedStatement') return next(stmt.body[stmt.body.length - 1])
  if (stmt.type === 'IfStatement') return next(stmt.consequent) && next(stmt.alternative)
  const call = stmt.expression || stmt
  if (call.type !== 'CallExpression') return false
  const target = sym(call.callee)
  const name = target?.displayName || call.callee?.name
  if (/^(?:abort|_*(?:sig)?longjmp)$/.test(name)) return !target?.internal
  const fn = target?.key && lookup(target.key)
  if (!fn?.body || contains(fn.body, (n) => jump(n) || n.type === 'ReturnStatement')) return false
  // Direct tail recursion has no normal exit through this edge.
  return fn === owner(call) || next(fn.body)
}

const invalidatesLoad = (stmt: any, lookup: Lookup) => {
  if (stmt.type !== 'IfStatement' || stmt.alternative || !terminates(stmt.consequent, lookup))
    return contains(stmt, effect)
  const { test } = stmt
  const builtin =
    test.type === 'CallExpression' && (sym(test.callee)?.displayName || test.callee?.name) === '__builtin_expect'
  return contains(builtin ? test.arguments : test, effect)
}

const validPublication = (writer: any, event: any, dest: Frame, g: any, key: Key, lookup: Lookup) => {
  const statements = writer.body.body
  const load = statements.indexOf(dest.load)
  const start = statements.indexOf(event.parent.parent)
  const end = statements.indexOf(g.branch)
  if (load < 0 || start <= load || start >= end) return false
  const last = g.body.body?.[g.body.body.length - 1]?.expression
  const other = g.body === g.branch.consequent ? g.branch.alternative : g.branch.consequent
  // Both arms matter. An opposite arm that changes the bit can make a
  // stale callback eligible without executing the guarded store.
  if (contains(other, effect) || contains(statements.slice(end + 1), effect)) return false
  if (contains(statements.slice(0, end), (n) => n.type === 'ReturnStatement')) return false
  if (statements.slice(load + 1, start).some((s: any) => invalidatesLoad(s, lookup))) return false
  const interferes = (n: any) => {
    if (n.type === 'CallExpression') return n !== last
    return member(n) && key(n) === key(g.test.left) && n.parent.left === n
  }
  return !contains(statements.slice(start + 1, end), interferes) && !contains(g.body, interferes)
}

const publication = (event: any, read: Consumer, fields: any[], key: Key, lookup: Lookup) => {
  const writer = owner(event)
  if (!writer || event.parent.parent?.parent !== writer.body) return
  const publish = fields.filter((n) => owner(n) === writer)
  if (publish.length !== 1) return
  const [store] = publish
  const dest = frame(store, writer, key)
  if (!dest || dest.host !== id(event.object) || dest.slot !== read.ref.slot || dest.path !== read.ref.path) return
  const [g, extra] = guards(store)
  if (!g || extra || bit(g, dest.local, key) !== read.mask) return
  if (!writesFirst(g.body, store.parent) || !validPublication(writer, event, dest, g, key, lookup)) return
  const last = g.body.body?.[g.body.body.length - 1]?.expression
  return { writer, store, event, g, host: dest.host, transfer: last?.type === 'CallExpression' }
}
type Publication = NonNullable<ReturnType<typeof publication>>

const noFollowingEffects = (call: any) => {
  const fn = owner(call)
  const stmt = child(call, fn?.body)
  const body = fn?.body?.body
  return stmt && Array.isArray(body) && !contains(body.slice(body.indexOf(stmt) + 1), effect)
}

const directUse = (call: any, hostIndex: number, pub: Publication, read: Consumer) =>
  !pub.transfer &&
  read.active !== undefined &&
  adjacent(call, hostIndex, pub.writer, position(pub.writer, pub.event.object))

const validUses = (
  site: any,
  fn: any,
  read: Consumer,
  pub: Publication,
  active: number,
  index: TaggedDispatch,
  key: Key,
  lookup: Lookup
) => {
  const hostIndex = fn.parameters.findIndex((p: any) => id(p.id) === read.ref.host)
  const uses = index.references.get(sym(fn.id).key)
  if (!uses?.length) return
  const entries = new Set<any>()
  for (const use of uses) {
    if (use.parent?.callee === use) {
      if (!directUse(use.parent, hostIndex, pub, read)) return
      continue
    }
    if (
      !site.arguments.some((arg: any) => summaryInteger(arg) === active) ||
      !nonlocalExit(pub.g, pub.host, active, lookup)
    )
      return
    const entry = validatedEntry(use, hostIndex, read, active, key, lookup)
    if (!entry) return
    entries.add(entry)
  }
  if (entries.size && !index.callers(sym(pub.writer.id).key)?.every(noFollowingEffects)) return
  return entries
}

// Reject unaccounted address uses, including aggregate initialization
// outside the set of known registration functions.
const accounted = (uses: any[] | undefined, callbacks: Map<string, number>) =>
  uses?.every((use: any) => {
    if (use.parent?.callee === use) return true
    const arg = use.parent?.type === 'ReferenceExpression' ? use.parent : use
    const call = arg.parent
    return call?.type === 'CallExpression' && callbacks.get(sym(call.callee)?.key) === call.arguments.indexOf(arg)
  })

const select = (fields: any[], store: any, candidates: Set<string>, index: TaggedDispatch, lookup: Lookup) => {
  const callbacks = new Map<string, number>()
  const seen = new Set<string>()
  let selected: Set<string> | undefined
  for (const n of fields) {
    if (n !== store && literal(n.parent.right) === 0) continue
    const origin = bindings(index, n.parent, lookup)
    if (!origin) return
    const name = sym(origin.def.id).key
    if (callbacks.has(name)) return
    callbacks.set(name, origin.pos)
    origin.values.forEach((value) => seen.add(value))
    if (n === store) selected = origin.values
  }
  if (!selected || selected.size >= candidates.size || seen.size !== candidates.size) return
  if (
    [...candidates].every((candidate) => seen.has(candidate) && accounted(index.references.get(candidate), callbacks))
  )
    return selected
}

const writers = (read: Consumer, index: TaggedDispatch, key: Key) => {
  const same = (n: any, name: string) => member(n) === name.slice(name.lastIndexOf('.') + 1) && key(n) === name
  const states = index.mutations.filter((n) => same(n, read.state))
  const fields = index.mutations.filter((n) => same(n, read.field))
  if (states.some((n) => !assignment(n.parent)) || fields.some((n) => !assignment(n.parent))) return
  if (index.mutations.some((n) => same(n, read.ref.slot) && n.parent.type === 'ReferenceExpression')) return
  const events = states.filter((n) => {
    const value = summaryInteger(n.parent.right)
    return value !== undefined && value !== read.idle
  })
  if (events.length !== 1) return
  const [event] = events
  const active = summaryInteger(event.parent.right)!
  if (active < 1 || active > 127 || (read.active !== undefined && read.active !== active)) return
  return { event, active, states, fields }
}

/**
 * Refine a callback on the current frame of a state machine. Never change
 * the underlying field relation or reads through older frames. In addition
 * to the local branch checks, require a paired handoff and complete address
 * provenance for the candidates being removed.
 * @param index Linked calls and mutation sites.
 * @param fieldKey Named record identity.
 * @param lookup Unique definition lookup.
 * @returns {Function} A per-call refinement, or undefined when information is incomplete.
 */
export default function handoffDispatch(index: TaggedDispatch, fieldKey: Key, lookup: Lookup) {
  const key = (n: any) => (member(n) ? fieldKey(n) || summaryFieldIdentity(n) : undefined)
  return (site: any, fn: any, candidates: Set<string>): Set<string> | undefined => {
    if (!site || !fn?.body || !candidates.size) return
    const read = consumer(site, fn, key)
    if (!read || index.bitfields.has(read.state)) return
    const writes = writers(read, index, key)
    if (!writes) return
    const { event, active, states, fields } = writes
    const pub = publication(event, read, fields, key, lookup)
    if (!pub || pub.writer === fn) return
    const entries = validUses(site, fn, read, pub, active, index, key, lookup)
    if (!entries) return
    for (const n of states) {
      if (n === event || summaryInteger(n.parent.right) === read.idle) continue
      if (!entries.has(owner(n)) || !exceptional(n.parent, active)) return
    }
    return select(fields, pub.store, candidates, index, lookup)
  }
}
