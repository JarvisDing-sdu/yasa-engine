import { foldConstant } from './c-const-eval'

/** Only use integer literals for which no target-specific cast or
 * overflow rule can change the selected case.
 * @param node Candidate C integer literal.
 * @returns {number | undefined} A representable signed int, if known.
 */
export function summaryInteger(node: any): number | undefined {
  const unary = node?.type === 'UnaryExpression' && (node.operator === '-' || node.operator === '+')
  const literal = unary ? node.argument : node
  if (
    literal?.type !== 'Literal' ||
    !Number.isInteger(literal.value) ||
    literal.value < -2147483648 ||
    literal.value > 2147483647
  )
    return
  if (unary && node.operator === '-') {
    if (node._meta?.clang?.type !== 'int' || literal.value === -2147483648) return
    return -literal.value
  }
  return literal.value
}

const simpleOperations = new Set(['+', '-', '*', '&', '|', '^', '<', '>', '<=', '>=', '==', '!='])

/** Evaluate a side-effect-free guard containing known local ints. Stay in
 * the common nonnegative signed/unsigned range even for intermediate results.
 * @param node Guard from the local CFG.
 * @param lookup Unescaped int read, if known on every incoming edge.
 * @returns {number | undefined} The value, or undefined to visit both arms.
 */
export function summaryCondition(node: any, lookup: (id: any) => number | undefined): number | undefined {
  if (!node) return
  let value: number | undefined
  if (node.type === 'Identifier') value = lookup(node)
  else if (node.type === 'Literal') value = summaryInteger(node)
  else if (node.type === 'BinaryExpression' && simpleOperations.has(node.operator)) {
    const left = summaryCondition(node.left, lookup)
    if (left === undefined) return
    const right = summaryCondition(node.right, lookup)
    if (right === undefined) return
    value = foldConstant({
      type: 'BinaryExpression',
      operator: node.operator,
      left: { type: 'Literal', value: left },
      right: { type: 'Literal', value: right },
    })
  }
  return value !== undefined && value >= 0 && value <= 32767 ? value : undefined
}

/** Basic blocks for one bound C function. Expressions, including short circuit
 * and conditional expressions, are lowered by the summary visitor. */
export interface SummaryBlock {
  statements: any[]
  successors: SummaryBlock[]
  test?: any
  cases?: Map<number, SummaryBlock>
  fallback?: SummaryBlock
  pending: number
  loopEntry?: boolean
}

const block = (): SummaryBlock => ({ statements: [], successors: [], pending: 0 })

/** Build a local CFG. The only edges that can close a cycle lead to a
 * loop entry, a named label, or the shared computed-goto dispatch.
 * @param body UAST function body.
 * @returns {SummaryBlock} Entry block with reachable predecessor counts.
 */
export function summaryFlow(body: any): SummaryBlock {
  const entry = block()
  const labels = new Map<string, SummaryBlock>()
  const destinations: SummaryBlock[] = []
  let indirect: SummaryBlock | undefined
  let current = entry
  const label = (name: string): SummaryBlock => {
    let target = labels.get(name)
    if (!target) labels.set(name, (target = block()))
    return target
  }
  const start = (target: SummaryBlock): void => {
    current = target
  }
  const edge = (target: SummaryBlock): void => {
    current.successors.push(target)
  }
  const branch = (test: any, yes: SummaryBlock, no: SummaryBlock): void => {
    const truth = test ? foldConstant(test) : 1
    if (test) current.statements.push(test)
    if (truth === undefined) {
      current.test = test
      edge(yes)
      edge(no)
    } else {
      edge(truth ? yes : no)
    }
  }
  type Emit = (node: any, stop?: SummaryBlock, step?: SummaryBlock) => void
  let emit: Emit
  const emitIf: Emit = (node, stop, step) => {
    const yes = block()
    const end = block()
    const no = node.alternative ? block() : end
    branch(node.test, yes, no)
    start(yes)
    emit(node.consequent, stop, step)
    edge(end)
    if (node.alternative) {
      start(no)
      emit(node.alternative, stop, step)
      edge(end)
    }
    start(end)
  }
  const emitSwitch = (node: any, step?: SummaryBlock): void => {
    const end = block()
    const dispatch = current
    dispatch.test = node.discriminant
    dispatch.statements.push(node.discriminant)
    const targets = new Map<number, SummaryBlock>()
    let precise = true
    const arms: [any, SummaryBlock][] = []
    for (const clause of node.cases) {
      // A nested case is a jump into another arm's body, not an
      // additional statement in the lexical fallthrough sequence.
      const nested = clause._meta?.cCaseOwner !== undefined
      const target = nested ? label(clause.body._meta.goto) : block()
      if (!nested) arms.push([clause.body, target])
      if (clause._meta?.clangSwitchPrefix) continue
      edge(target)
      if (!clause.test) {
        dispatch.fallback = target
      } else {
        const value = summaryInteger(clause.test)
        if (value === undefined || clause._meta?.clangCaseRange?.expanded === false) precise = false
        else targets.set(value, target)
      }
    }
    if (!dispatch.fallback) {
      dispatch.fallback = end
      edge(end)
    }
    if (precise) dispatch.cases = targets
    for (let i = 0; i < arms.length; i++) {
      const [arm, target] = arms[i]
      start(target)
      emit(arm, end, step)
      edge(arms[i + 1]?.[1] ?? end)
    }
    start(end)
  }
  const emitLoop = (node: any): void => {
    const post = node.isPostTest || node.type === 'DoWhileStatement'
    const head = block()
    const loop = block()
    const end = block()
    const update = node.update ? block() : head
    if (node.init) current.statements.push(node.init)
    const first = post ? loop : head
    first.loopEntry = true
    edge(first)
    if (!post) {
      start(head)
      branch(node.test, loop, end)
    }
    start(loop)
    emit(node.body, end, update)
    edge(update)
    if (node.update) {
      start(update)
      current.statements.push(node.update)
      edge(head)
    }
    if (post) {
      start(head)
      branch(node.test, loop, end)
    }
    start(end)
  }
  const emitStatement: Emit = (node, stop, step) => {
    switch (node.type) {
      case 'Noop':
        if (node._meta?.goto) edge(label(node._meta.goto))
        else if (
          node._meta?.unhandled?.kind === 'Clang.IndirectGotoStmt' ||
          node._meta?.clang?.kind === 'IndirectGotoStmt'
        ) {
          // Clang has not supplied a target. Share a dispatch block so that
          // jump tables cost O(jumps + labels), and keep every ordinary label.
          indirect ??= block()
          indirect.loopEntry = true
          edge(indirect)
        } else return
        break
      case 'BreakStatement':
        if (stop) edge(stop)
        break
      case 'ContinueStatement':
        if (step) edge(step)
        break
      case 'ReturnStatement':
        current.statements.push(node)
        break
      default:
        current.statements.push(node)
        return
    }
    // Statements after a jump are unreachable unless another label leads in.
    start(block())
  }

  emit = (node, stop, step) => {
    if (!node) return
    switch (node.type) {
      case 'ScopedStatement':
      case 'Sequence':
        for (const item of node.body || node.expressions || []) emit(item, stop, step)
        return
      case 'IfStatement':
        emitIf(node, stop, step)
        return
      case 'SwitchStatement':
        emitSwitch(node, step)
        return
      case 'ForStatement':
      case 'WhileStatement':
      case 'DoWhileStatement':
        emitLoop(node)
        return
      case 'LabeledStatement': {
        const target = label(node.label.name)
        target.loopEntry = true
        if (!node._meta?.clangSwitchEntryLabel) destinations.push(target)
        edge(target)
        start(target)
        emit(node.body, stop, step)
        return
      }
      default:
        emitStatement(node, stop, step)
    }
  }
  emit(body)
  if (indirect) indirect.successors = destinations
  // Count only structurally reachable predecessors. Dead tails after a
  // return or break must not prevent a later join from becoming ready.
  if (entry.successors.length) {
    const reachable = new Set([entry])
    for (const source of reachable) {
      for (const target of source.successors) {
        target.pending++
        reachable.add(target)
      }
    }
  }
  return entry
}
