import { performance } from 'node:perf_hooks'
import handoffDispatch from './c-summary-handoff'
import orderedDispatch from './c-summary-order'
import type TaggedDispatch from './c-summary-dispatch'
import type { FunctionSummary, SummaryCall } from './c-function-summary'
import { summaryFlow, summaryInteger, type SummaryBlock } from './c-summary-flow'

// Each query owns its stack and memory. Symbolic inputs are immutable tokens,
// so a later assignment to the same local cannot change an earlier predicate.
type Value = string | number | undefined
interface State {
  memory: Map<string, Value>
  facts: Map<string, boolean>
}
interface Frame {
  id: number
  body: any
  parent?: Frame
  goal?: any
}
interface Predicate {
  key: string
  positive: boolean
}
type Condition = boolean | Predicate | undefined
type Lookup = (key: string) => any

const maxCallers = 8
const maxSteps = 512
const maxDepth = 3
const unsupported = new Error('Incomplete symbolic state')
const exhausted = new Error('Symbolic replay budget exhausted')
const localId = (node: any): string | undefined => node?._meta?.clangDeclarationId
const symbol = (node: any) => node?._meta?.cFamilySymbol
const isFunction = (value: Value): value is string => typeof value === 'string' && value.startsWith('@')
const fork = (s: State): State => ({ memory: new Map(s.memory), facts: new Map(s.facts) })

// Restrict the CFG to predecessors of the requested statement. In particular,
// a call in the opposite arm cannot mutate the queried path. A repeated visit
// to the call itself would need a loop invariant, so reject cyclic prefixes.
const prefix = (entry: SummaryBlock, site: any) => {
  const ancestors = new Set<any>()
  for (let n = site; n && n.type !== 'FunctionDefinition'; n = n.parent) ancestors.add(n)
  const predecessors = new Map<SummaryBlock, SummaryBlock[]>([[entry, []]])
  const live = new Set<SummaryBlock>()
  for (const block of predecessors.keys()) {
    if (block.statements.some((s) => ancestors.has(s))) live.add(block)
    for (const child of block.successors) {
      const before = predecessors.get(child)
      if (before) before.push(block)
      else predecessors.set(child, [block])
    }
  }
  if (live.size !== 1) throw unsupported
  const [goal] = live
  for (const block of live) {
    if (block.loopEntry) throw unsupported
    for (const parent of predecessors.get(block)!) live.add(parent)
  }
  if (goal.successors.some((child) => live.has(child))) throw unsupported
  return live
}

const compare = (a: Value, b: Value): Condition => {
  if (a === undefined || b === undefined) return
  if (typeof a === 'number' && typeof b === 'number') return a === b
  if (isFunction(a) && isFunction(b)) return a === b
  if (isFunction(a) && b === 0) return false
  if (typeof a === 'string' && a.startsWith('int:') && typeof b === 'number')
    return { key: `${a}=${b}`, positive: true }
}
const invert = (value: Condition): Condition => {
  if (typeof value === 'boolean') return !value
  if (value) return { key: value.key, positive: !value.positive }
}

/** Bounded symbolic execution up to one ambiguous call in a bound C UAST.
 * Unsupported effects invalidate the whole proof, including completed paths. */
class Replay {
  private steps = 0

  private frames = 0

  private readonly targets = new Set<string>()

  /** Start a private symbolic query.
   * @param site The candidate call expression.
   * @param lookup Unique definitions in the current link domain.
   */
  constructor(
    private readonly site: any,
    private readonly lookup: Lookup
  ) {}

  /** Evaluate the prefix on every feasible incoming path.
   * @param def Function containing the indirect call.
   * @param flow Local CFG of that function.
   * @param goal Optional direct caller at which to enter the queried function.
   * @returns {Set<string>} Concrete function addresses at the requested call.
   */
  run(def: any, flow: SummaryBlock, goal = this.site): Set<string> {
    const state: State = { memory: new Map(), facts: new Map() }
    const frame: Frame = { id: 0, body: def, goal }
    for (const p of def.parameters || []) {
      if (p._meta?.clang?.type !== 'int' || !localId(p.id)) continue
      const slot = this.slot(p.id, frame)
      state.memory.set(slot, `int:${slot}`)
    }
    if (this.walk(flow, state, frame, prefix(flow, goal)).length) throw unsupported
    return this.targets
  }

  /** Bound state splitting and expression evaluation together. */
  private tick(): void {
    if (++this.steps > maxSteps) throw exhausted
  }

  /** Give a lexical declaration a distinct location in this activation.
   * @param node Bound expression.
   * @param frame Active call frame.
   * @returns {string} Frame-relative storage key.
   */
  private slot(node: any, frame: Frame): string {
    const id = localId(node)
    if (!id || symbol(node)) throw unsupported
    return `${frame.id}:${id}`
  }

  /** Resolve an lvalue only through known object addresses.
   * @param node Bound expression.
   * @param s Current symbolic state.
   * @param frame Active call frame.
   * @returns {string} Unique location.
   */
  private location(node: any, s: State, frame: Frame): string {
    this.tick()
    if (node.type === 'Identifier') return this.slot(node, frame)
    const member = node.type === 'MemberAccess' && !node.computed && node.property?.name
    if (!member && node.type !== 'DereferenceExpression') throw unsupported
    if (member && !node._meta?.pointer) return `${this.location(node.object, s, frame)}.${member}`
    const pointer = this.value(member ? node.object : node.argument, s, frame)
    if (typeof pointer !== 'string' || !pointer.startsWith('&')) throw unsupported
    return pointer.slice(1) + (member ? `.${member}` : '')
  }

  /** Read a side-effect-free expression. Unsupported effects abandon the proof.
   * @param node Bound expression.
   * @param s Current symbolic state.
   * @param frame Active call frame.
   * @returns {Value} A function, pointer, scalar or unknown.
   */
  private value(node: any, s: State, frame: Frame): Value {
    if (!node) return
    this.tick()
    switch (node.type) {
      case 'Literal': {
        const n = summaryInteger(node)
        return n !== undefined && n >= 0 && n <= 32767 ? n : undefined
      }
      case 'Identifier': {
        const fn = symbol(node)
        if (fn?.kind === 'function') return `@${fn.key}`
        return s.memory.get(this.slot(node, frame))
      }
      case 'MemberAccess':
        return s.memory.get(this.location(node, s, frame))
      case 'ReferenceExpression':
        if (symbol(node.argument)?.kind === 'function') return this.value(node.argument, s, frame)
        return `&${this.location(node.argument, s, frame)}`
      case 'DereferenceExpression': {
        const address = this.value(node.argument, s, frame)
        if (isFunction(address)) return address
        return s.memory.get(this.location(node, s, frame))
      }
      case 'CastExpression':
        if (summaryInteger(node.expression) === 0) return 0
        throw unsupported
      default:
        throw unsupported
    }
  }

  /** Build an equality predicate or evaluate a concrete guard.
   * @param node Bound expression.
   * @param s Current symbolic state.
   * @param frame Active call frame.
   * @returns {Condition} Guard or unknown.
   */
  private condition(node: any, s: State, frame: Frame): Condition {
    if (node.type === 'UnaryExpression' && node.operator === '!') return invert(this.condition(node.argument, s, frame))
    if (node.type === 'BinaryExpression' && ['==', '!='].includes(node.operator)) {
      const a = this.value(node.left, s, frame)
      const b = this.value(node.right, s, frame)
      const equal = compare(a, b) ?? compare(b, a)
      return node.operator === '==' ? equal : invert(equal)
    }
    return invert(compare(this.value(node, s, frame), 0))
  }

  /** Split paths without forgetting equality information at joins.
   * @param s Current symbolic state.
   * @param test Branch condition.
   * @param frame Active call frame.
   * @param visit Continuation for each alternative.
   */
  private branch(s: State, test: any, frame: Frame, visit: (truth: boolean, state: State) => void): void {
    const cond = this.condition(test, s, frame)
    if (typeof cond === 'boolean') {
      visit(cond, s)
      return
    }
    const known = cond && s.facts.get(cond.key)
    if (cond && known !== undefined) {
      visit(known === cond.positive, s)
      return
    }
    const left = fork(s)
    if (cond) {
      left.facts.set(cond.key, cond.positive)
      s.facts.set(cond.key, !cond.positive)
    }
    visit(true, left)
    visit(false, s)
  }

  /** Replace a single known binding and invalidate potential overlaps.
   * @param slot Target location.
   * @param value Value to store.
   * @param s Current symbolic state.
   */
  private store(slot: string, value: Value, s: State): void {
    // Drop overlapping or sibling fields before a strong update. Two
    // different spellings may designate members of the same union.
    const root = slot.split('.')[0]
    for (const key of s.memory.keys()) {
      if (key.startsWith(`${root}.`)) s.memory.delete(key)
    }
    s.memory.set(slot, value)
  }

  /** Collect targets at the goal and inline small, known callees on the way.
   * @param node Bound expression.
   * @param state Current symbolic state.
   * @param caller Calling frame.
   * @returns {State[]} Surviving states on normal return.
   */
  private invoke(node: any, state: State, caller: Frame): State[] {
    const callee = this.value(node.callee, state, caller)
    if (!isFunction(callee)) throw unsupported
    const key = callee.slice(1)
    if (node === caller.goal && node === this.site) {
      // Arguments with effects can change the callee before it is read.
      for (const arg of node.arguments || []) this.value(arg, state, caller)
      this.targets.add(key)
      return []
    }
    const def = this.lookup(key)
    if (!def?.body || !Array.isArray(def.parameters) || def.parameters.length !== node.arguments?.length)
      throw unsupported
    const frame = this.enter(node, state, caller, def)
    const flow = summaryFlow(def.body)
    return this.walk(flow, state, frame, frame.goal && prefix(flow, frame.goal))
  }

  /** Enter a direct or locally resolved helper with the current heap.
   * @param node Call expression.
   * @param state Current symbolic state.
   * @param caller Parent activation.
   * @param def Unique function definition.
   * @returns {Frame} Callee activation with bound actuals.
   */
  private enter(node: any, state: State, caller: Frame, def: any): Frame {
    let depth = 0
    for (let f: Frame | undefined = caller; f; f = f.parent) {
      if (f.body === def || ++depth > maxDepth) throw exhausted
    }
    const frame: Frame = { id: ++this.frames, body: def, parent: caller }
    if (node === caller.goal) frame.goal = this.site
    for (const [i, param] of def.parameters.entries()) {
      const actual = this.value(node.arguments[i], state, caller)
      if (param.varType?.type !== 'PointerType' && param._meta?.clang?.type !== 'int') throw unsupported
      state.memory.set(this.slot(param.id, frame), actual)
    }
    return frame
  }

  /** Apply assignments and conditional expressions independently on each path.
   * @param slot Target location.
   * @param rhs Right-hand expression.
   * @param s Current symbolic state.
   * @param frame Active call frame.
   * @param type Destination type.
   * @returns {State[]} Outgoing states.
   */
  private write(slot: string, rhs: any, s: State, frame: Frame, type: string): State[] {
    if (rhs?.type === 'ConditionalExpression') {
      const states: State[] = []
      this.branch(s, rhs.test, frame, (truth, branch) => {
        states.push(...this.write(slot, truth ? rhs.consequent : rhs.alternative, branch, frame, type))
      })
      return states
    }
    if (rhs && rhs === frame.goal) return this.invoke(rhs, s, frame)
    if (rhs?.type === 'ObjectExpression') {
      if (slot.includes('.')) throw unsupported
      this.store(slot, undefined, s)
      for (const prop of rhs.properties) {
        if (!prop.key?.name) throw unsupported
        const item = this.value(prop.value, s, frame)
        if (typeof item === 'string' && !item.startsWith('int:')) s.memory.set(`${slot}.${prop.key.name}`, item)
      }
    } else {
      const value = this.value(rhs, s, frame)
      // A narrowing conversion can break a correlation with the original
      // parameter. Keep integer predicates only for plain int copies.
      const scalar = typeof value === 'number' || value?.startsWith('int:')
      this.store(slot, scalar && type !== 'int' ? undefined : value, s)
    }
    return [s]
  }

  /** Interpret one lowered statement.
   * @param stmt UAST statement.
   * @param s Current symbolic state.
   * @param frame Active call frame.
   * @returns {State[]} Outgoing states.
   */
  private step(stmt: any, s: State, frame: Frame): State[] {
    this.tick()
    const n = stmt.type === 'ExpressionStatement' ? stmt.expression : stmt
    switch (n.type) {
      case 'VariableDeclaration':
        if (n._meta?.storage?.length || /\b(volatile|_Atomic)\b/.test(n._meta?.clang?.type)) throw unsupported
        return this.write(this.slot(n.id, frame), n.init, s, frame, n._meta?.clang?.type)
      case 'AssignmentExpression':
        if (n.operator !== '=' || n.right?.type === 'ObjectExpression') throw unsupported
        return this.write(this.location(n.left, s, frame), n.right, s, frame, n._meta?.clang?.type)
      case 'CallExpression':
        return this.invoke(n, s, frame)
      case 'ReturnStatement':
        if (n.argument?.type === 'CallExpression') return this.invoke(n.argument, s, frame)
        if (n.argument) this.value(n.argument, s, frame)
        return [s]
      default:
        throw unsupported
    }
  }

  /** Traverse only the part of the CFG leading to this query.
   * @param block Current basic block.
   * @param s Current symbolic state.
   * @param frame Active call frame.
   * @param live Blocks that can reach the requested site.
   * @returns {State[]} Normal exits of a helper, excluding paths stopped at the goal.
   */
  private walk(block: SummaryBlock, s: State, frame: Frame, live?: Set<SummaryBlock>): State[] {
    this.tick()
    if (live && !live.has(block)) return []
    if (block.loopEntry || block.fallback) throw unsupported
    let states = [s]
    for (const stmt of block.statements) {
      if (stmt !== block.test) states = states.flatMap((path) => this.step(stmt, path, frame))
    }
    if (!block.successors.length) return states
    if (block.successors.length !== (block.test ? 2 : 1)) throw unsupported
    const exits: State[] = []
    const next = (yes: boolean, path: State) => {
      exits.push(...this.walk(block.successors[yes ? 0 : 1], path, frame, live))
    }
    for (const path of states) {
      if (block.test) this.branch(path, block.test, frame, next)
      else next(true, path)
    }
    return exits
  }
}

// Recover a concrete incoming object or formal by replaying its caller.
// Only internal functions with a complete set of direct callers qualify.
const withCallers = (calls: any[] | undefined, site: any, lookup: Lookup) => {
  if (!calls?.length) throw unsupported
  if (calls.length > maxCallers) throw exhausted
  const replay = new Replay(site, lookup)
  const targets = new Set<string>()
  for (const call of calls) {
    let owner = call.parent
    while (owner && owner.type !== 'FunctionDefinition') owner = owner.parent
    if (!owner?.body) throw unsupported
    for (const key of replay.run(owner, summaryFlow(owner.body), call)) targets.add(key)
  }
  return targets
}

/** Resolve ambiguous sites only when a complete replay proves a strict subset.
 * @param rows Summaries in link order.
 * @param resolved Candidate sets after the ordinary fixed point.
 * @param sites Caller-side bound UAST nodes.
 * @param definition Look up a function by declaration hash.
 * @param dispatch Direct callers, address uses and record writes.
 * @param fieldKey Canonical identity of a record member.
 * @returns {object} Proven restrictions for a second fixed point and diagnostics.
 */
export default function replayAmbiguous(
  rows: FunctionSummary[],
  resolved: Map<SummaryCall, Set<string>>,
  sites: Map<string, any>,
  definition: Lookup,
  dispatch: TaggedDispatch,
  fieldKey: (field: any) => string | undefined
) {
  const start = performance.now()
  const stats = {
    ambiguous: 0,
    refined: 0,
    callerQueries: 0,
    ordered: 0,
    handoffs: 0,
    emptyHandoffs: 0,
    removed: 0,
    unsupported: 0,
    budget: 0,
    unchanged: 0,
    ms: 0,
  }
  const limits = new Map<SummaryCall, Set<string>>()
  const definitions = new Map<string, string>()
  for (const row of rows) definitions.set(row.key, definitions.has(row.key) ? '' : row.hash)
  const lookup = (key: string) => definition(definitions.get(key) || '')
  const ordered = orderedDispatch(dispatch, sites, fieldKey, lookup)
  const handoff = handoffDispatch(dispatch, fieldKey, lookup)
  const solve = (def: any, flow: SummaryBlock, call: SummaryCall) => {
    const site = sites.get(call.site)
    if (!site) throw unsupported
    try {
      return new Replay(site, lookup).run(def, flow)
    } catch (err) {
      if (err !== unsupported || !symbol(def.id)?.internal) throw err
      const incoming = dispatch.callers(symbol(def.id).key)
      if (!incoming?.length) throw unsupported
      stats.callerQueries++
      return withCallers(incoming, site, lookup)
    }
  }
  const record = (original: Set<string>, call: SummaryCall, found: Set<string>, knownEmpty = false) => {
    if ((!found.size && !knownEmpty) || [...found].some((key) => !original.has(key))) throw unsupported
    if (found.size === original.size) stats.unchanged++
    else {
      limits.set(call, found)
      stats.refined++
      stats.removed += original.size - found.size
    }
  }
  const handledBeforeReplay = (def: any, call: SummaryCall, original: Set<string>) => {
    const narrowed = handoff(sites.get(call.site), def, original)
    if (narrowed === undefined) return original.size === 1
    record(original, call, narrowed, true)
    if (original.size > 1) stats.ambiguous++
    stats.handoffs++
    if (!narrowed.size) stats.emptyHandoffs++
    return true
  }
  for (const row of rows) {
    if (row.key.startsWith('global:')) continue
    let flow: SummaryBlock | undefined
    for (const call of row.calls) {
      const original = resolved.get(call)!
      if (!original.size || call.callee.startsWith('@')) continue
      // Unlike ordinary replay, an explicit null registration can remove
      // even the last candidate. A failed query never returns an empty set.
      const def = definition(row.hash)
      if (handledBeforeReplay(def, call, original)) continue
      stats.ambiguous++
      try {
        if (!def?.body) throw unsupported
        const selected = ordered(sites.get(call.site), original)
        if (selected) {
          record(original, call, selected)
          stats.ordered++
          continue
        }
        flow ??= summaryFlow(def.body)
        record(original, call, solve(def, flow, call))
      } catch (err) {
        if (err === exhausted) stats.budget++
        else if (err === unsupported) stats.unsupported++
        else throw err
      }
    }
  }
  stats.ms = Math.round((performance.now() - start) * 100) / 100
  return { limits, stats }
}
