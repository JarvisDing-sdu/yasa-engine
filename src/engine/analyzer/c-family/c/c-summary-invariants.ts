/**
 * Closed link-domain refinement for read-only dispatch tables.
 * Feed every graph UAST node to record() after installing its parent.
 * Query only once all translation units have been registered. The caller
 * must supply a lookup restricted to immutable, defined aggregate objects.
 */
type Lookup = (key: string) => any
const tag = (n: any): string => n?._meta?.clang?.type || ''
const globalKey = (n: any): string | undefined => {
  const s = n?.type === 'Identifier' && n._meta?.cFamilySymbol
  if (s?.kind === 'variable' && s.global && !s.staticLocal) return s.key
}
const address = (n: any) => (n?.type === 'ReferenceExpression' ? globalKey(n.argument) : undefined)
const pointee = (n: any): string | undefined =>
  /^const struct [A-Za-z_]\w* \*(?:const)?$/.test(tag(n)) ? tag(n).split(' *')[0] : undefined
const recordName = (type: string) => /^(?:const )?struct ([A-Za-z_]\w*)(?: \*)?$/.exec(type)?.[1]

const mayMutate = (p: any, node: any) =>
  !p ||
  p.type === 'ReferenceExpression' ||
  p.type === 'UpdateExpression' ||
  (p.type === 'UnaryExpression' && ['++', '--'].includes(p.operator)) ||
  (p.type === 'AssignmentExpression' && p.left === node)
const ownerName = (type: string) => /^(?:const )?(?:(?:struct|union) )?(\w+)(?: \*)?$/.exec(type)?.[1]

/** Identify the table required on entry for a write to be reachable.
 * @param write Store to the global pointer.
 * @param key Linked global identity.
 * @returns {string | undefined} Required table identity, if proven.
 */
function guardedBy(write: any, key: string): string | undefined {
  let statement = write
  while (statement?.parent && statement.parent.type !== 'FunctionDefinition') statement = statement.parent
  if (statement?.type !== 'ScopedStatement' || !statement.parent) return
  const guard = statement.body.find((s: any) => s.type !== 'VariableDeclaration' || s.init)
  if (guard?.type !== 'IfStatement' || guard.alternative || guard.consequent?.type !== 'ReturnStatement') return
  const { test } = guard
  if (test?.type !== 'BinaryExpression' || test.operator !== '!=' || globalKey(test.left) !== key) return
  // The store must follow the guard. It cannot occur in a declaration
  // or in the return expression that is evaluated on the opposite path.
  let owner = write
  while (owner.parent !== statement) owner = owner.parent
  if (statement.body.indexOf(owner) <= statement.body.indexOf(guard)) return
  return address(test.right)
}

interface Transfer {
  owner: string
  type: string
  key?: string
  bad?: boolean
}

/** Resolve global table pointers whose initial target is invariant. */
export default class TableInvariants {
  private readonly initialized = new Map<string, any>()

  private readonly writes = new Map<string, any[]>()

  private readonly invalid = new Set<string>()

  private readonly transfers = new Map<string, Transfer>()

  private readonly opaque = new Set<string>()

  private readonly resolved = new Map<string, any>()

  private readonly objects = new Map<string, Set<string>>()

  private readonly used = new Set<string>()

  private readonly overwritten = new Set<string>()

  /** Collect conservative mutation and escape information before any lookup.
   * @param node A bound UAST node with its parent installed.
   */
  record(node: any): void {
    switch (node.type) {
      case 'VariableDeclaration':
        this.declaration(node)
        break
      case 'Identifier':
        this.reference(node)
        break
      case 'MemberAccess':
        this.member(node)
        break
      case 'AssignmentExpression':
        this.assignment(node)
        break
      case 'ObjectExpression':
      case 'TupleExpression':
        this.block(tag(node))
        break
      case 'ReferenceExpression':
        this.block(tag(node.argument))
        break
      case 'CallExpression':
        if (node.callee?._meta?.cFamilySymbol?.library || node.callee?.type !== 'Identifier') {
          for (const arg of node.arguments || []) this.block(tag(arg))
        }
        break
      default:
        break
    }
  }

  /** Reject whole-object writes and indirect changes to a table pointer.
   * @param node Assignment expression.
   */
  private assignment(node: any): void {
    const type = tag(node.left) || tag(node)
    if (!type.includes('*')) {
      this.block(type)
      const owner = ownerName(type)
      if (owner) this.overwritten.add(owner)
    }
    if (node.left?.type === 'DereferenceExpression') this.mutableTable(type)
  }

  /** A whole-record store may replace any member, including through an alias.
   * @param field Pointer member read.
   * @param key Canonical record and field, when available.
   * @returns {boolean} Whether to fall back to the original candidates.
   */
  mayOverwrite(field: any, key?: string): boolean {
    const name = ownerName(tag(field?.object))
    const canonical = key?.split('.')[0]
    return !!((name && this.overwritten.has(name)) || (canonical && this.overwritten.has(canonical)))
  }

  /** Invalidate a transferred table if another writable root can exist.
   * @param type Table or pointer type.
   */
  private mutableTable(type: string): void {
    const name = recordName(type)
    if (!name) return
    const key = `struct ${name}`
    const roots = this.objects.get(key) || new Set<string>()
    roots.add('')
    this.objects.set(key, roots)
  }

  /** Index pointer initializers and possible table objects.
   * @param node Variable declaration.
   */
  private declaration(node: any): void {
    const key = globalKey(node.id)
    if (key && node.init && pointee(node)) {
      if (this.initialized.has(key)) this.invalid.add(key)
      this.initialized.set(key, node)
    }
    const type = tag(node)
    if (type.includes('*')) return
    this.block(type)
    const object = /^(?:const )?(struct [A-Za-z_]\w*)\b/.exec(type)?.[1]
    if (!object) return
    const roots = this.objects.get(object) || new Set<string>()
    roots.add(type === `const ${object}` && key ? key : '')
    this.objects.set(object, roots)
  }

  /** Track assignments, address escapes and uses outside comparisons.
   * @param node Identifier use.
   */
  private reference(node: any): void {
    const key = globalKey(node)
    if (!key) return
    const p = node.parent
    if (p?.type === 'VariableDeclaration' && p.id === node) return
    // A comparison with &other cannot supply the address of other to a field.
    const comparison =
      p?.type === 'ReferenceExpression' &&
      p.parent?.type === 'BinaryExpression' &&
      (p.parent.operator === '==' || p.parent.operator === '!=')
    if (!comparison) this.used.add(key)
    if (p?.type === 'AssignmentExpression' && p.left === node && p.operator === '=') {
      const group = this.writes.get(key)
      if (group) group.push(p)
      else this.writes.set(key, [p])
    } else if (mayMutate(p, node)) this.invalid.add(key)
  }

  /** Collect transfers that exclusively copy one global into the receiver.
   * @param node Member expression.
   */
  private member(node: any): void {
    if (mayMutate(node.parent, node)) this.mutableTable(tag(node.object))
    const type = pointee(node)
    if (!type || node.computed || !node.property?.name) return
    const { name } = node.property
    const owner = recordName(tag(node.object))
    const prev = this.transfers.get(name)
    if (prev?.bad) return
    const field: Transfer = prev || { owner: owner || '', type }
    this.transfers.set(name, field)
    if (!owner || field.owner !== owner || type !== field.type) field.bad = true
    else this.transfer(field, node)
  }

  /** Reject transfers with an unaccounted-for source or alias.
   * @param field Transfer being checked.
   * @param node Member expression.
   */
  private transfer(field: Transfer, node: any): void {
    const p = node.parent
    if (p?.type === 'AssignmentExpression' && p.left === node && p.operator === '=') {
      const key = globalKey(p.right)
      if (!key || (field.key && field.key !== key)) field.bad = true
      else field.key = key
    } else if (p?.type !== 'MemberAccess' || p.object !== node || p.computed) field.bad = true
  }

  /** Reject transfers for an owner with potential whole-object mutations.
   * @param type Clang type of the affected object.
   */
  private block(type: string): void {
    const owner = recordName(type)
    if (owner) this.opaque.add(owner)
  }

  /** Check the invariant by induction over all visible writes. A store
   * requiring a distinct table on entry cannot be the first change.
   * @param key Global pointer symbol.
   * @param lookup Immutable table declarations.
   * @returns {object | undefined} A stable target if every write preserves it.
   */
  private resolve(key: string, lookup: Lookup): any {
    if (this.resolved.has(key)) return this.resolved.get(key)
    this.resolved.set(key, undefined)
    if (this.invalid.has(key)) return
    const decl = this.initialized.get(key)
    const base = address(decl?.init)
    const table = base && lookup(base)
    if (!table || tag(table) !== pointee(decl)) return
    for (const write of this.writes.get(key) || []) {
      if (address(write.right) === base) continue
      const other = guardedBy(write, key)
      if (!other || other === base || tag(lookup(other)) !== tag(table)) return
    }
    this.resolved.set(key, table)
    return table
  }

  /** Resolve a pointer or its direct copy into a member.
   * @param receiver Receiver of the function-pointer access.
   * @param lookup Immutable table declarations in this link domain.
   * @returns {object | undefined} The single table, if proven.
   */
  read(receiver: any, lookup: Lookup): any {
    const direct = globalKey(receiver)
    if (direct) return this.resolve(direct, lookup)
    if (receiver?.type !== 'MemberAccess' || receiver.computed || !pointee(receiver)) return
    const t = this.transfers.get(receiver.property?.name)
    if (!t?.key || t.bad || this.opaque.has(t.owner) || t.owner !== recordName(tag(receiver.object))) return
    const table = this.resolve(t.key, lookup)
    if (!table || t.type !== tag(table)) return
    return this.unique(table, t.type, lookup)
  }

  /** Exclude untracked values when copying a pointer into a field.
   * @param table Expected declaration.
   * @param type Pointee type.
   * @param lookup Immutable table declarations.
   * @returns {object | undefined} Only the sole usable table of this type.
   */
  private unique(table: any, type: string, lookup: Lookup): any {
    // A field transfer needs stronger evidence than a direct read. Reject
    // other live global roots, local/mutable tables and array storage even
    // if a whole-record copy would have hidden the corresponding store.
    const roots = this.objects.get(type.slice(6))
    const source = globalKey(table.id)
    if (!source || !roots?.has(source)) return
    for (const key of roots) {
      if (key !== source && (!key || this.used.has(key) || !lookup(key))) return
    }
    return table
  }
}
