/** Local C++ binding proofs. IDs come from Clang, names are only for display. */
type Node = { kind?: string; id?: string; name?: string; inner?: Node[]; [key: string]: any }

export interface LocalCppBindings {
  body: Node
  memberPointers?: Map<string, Node>
  aliases?: Map<string, { owner: Node; field?: Node; index?: string }>
  localNames?: Map<string, string | null>
  exactReceivers?: Map<string, string>
}

/** Only substitute a local object when its spelling still denotes that object.
 * A nested closure has its own storage and capture rules, so don't project a
 * captured binding back onto the enclosing function's storage. */
export function stableBindingOwner(context: LocalCppBindings, source: Node, bindings: Node[]): boolean {
  const decl = source.referencedDecl
  if (source.kind !== 'DeclRefExpr' || decl?.kind !== 'VarDecl' || !decl.id || !decl.name) return false
  if (!context.localNames) {
    const names = new Map<string, string | null>()
    const pending = [context.body]
    while (pending.length) {
      const node = pending.pop()!
      if (node.kind === 'LambdaExpr') {
        context.localNames = new Map()
        return false
      }
      if (node.name && ['VarDecl', 'BindingDecl', 'ParmVarDecl'].includes(node.kind || ''))
        names.set(node.name, names.has(node.name) || node.storageClass ? null : node.id || null)
      for (const child of node.inner || []) if (child) pending.push(child)
    }
    context.localNames = names
  }
  return context.localNames.get(decl.name) === decl.id && bindings.every(binding => binding.id && binding.name)
}

function addressTarget(node?: Node): Node | undefined {
  while (node?.kind === 'ParenExpr') node = node.inner?.[0]
  if (node?.kind !== 'UnaryOperator' || node.opcode !== '&' || !node.type?.qualType?.includes('::*')) return
  const operand = node.inner?.[0]
  const decl = operand?.referencedDecl
  if (operand?.kind === 'DeclRefExpr' && decl?.id && ['FieldDecl', 'CXXMethodDecl'].includes(decl.kind)) return decl
}

// Only pay for the extra pass in functions which actually use .* or ->*.
// A write, address escape, reference binding or unrecognized use invalidates
// the proof for the entire function, even when it comes after the first read.
function indexMemberPointers(body: Node): Map<string, Node> {
  const targets = new Map<string, Node>()
  const escaped = new Set<string>()
  const pending: [Node, Node?][] = [[body]]
  while (pending.length) {
    const [node, parent] = pending.pop()!
    if (node.kind === 'VarDecl' && node.id && !node.storageClass && node.inner?.length === 1) {
      const target = addressTarget(node.inner[0])
      if (target && !/\bvolatile\b/.test(node.type?.qualType || '')) targets.set(node.id, target)
    }
    if (node.kind === 'DeclRefExpr' && node.referencedDecl?.kind === 'VarDecl' &&
        !(parent?.kind === 'ImplicitCastExpr' && parent.castKind === 'LValueToRValue')) {
      escaped.add(node.referencedDecl.id)
    }
    for (const child of node.inner || []) if (child) pending.push([child, node])
  }
  for (const id of escaped) targets.delete(id)
  return targets
}

export function memberTarget(operand: Node, context?: LocalCppBindings): Node | undefined {
  const direct = addressTarget(operand)
  if (direct || !context) return direct
  if (operand.kind !== 'ImplicitCastExpr' || operand.castKind !== 'LValueToRValue') return
  const input = operand.inner?.[0]
  if (input?.kind !== 'DeclRefExpr' || input.referencedDecl?.kind !== 'VarDecl') return
  context.memberPointers ??= indexMemberPointers(context.body)
  return context.memberPointers.get(input.referencedDecl.id)
}
