/** Reuse the evaluated operands, including postfix results. Never execute
 * an index a second time or assume the target has the host's data layout. */
const bytePointer = /^(?:unsigned )?char\s*\*$/
const integer = /^(?:const )?(?:(?:unsigned )?(?:int|long|long long)|(?:std::)?_*size_t|(?:std::)?_*ptrdiff_t)$/
const promoted = /^(?:const )?(?:(?:signed |unsigned )?char|(?:unsigned )?short)$/
const clean = (v: any) => v && typeof v === 'object' && !v.cNumericTaint &&
  !v.taint?.isTainted && !v.taint?.isTaintedRec
const type = (node: any) => node?._meta?.clang?.type || ''
export const integerTypeOf = (node: any): string => node?._meta?.clang?.integerType ?? type(node)
const byteView = (expr: any, cast: any) => bytePointer.test(type(expr)) ||
  (!!cast?._meta?.clangByteAlias && type(expr) === cast._meta.clangByteAlias)

export function bytePointerSource(node: any): boolean {
  return !!node?._meta?.clangElementBytes && byteView(node.expression, node) &&
    /^(?:CStyleCastExpr|CXXReinterpretCastExpr)$/.test(node._meta?.clang?.kind)
}

/** An already evaluated integer may be wider than a portable offset.
 * Apply the target conversion first; byteCount still bounds any later step. */
export function integerCastOperand(expr: any, value: any): number | undefined {
  if (value?.type !== 'Literal') return byteCount(expr, value)
  if (clean(value) && Number.isSafeInteger(value.value) && !/\bvolatile\b/.test(integerTypeOf(expr))) return value.value
}

/** Small integer expressions only. A saved count can carry its own
 * expression into a later invocation, independent of the local name. */
export function byteCount(expr: any, value: any, depth = 0): number | undefined {
  if (!clean(value) || depth > 8 || /\bvolatile\b/.test(integerTypeOf(expr))) return
  const safe = (n: number) => Number.isSafeInteger(n) && Math.abs(n) <= 32767
  if (value.type === 'Literal') return safe(value.value) ? value.value : undefined
  const source = value.ast?.node ?? expr
  const resolved = integerTypeOf(source)
  if (!integer.test(resolved) || value.operator !== source?.operator) return
  const unsigned = /^(?:const )?(?:unsigned |(?:std::)?_*size_t$)/.test(resolved)
  if (source._meta.clang.kind === 'UnaryOperator' && value.operator === '-' && !unsigned) {
    const n = byteCount(source.argument, value.argument, depth + 1)
    return n === undefined ? undefined : -n
  }
  if (source._meta.clang.kind !== 'BinaryOperator' || value.type !== 'BinaryExpression' ||
      !['+', '-', '*'].includes(value.operator)) return
  const a = byteCount(source.left, value.left, depth + 1)
  const b = byteCount(source.right, value.right, depth + 1)
  if (a === undefined || b === undefined) return
  const n = value.operator === '+' ? a + b : value.operator === '-' ? a - b : a * b
  if (safe(n) && !(unsigned && (a < 0 || b < 0 || n < 0))) return n
}

export function elementSteps(cast: any, value: any): { base: any; steps: number[] } | undefined {
  if (!bytePointerSource(cast)) return
  const width = cast._meta.clangElementBytes
  if (!Number.isInteger(width) || width < 1 || width > 16 ||
      !/^(?:(?:unsigned )?(?:int|short|long|long long)|float|double|long double)\s*\*$/.test(type(cast))) return
  const steps: number[] = []
  let base = value
  while (base?.type === 'BinaryExpression') {
    const expr = base.ast?.node
    if (steps.length >= 8 || !clean(base) || expr?._meta?.clang?.kind !== 'BinaryOperator' ||
        expr.operator !== base.operator || !byteView(expr, cast) ||
        !['+', '-'].includes(base.operator)) return
    const reversed = base.operator === '+' && byteView(expr.right, cast)
    const operand = reversed ? expr.left : expr.right
    // Clang promotes small integers for pointer arithmetic. The UAST
    // retains the source type after eliding a value-preserving promotion.
    const resolved = integerTypeOf(operand)
    if (!integer.test(resolved) && !promoted.test(resolved)) return
    const bytes = byteCount(operand, reversed ? base.left : base.right)
    if (bytes === undefined || bytes % width !== 0) return
    steps.push((base.operator === '-' ? -bytes : bytes) / width)
    base = reversed ? base.right : base.left
  }
  if (steps.length && clean(base)) return { base, steps: steps.reverse() }
}
