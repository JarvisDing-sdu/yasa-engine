/** A location is a caller binding or an already evaluated member, never its contents. */
export type CLocation = { scope: any; node: any; member?: boolean }
export type CTarget = CLocation | CLocation[]

/** Both arms must have concrete storage. Keep only distinct destinations.
 * Structural equality of the values in those destinations proves nothing. */
export function joinTargets(left?: CTarget, right?: CTarget): CTarget | undefined {
  if (!left || !right) return
  const found: CLocation[] = []
  for (const target of [left, right]) {
    for (const loc of Array.isArray(target) ? target : [target]) {
      const { scope, node, member } = loc
      const literal = member && node?.type === 'Literal'
      if (!scope || !node) return
      if (literal) {
        if (!Number.isSafeInteger(node.value) || node.taint?.isTaintedRec || node.taint?.isTainted) return
      } else if (node.type !== 'Identifier' || !node.name) return
      if (found.some(other => other.scope === scope && !!other.member === !!member &&
          other.node.type === node.type && (literal
            ? other.node.value === node.value
            : other.node.name === node.name && other.node._meta?.clangDeclarationId === node._meta?.clangDeclarationId))) continue
      found.push(loc)
      // Bound nested conditionals. Never truncate the alternatives to a
      // single alleged destination when proof runs out.
      if (found.length > 16) return
    }
  }
  return found.length > 1 ? found : found[0]
}
