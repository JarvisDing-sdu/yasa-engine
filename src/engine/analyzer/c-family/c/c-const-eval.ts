/* eslint-disable no-bitwise -- C 整数常量表达式的位运算 */
/**
 * C 整数常量表达式求值（C11 6.6）：只看语法，不读变量。
 * 用于折叠 `if (1 - 1)`、`0 && x`、`while (0)` 这类编译期可确定的条件。
 */

/** Apply the target width supplied by Clang. Constant folding and normal
 * evaluation must agree before a condition can skip an operand. */
export function convertInteger(n: number | undefined, layout?: { bits: number; unsigned: boolean }): number | undefined {
  if (n === undefined || !Number.isSafeInteger(n) || typeof layout?.unsigned !== 'boolean') return
  const { bits, unsigned } = layout
  if (bits !== 8 && bits !== 16 && bits !== 32) return
  return Number(unsigned ? BigInt.asUintN(bits, BigInt(n)) : BigInt.asIntN(bits, BigInt(n)))
}

/**
 * @param node - 表达式 AST
 * @returns 常量值；无法在编译期确定时返回 undefined
 */
export function foldConstant(node: any): number | undefined {
  if (!node) return undefined
  switch (node.type) {
    case 'Literal': {
      const { value } = node
      if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
      if (typeof value === 'boolean') return value ? 1 : 0
      // 字符串字面量是非空指针
      if (typeof value === 'string' && node.literalType === 'string') return 1
      return undefined
    }
    case 'CastExpression': {
      const value = foldConstant(node.expression)
      if (node._meta?.clangIntegerCast) return convertInteger(value, node._meta.clangIntegerCast)
      return node._meta?.clangIntegralToBoolean && value !== undefined ? Number(value !== 0) : value
    }
    case 'Sequence': {
      const exprs = node.expressions || []
      // Callers may skip evaluation altogether for a folded expression.
      // Do not lose the side effects of a preceding call or declaration.
      if (exprs.length !== 1) return undefined
      return foldConstant(exprs[0])
    }
    case 'UnaryExpression': {
      const v = foldConstant(node.argument)
      if (v === undefined) return undefined
      switch (node.operator) {
        case '!':
          return v ? 0 : 1
        case '-':
          return -v
        case '+':
          return v
        case '~':
          return ~v
        default:
          return undefined
      }
    }
    case 'ConditionalExpression': {
      const t = foldConstant(node.test)
      if (t === undefined) return undefined
      return foldConstant(t ? node.consequent : node.alternative)
    }
    case 'BinaryExpression':
      // eslint-disable-next-line @typescript-eslint/no-use-before-define -- 与 foldBinary 互相递归
      return foldBinary(node)
    default:
      return undefined
  }
}

/**
 * @param node - BinaryExpression
 * @returns 常量值或 undefined
 */
function foldBinary(node: any): number | undefined {
  const l = foldConstant(node.left)
  // 短路：右侧不求值，未知也不影响结果
  if (node.operator === '&&' && l === 0) return 0
  if (node.operator === '||' && l !== undefined && l !== 0) return 1
  const r = foldConstant(node.right)
  // A plain scalar read has no observable effect. In contrast, reducing
  // f() && 0 here would discard the call when a branch is folded.
  if (l === undefined && node.left?.type === 'Identifier' && node.left._meta?.clang?.type === 'int' && intLiteral(node.right)) {
    if (node.operator === '&&' && r === 0) return 0
    if (node.operator === '||' && r !== undefined && r !== 0) return 1
  }
  if (l === undefined || r === undefined) return undefined
  switch (node.operator) {
    case '&&':
      return r ? 1 : 0
    case '||':
      return r ? 1 : 0
    case '+':
      return l + r
    case '-':
      return l - r
    case '*':
      return l * r
    case '/':
      return r === 0 ? undefined : Math.trunc(l / r)
    case '%':
      return r === 0 ? undefined : l % r
    case '<<':
      return l << r
    case '>>':
      return l >> r
    case '&':
      return l & r
    case '|':
      return l | r
    case '^':
      return l ^ r
    case '==':
      return Number(l === r)
    case '!=':
      return Number(l !== r)
    case '<':
      return Number(l < r)
    case '>':
      return Number(l > r)
    case '<=':
      return Number(l <= r)
    case '>=':
      return Number(l >= r)
    default:
      return undefined
  }
}

// Clang has checked declaration identity, the initial value, and whether
// the index can escape. Never walk runtime annotations to infer a loop bound.
export function countedLoopTest(loop: any, round: number): number | undefined {
  const counter = loop?._meta?.clangIntCounter
  if (!counter || loop.test?.left?._meta?.clangDeclarationId !== counter.id ||
      (round !== 0 && counter.step === undefined)) return
  const value = counter.initial + round * (counter.step ?? 0)
  if (value < -32767 || value > 32767) return
  return foldConstant({
    type: 'BinaryExpression', operator: loop.test.operator,
    left: { type: 'Literal', value }, right: { type: 'Literal', value: counter.bound },
  })
}

// A general loop is sampled twice. The value pass can exhaust a small,
// single-level loop when the Clang counter proves its exact trip count.
export function fitsLoopBudget(loop: any): boolean {
  return !!loop?._meta?.clangIntCounter?.step &&
    (countedLoopTest(loop, 0) === 0 || countedLoopTest(loop, 1) === 0 || countedLoopTest(loop, 2) === 0)
}

export const maxExactIterations = 8

export function exactIterations(loop: any): number | undefined {
  const counter = loop?._meta?.clangIntCounter
  if (loop?.type !== 'ForStatement' || !counter?.id ||
      !Number.isInteger(counter.initial) || !Number.isInteger(counter.bound) ||
      Math.abs(counter.bound) > 32767 || ![1, -1].includes(counter.step) ||
      loop.update?.type !== 'UnaryExpression' ||
      loop.update.argument?._meta?.clangDeclarationId !== counter.id ||
      loop.update.operator !== (counter.step === 1 ? '++' : '--') ||
      !['<', '<=', '>', '>=', '==', '!='].includes(loop.test?.operator)) return
  for (let i = 0; i <= maxExactIterations; i++) {
    const test = countedLoopTest(loop, i)
    if (test === 0) return i
    if (test !== 1) return
  }
}

export const maxTailSteps = 8
export type TailSteps = { definition: any; guard: any; call: any; remaining: number }

/** A direct tail call with a signed int counter and a terminating guard.
 * No intervening statements, indirect calls, or argument-side mutations.
 * The bound limits analysis work. Unknown or larger calls stay symbolic. */
export function proveTailSteps(definition: any, guard: any, input: any): TailSteps | undefined {
  const statements = definition?.body?.body
  if (statements?.length !== 2 || statements[0] !== guard || guard.alternative ||
      input?.vtype !== 'primitive' || input.type !== 'Literal' || !Number.isSafeInteger(input.value) ||
      input.taint?.isTaintedRec) return
  const exit = guard.consequent
  if ((exit.type === 'ScopedStatement' ? exit.body.at(-1) : exit)?.type !== 'ReturnStatement') return
  const test = guard.test
  const id = test?.left?._meta?.clangDeclarationId
  if (!id || test.type !== 'BinaryExpression' || test.left.type !== 'Identifier' ||
      !['<=', '<', '>=', '>'].includes(test.operator) || !intLiteral(test.right)) return
  const index = definition.parameters.findIndex((p: any) => p.id?._meta?.clangDeclarationId === id &&
    p._meta?.clang?.type === 'int')
  const tail = statements[1]
  const call = tail.type === 'ReturnStatement' ? tail.argument : tail.expression
  const self = definition.id?._meta?.clangDeclarationId
  if (index < 0 || !self || call?.type !== 'CallExpression' || call.callee?.type !== 'Identifier' ||
      call.callee._meta?.clangDeclarationId !== self || call.arguments.length !== definition.parameters.length ||
      call.arguments.some((a: any, i: number) => i !== index && !['Identifier','Literal'].includes(a.type))) return
  const step = call.arguments[index]
  const down = test.operator.startsWith('<')
  if (step.type !== 'BinaryExpression' || step.operator !== (down ? '-' : '+') ||
      step.left?.type !== 'Identifier' || step.left._meta?.clangDeclarationId !== id ||
      !intLiteral(step.right) || step.right.value <= 0) return
  const distance = (down ? input.value - test.right.value : test.right.value - input.value) +
    (test.operator.length === 1 ? 1 : 0)
  const remaining = Math.max(0, Math.ceil(distance / step.right.value))
  const terminal = input.value + remaining * (down ? -step.right.value : step.right.value)
  if (remaining > maxTailSteps || Math.max(Math.abs(input.value), Math.abs(terminal)) > 32767) return
  return { definition, guard, call, remaining }
}

function intLiteral(node: any): boolean {
  return node?.type === 'Literal' && node._meta?.clang?.type === 'int' && Number.isSafeInteger(node.value)
}
