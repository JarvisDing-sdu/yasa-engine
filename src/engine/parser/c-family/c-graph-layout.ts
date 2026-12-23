// Only passive C record declarations may bypass instruction processing.
// Enum initializers, methods, jumps and unfamiliar children stay executable.
export function isCLayout(node: any, nested: boolean): boolean {
  if (node?.type !== 'ClassDefinition' || node._meta?.clang?.kind !== 'RecordDecl' ||
      !Array.isArray(node.body)) return false
  for (const member of node.body) {
    if (member?.type === 'VariableDeclaration' && !member.init) continue
    if (!nested) return false
    if (member?.type === 'Noop' && !member._meta?.goto) continue
    if (!isCLayout(member, true)) return false
  }
  return true
}

// Conversion has already resolved Clang's field identities, enum constants
// and union storage. Preserve each record's own direct fields in declaration
// order for CTypeIndex, without binding, hashing or copying their wrappers.
// Nested declarations and Noops remain at the same relative positions.
export function compactSummaryLayout(node: any): void {
  if (!isCLayout(node, true)) return
  const compact = (record: any): void => {
    if (!record.id?.name || record._meta.cGraphFields) return
    const fields: [string, any][] = []
    const declarations: any[] = []
    const bitfields: string[] = []
    for (const member of record.body) {
      if (member.type === 'VariableDeclaration') {
        if (!member.id?.name || !member.varType) return
        fields.push([member.id.name, member.varType])
        if (member._meta?.bitfield) bitfields.push(member.id.name)
      } else declarations.push(member)
    }
    if (fields.length) {
      record._meta.cGraphFields = fields
      if (bitfields.length) record._meta.cGraphBitFields = bitfields
      record.body = declarations
    }
    for (const child of declarations) if (child.type === 'ClassDefinition') compact(child)
  }
  compact(node)
}

/**
 * Only earlier, successfully published units of this same link domain count.
 * The analyzer retains the first typedef/record in profile order. Each compiler
 * slot can remove a subset of those repeats before hashing or serializing.
 * Worker-local first occurrences still go through the ordered domain reader.
 */
export class PublishedLayouts {
  private aliases = new Set<string>()
  private records = new Set<string>()

  project(unit: any): number {
    if (unit.type !== 'CompileUnit' || !Array.isArray(unit.body)) return 0
    const count = unit.body.length
    unit.body = unit.body.filter((node: any) => {
      if (node?.type === 'Noop' && !node._meta?.goto)
        return !this.aliases.has(node._meta?.typedef?.name)
      if (node?.type === 'ClassDefinition' && this.records.has(node.id?.name))
        return !isCLayout(node, true)
      return true
    })
    return count - unit.body.length
  }

  publish(unit: any): void {
    if (unit.type !== 'CompileUnit' || !Array.isArray(unit.body)) return
    for (const node of unit.body) {
      if (node?.type === 'Noop' && node._meta?.typedef?.name && !node._meta.goto)
        this.aliases.add(node._meta.typedef.name)
      if (node?.type === 'ClassDefinition' && node.id?.name)
        this.records.add(node.id.name)
    }
  }
}

/**
 * Inside C function bodies and signature types, summaries only use hashes
 * of calls, member accesses and definitions. Hashes include the parent
 * hash, so retain the whole path to each of these nodes. annotateAST supplies
 * parents before children. A path shared by multiple sites is marked once.
 */
export function summaryMetadata(nodes: any[]) {
  const omitRanges = new Set<any>()
  const skipHashes = new Set<any>()
  for (const node of nodes) {
    const parent = node.parent
    // The ordinary interpreter still sees file-scope initializers. Keep their
    // full subtrees, as well as the function and parameter declarations.
    if (!omitRanges.has(parent) &&
        !(parent?.type === 'FunctionDefinition' && (parent.body === node || parent.returnType === node)) &&
        !(parent?.type === 'VariableDeclaration' && parent.varType === node && parent.parent?.type === 'FunctionDefinition'))
      continue
    const type = node.type
    if (type !== 'FunctionDefinition') omitRanges.add(node)
    if (type !== 'CallExpression' && type !== 'MemberAccess' && type !== 'FunctionDefinition' &&
        type !== 'VariableDeclaration' && type !== 'ClassDefinition') {
      skipHashes.add(node)
      continue
    }
    let ancestor = parent
    while (skipHashes.delete(ancestor)) ancestor = ancestor.parent
  }
  return { omitRanges, skipHashes }
}
