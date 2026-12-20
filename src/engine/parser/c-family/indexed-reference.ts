/** Receiver fields shared by whole-string summaries and indexed character operations. */
export const stringContent = { type: 'Identifier', name: '<std::basic_string.content>' } as const
export const stringElements = { type: 'Identifier', name: '<std::basic_string.elements>' } as const

// Numeric path components select already-evaluated arguments. A literal
// subscript (including zero) must never be confused with an argument number.
export type StorageIndex = number | { constant: number } | { argument: number; offset: number }

/** Only the native compiler can supply the target widths. Validate the
 * operand types as well, including desugared typedefs. */
export function signedIndexWidth(node: any): 8 | 16 | 32 | undefined {
  const width = node?.yasaSignedCastBits
  if ((width !== 8 && width !== 16 && width !== 32) || node.yasaUnsignedWidening !== undefined ||
      node.kind !== 'ImplicitCastExpr' || node.castKind !== 'IntegralCast' ||
      !Array.isArray(node.inner) || node.inner.length !== 1) return
  const type = (n: any) => {
    const spelling = n?.type?.desugaredQualType ?? n?.type?.qualType
    // Clang can qualify the result when initializing a const object. These
    // qualifiers do not change the value bits. Leave all indirection intact.
    return typeof spelling === 'string' ? spelling.replace(/^(?:(?:const|volatile)\s+)+/, '') : undefined
  }
  const from = type(node.inner[0]), to = type(node)
  if (typeof from !== 'string' || typeof to !== 'string' ||
      !/^unsigned (char|short|int|long)$/.test(from) || !/^(signed char|short|int|long)$/.test(to)) return
  // Reject impossible width claims without assuming the host's data model.
  if (width === 8 && (from !== 'unsigned char' || to !== 'signed char')) return
  if (width < 32 && (from === 'unsigned long' || to === 'long')) return
  return width
}

/** A forwarded subscript and a direct read must address the same receiver slot. */
export function usesReceiverElements(node: any): boolean {
  const kind = node._meta?.clangStdSubscript
  return kind === 'array' || kind === 'unique_ptr'
}

/** Operators whose read/modify/write is implemented by the shared assignment evaluator. */
export function supportsIndexedAssignment(operator: string): boolean {
  return ['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>='].includes(operator)
}
