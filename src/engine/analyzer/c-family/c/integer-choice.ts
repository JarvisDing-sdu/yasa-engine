import { integerTypeOf } from './element-offset'

// A union here means alternatives, not a tuple. Never discard an unknown
// alternative, use a symbolic property's key, or take a prefix of a large set.
function unlabelled(v: any): boolean {
  return !!v && !v.cNumericTaint && !v.taint?.isTainted && !v.taint?.isTaintedRec
}

export function integerChoices(value: any): number[] | undefined {
  if (!unlabelled(value)) return
  const values = value.vtype === 'union' && !value.isTuple ? value.value : [value]
  if (!Array.isArray(values) || !values.length || values.length > 16) return
  const result: number[] = []
  for (const part of values) {
    if (part?.vtype !== 'primitive' || part.type !== 'Literal' || !unlabelled(part) ||
        !Number.isSafeInteger(part.value) || Math.abs(part.value) > 32767) return
    if (!result.includes(part.value)) result.push(part.value)
  }
  return result
}

function localInteger(expr: any, uncertain?: Set<string>): boolean {
  const meta = expr?._meta
  return expr?.type === 'Identifier' && meta?.clang?.kind === 'DeclRefExpr' &&
    !!meta.clangDeclarationId && !meta.cFamilySymbol && !uncertain?.has(meta.clangDeclarationId)
}

// The common analyzer already evaluated the selection. Reuse that value
// only for small pure trees with the same signed int type throughout.
// Never execute a condition or either arm again. Bound the walk even for
// macros which repeatedly substitute the expression into several places.
function pureSelection(expr: any, uncertain?: Set<string>): boolean {
  let remaining = 32
  function valid(node: any): boolean {
    const clang = node?._meta?.clang
    if (--remaining < 0 || !/^(?:const )?int$/.test(clang?.type) ||
        !/^(?:const )?int$/.test(integerTypeOf(node))) return false
    if (localInteger(node, uncertain)) return true
    if (node.type === 'Literal') return clang.kind === 'IntegerLiteral' && Number.isSafeInteger(node.value)
    const test = node.test
    return node.type === 'ConditionalExpression' && clang.kind === 'ConditionalOperator' &&
      test?.type === 'BinaryExpression' && test._meta?.clang?.kind === 'BinaryOperator' &&
      ['int', 'bool'].includes(test._meta.clang.type) && relations.has(test.operator) &&
      valid(test.left) && valid(test.right) && valid(node.consequent) && valid(node.alternative)
  }
  return valid(expr)
}

function operand(expr: any, value: any, uncertain?: Set<string>, unsignedInts?: WeakSet<object>): number[] | undefined {
  const type = integerTypeOf(expr)
  if (!/^(?:const )?(?:unsigned )?(?:short|int|long|long long)$/.test(type)) return
  if (expr.type === 'Literal') {
    if (expr._meta?.clang?.kind !== 'IntegerLiteral' || expr.value !== value?.value || value?.vtype !== 'primitive') return
  } else if (expr.type === 'MemberAccess') {
    const owner = expr.object?._meta
    const field = expr.property?._meta?.clangDeclarationId
    if (expr.computed || expr._meta?.clang?.kind !== 'MemberExpr' || expr.object?.type !== 'Identifier' ||
        !field || !owner?.clangDeclarationId || owner.cFamilySymbol || /\bvolatile\b/.test(integerTypeOf(expr.object)) ||
        uncertain?.has(owner.clangDeclarationId) || uncertain?.has(owner.clangDeclarationId + '.' + field) ||
        value?.vtype !== 'primitive') return
  } else if (expr.type === 'CallExpression') {
    // Use the return value from this call only. Never re-execute the callee
    // or specialize a library model, an indirect call or a symbolic result.
    const symbol = expr.callee?._meta?.cFamilySymbol
    if (expr._meta?.clang?.kind !== 'CallExpr' || symbol?.kind !== 'function' || symbol.library ||
        value?.vtype !== 'primitive') return
  } else if (expr.type === 'ConditionalExpression') {
    if (!pureSelection(expr, uncertain)) return
  } else if (expr.type === 'AssignmentExpression') {
    // A compound expression returns the stored value. The caller already
    // performed the write. Do not read or update the destination again.
    if (type !== 'int' || expr._meta?.clang?.kind !== 'CompoundAssignOperator' ||
        !localInteger(expr.left, uncertain) || integerTypeOf(expr.left) !== 'int' ||
        value?.vtype !== 'primitive') return
  } else if (!localInteger(expr, uncertain)) return
  // A result constructed using the actual unsigned-int width is also
  // comparable outside the portable small-integer range. Do not infer
  // this from the magnitude or spelling of an arbitrary abstract value.
  if (unsignedInts?.has(value) && /^(?:const )?unsigned int$/.test(type) && unlabelled(value) &&
      value.type === 'Literal' && value.vtype === 'primitive' && Number.isSafeInteger(value.value) &&
      value.value >= 0) return [value.value]
  const numbers = integerChoices(value)
  if (numbers && (!type.includes('unsigned') || numbers.every(n => n >= 0))) return numbers
}

type Relation = (a: number, b: number) => boolean
const relations: ReadonlyMap<string, Relation> = new Map([
  ['<', (a, b) => a < b], ['<=', (a, b) => a <= b],
  ['>', (a, b) => a > b], ['>=', (a, b) => a >= b],
  ['==', (a, b) => a === b], ['!=', (a, b) => a !== b],
])

/** Restrict a branch only if every possible pair agrees. In the absence
 * of a shared immutable input the full Cartesian product is conservative. */
export function comparisonChoice(expr: any, result: any, uncertain?: Set<string>,
                                 guards?: WeakMap<object, IndexCondition>, unsignedInts?: WeakSet<object>): boolean | undefined {
  if (expr?.type !== 'BinaryExpression' || expr._meta?.clang?.kind !== 'BinaryOperator' ||
      !['int', 'bool'].includes(expr._meta.clang.type) || result?.type !== 'BinaryExpression' ||
      result.operator !== expr.operator || !unlabelled(result)) return
  const compare = relations.get(expr.operator)
  if (!compare) return
  const left = operand(expr.left, result.left, uncertain, unsignedInts)
  const right = operand(expr.right, result.right, uncertain, unsignedInts)
  if (!left || !right) return
  // Conversions between signed and unsigned types can change a negative
  // value. A nonnegative small integer is representable in either type.
  if ((integerTypeOf(expr.left).includes('unsigned') && right.some(n => n < 0)) ||
      (integerTypeOf(expr.right).includes('unsigned') && left.some(n => n < 0))) return
  const pairs = correlatedIntegers(expr, result, guards, uncertain)
  if (pairs) {
    const first = compare(...pairs[0])
    return pairs.every(pair => compare(...pair) === first) ? first : undefined
  }
  const first = compare(left[0], right[0])
  for (const a of left) for (const b of right) if (compare(a, b) !== first) return
  return first
}

export interface IndexCondition {
  input: object
  compare: Relation
  bound: number
  yes: number
  no: number
}

// The caller has already proved that the parameter is used only in
// comparisons. Record arm order only when both alternatives survived.
export function indexCondition(node: any, test: any, result: any, input: object): IndexCondition | undefined {
  const { operator, right } = node.test
  const compare = relations.get(operator)
  const literal = (n: any) => n?.type === 'Literal' && n._meta?.clang?.kind === 'IntegerLiteral' &&
    n._meta.clang.type === 'int' && Number.isSafeInteger(n.value) && n.value >= 0 && n.value <= 32767
  if (!compare || test?.type !== 'BinaryExpression' || test.operator !== operator ||
      !unlabelled(test) || !unlabelled(test.left) || !unlabelled(test.right) ||
      !literal(right) || !literal(node.consequent) || !literal(node.alternative)) return
  const values = integerChoices(result)
  if (values?.length !== 2 || values[0] !== node.consequent.value || values[1] !== node.alternative.value) return
  return { input, compare, bound: right.value, yes: values[0], no: values[1] }
}

/** On the selected side of the new test, which side of the old test
 * must hold? A pair of integer comparisons can change truth only at
 * their two thresholds. Test each endpoint and both adjacent intervals. */
export function impliedArm(old: IndexCondition, current: IndexCondition, takeTrue: boolean): boolean | undefined {
  if (old.input !== current.input) return
  let arm: boolean | undefined
  for (const bound of [old.bound, current.bound]) {
    for (const n of [bound - 1, bound, bound + 1]) {
      if (current.compare(n, current.bound) !== takeTrue) continue
      const previous = old.compare(n, old.bound)
      if (arm !== undefined && previous !== arm) return
      arm = previous
    }
  }
  return arm
}

/** Preserve joint outcomes of two selections on one stable parameter.
 * Per-variable unions alone cannot distinguish (10,1)/(20,2) from
 * (10,2)/(20,1). Refuse stale, symbolic or relabelled alternatives. */
export function correlatedIntegers(expr: any, result: any, guards?: WeakMap<object, IndexCondition>,
                                   uncertain?: Set<string>): [number, number][] | undefined {
  if (!guards || expr?._meta?.clang?.kind !== 'BinaryOperator' || result?.type !== 'BinaryExpression' ||
      expr.operator !== result.operator || !unlabelled(result)) return
  const selection = (read: any, value: any) => {
    const guard = guards.get(value)
    if (!guard || !localInteger(read, uncertain) || !/^(?:const )?int$/.test(integerTypeOf(read))) return
    const choices = integerChoices(value)
    if (choices?.length === 2 && choices[0] === guard.yes && choices[1] === guard.no) return guard
  }
  const left = selection(expr.left, result.left)
  if (!left) return
  const right = selection(expr.right, result.right)
  if (!right || left.input !== right.input) return
  const pairs: [number, number][] = []
  for (const arm of [true, false]) {
    const x = arm ? left.yes : left.no
    const y = impliedArm(right, left, arm)
    if (y !== false) pairs.push([x, right.yes])
    if (y !== true) pairs.push([x, right.no])
  }
  return pairs
}
