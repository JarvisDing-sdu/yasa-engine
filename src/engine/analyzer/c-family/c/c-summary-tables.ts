import type { CTypeIndex } from './c-types'
import TableInvariants from './c-summary-invariants'
import { foldConstant } from './c-const-eval'

function id(node: any): string | undefined {
  const sym = node?._meta?.cFamilySymbol
  if (sym?.kind === 'variable') return sym.key
  const decl = node?._meta?.clangDeclarationId
  if (decl && node.loc?.sourcefile) return node.loc.sourcefile + ':' + decl
}

// Match a variable or a sequence of ordinary field reads, never a call,
// arbitrary pointer computation or a spelling shared by shadowed variables.
function readPath(node: any): string | undefined {
  if (!node || /\bvolatile\b/.test(node._meta?.clang?.type || '')) return
  if (node.type === 'Identifier') return id(node)
  if (node.type !== 'MemberAccess' || node.computed || !node.property?.name) return
  const base = readPath(node.object)
  return base && base + '.' + node.property.name
}

// Narrow a read of table[i] in a chain such as i == 2 ? f() : table[i].run().
// Stop at any intervening expression that can mutate the discriminator.
function possibleIndex(access: any, value: number): boolean {
  const index = foldConstant(access.property)
  if (index !== undefined) return index === value
  let current = access
  while (current.parent) {
    const parent = current.parent
    if (parent.type === 'ConditionalExpression') {
      const test = parent.test
      if (current === test || test?.type !== 'BinaryExpression' ||
          (test.operator !== '==' && test.operator !== '!=')) break
      const constant = foldConstant(test.right)
      const path = readPath(test.left)
      if (constant === undefined || !path) break
      if (path === readPath(access.property)) {
        const equal = (current === parent.consequent) === (test.operator === '==')
        if ((value === constant) !== equal) return false
      }
    } else if (parent.type === 'CallExpression') {
      if (parent.callee !== current) break
    } else if (parent.type !== 'CastExpression' && parent.type !== 'DereferenceExpression' &&
        !(parent.type === 'MemberAccess' && !parent.computed)) break
    current = parent
  }
  return true
}

/** Preserve the identity of immutable objects instead of joining every table
 * that happens to contain the same callback field. Only narrow the type-wide
 * fallback when all relevant initializer entries identify known functions. */
export class SummaryTables {
  private declarations = new Map<string, any>()

  readonly invariants = new TableInvariants()

  /** Index immutable objects and update the pointer mutation index.
   * @param node Bound UAST node.
   */
  record(node: any): void {
    this.invariants.record(node)
    if (node.type !== 'VariableDeclaration') return
    if (!node.init || !['ObjectExpression', 'TupleExpression'].includes(node.init.type)) return
    const type = node._meta?.clang?.type || ''
    if (!/^const\s/.test(type) || type.includes('*') || type.includes('volatile')) return
    const key = id(node.id)
    if (key) this.declarations.set(key, node)
  }

  /** Look up a directly initialized function in an immutable table.
   * @param table Bound table identifier.
   * @param name Member name.
   * @param types Type information for positional initializers.
   * @returns {string | undefined} A linked function key when known.
   */
  member(table: any, name: string, types: CTypeIndex): string | undefined {
    const key = id(table)
    const decl = key && this.declarations.get(key)
    if (!decl) return
    const init = types.keyInitializer(decl.init, decl.varType)
    const value = init?.properties?.find((p: any) => p.key?.name === name)?.value
    const fn = value?._meta?.cFamilySymbol
    return fn?.kind === 'function' ? fn.key : undefined
  }

  read(node: any, types: CTypeIndex): string[] | undefined {
    if (node?.type !== 'MemberAccess' || node.computed || !node.property?.name) return
    const array = node.object?.type === 'MemberAccess' && node.object.computed ? node.object : undefined
    const receiver = array ? array.object : node.object
    const key = receiver?.type === 'Identifier' && id(receiver)
    const decl =
      (key && this.declarations.get(key)) ||
      (!array && this.invariants.read(receiver, (symbol) => this.declarations.get(symbol)))
    if (!decl) return
    const init = types.keyInitializer(decl.init, decl.varType)
    if (init?.type !== 'ObjectExpression') return
    const objects = []
    if (array) {
      for (const property of init.properties) {
        const index = foldConstant(property.key)
        if (index === undefined) return
        if (possibleIndex(array, index)) objects.push(property.value)
      }
    } else objects.push(init)
    const names: string[] = []
    for (const object of objects) {
      let value = object.properties?.find((p: any) => p.key?.name === node.property.name)?.value
      while (value?.type === 'CastExpression' || value?.type === 'ReferenceExpression')
        value = value.expression || value.argument
      const fn = value?._meta?.cFamilySymbol
      if (fn?.kind !== 'function') return
      names.push(fn.key)
    }
    return names.length ? names : undefined
  }
}
