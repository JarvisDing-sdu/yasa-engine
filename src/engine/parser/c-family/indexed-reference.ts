/** Receiver fields shared by whole-string summaries and indexed character operations. */
export const stringContent = { type: 'Identifier', name: '<std::basic_string.content>' } as const
export const stringElements = { type: 'Identifier', name: '<std::basic_string.elements>' } as const

/** Operators whose read/modify/write is implemented by the shared assignment evaluator. */
export function supportsIndexedAssignment(operator: string): boolean {
  return ['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>='].includes(operator)
}
