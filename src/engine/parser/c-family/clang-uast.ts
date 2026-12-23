/** Experimental Clang AST adapter. Compiler-resolved structure is retained with coverage diagnostics. */
import * as fs from 'fs'
import * as UAST from '@ant-yasa/uast-spec'
import { mapOrigin, RawCoordinates } from './source-map'
import type { SourceSegment } from './source-map'
import { readCompilerDeclarations, typePredicateWrappers } from './compiler-declarations'
import { signedIndexWidth, supportsIndexedAssignment, type StorageIndex } from './indexed-reference'
import type { ConstantResolver } from './compiler-constants'
import type { ScalarLayout } from './scalar-layout'
import { decodeClangString } from './clang-string'
import { memberTarget, stableBindingOwner, type LocalCppBindings } from './clang-cpp-bindings'

type Ast = { kind?: string; id?: string; name?: string; inner?: Ast[]; [key: string]: any }
type FieldSite = { begin: number; nameOffset: number; slot?: number }
type ReferenceOrigin = 'parameter' | 'field' | 'element' | 'pointee' | 'conditional' | 'forward'
const anonymousFieldName = (slot: number) => '<anonymous-field:' + slot + '>'
type Context = {
  scopes: string[]; languageLinkage: string; inFunction?: boolean; inTemplate?: boolean
  counterScope?: { body: Ast; parameters: Ast[] }
  bodyRange?: [number, number]
  aggregateFieldDefault?: boolean; defaultStack?: string[]; localTypes?: Set<string>
  fixedPointers?: Map<string, Destruction>; bindingObject?: { id: string; name: string }
  cppBindings?: LocalCppBindings; cLabels?: { unindexedBody?: Ast }
  switchEntries?: Map<Ast, string>; switchContainers?: Set<Ast>
  catchInput?: { operand: Ast; declarationId: string; constructorType: string }
}
type Destruction = {
  owner: string; trivial: boolean; method?: Ast; implicitBody: boolean; simpleMembers: boolean
  virtual: boolean; final: boolean; hasBases: boolean; plainLayout: boolean; declaresDeallocator: boolean
  polymorphic?: boolean
  bindingFields?: string[]
  implicitCopy?: string
  implicitMove?: string
  referenceFields?: Map<number, string>
  lookupBlockers: Set<string>
}
type DefaultValue = { node: Ast; context: Context }
type VirtualSlot = { signature: string; exact: boolean; dynamic: boolean }
type VirtualTarget = { slot: VirtualSlot; owner: string; symbol: string; id: string }
const formalParameterKinds = new Set(['TemplateTypeParmDecl', 'NonTypeTemplateParmDecl', 'TemplateTemplateParmDecl'])
type TemplateTarget = { declarationId: string; kind: 'CXXRecordDecl' | 'TypeAliasDecl'; qualifiedName: string }
type TemplateParameter = {
  kind: string; name?: string; depth?: number; index?: number; pack: boolean; type?: string
  parameters?: TemplateParameter[]
  defaultArgument?: { spelling?: string; type?: string; inheritedFrom?: string; target?: TemplateTarget }
  requirements?: { kind?: string; spelling: string }[]
}
// Only these expression forms can be proven free of implicit class construction and cleanup here.
const trivialStatementKinds = new Set([
  'StmtExpr', 'CompoundStmt', 'DeclStmt', 'VarDecl', 'DeclRefExpr', 'ParenExpr', 'ImplicitCastExpr',
  'CStyleCastExpr', 'CXXStaticCastExpr', 'BinaryOperator', 'CompoundAssignOperator', 'UnaryOperator',
  'ConditionalOperator', 'ArraySubscriptExpr', 'MemberExpr', 'CXXThisExpr', 'UnaryExprOrTypeTraitExpr',
  'IntegerLiteral', 'FloatingLiteral', 'CharacterLiteral', 'CXXBoolLiteralExpr', 'CallExpr',
])
const isArithmetic = (type: string) =>
  /^(?:(?:const|volatile|signed|unsigned)\s+)*(?:char|short|int|long|long long|long double|float|double|bool)(?: int)?$/.test(type)
// Clang can include the formal parameter declaration before its replacement.
// The streaming reader may already have released that declaration in system headers.
function substitutedArgument(node: Ast): Ast | undefined {
  const children = node.inner || []
  if (children.length !== 1 && children.length !== 2) return undefined
  if (children.length === 2 && children[0] && children[0].kind !== 'NonTypeTemplateParmDecl') return undefined
  const replacement = children.at(-1)
  return replacement?.kind && !replacement.kind.endsWith('Decl') ? replacement : undefined
}
const canonicalType = (node: Ast) => node.type?.desugaredQualType || node.type?.qualType || ''
const functionPointerPattern = /^(.*?)\(\s*\*\s*(?:(?:const|volatile|restrict)\s*)*\)\s*\((.*)\)$/
const scalarValueType = (node: Ast) => canonicalType(node).replace(/\bconst\b/g, '').trim()
// Clang prints argument lists with spaces after commas, while record names
// are assembled from individual TemplateArguments. Preserve quoted tokens.
const recordFieldKey = (name: string) => /['"]/.test(name) ? name : name.replace(/,\s+/g, ',')
const ordinaryScalar = (type: string) => !/\bvolatile\b/.test(type) && (isArithmetic(type) || type.endsWith('*') && !type.endsWith('::*'))
const smallInteger = /^(?:(?:unsigned |signed )?char|(?:unsigned )?short)$/
// Lower bounds guaranteed by C and C++. A literal inside this range
// cannot change during conversion, even before a target has been probed.
const literalLimit = (type: string) =>
  type === 'unsigned short' ? 65535 : type === 'short' ? 32767 : type === 'unsigned char' ? 255 : 127
function needsIntegerCast(target: Ast, source: Ast): boolean {
  const type = scalarValueType(target)
  if (!smallInteger.test(type)) return false
  if (source.kind !== 'IntegerLiteral' || !/^\d+$/.test(String(source.value))) return true
  return Number(source.value) > literalLimit(type)
}
const bytePointer = /^(?:unsigned )?char \*$/
// An alias inside a pointer type may have only a printed name in Clang JSON.
// Follow built-in pointer arithmetic back to one field. A conversion, method
// call, overloaded operator or unrelated field is not a type proof.
function byteFieldOrigin(expr: any): string | undefined {
  const spelling = expr?._meta?.clang?.type
  if (!spelling || !/^[a-zA-Z_]\w* \*$/.test(spelling) || spelling === 'void *') return
  for (let depth = 0; depth <= 8 && expr?._meta?.clang?.type === spelling; ++depth) {
    if (expr._meta.clang.kind === 'MemberExpr') return expr.property?._meta?.clangDeclarationId
    if (expr._meta.clang.kind !== 'BinaryOperator') return
    if (expr.operator === ',') expr = expr.right
    else if (expr.operator === '+' && expr.right?._meta?.clang?.type === spelling) expr = expr.right
    else if (expr.operator === '+' || expr.operator === '-') expr = expr.left
    else return
  }
}
// Only remove top-level const. In "const char *const" the first const
// qualifies the pointee and must not disappear when comparing locations.
const withoutTopConst = (type: string) => type.endsWith('*const') ? type.slice(0, -5) :
  isArithmetic(type) ? type.replace(/^const /, '') : type

/** A qualification conversion preserves the bound object. A materialized
 * temporary, value conversion or derived-to-base conversion does not prove
 * that the original scalar is the storage a reference should observe. */
function scalarLvalue(node: Ast): Ast | undefined {
  const type = withoutTopConst(canonicalType(node))
  if (!ordinaryScalar(type)) return
  while (node.kind === 'ParenExpr' || node.kind === 'ImplicitCastExpr' && node.castKind === 'NoOp') {
    if (node.valueCategory !== 'lvalue' || node.inner?.length !== 1) return
    node = node.inner[0]
  }
  if (node.valueCategory !== 'lvalue' || withoutTopConst(canonicalType(node)) !== type) return
  if (['DeclRefExpr', 'MemberExpr', 'ArraySubscriptExpr', 'CallExpr', 'CXXOperatorCallExpr', 'CXXMemberCallExpr'].includes(node.kind || '') ||
      node.kind === 'UnaryOperator' && node.opcode === '*') return node
}
// Some libc++ ASTs retain only the public typedef on the receiver of operator[].
const standardStringAliases: Readonly<Record<string, string>> = {
  string: 'char', wstring: 'wchar_t', u8string: 'char8_t', u16string: 'char16_t', u32string: 'char32_t',
}
function fixedVector(node?: Ast) {
  if (!node) return
  const type = canonicalType(node)
  const vector = /^__attribute__\(\(__vector_size__\((\d+) \* sizeof\(([^()]+)\)\)\)\)\s+(.+)$/.exec(type)
  const extended = /^(.+) __attribute__\(\(ext_vector_type\((\d+)\)\)\)$/.exec(type)
  const length = Number(vector?.[1] ?? extended?.[2])
  const element = vector?.[2] ?? extended?.[1]
  if (
    !element ||
    !Number.isSafeInteger(length) ||
    length < 1 ||
    !isArithmetic(element) ||
    /\bvolatile\b/.test(element) ||
    (vector && element !== vector[3])
  )
    return
  return { length, element }
}
function fixedStdArray(type: string) {
  const match = /^(?:const )?std::(?:__\w+::)?array<([^<>,]+),\s*([1-9]\d*)>$/.exec(type)
  return match && ordinaryScalar(match[1]) ? { element: match[1], length: match[2] } : undefined
}

/** Plain JSON lacks the native template-argument proof. Require a system
 * declaration and validate the selected receiver, argument and actual
 * lvalue type at the call. In particular a proxy is not an element. */
function checkedSequenceElement(owner: string | undefined, member: Ast, index: Ast, result: Ast) {
  const base = member.inner?.[0]
  if (!owner || !base || member.kind !== 'MemberExpr' || member.isArrow || result.valueCategory !== 'lvalue' ||
      !/^unsigned (?:short|int|long|long long)$/.test(canonicalType(index))) return
  const type = canonicalType(base).replace(/^const /, '')
  const dynamic = /^std::(?:__\w+::)?(vector|basic_string)<([^<>,]+)>$/.exec(type)
  const element = owner === 'array' ? fixedStdArray(type)?.element :
    dynamic?.[1] === owner ? dynamic[2].trim() : undefined
  if (!element || !ordinaryScalar(element) || owner === 'vector' && element === 'bool' ||
      withoutTopConst(canonicalType(result)) !== withoutTopConst(element)) return
  return owner
}

/** The generic visitor elides implicit numerical casts. A project accessor
 * must not use the pre-conversion value as a precise storage key. */
function convertedIndex(index: Ast): boolean {
  if (scalarValueType(index) === 'bool') return true
  if (index.inner?.length !== 1 || !['ParenExpr', 'ImplicitCastExpr', 'CStyleCastExpr',
    'CXXStaticCastExpr', 'CXXFunctionalCastExpr'].includes(index.kind || '')) return false
  // A widening cast can wrap an earlier narrowing conversion. The outer
  // type alone is insufficient to establish that the key is unchanged.
  if (convertedIndex(index.inner[0])) return true
  if (index.castKind === 'FloatingToIntegral') return true
  if (index.castKind !== 'IntegralCast') return false
  const input = index.inner[0], from = scalarValueType(input), to = scalarValueType(index)
  if (from === to) return false
  // Only the target-aware extractor can prove this unsigned-to-signed
  // widening. The recursive check above still rejects a narrowed operand.
  if (index.yasaUnsignedWidening === true && /^unsigned (?:char|short|int|long|long long)$/.test(from) &&
      /^(?:short|int|long|long long)$/.test(to)) return false
  if (input.kind === 'IntegerLiteral' && /^\d+$/.test(String(input.value))) {
    const bound = /char$/.test(to) ? (to === 'unsigned char' ? 255 : 127) : 32767
    if (Number(input.value) <= bound) return false
  }
  const rank = ['char', 'short', 'int', 'long', 'long long']
  const source = rank.indexOf(from.replace(/^(?:signed|unsigned) /, ''))
  const target = rank.indexOf(to.replace(/^(?:signed|unsigned) /, ''))
  return source < 0 || target < 0 || source >= target ||
    from.startsWith('unsigned ') !== to.startsWith('unsigned ') || from === 'char'
}

/** The selected method must also come from a system header. Limit the
 * summary to the default comparison/hash policy and a scalar mapped value.
 * Never equate a general string expression with its constructor argument. */
function mapAccess(receiver: string, node: Ast, key: Ast, method: string): {
  kind: string; stringKey?: string; signedCast?: { bits: number; type: string }
} | undefined {
  if (node.valueCategory !== 'lvalue' || !receiver.startsWith('std::')) return
  const normalize = (s: string) => s.replace(/std::(?:__1|__cxx11)::/g, 'std::')
  // Match the exact library method selected by Clang. An inherited overload
  // may have custom allocators and aliases which cannot be parsed as a name.
  const named = node.yasaMapKey
  if (method && named?.method === method && typeof named.value === 'string' &&
      normalize(receiver).startsWith('std::map<')) return { kind: 'map', stringKey: named.value }
  // The printed base type hides multiple subobjects. Without a proven
  // base path it cannot be used as the receiver's unique storage identity.
  if (['DerivedToBase', 'UncheckedDerivedToBase'].includes(node.inner?.[1]?.castKind)) return
  const match = /^std::(map|unordered_map)<([^,]+),\s*([^<>,]+)>$/.exec(normalize(receiver))
  if (!match || !ordinaryScalar(match[3]) || normalize(canonicalType(node)) !== match[3]) return
  const [, kind, keyType] = match
  while (key.inner?.length === 1 && ['MaterializeTemporaryExpr', 'CXXBindTemporaryExpr', 'ParenExpr'].includes(key.kind || ''))
    key = key.inner[0]
  if (/^(?:unsigned )?(?:char|short|int|long|long long)$/.test(keyType)) {
    if (scalarValueType(key) !== keyType) return
    if (!convertedIndex(key)) return { kind }
    // A reference parameter materializes the converted temporary. Reuse
    // the same target proof as a value parameter, below that wrapper.
    const bits = signedIndexWidth(key)
    if (bits && !convertedIndex(key.inner![0])) return { kind, signedCast: { bits, type: keyType } }
    return
  }
  const string = /^std::(?:basic_string<char>|string)$/
  if (!string.test(keyType)) return
  while (key.inner?.length === 1 && (key.kind === 'CXXBindTemporaryExpr' ||
      (key.kind === 'CXXFunctionalCastExpr' && key.castKind === 'ConstructorConversion')))
    key = key.inner[0]
  if (!['CXXConstructExpr', 'CXXTemporaryObjectExpr'].includes(key.kind || '') ||
      !string.test(normalize(canonicalType(key))) || key.inner?.length !== 2 ||
      key.inner[1].kind !== 'CXXDefaultArgExpr' ||
      normalize(scalarValueType(key.inner[1])) !== 'std::allocator<char>') return
  const literal = arrayOperand(key.inner[0])
  if (literal?.kind !== 'StringLiteral' || !/^const char\[\d+\]$/.test(canonicalType(literal))) return
  const decoded = decodeClangString(literal.value)
  if (decoded.bytes || decoded.codeUnits || decoded.value.includes('\0')) return
  return { kind, stringKey: decoded.value }
}

// Strip only operations that leave the selected array or integer unchanged.
// Keep user-defined pointer conversions visible until their bodies are proved.
function arrayOperand(node?: Ast): Ast | undefined {
  while (node && node.inner?.length === 1) {
    if (/\bvolatile\b/.test(canonicalType(node))) return undefined
    if (node.kind !== 'ParenExpr' && !(node.kind === 'ImplicitCastExpr' &&
        ['NoOp', 'ArrayToPointerDecay', 'LValueToRValue'].includes(node.castKind))) break
    node = node.inner[0]
  }
  return node
}

function ownArray(node: Ast | undefined, fields: Set<string>): string | undefined {
  if (node?.kind !== 'MemberExpr' || !node.name || node.inner?.[0]?.kind !== 'CXXThisExpr' ||
      !fields.has(node.referencedMemberDecl) || !/\[[1-9]\d*\]$/.test(canonicalType(node)) ||
      /\bvolatile\b/.test(canonicalType(node))) return undefined
  return node.name
}

function smallIndex(n?: Ast): number | undefined {
  return n?.kind === 'IntegerLiteral' && scalarValueType(n) === 'int' &&
    /^\d+$/.test(String(n.value)) && Number(n.value) <= 32767 ? Number(n.value) : undefined
}

/** Accept just a constant or one built-in int addition. A cast, a second
 * variable or an overloaded operation must retain its full evaluation. */
function displacedIndex(index: Ast | undefined, param: Ast): StorageIndex | undefined {
  if (!index || !param.id || scalarValueType(param) !== 'int' || scalarValueType(index) !== 'int') return
  const constant = smallIndex(index)
  if (constant !== undefined) return { constant }
  if (index.kind !== 'BinaryOperator' || index.opcode !== '+' || index.inner?.length !== 2) return
  for (const i of [0, 1]) {
    const offset = smallIndex(arrayOperand(index.inner[i]))
    const input = arrayOperand(index.inner[1 - i])
    if (offset !== undefined && input?.kind === 'DeclRefExpr' && input.referencedDecl?.id === param.id)
      return { argument: 0, offset }
  }
}

// A PCH can enumerate instance fields after access specifiers, prototypes
// and inline methods. Merge the two streams in source order. Never reorder
// two fields, two methods or declarations at a tied expansion position.
// Keep the relative order of static initializers as well. Move each expanded
// member template as a group. Unknown locations remain barriers.
function orderRecordFields(body: any[]): void {
  const later = (a: any, b: any) => a.line > b.line || (a.line === b.line && a.column > b.column)
  let next = 0
  const pending: any[] = []
  let used = 0
  for (const node of body) {
    const start = node.loc?.start
    const staticMember = node._meta?.clang?.kind === 'VarDecl' && node._meta.storage?.includes('static')
    if (start &&
        (node.type === 'Noop' || node.type === 'FunctionDefinition' || node.type === 'ClassDefinition' || staticMember)) {
      pending.push(node)
      continue
    }
    const field = start && node._meta?.clang?.kind === 'FieldDecl'
    // The synthesized assignment has the record's own start position.
    // Keep it after the instance fields, as for a directly parsed record.
    while (used < pending.length && !(field && (pending[used]._meta?.clangImplicitAssignment ||
        later(pending[used].loc.start, start)))) {
      // All definitions expanded by a single template visit share its parameter
      // list, even when a specialization has a later source range of its own.
      const parameters = pending[used]._meta?.clangTemplate?.parameters
      do {
        body[next++] = pending[used++]
      } while (parameters && used < pending.length &&
        pending[used]._meta?.clangTemplate?.parameters === parameters)
    }
    body[next++] = node
  }
  while (used < pending.length) body[next++] = pending[used++]
}

// A pack is one JSON node with zero or more argument children. An empty
// pack is still an explicit specialization argument list, e.g. Group<>.
function templateArgumentNames(args: Ast[]): string[] {
  return args.flatMap(arg => arg.isPack
    ? templateArgumentNames((arg.inner || []).filter(n => n.kind === 'TemplateArgument'))
    : [String(arg.type?.qualType ?? arg.value ?? '?')])
}

// Called on ONE template's children. PCH lookup can enumerate instances in a
// different order. Prototypes and partial specializations do not always share
// a source range. With older Clang dumps retain the exact-range restriction.
function orderTemplateInstances(body: any[], members: Ast[]): void {
  if (body.length < 2) return
  const instantiations = new Map<string, string>(), incomplete = new Map<string,string>()
  for (const member of members) {
    if (!member.id || !member.yasaTemplateInstance) continue
    if (member.yasaTemplateInstance === 'undeclared' &&
        member.kind === 'ClassTemplateSpecializationDecl' && !member.completeDefinition) {
      // Pointers to an unused specialization require no definition. Keep the
      // corresponding Noop nodes distinct, without sorting by process addresses.
      const args = (member.inner || []).filter(n => n.kind === 'TemplateArgument')
      incomplete.set(member.id, JSON.stringify(templateArgumentNames(args)))
      instantiations.set(member.id, 'implicit')
    } else instantiations.set(member.id, member.yasaTemplateInstance)
  }
  const instance = (n: any) => instantiations.get(n._meta?.clang?.id)
  const key = (n: any): string | undefined => {
    const clang = n._meta?.clang
    if (clang?.kind === 'ClassTemplateSpecializationDecl')
      return n.type === 'Noop' ? '0' + (incomplete.get(clang.id) || '') : n.id?.name && '1' + n.id.name
    // A concrete but unused member specialization can be a prototype (Noop).
    // Interleave it with definitions by symbol. The dependent primary has no
    // mangled name and keeps its position, as do separately spelled instances.
    if (n.type === 'FunctionDefinition' || (n.type === 'Noop' &&
        ['FunctionDecl', 'CXXMethodDecl', 'CXXConstructorDecl', 'CXXConversionDecl'].includes(clang?.kind)))
      return clang?.mangledName
    return undefined
  }
  for (let i = 0; i < body.length; i++) {
    const item = body[i]
    const mode = instance(item)
    if (mode === 'explicit' || key(item) === undefined || !item.loc) continue
    const { start, end } = item.loc
    let j = i + 1
    while (j < body.length) {
      const n = body[j], l = n.loc
      if (instance(n) !== mode || key(n) === undefined || !l) break
      if (mode !== 'implicit' && (l.start.line !== start.line || l.start.column !== start.column ||
          l.end.line !== end.line || l.end.column !== end.column)) break
      j++
    }
    if (j > i + 1) {
      const items = body.slice(i, j).sort((a, b) => key(a)! < key(b)! ? -1 : key(a)! > key(b)! ? 1 : 0)
      for (let k = i; k < j; k++) body[k] = items[k - i]
    }
    i = j - 1
  }
}

/** Release builds can leave unevaluated assertions in a forwarding accessor.
 * Keep them in the method body. Only admit provably inert prefixes when
 * deriving an alias; a call, mutation or runtime loop invalidates the proof. */
function inertPrefix(node: Ast): boolean {
  const children = node.inner || []
  switch (node.kind) {
    case 'NullStmt': case 'IntegerLiteral': case 'CXXBoolLiteralExpr': return true
    case 'CompoundStmt': return children.every(inertPrefix)
    case 'ParenExpr': return children.length === 1 && inertPrefix(children[0])
    case 'CStyleCastExpr': case 'CXXStaticCastExpr':
      return node.castKind === 'ToVoid' && children.length === 1 && inertPrefix(children[0])
    case 'UnaryExprOrTypeTraitExpr':
      return node.name === 'sizeof' && children.length === 1 && ordinaryScalar(canonicalType(children[0]))
    case 'UnaryOperator': return node.opcode === '-' && children.length === 1 && children[0].kind === 'IntegerLiteral'
    case 'BinaryOperator': return [',','==','!='].includes(node.opcode) && children.length === 2 && children.every(inertPrefix)
    case 'DoStmt': {
      if (children.length !== 2 || !children.every(inertPrefix)) return false
      let test = children[1]
      while (test.kind === 'BinaryOperator' && test.opcode === ',') test = test.inner![1]
      return test.kind === 'CXXBoolLiteralExpr' && test.value === false
    }
    default: return false
  }
}
/** Built-in conversions of a literal or scalar parameter cannot invoke user code. */
function passiveScalarOperand(node: Ast, allowParameter: boolean): boolean {
  if (['CXXBoolLiteralExpr', 'CXXNullPtrLiteralExpr', 'IntegerLiteral', 'CharacterLiteral', 'FloatingLiteral'].includes(node.kind || '')) return true
  if (!ordinaryScalar(canonicalType(node))) return false
  if (node.kind === 'DeclRefExpr') return allowParameter && node.referencedDecl?.kind === 'ParmVarDecl'
  return !!(node.inner?.length === 1 && (node.kind === 'ParenExpr' || node.kind === 'ImplicitCastExpr' &&
    ['NoOp', 'LValueToRValue', 'NullToPointer', 'IntegralCast', 'IntegralToBoolean', 'PointerToBoolean',
      'FloatingCast', 'IntegralToFloating', 'FloatingToIntegral'].includes(node.castKind)) && passiveScalarOperand(node.inner[0], allowParameter))
}
const simpleFieldInitializerKinds = new Set([
  'ImplicitCastExpr', 'ParenExpr', 'CallExpr', 'DeclRefExpr', 'IntegerLiteral',
  'FloatingLiteral', 'CharacterLiteral', 'StringLiteral', 'CXXBoolLiteralExpr', 'CXXNullPtrLiteralExpr',
])

const pointeeType = (type: string) => /^(.*?)\s*\*\s*(?:const\s*)?$/.exec(type)?.[1]
  .replace(/^(?:(?:const|volatile|struct|class)\s+)*/, '').trim() || ''

function beforeUpcast(input: Ast): Ast {
  let node = input
  while (node.inner?.length === 1 && (node.kind === 'ParenExpr' ||
    (['ImplicitCastExpr', 'CXXStaticCastExpr'].includes(node.kind || '') && ['DerivedToBase', 'NoOp'].includes(node.castKind)))) {
    node = node.inner[0]
  }
  return node
}

// Clang can omit the name of a dependent reference. Strip only a balanced trailing
// template argument list before looking for its qualifier (T::f<other::X>).
function dependentSpelling(spelling: string, declared?: string) {
  let prefix = spelling.trim()
  let argumentsText: string | undefined
  if (prefix.endsWith('>') && !declared?.startsWith('operator')) {
    let depth = 0
    for (let i = prefix.length - 1; i >= 0; i--) {
      if (prefix[i] === '>') depth++
      else if (prefix[i] === '<' && --depth === 0) {
        argumentsText = prefix.slice(i)
        prefix = prefix.slice(0, i).trimEnd()
        break
      }
    }
  }
  // UnresolvedMemberExpr may omit the name even for an explicitly written
  // operator. Keep the spelling distinct from the resolved declaration.
  const op = /\boperator\s*(?:\(\s*\)|\[\s*\])$/.exec(prefix)?.[0]
  const name = declared || op?.replace(/\s+/g, '') || /([A-Za-z_]\w*)$/.exec(prefix)?.[1] || '_'
  const suffix = op || name
  const before = prefix.endsWith(suffix) ? prefix.slice(0, -suffix.length).replace(/\btemplate\s*$/, '').trimEnd() : ''
  const qualifier = before.endsWith('::') ? before.slice(0, -2).trimEnd() : undefined
  return { name, qualifier, argumentsText }
}

/** Prove that the block returns a scalar value or void and no block-local storage escapes. */
function hasTrivialStatementLifetime(root: Ast): boolean {
  if (root.valueCategory !== 'prvalue' || !(canonicalType(root) === 'void' || isArithmetic(canonicalType(root)))) return false
  const locals = new Set<string>()
  const addressed = new Set<string>()
  const pending = [{ node: root, takingAddress: false }]
  while (pending.length) {
    const { node, takingAddress } = pending.pop()!
    if (!trivialStatementKinds.has(node.kind || '')) return false
    const children = node.inner || []
    if (node.kind === 'VarDecl') {
      if (!node.id || !isArithmetic(canonicalType(node)) || node.storageClass || node.tls) return false
      locals.add(node.id)
    }
    if (takingAddress && node.kind === 'DeclRefExpr') {
      if (!node.referencedDecl?.id) return false
      addressed.add(node.referencedDecl.id)
    }
    // An lvalue argument could bind to a reference parameter that outlives the block.
    if (node.kind === 'CallExpr' && (node.valueCategory !== 'prvalue' ||
        !(canonicalType(node) === 'void' || isArithmetic(canonicalType(node))) ||
        children.slice(1).some(arg => arg.valueCategory !== 'prvalue'))) return false
    const address = takingAddress || (node.kind === 'UnaryOperator' && node.opcode === '&')
    for (const child of children) pending.push({ node: child, takingAddress: address })
  }
  return ![...addressed].some(id => locals.has(id))
}

export interface ClangUastOptions {
  sourcefile: string
  language: 'c' | 'cpp'
  /** Project top-level C declarations for the private call graph consumer. */
  leanGraph?: boolean
  languageVersion?: string
  raw: string
  sourceMap: SourceSegment[]
  resolveConstants?: ConstantResolver
  resolveScalarLayout?: () => Promise<ScalarLayout | undefined>
  validated?: boolean
  originalSourcefile?: string
  retainedRanges?: Array<{ begin: number; end: number }>
}

export class ClangUastConverter {
  private readonly scalarWidths: { node: any; type: string; use: 'size' | 'byteCast' | 'integer' | 'counter' }[] = []
  private readonly byteFields = new Set<string>()
  private readonly integerFields = new Set<string>()
  private readonly pendingByteCasts: { node: any; type: string; field: string }[] = []
  private implicitArrayBudget = 4096
  private caseRangeBudget = 4096
  private coordinates: RawCoordinates
  private bytes: Buffer
  private physicalSource?: string
  private unsupported = new Map<string, number>()
  private readonly body: any[] = []
  private readonly functionOffsets = new Map<string, number>()
  private readonly arrayExtents = new Map<string, { declarationId: string; dimension: number }>()
  private readonly templateTargets = new Map<string, TemplateTarget>()
  private readonly recordFields = new Map<string, Array<string | undefined>>()
  private readonly fieldsByDeclaration = new Map<string, Array<string | undefined>>()
  private readonly anonymousFields = new Map<string, string>()
  private readonly externalFieldSites = new Map<string, FieldSite>()
  private readonly externalLayouts = new Map<string, Array<string | undefined> | null>()
  private readonly unnamedLayouts = new Map<string, Array<string | undefined> | null>()
  // The value identifies a single, compiler-confirmed nonvirtual instance
  // method. Fields, overload sets and methods requiring dispatch have no value.
  private readonly recordMembers = new Map<string, Map<string, string | undefined>>()
  private readonly scalarFields = new Map<string, Set<string>>()
  private readonly hiddenFieldNames = new Map<string, string>()
  private readonly unionSlots = new Map<string, string>()
  private readonly referenceFieldIds = new Set<string>()
  private readonly fixedVirtuals = new Set<string>()
  private readonly virtualMethods = new Map<string, Map<string, VirtualTarget | undefined>>()
  private readonly virtualDefinitions: VirtualSlot[] = []
  private readonly virtualCallbacks = new Map<string, Map<string, string>>()

  private readonly callbackInitializers = new Map<string, { index: number; arity: number }>()

  private readonly directBases = new Map<string, string>()
  private readonly recordConstructors = new Map<string, Map<string, string | undefined>>()
  private readonly aliasRecords = new Map<string, string>()
  private readonly constructorSymbols = new Map<string, Map<string, string | undefined>>()
  private readonly constructorBodies = new Set<string>()
  private readonly callbackConstructors = new Set<string>()

  private readonly callbackFields = new Map<string, string>()

  private readonly scalarOnlyConstructors = new Set<string>()
  private readonly methodDeclarations = new Map<
    string,
    {
      owner: string
      symbol: string
      direct: boolean
      staticallyBound: boolean
      staticMember: boolean
      conversion?: boolean
      callbackFamily?: string
      virtualSlot?: VirtualSlot
    }
  >()

  private readonly recordRoots = new Map<string, string>()
  private readonly importedRecords = new Map<string, string>()
  private readonly destruction = new Map<string, Destruction>()
  private readonly zeroFields = new Map<string, Array<{ name: string; type: string }>>()
  private readonly trivialDefaults = new Set<string>()
  private readonly emptyImplicitDefaults = new Set<string>()
  private readonly implicitMemberDefaults = new Map<string, {
    signature: string; fields: Array<{ name: string; type: string; value: DefaultValue }>
  }>()
  private readonly enumValues = new Map<string, string>()
  private readonly enumTypes = new Set<string>()
  private readonly unnamedParameters = new Map<string, string>()
  private readonly labels = new Map<string, string>()
  private readonly records = new Map<string, { ast: any; scopes: string[]; inTemplate?: boolean }>()
  private readonly parameterDefaults = new Map<string, Array<DefaultValue | undefined>>()
  private readonly fieldDefaults = new Map<string, DefaultValue & { name?: string }>()
  private readonly pendingDefaultFieldNames: { key?: string; property: any }[] = []
  private readonly accessorOwnerFields = new Map<string, Set<string>>()
  private readonly baseStorageFields = new Map<string, Set<string>>()
  private readonly fieldlessRoots = new Set<string>()
  private readonly subscriptFields = new Map<string, string>()
  private readonly forwardedArrayFields = new Map<string, { field: string; subscript: string }>()
  private readonly vectorMembers = new Map<string, string>()
  private readonly vectorAccessors = new Map<string, { field: string; method: string }>()
  private readonly forwardedConstViews = new Map<string, string>()
  private readonly indexMembers = new Set<string>()
  private readonly indexGetters = new Map<string, { field: string; type: string }>()
  private readonly projectedVectors = new Map<string, { field: string; getter: string; subscript: string; type: string }>()
  private readonly nestedSubscripts = new Map<string, { owner: string; method: string }>()
  private readonly rowViews = new Map<string, string>()
  private readonly storageAccessors = new Map<string, { field: string; index?: StorageIndex; row?: number; view?: string }>()
  private readonly storageCalls: { call: any; id: string }[] = []
  private readonly receiverReferences = new Set<string>()
  private readonly transparentDerived = new Set<string>()
  // Array deleters may replace T* with a user-defined pointer whose subscript
  // has arbitrary semantics. Only trust a proven raw-pointer field by decl ID.
  private readonly rawArrayOwners = new Set<string>()
  private readonly systemSubscripts = new Set<string>()
  private readonly sequenceElements = new Map<string, string>()
  private readonly sequenceCandidates = new Map<string, string>()
  private readonly stringMethods = new Map<string, string>()
  private readonly subscriptCalls: {
    call: any; conversion?: string; signedBits?: number; booleanIndex?: boolean
    map?: ReturnType<typeof mapAccess>; lvalue: boolean
  }[] = []
  private readonly operatorCalls: { call: any; id: string; storageCandidate: boolean }[] = []
  private readonly methodReferences: any[] = []
  private readonly methodCalls: { call: any; id: string; storage: 'direct' | 'indexed' | undefined }[] = []
  private readonly referenceAssignments: any[] = []
  private readonly elementReferences: any[] = []
  private readonly identityReferences = new Set<string>()
  private readonly scalarFieldIds = new Set<string>()
  private readonly referenceResults = new Map<string, ReferenceOrigin>()
  private readonly forwardedReferences = new Map<string, { definition: any; ids: string[] }[]>()
  private readonly arrayResults = new Map<string, { base: number; index: number }>()
  private readonly arrayResultCalls: Array<{ id: string; call: any }> = []
  private readonly constantMethods = new Map<string, { type: string; value: number | boolean } | { type: string; constantId: string }>()
  private readonly constantAliases = new Map<string, string>()
  private readonly constantLiterals = new Map<string, boolean | number>()
  private readonly seenVariableDefinitions = new Set<string>()
  // Bound proofs are keyed by Clang declaration, never by spelling. Keep
  // the original bound expression in the tree, including its reference.
  private readonly literalArrayBounds = new Map<string, number>()

  private readonly variableTemplates = new Map<string, { declaration: any; initializer: Ast; type: string }>()
  private readonly explicitDefinitions: any[] = []

  private readonly templateReferences: Array<{ id: string; expression: any; read: boolean }> = []
  private bindingSequence = 0
  private readonly instantiatedPackSizes = new WeakMap<Ast, number>()
  private lastUsing?: { offset: number; targets: Ast[] }
  private readonly pendingDefaults: Array<{ arguments: any[]; index: number; key: string; context: Context; parameterIndex: number }> = []
  private readonly labelOffsets = new Map<string, number>()
  // Field descriptors in _meta are read-only until JSON expands them into
  // independent objects. Do not share ordinary UAST children or their IDs.
  private readonly graphFieldTypes = new Map<string, any>()

  constructor(private options: ClangUastOptions, sourceBytes = Buffer.from(options.raw),
    coordinates = new RawCoordinates(sourceBytes)) {
    this.coordinates = coordinates
    this.bytes = sourceBytes
  }

  /** Direct source AST offsets are relative to the physical file of each declaration. */
  useSource(options: ClangUastOptions, coordinates: RawCoordinates, bytes: Buffer, unsupported = this.unsupported): void {
    this.options = options
    this.coordinates = coordinates
    this.bytes = bytes
    this.unsupported = unsupported
    const first = options.sourceMap[0]
    this.physicalSource = options.sourceMap.length === 1 && first.generatedStartLine === 1 &&
      first.origin.line === 1 && !first.origin.system && first.origin.file === options.sourcefile &&
      first.origin.physicalFile === options.sourcefile ? options.sourcefile : undefined
  }

  private offset(location: any): number | undefined {
    // The project plugin sends statement starts as offsets and ends as
    // [offset, token length, optional macro flag]. Synthetic ranges can reuse
    // an end point as their start (for instance, a member name).
    const value = typeof location === 'number' ? location : Array.isArray(location) ? location[0] :
      location?.expansionLoc?.offset ?? location?.offset
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined
  }

  private begins(node: Ast): number | undefined {
    return this.offset(node.range?.begin) ?? this.offset(node.loc)
  }

  includesDeclaration(node: Ast): boolean {
    const offset = this.begins(node)
    if (offset === undefined) return false
    const origin = mapOrigin(this.options.sourceMap, this.coordinates.lineAt(offset))
    return !!origin && ((!origin.system && !origin.file.startsWith('<')) || origin.physicalFile === this.options.originalSourcefile || !!this.options.retainedRanges?.some(range => offset >= range.begin && offset < range.end))
  }

  private attach(value: any, node: Ast): any {
    const start = this.begins(node)
    const final = node.range?.end?.expansionLoc ?? node.range?.end
    const end = this.offset(final)
    if (start !== undefined) {
      const position = this.coordinates.location(start)
      value.loc = { sourcefile: this.options.sourcefile, start: position,
        end: this.coordinates.location(end === undefined ? start : end + (Array.isArray(final) ? final[1] : final?.tokLen || 0)) }
      value._meta = { ...value._meta, clang: { kind: node.kind, id: node.id, type: node.type?.qualType, mangledName: node.mangledName }, originalColumnKnown: false }
      // An arithmetic result may retain a local typedef as its spelling.
      // Preserve the spelling for diagnostics and the compiler's integer
      // type (including volatile) for evaluation. Never infer from a name.
      const resolved = node.type?.desugaredQualType
      if (resolved && resolved !== node.type.qualType &&
          /^(?:const )?(?:volatile )?(?:unsigned )?(?:short|int|long|long long)$/.test(resolved) &&
          /^(?:BinaryExpression|UnaryExpression|MemberAccess|Identifier|CastExpression|CallExpression|AssignmentExpression|DereferenceExpression)$/.test(value.type))
        value._meta.clang.integerType = resolved
      if (this.physicalSource && position.line >= 1 && position.line <= this.options.sourceMap[0].generatedEndLine) {
        value._meta.originalLocation = { sourcefile: this.physicalSource, physicalFile: this.physicalSource, start: { line: position.line } }
      } else {
        const origin = mapOrigin(this.options.sourceMap, position.line, position.column)
        if (origin) value._meta.originalLocation = { sourcefile: origin.file, physicalFile: origin.physicalFile, start: { line: origin.line } }
      }
    }
    return value
  }

  private text(node: Ast): string {
    const start = this.begins(node)
    const point = node.range?.end
    const end = this.offset(point)
    // A macro's expansion token contributes to its displayed extent, but
    // Clang supplies no physical spelling length on the outer macro location.
    const spellingLength = Array.isArray(point) ? (point[2] ? 0 : point[1]) : point?.tokLen || 0
    return start === undefined || end === undefined ? '' : this.bytes.subarray(start, end + spellingLength).toString('utf8')
  }

  /** AST JSON omits the evaluated SourceLocExpr. Recover only explicit
   * calls whose tokens are in this body. Declaration defaults depend on
   * the caller, and preprocessing cannot recover an original column. */
  private directSourceSite(node: Ast, context: Context) {
    const { begin, end } = node.range || {}
    if (this.physicalSource || !context.bodyRange || context.defaultStack?.length || context.aggregateFieldDefault ||
        node.valueCategory !== 'prvalue' || node.containsErrors || node.isValueDependent ||
        begin?.expansionLoc || end?.expansionLoc || begin?.tokLen !== 14 || end?.tokLen !== 1 ||
        !Number.isSafeInteger(begin.offset) || !Number.isSafeInteger(end.offset) || end.offset < begin.offset ||
        begin.offset < context.bodyRange[0] || end.offset > context.bodyRange[1]) return
    const token = /^__builtin_(FILE|LINE)[ \t]*\([ \t]*\)$/.exec(this.text(node))
    if (!token) return
    const loc = this.coordinates.presumedSite(this.options.sourceMap, begin.offset)
    if (!loc || (begin.presumedLine !== undefined && begin.presumedLine !== loc.line) ||
        (begin.presumedFile !== undefined && begin.presumedFile !== loc.file)) return
    if (token[1] === 'LINE' && canonicalType(node) === 'unsigned int') return { kind: 'line', value: loc.line }
    if (token[1] === 'FILE' && (canonicalType(node) === 'const char *' ||
        this.options.language === 'c' && canonicalType(node) === 'char *')) return { kind: 'file', value: loc.file }
  }

  private identifier(name: string, node: Ast, declarationId?: string): any {
    const located = node.loc ? { ...node, range: { begin: node.loc, end: node.loc } } : node
    const anonymous = declarationId && this.anonymousFields.get(declarationId)
    const storage = anonymous || (declarationId && this.hiddenFieldNames.get(declarationId))
    const id: any = this.attach(UAST.identifier(storage || name), located)
    // A generated local has no token of its own. Its borrowed position can
    // coincide with a function name in the compiler's reference index.
    if (!declarationId && name.startsWith('<') && name.endsWith('>')) id._meta = { ...id._meta, clangSynthetic: true }
    if (declarationId) {
      id._meta.clangDeclarationId = declarationId
      if (storage) id._meta.clangFieldSpelling = anonymous ? '' : name
      const field = this.callbackFields.get(declarationId)
      if (field) {
        id._meta.clangCallbackField = field
        const init = this.callbackInitializers.get(declarationId)
        if (init) id._meta.clangCallbackInitializer = init
      }
    }
    return id
  }

  private type(spelling = ''): any {
    const text = spelling.trim()
    let result: any
    const functionPointer = functionPointerPattern.exec(text)
    const array = /^(.*?)((?:\[\d*\])+)$/.exec(text)
    const pointer = /^(.*?)\*\s*(?:(?:const|volatile|restrict)\s*)*$/.exec(text)
    if (functionPointer) {
      const parameters: string[] = []
      let start = 0, depth = 0
      const args = functionPointer[2]
      for (let index = 0; index <= args.length; index++) {
        const character = args[index]
        if ('(<['.includes(character || '\0')) depth++
        if (')>]'.includes(character || '\0')) depth--
        if (index === args.length || (character === ',' && depth === 0)) {
          const parameter = args.slice(start, index).trim()
          if (parameter && parameter !== 'void' && parameter !== '...') parameters.push(parameter)
          start = index + 1
        }
      }
      result = UAST.pointerType(UAST.identifier('pointer'), UAST.funcType(UAST.identifier('function'), [], parameters.map(parameter => this.type(parameter)), [this.type(functionPointer[1])]))
      result.kind = 'pointer'
    } else if (array) {
      result = this.type(array[1])
      const dimensions = [...array[2].matchAll(/\[(\d*)\]/g)].map(match => match[1])
      for (const dimension of dimensions.reverse()) result = UAST.arrayType(UAST.identifier('array'), result, null, dimension ? UAST.literal(Number(dimension), 'number') : null)
    } else if (pointer) {
      result = UAST.pointerType(UAST.identifier('pointer'), this.type(pointer[1]))
      result.kind = 'pointer'
    } else if (/&&?$/.test(text)) {
      result = this.type(text.replace(/&&?$/, ''))
      result._meta.clangReference = text.endsWith('&&') ? 'rvalue' : 'lvalue'
    } else if (text === 'void') result = UAST.voidType()
    else if (/^(?:const |volatile |restrict )*(?:unsigned |signed )?(?:char|short|int|long|float|double|bool|_Bool)(?:\s+long|\s+int|\s+double)?$/.test(text)) {
      const base = text.replace(/\b(?:const|volatile|restrict)\b/g, '').trim()
      result = UAST.primitiveType(UAST.identifier(base))
      result.kind = /bool|_Bool/.test(base) ? 'boolean' : /char/.test(base) ? 'string' : 'number'
    } else if (!text || text === 'auto' || text.includes('(lambda at ')) result = UAST.dynamicType()
    else result = UAST.scopedType(UAST.identifier(text.replace(/^(?:(?:const|volatile|restrict)\s+)*/, '').replace(/^(?:struct|class|union|enum)\s+/, '')), null)
    result._meta = { ...result._meta, clangType: text }
    return result
  }

  private flatten(nodes: any[]): any[] {
    return nodes.flatMap(node => !node ? [] : node.type === 'Sequence' && !node._meta?.gnuStatementExpression && !node._meta?.gnuAsm && !node._meta?.clangDelete && !node._meta?.clangArrayCopy ? this.flatten(node.expressions) : [node])
  }

  private declarations(nodes: Ast[], context: Context): any[] {
    const retained = []
    let unnamed: Ast | undefined
    for (const node of nodes) {
      // Plain Clang JSON lacks the record ID on InitListExpr. A nested
      // unnamed definition starts at the same token as its owning field.
      if (unnamed?.id && node.kind === 'FieldDecl' && this.begins(node) !== undefined &&
          this.begins(node) === this.begins(unnamed)) {
        const type = canonicalType(node), fields = this.fieldsByDeclaration.get(unnamed.id)
        if (fields && /\((?:anonymous|unnamed) (?:struct |union )?at /.test(type)) {
          const prior = this.unnamedLayouts.get(type)
          this.unnamedLayouts.set(type, prior === undefined || prior === fields ? fields : null)
        }
      }
      unnamed = !node.name && node.completeDefinition &&
        (node.kind === 'RecordDecl' || node.kind === 'CXXRecordDecl') ? node : undefined
      if (node.kind === 'UsingShadowDecl') this.indexImportedRecord(node, context.scopes)
      else if ((!node.isImplicit || node.id && this.anonymousFields.has(node.id)) && this.includesDeclaration(node))
        retained.push(this.visit(node, context))
      else if (
        node.kind === 'CXXMethodDecl' &&
        node.isImplicit &&
        node.isUsed &&
        node.name === 'operator=' &&
        node.explicitlyDefaulted === 'default' &&
        node.inner?.some((child) => child.kind === 'CompoundStmt') &&
        this.includesDeclaration(node)
      ) {
        // This is the body materialized by Clang for a used copy/move
        // assignment. Its base and member assignments may call user code.
        // Skip implicit prototypes and deleted or unevaluated operators.
        const definition = this.visit(node, context)
        definition._meta.clangImplicitAssignment = true
        retained.push(definition)
      }
    }
    return this.flatten(retained)
  }

  private expression(node: Ast | undefined, context: Context): any {
    const result = node ? this.visit(node, context) : null
    if (result && UAST.isExpression(result)) return result
    if (node && result?.type !== 'Noop') {
      const kind = 'expression_lowering_' + node.kind
      this.unsupported.set(kind, (this.unsupported.get(kind) || 0) + 1)
    }
    return this.attach(UAST.noop(), node || {})
  }

  private statement(node: Ast | undefined, context: Context): any {
    const result = node ? this.visit(node, context) : UAST.noop()
    if (!result) return UAST.noop()
    return UAST.isExpression(result) && !UAST.isStatement(result) ? this.attach(UAST.expressionStatement(result), node!) : result
  }

  /** Clang JSON omits the implicit destructor calls at the end of a block.
   * Register cleanup only after a successful initialization. Nest finalizers
   * in reverse declaration order so a return or throw also exits the scopes. */
  private compound(node: Ast, children: Ast[], context: Context): any {
    const body = this.flatten(children.map(child => this.statement(child, context)))
    if (!context.cppBindings || !this.destruction.size) return this.attach(UAST.scopedStatement(body), node)
    let cleanups: Map<string, { declaration: Ast; record: Destruction }> | undefined
    for (const child of children) {
      if (child.kind !== 'DeclStmt') continue
      for (const decl of child.inner || []) {
        if (decl.kind !== 'VarDecl' || !decl.id || !decl.name || decl.storageClass || decl.isImplicit ||
            decl.tls || decl.nrvo || decl.inner?.length !== 1 ||
            !['InitListExpr', 'CXXConstructExpr'].includes(decl.inner[0].kind || '')) continue
        const type = canonicalType(decl).replace(/^const /, '')
        if (ordinaryScalar(type) || /[&\]]$/.test(type)) continue
        const record = this.destructionRecord(type, context)
        if (!record?.method?.id || !record.method.name || record.trivial || record.implicitBody ||
            record.hasBases || !record.simpleMembers || !/\bnoexcept(?:\(true\))?$/.test(canonicalType(record.method))) continue
        cleanups ??= new Map()
        cleanups.set(decl.id, { declaration: decl, record })
      }
    }
    if (cleanups) {
      for (let i = body.length - 1; i >= 0; i--) {
        const item = body[i]
        const cleanup = item.type === 'VariableDeclaration' && cleanups.get(item.id?._meta?.clangDeclarationId)
        if (!cleanup) continue
        const { declaration, record } = cleanup
        const method = record.method!
        const end = { range: { begin: node.range?.end, end: node.range?.end } }
        const receiver = this.identifier(declaration.name!, end, declaration.id)
        const member = this.attach(UAST.memberAccess(receiver, this.identifier(method.name!, end, method.id), false), end)
        member._meta.clangDestructorOwner = record.owner
        member._meta.clangDestructorSymbol = method.mangledName
        const call = this.attach(UAST.callExpression(member, []), end)
        call._meta.clangAutomaticDestructor = declaration.id
        const finalizer = this.attach(UAST.expressionStatement(call), end)
        const rest = body.splice(i + 1)
        body.push(rest.length
          ? this.attach(UAST.tryStatement(this.attach(UAST.scopedStatement(rest), declaration), [], finalizer), declaration)
          : finalizer)
      }
    }
    return this.attach(UAST.scopedStatement(body), node)
  }

  /** Clang can defer a whole paren-list even when the destination is already a scalar. */
  private directInitializer(node: Ast | undefined, declaration: Ast, context: Context): any {
    if (node?.kind !== 'ParenListExpr') return this.expression(node, context)
    const operands = node.inner || []
    const target = canonicalType(declaration).replace(/\s+const$/, '')
    const pointer = target.endsWith('*') && !target.endsWith('::*')
    if (!/\bvolatile\b/.test(target)) {
      if (!operands.length && (pointer || isArithmetic(target))) return this.attach(this.zeroScalar(target), node)
      if (operands.length === 1) {
        const arg = operands[0]
        const source = canonicalType(arg)
        if (pointer && (arg.kind === 'CXXNullPtrLiteralExpr' || arg.kind === 'IntegerLiteral' && arg.value === '0')) {
          return this.attach(UAST.literal(null, 'null'), arg)
        }
        const enumValue = arg.referencedDecl?.kind === 'EnumConstantDecl'
        // Newer Clang omits desugaredQualType on a field whose enum belongs to this class.
        if (enumValue && declaration.kind === 'FieldDecl' && source === [...context.scopes, target].join('::'))
          return this.expression(arg, context)
        if (source === target && (pointer || isArithmetic(target) || enumValue)) return this.expression(arg, context)
        if (isArithmetic(target) && isArithmetic(source) && !/\bvolatile\b/.test(source)) {
          return this.attach(UAST.castExpression(this.expression(arg, context), this.type(target)), node)
        }
      }
    }
    return this.expression(node, context)
  }

  /** Clang supplies a placeholder for the exception object only at this
   * position. Do not turn other opaque expressions into exception reads. */
  private catchInput(parameter?: Ast): Context['catchInput'] {
    if (parameter?.kind !== 'VarDecl' || !parameter.id || !parameter.type?.qualType) return
    const values = parameter.inner?.filter(n => !n.kind?.endsWith('Attr'))
    const copy = values?.[0]
    if (values?.length !== 1 || copy?.kind !== 'CXXConstructExpr' || copy.constructionKind !== 'complete' ||
        !copy.ctorType?.qualType || copy.inner?.length !== 1 ||
        scalarValueType(copy) !== scalarValueType(parameter)) return
    let operand = copy.inner[0]
    if (operand.kind === 'ImplicitCastExpr' && operand.castKind === 'NoOp' &&
        operand.valueCategory === 'lvalue' && operand.inner?.length === 1) operand = operand.inner[0]
    if (operand.kind !== 'OpaqueValueExpr' || operand.inner?.length || operand.valueCategory !== 'lvalue' ||
        scalarValueType(operand) !== scalarValueType(copy)) return
    return { operand, declarationId: parameter.id, constructorType: copy.ctorType.qualType }
  }

  private variable(node: Ast, context: Context): any {
    if (context.bodyRange && (node.kind === 'ParmVarDecl' || node.kind === 'FieldDecl'))
      context = { ...context, bodyRange: undefined }
    const values = (node.inner || []).filter(child => !child.kind?.endsWith('Attr'))
    const initializer = node.isBitfield && !node.hasInClassInitializer ? undefined : values.at(-1)
    if (context.cppBindings && this.virtualMethods.size && node.kind === 'VarDecl' && node.id && !node.storageClass && initializer) {
      const locals = context.cppBindings
      const declared = canonicalType(node)
      let exact: string | undefined
      // A local value has its declared dynamic type. A reference to that same
      // object keeps the type across a non-virtual base conversion. Never infer
      // it from a reference parameter, a pointer, or an arbitrary factory.
      if (declared.endsWith(' &')) {
        const input = beforeUpcast(initializer)
        if (input.kind === 'DeclRefExpr') exact = locals.exactReceivers?.get(input.referencedDecl?.id)
      } else if (initializer.kind === 'CXXConstructExpr' || initializer.kind === 'InitListExpr') {
        const type = declared.replace(/^const /, '')
        if (this.virtualMethods.get(type)?.size && !context.localTypes?.has(type) && !context.localTypes?.has('*')) exact = type
      }
      if (exact) (locals.exactReceivers ??= new Map()).set(node.id, exact)
    }
    if (
      node.kind === 'VarDecl' &&
      node.id &&
      initializer &&
      /^const (?:unsigned )?(?:int|long|long long)$/.test(canonicalType(node)) &&
      scalarValueType(node) === canonicalType(initializer)
    ) {
      const value = this.enumConstant(initializer)
      if (value !== undefined && value >= 0n && value <= 0xffffn) this.literalArrayBounds.set(node.id, Number(value))
    }
    if (node.isBitfield && !node.name) {
      const padding: any = this.attach(UAST.noop(), node)
      padding._meta.bitfield = { unnamed: true, width: this.expression(values[0], context), type: this.type(node.type?.qualType) }
      return padding
    }
    if (node.kind === 'VarDecl' && !node.storageClass && node.id && initializer && context.fixedPointers &&
        /\*\s*const$/.test(canonicalType(node))) {
      const original = beforeUpcast(initializer)
      const source = this.destructionRecord(pointeeType(canonicalType(original)), context)
      if (source && (source.final || original.kind === 'CXXNewExpr' && !original.isArray)) {
        context.fixedPointers.set(node.id, source)
      }
    }
    const decl = UAST.variableDeclaration(this.identifier(node.name || this.unnamedParameters.get(node.id || '') || '_', node, node.id),
      initializer ? this.directInitializer(initializer, node, context) : null, false, this.type(node.type?.desugaredQualType || node.type?.qualType))
    const result: any = this.attach(decl, node)
    if (node.kind === 'ParmVarDecl') {
      result._meta.isParameter = true
      // A const reference can observe changes made through a different alias.
      // It only shares storage if the argument proves a direct lvalue binding.
      const type = canonicalType(node)
      if (type.endsWith('&') && !type.endsWith('&&')) {
        const referred = type.slice(0, -1).trim()
        const bare = withoutTopConst(referred)
        if (ordinaryScalar(bare)) {
          if (bare === referred) result._meta.clangWritableReference = true
          else result._meta.clangReadOnlyReference = true
        }
      }
    }
    if (/&&?$/.test(node.type?.qualType || '')) result._meta.reference = node.type.qualType.endsWith('&&') ? 'rvalue' : 'lvalue'
    // A local reference to an element keeps the location selected here. A
    // conversion temporary, proxy returned by value or ordinary copy does not.
    if (context.inFunction && node.kind === 'VarDecl' && node.id && !node.storageClass && !node.tls &&
        result._meta.reference === 'lvalue' && initializer?.valueCategory === 'lvalue' &&
        !/\bvolatile\b/.test(canonicalType(node)) && ordinaryScalar(scalarValueType(initializer))) {
      const bound = scalarLvalue(initializer)
      if (bound?.kind === 'ArraySubscriptExpr' && result.init?.type === 'MemberAccess' && result.init.computed)
        result._meta.clangElementReference = true
      // Preserve the distinction between binding an existing scalar lvalue
      // and a temporary created by a conversion. The actual object is dynamic.
      if (bound && withoutTopConst(canonicalType(node).slice(0, -1).trim()) === withoutTopConst(canonicalType(bound)) &&
          ((bound.kind === 'MemberExpr' && result.init?.type === 'MemberAccess' && !result.init.computed) ||
           (bound.kind === 'UnaryOperator' && result.init?.type === 'DereferenceExpression') ||
           (bound.kind === 'DeclRefExpr' && result.init?.type === 'Identifier' &&
            (bound !== initializer || bound.referencedDecl?.type?.qualType?.endsWith('&')))))
        result._meta.clangStorageReference = true
      if (['CallExpr', 'CXXOperatorCallExpr', 'CXXMemberCallExpr'].includes(bound?.kind || '') && result.init?.type === 'CallExpression')
        this.elementReferences.push(result)
    }
    // An lvalue reference to a local scalar shares storage. Keep the declaration
    // for source navigation, and identify the storage on subsequent reads/writes.
    if (context.cppBindings && node.kind === 'VarDecl' && node.id && !node.storageClass &&
        result._meta.reference === 'lvalue' && initializer?.kind === 'DeclRefExpr' &&
        ordinaryScalar(canonicalType(initializer)) &&
        canonicalType(node).slice(0, -1).trim() === canonicalType(initializer) &&
        !initializer.referencedDecl?.type?.qualType?.endsWith('&') &&
        stableBindingOwner(context.cppBindings, initializer, [node])) {
      const aliases = context.cppBindings.aliases ??= new Map()
      aliases.set(node.id, { owner: initializer })
      result._meta.clangReferenceTarget = initializer.referencedDecl.id
    }
    if (node.storageClass) result._meta.storage = [node.storageClass]
    if (node.isBitfield) result._meta.bitfield = { width: this.expression(values[0], context) }
    if (context.scopes.length && !context.inFunction && node.kind === 'VarDecl') {
      result._meta.namespace = context.scopes.join('::')
      result._meta.qualifiedName = [...context.scopes, node.name].join('::')
    }
    return result
  }

  private lowerSimpleBackedges(body: Ast): Ast {
    if (this.options.language !== 'c' || body.kind !== 'CompoundStmt') return body
    if (!body.inner?.some(node => node.kind === 'LabelStmt' && node.declId && node.inner?.[0])) return body
    const top = [...body.inner]
    const nodes = (roots: Ast[]): Ast[] => {
      const pending = [...roots], result: Ast[] = []
      while (pending.length) { const node = pending.pop()!; result.push(node); pending.push(...(node.inner || [])) }
      return result
    }
    const all = nodes([body])
    for (let index = 0; index < top.length; index++) {
      const label = top[index]
      if (label.kind !== 'LabelStmt' || !label.declId || !label.inner?.[0]) continue
      if (all.filter(node => node.kind === 'GotoStmt' && node.targetLabelDeclId === label.declId).length !== 1) continue
      for (let end = index + 1; end < top.length; end++) {
        const branch = top[end], parts = branch.inner || []
        const jump = parts[1]?.kind === 'CompoundStmt' && parts[1].inner?.length === 1 ? parts[1].inner[0] : parts[1]
        if (branch.kind !== 'IfStmt' || branch.hasElse || parts.length !== 2 || jump?.kind !== 'GotoStmt' || jump.targetLabelDeclId !== label.declId) continue
        const statements = [label.inner[0], ...top.slice(index + 1, end)]
        if (nodes([...statements, parts[0]]).some(node => ['VarDecl', 'LabelStmt', 'GotoStmt', 'IndirectGotoStmt', 'AddrLabelExpr', 'BreakStmt', 'ContinueStmt', 'CaseStmt', 'DefaultStmt'].includes(node.kind || ''))) continue
        // With one backedge, no other entry and no scope/control transfers,
        // this region is exactly a post-test loop. General goto remains partial.
        if (all.some(node => node.kind === 'AddrLabelExpr' || node.kind === 'IndirectGotoStmt')) continue
        const range = { begin: label.range?.begin, end: branch.range?.end }
        top.splice(index, end - index + 1, { kind: 'DoStmt', range, yasaBackedge: label.name,
          inner: [{ kind: 'CompoundStmt', range, inner: statements }, parts[0]] })
        break
      }
    }
    return { ...body, inner: top }
  }

  private ownedArrayElement(receiver: Ast, element: string): boolean {
    if (!ordinaryScalar(element)) return false
    const type = canonicalType(receiver).replace(/^const /, '')
    const match = /^std::(?:__\w+::)?unique_ptr<(.+?)\[\](, .+)?>$/.exec(type)
    if (!match || match[1].trim() !== element) return false
    return !match[2] || (receiver.kind === 'MemberExpr' && this.rawArrayOwners.has(receiver.referencedMemberDecl))
  }

  /** On normal return, v.at(i), v[i] and v.operator[](i) denote the same
   * element. Keep the selected declaration for the library check in finish(). */
  private indexVectorElement(node: Ast, param: Ast, result: Ast): void {
    if (!node.id || !param.id || result.valueCategory !== 'lvalue' ||
        !ordinaryScalar(scalarValueType(result)) || !/^(?:unsigned )?(?:int|long|long long)$/.test(scalarValueType(param))) return
    const forward = result.kind === 'CXXConstCastExpr' && result.castKind === 'NoOp' && result.inner?.length === 1
    const call = forward ? result.inner![0] : result
    const bracket = call.kind === 'CXXOperatorCallExpr' && !forward
    if ((!bracket && call.kind !== 'CXXMemberCallExpr') || call.valueCategory !== 'lvalue' ||
        call.inner?.length !== (bracket ? 3 : 2) || scalarValueType(call) !== scalarValueType(result)) return
    const method = call.inner[0], argument = call.inner[bracket ? 2 : 1]
    const target = bracket ? this.calleeReference(method)
      : { kind: 'CXXMethodDecl', id: method.referencedMemberDecl, name: method.name }
    if (!target.id || target.kind !== 'CXXMethodDecl' ||
        (bracket ? target.name !== 'operator[]' : method.kind !== 'MemberExpr' || method.inner?.length !== 1)) return
    const receiver = arrayOperand(bracket ? call.inner[1] : method.inner?.[0])
    let index = arrayOperand(argument)
    if (!forward && index?.kind === 'ImplicitCastExpr' && index.castKind === 'IntegralCast') {
      // The signed input and size_type need not have the same signedness.
      // On the in-range path an equal-or-wider unsigned type preserves i.
      const ranks = ['int','long','long long']
      const target = scalarValueType(index)
      if (!target.startsWith('unsigned ') ||
          ranks.indexOf(target.slice(9)) < ranks.indexOf(scalarValueType(param).replace(/^unsigned /, ''))) return
      index = arrayOperand(index.inner?.[0])
    }
    if (index?.kind !== 'DeclRefExpr' || index.referencedDecl?.id !== param.id) return
    if (forward) {
      // The wrapper may drop const on the result, never on a different
      // object, shifted index, proxy, or user-defined conversion.
      if (!method.isArrow || receiver?.kind !== 'CXXStaticCastExpr' || receiver.castKind !== 'NoOp' ||
          receiver.inner?.length !== 1 || arrayOperand(receiver.inner[0])?.kind !== 'CXXThisExpr') return
      this.forwardedConstViews.set(node.id, target.id)
      if (node.previousDecl) this.forwardedConstViews.set(node.previousDecl, target.id)
      return
    }
    if ((target.name !== 'at' && target.name !== 'operator[]') || method.isArrow || receiver?.kind !== 'MemberExpr' || !receiver.name ||
        receiver.inner?.[0]?.kind !== 'CXXThisExpr' ||
        this.vectorMembers.get(receiver.referencedMemberDecl) !== scalarValueType(call)) return
    const path = { field: receiver.name, method: target.id }
    this.vectorAccessors.set(node.id, path)
    if (node.previousDecl) this.vectorAccessors.set(node.previousDecl, path)
  }

  /** A built-in integer offset may use several parameters. Do not look
   * through narrowing, side effects or a call to an overloaded operator. */
  private referenceOffset(input: Ast | undefined, params: Ast[], widen = false, depth = 0): boolean {
    const n = arrayOperand(input)
    if (!n || depth > 8) return false
    const type = scalarValueType(n)
    if (type !== 'int' && !(widen && /^(unsigned )?(int|long|long long)$/.test(type))) return false
    if (widen && n.kind === 'UnaryExprOrTypeTraitExpr' && n.name === 'sizeof') {
      const element = n.argType?.desugaredQualType || n.argType?.qualType ||
        (n.inner?.length === 1 ? canonicalType(n.inner[0]) : '')
      return isArithmetic(element) && ordinaryScalar(element)
    }
    if (smallIndex(n) !== undefined) return true
    if (n.kind === 'DeclRefExpr' && n.referencedDecl?.kind === 'ParmVarDecl' && n.referencedDecl.id)
      return params.some(p => p.id === n.referencedDecl.id && scalarValueType(p) === 'int')
    if (widen && n.inner?.length === 1) {
      const source = scalarValueType(n.inner[0])
      if ((n.kind === 'ImplicitCastExpr' && n.castKind === 'IntegralCast' && source === 'int') ||
          (n.kind === 'CXXFunctionalCastExpr' && n.castKind === 'NoOp' && type === source))
        return this.referenceOffset(n.inner[0], params, true, depth + 1)
    }
    return n.kind === 'BinaryOperator' && ['+', '-', '*'].includes(n.opcode) && n.inner?.length === 2 &&
      n.inner.every(x => this.referenceOffset(x, params, widen, depth + 1))
  }

  /** Follow a single chain of pointer initializers ending in return *ptr.
   * A byte view needs a second, dynamic proof of its unit and destination.
   * Never certify it as an unconditional indexed accessor. */
  private localPointee(body: Ast, params: Ast[]): 'typed' | 'byte-view' | undefined {
    const list = body.inner
    if (!list?.length || list.length > 9 || list.at(-1)?.kind !== 'ReturnStmt') return
    const result = arrayOperand(list.at(-1)?.inner?.[0])
    if (result?.kind !== 'UnaryOperator' || result.opcode !== '*' || result.valueCategory !== 'lvalue' ||
        !isArithmetic(canonicalType(result)) || !ordinaryScalar(canonicalType(result))) return
    const byte = /^(?:unsigned )?char \*$/
    const target = withoutTopConst(canonicalType(result)) + ' *'
    let previous: Ast | undefined
    let bytes = false
    const follow = (input: Ast | undefined, type: string): boolean => {
      let value = arrayOperand(input)
      if (!value || canonicalType(value) !== type) return false
      if (['CStyleCastExpr', 'CXXReinterpretCastExpr'].includes(value.kind || '') &&
          value.castKind === 'BitCast' && value.inner?.length === 1) {
        const from = canonicalType(value.inner[0])
        if (type !== target || !byte.test(from) || bytes) return false
        bytes = true
        value = arrayOperand(value.inner[0])
      }
      let depth = 0
      while (value?.kind === 'BinaryOperator' && ['+', '-'].includes(value.opcode)) {
        if (++depth > 8 || value.inner?.length !== 2 ||
            !this.referenceOffset(value.inner[1], params, byte.test(canonicalType(value)))) return false
        value = arrayOperand(value.inner[0])
      }
      if (value?.kind !== 'DeclRefExpr' || !value.referencedDecl?.id) return false
      const id = value.referencedDecl.id
      return previous ? id === previous.id : params.some(p => p.id === id && canonicalType(p).endsWith('*'))
    }
    for (const statement of list.slice(0, -1)) {
      const decl = statement.inner?.[0]
      if (statement.kind !== 'DeclStmt' || statement.inner?.length !== 1 || decl?.kind !== 'VarDecl' ||
          !decl.id || decl.storageClass || decl.tls || decl.inner?.length !== 1 ||
          !follow(decl.inner[0], withoutTopConst(canonicalType(decl)))) return
      previous = decl
    }
    if (follow(result.inner?.[0], target) && (previous || bytes)) return bytes ? 'byte-view' : 'typed'
  }

  /** Prove the storage origin here. The analyzer observes the return
   * expression once, when the concrete arguments are available. */
  private referenceOrigin(raw: Ast, params: Ast[], depth = 0): ReferenceOrigin | { callee: string } | undefined {
    if (depth > 8 || raw.valueCategory !== 'lvalue' || !ordinaryScalar(withoutTopConst(canonicalType(raw)))) return
    const expr = arrayOperand(raw)
    if (!expr || expr.valueCategory !== 'lvalue') return
    const parameter = (input?: Ast) => {
      const arg = arrayOperand(input)
      if (arg?.kind !== 'DeclRefExpr' || arg.referencedDecl?.kind !== 'ParmVarDecl' || !arg.referencedDecl.id) return
      return params.find(p => p.id === arg.referencedDecl.id)
    }
    const reference = (p?: Ast) => !!p && /[^&]&$/.test(canonicalType(p))
    const pointer = (p?: Ast) => !!p && canonicalType(p).endsWith('*')
    const index = (input?: Ast) => this.referenceOffset(input, params)
    const [a, b, c] = expr.inner || []
    if (expr.kind === 'DeclRefExpr' && reference(parameter(expr))) return 'parameter'
    if (expr.kind === 'MemberExpr' && this.scalarFieldIds.has(expr.referencedMemberDecl) &&
        (expr.isArrow ? pointer(parameter(a)) : reference(parameter(a)))) return 'field'
    if (expr.kind === 'ArraySubscriptExpr' && pointer(parameter(a)) && index(b)) return 'element'
    if (expr.kind === 'UnaryOperator' && expr.opcode === '*') {
      if (pointer(parameter(a))) return 'pointee'
      const sum = arrayOperand(a)
      if (sum?.kind === 'BinaryOperator' && sum.inner?.length === 2 && ['+', '-'].includes(sum.opcode)) {
        const [x, y] = sum.inner
        if ((pointer(parameter(x)) && index(y)) || (sum.opcode === '+' && pointer(parameter(y)) && index(x))) return 'pointee'
      }
    }
    if (expr.kind === 'ConditionalOperator' && a && b && c) {
      const test = parameter(a.castKind === 'IntegralToBoolean' ? a.inner?.[0] : a)
      if (test && /^(?:bool|int)$/.test(scalarValueType(test)) &&
          typeof this.referenceOrigin(b, params, depth + 1) === 'string' &&
          typeof this.referenceOrigin(c, params, depth + 1) === 'string') return 'conditional'
    }
    if (expr.kind === 'CallExpr' && a && b && !c && reference(parameter(b))) {
      const callee = this.calleeReference(a)
      if (callee.kind === 'FunctionDecl' && callee.id) return { callee: callee.id }
    }
  }

  /** Resolve a reference to a scalar field, array element or matrix cell. A row may expose its own
   * array through a conversion to a pointer, but a shifted pointer or an
   * overload with side effects is not an alias for the first element. */
  private indexStoragePath(node: Ast, body: Ast, params: Ast[]): void {
    if (!node.id || body.kind !== 'CompoundStmt' || body.inner?.at(-1)?.kind !== 'ReturnStmt' ||
        !body.inner.slice(0, -1).every(inertPrefix)) return
    const fields = this.accessorOwnerFields.get(node.id) || this.accessorOwnerFields.get(node.previousDecl)
    if (!fields) return
    const expr = arrayOperand(body.inner.at(-1)?.inner?.[0])
    if (node.kind === 'CXXMethodDecl' && params.length === 1 && !node.variadic && expr &&
        (expr.kind === 'CXXMemberCallExpr' || expr.kind === 'CXXOperatorCallExpr' || expr.kind === 'CXXConstCastExpr')) {
      this.indexVectorElement(node, params[0], expr)
      return
    }
    if (node.kind === 'CXXMethodDecl' && !params.length && !node.variadic &&
        expr?.kind === 'MemberExpr' && expr.valueCategory === 'lvalue' && expr.name &&
        fields.has(expr.referencedMemberDecl) && expr.inner?.[0]?.kind === 'CXXThisExpr' &&
        ordinaryScalar(canonicalType(expr))) {
      const field = { field: expr.name }
      this.storageAccessors.set(node.id, field)
      if (node.previousDecl) this.storageAccessors.set(node.previousDecl, field)
      return
    }
    if (node.kind === 'CXXConversionDecl') {
      if (params.length || expr?.kind !== 'UnaryOperator' || expr.opcode !== '&') return
      const first = arrayOperand(expr.inner?.[0])
      const index = first?.inner?.[1]
      if (first?.kind !== 'ArraySubscriptExpr' || index?.kind !== 'IntegerLiteral' || String(index.value) !== '0') return
      const name = ownArray(arrayOperand(first.inner?.[0]), fields)
      if (!name) return
      this.rowViews.set(node.id, name)
      if (node.previousDecl) this.rowViews.set(node.previousDecl, name)
      return
    }
    if (node.variadic || expr?.kind !== 'ArraySubscriptExpr' || expr.valueCategory !== 'lvalue' ||
        !ordinaryScalar(scalarValueType(expr))) return
    const axis = (subscript: Ast) => {
      const index = arrayOperand(subscript.inner?.[1])
      if (index?.kind !== 'DeclRefExpr' || index.referencedDecl?.kind !== 'ParmVarDecl') return -1
      return params.findIndex(p => !!p.id && p.id === index.referencedDecl.id &&
        /^(?:(?:signed|unsigned) )?(?:char|short|int|long|long long)$/.test(scalarValueType(p)))
    }
    if (params.length === 1) {
      // A pointer member is a view. Resolve its current pointee on each call,
      // so rebinding or another object's alias still reaches the same cells.
      const index = axis(expr) === 0 ? 0 : displacedIndex(arrayOperand(expr.inner?.[1]), params[0])
      if (index === undefined) return
      const base = arrayOperand(expr.inner?.[0])
      const pointer = base?.kind === 'MemberExpr' && base.name && base.inner?.[0]?.kind === 'CXXThisExpr' &&
          fields.has(base.referencedMemberDecl) && !/\bvolatile\b/.test(canonicalType(base)) &&
          /\*\s*(?:const)?$/.test(canonicalType(base)) ? base.name : undefined
      if (pointer && index === 0) {
        this.subscriptFields.set(node.id, pointer)
        if (node.previousDecl) this.subscriptFields.set(node.previousDecl, pointer)
        return
      }
      const field = pointer || ownArray(base, fields)
      if (!field) return
      const access = { field, index }
      this.storageAccessors.set(node.id, access)
      if (node.previousDecl) this.storageAccessors.set(node.previousDecl, access)
      return
    }
    if (params.length !== 2) return
    let row = arrayOperand(expr.inner?.[0])
    let view: string | undefined
    if (row?.kind === 'ImplicitCastExpr' && row.castKind === 'UserDefinedConversion') {
      const conversion = row.inner?.[0]
      const member = conversion?.inner?.[0]
      if (conversion?.kind !== 'CXXMemberCallExpr' || conversion.inner?.length !== 1 ||
          member?.kind !== 'MemberExpr' || !member.referencedMemberDecl) return
      view = member.referencedMemberDecl
      row = arrayOperand(member.inner?.[0])
    }
    if (row?.kind !== 'ArraySubscriptExpr' || row.valueCategory !== 'lvalue' ||
        (!view && !/\[[1-9]\d*\]$/.test(canonicalType(row)))) return
    const field = ownArray(arrayOperand(row.inner?.[0]), fields)
    if (!field) return
    const i = axis(row), j = axis(expr)
    if (i < 0 || j < 0 || i === j) return
    const access = { field, row: i, view }
    this.storageAccessors.set(node.id, access)
    if (node.previousDecl) this.storageAccessors.set(node.previousDecl, access)
  }

  /** An index wrapper may use an arbitrary getter name. Accept only a
   * nonvirtual, const method that reads a single unsigned field unchanged. */
  private indexProjection(node: Ast, body: Ast, parameters: Ast[]): void {
    if (!node.id || node.isImplicit || node.virtual || node.variadic || node.storageClass === 'static' ||
        body.kind !== 'CompoundStmt' || body.inner?.length !== 1 || body.inner[0].kind !== 'ReturnStmt') return
    const result = body.inner[0].inner?.[0]
    if (!result) return
    if (!parameters.length && /\) const(?: noexcept)?$/.test(canonicalType(node))) {
      const field = arrayOperand(result)
      if (result.valueCategory !== 'prvalue' || field?.kind !== 'MemberExpr' || field.inner?.[0]?.kind !== 'CXXThisExpr' ||
          !field.name || !this.indexMembers.has(field.referencedMemberDecl) ||
          scalarValueType(result) !== scalarValueType(field)) return
      const reader = { field: field.name, type: scalarValueType(result) }
      this.indexGetters.set(node.id, reader)
      if (node.previousDecl) this.indexGetters.set(node.previousDecl, reader)
      return
    }
    if (node.name !== 'operator[]' || parameters.length !== 1 || !parameters[0].id ||
        !/^const [^&]+&$/.test(canonicalType(parameters[0])) || result.kind !== 'CXXOperatorCallExpr' ||
        result.valueCategory !== 'lvalue' || result.inner?.length !== 3) return
    const [target, receiver, argument] = result.inner
    const member = arrayOperand(receiver)
    if (member?.kind !== 'MemberExpr' || !member.name || member.inner?.[0]?.kind !== 'CXXThisExpr') return
    const element = this.vectorMembers.get(member.referencedMemberDecl)
    if (!element || scalarValueType(result) !== element || convertedIndex(argument)) return
    const subscript = this.calleeReference(target)
    if (!subscript.id || subscript.kind !== 'CXXMethodDecl' || subscript.name !== 'operator[]') return
    const read = argument.kind === 'ImplicitCastExpr' && argument.castKind === 'IntegralCast' ? argument.inner?.[0] : argument
    const getter = read?.inner?.[0]
    const source = arrayOperand(getter?.inner?.[0])
    if (read?.kind !== 'CXXMemberCallExpr' || read.inner?.length !== 1 || getter?.kind !== 'MemberExpr' ||
        getter.isArrow || !getter.referencedMemberDecl || source?.kind !== 'DeclRefExpr' ||
        source.referencedDecl?.id !== parameters[0].id) return
    const projection = { field: member.name, getter: getter.referencedMemberDecl, subscript: subscript.id, type: scalarValueType(read) }
    this.projectedVectors.set(node.id, projection)
    if (node.previousDecl) this.projectedVectors.set(node.previousDecl, projection)
  }

  /** Recognize a direct reference to this->field[index], including a pointer view of void storage. */
  private indexAccessor(node: Ast, body: Ast): void {
    if (!node.id) return
    const fields = this.accessorOwnerFields.get(node.id) || this.accessorOwnerFields.get(node.previousDecl)
    if (!fields) return
    const last = body.inner?.at(-1)
    if (last?.kind !== 'ReturnStmt' || !body.inner?.slice(0, -1).every(inertPrefix)) return
    let subscript = last.inner?.[0]
    // A mutable view can restore the qualification of a reference to an
    // element. Only a no-op cast of the very same lvalue preserves its slot.
    if (subscript?.kind === 'CXXConstCastExpr' && subscript.castKind === 'NoOp' &&
        subscript.valueCategory === 'lvalue' && subscript.inner?.length === 1 &&
        subscript.inner[0].valueCategory === 'lvalue' && ordinaryScalar(scalarValueType(subscript)) &&
        scalarValueType(subscript) === scalarValueType(subscript.inner[0])) subscript = subscript.inner[0]
    // Returning a const reference can add a qualification conversion around
    // the element. Do not strip conversions that materialize a new value.
    while (subscript?.valueCategory === 'lvalue' && subscript.inner?.length === 1 &&
        (subscript.kind === 'ParenExpr' || subscript.kind === 'ImplicitCastExpr' && subscript.castKind === 'NoOp')) {
      subscript = subscript.inner[0]
    }
    if (subscript?.valueCategory !== 'lvalue') return
    const params = node.inner?.filter(child => child.kind === 'ParmVarDecl')
    if (params?.length === 1 && !node.variadic &&
        (subscript.kind === 'CXXMemberCallExpr' || subscript.kind === 'CXXOperatorCallExpr'))
      this.indexVectorElement(node, params[0], subscript)
    const indirect = subscript.kind === 'CXXOperatorCallExpr'
    if (indirect ? subscript.inner?.length !== 3 : subscript.kind !== 'ArraySubscriptExpr') return
    const unwrap = (expr?: Ast): Ast | undefined => {
      while (expr && expr.inner?.length === 1) {
        if (/\bvolatile\b/.test(expr.type?.qualType || '')) return undefined
        const implicit = expr.kind === 'ImplicitCastExpr' && ['LValueToRValue', 'ArrayToPointerDecay', 'NoOp'].includes(expr.castKind)
        const pointerView = ['CStyleCastExpr', 'CXXStaticCastExpr', 'CXXReinterpretCastExpr'].includes(expr.kind || '') &&
          expr.castKind === 'BitCast' && /^(?:const )?void\s*\*$/.test(expr.inner[0].type?.qualType || '')
        if (expr.kind !== 'ParenExpr' && !implicit && !pointerView) break
        expr = expr.inner[0]
      }
      return expr
    }
    let field = unwrap(subscript.inner?.[indirect ? 1 : 0])
    if (indirect && field?.kind === 'ImplicitCastExpr' && ['UncheckedDerivedToBase','DerivedToBase'].includes(field.castKind)) {
      const owner = field.inner?.[0]
      if (!owner || !this.transparentDerived.has(canonicalType(owner).replace(/^const /, ''))) return
      field = unwrap(owner)
    }
    let index = subscript.inner?.[indirect ? 2 : 1]
    const conversion = index?.kind === 'ImplicitCastExpr' && index.castKind === 'IntegralCast' ? index : undefined
    if (indirect && index?.kind === 'ImplicitCastExpr' && index.castKind === 'IntegralCast' &&
        index.inner?.length === 1 && ['int','unsigned int'].includes(canonicalType(index.inner[0]))) index = index.inner[0]
    index = unwrap(index)
    if (field?.kind !== 'MemberExpr' || !field.name || !fields.has(field.referencedMemberDecl)) return
    const owner = field.inner?.[0]
    if (owner?.kind !== 'CXXThisExpr' && !(owner?.kind === 'ImplicitCastExpr' &&
        ['UncheckedDerivedToBase','DerivedToBase'].includes(owner.castKind) &&
        owner.inner?.length === 1 && owner.inner[0].kind === 'CXXThisExpr')) return
    if (params?.length !== 1 || !params[0].id || index?.kind !== 'DeclRefExpr' || index.referencedDecl?.id !== params[0].id) return
    if (indirect) {
      const array = fixedStdArray(canonicalType(field))
      const callee = this.calleeReference(subscript.inner?.[0])
      const type = canonicalType(subscript)
      if (!callee.id || callee.kind !== 'CXXMethodDecl') return
      if (!array && !this.ownedArrayElement(field, type)) {
        // A project operator may itself return a raw field[i]. Resolve its
        // declaration ID in finish(), after out-of-line bodies are available.
        if (!ordinaryScalar(type) || this.referenceFieldIds.has(field.referencedMemberDecl) ||
            conversion && !(canonicalType(index) === 'int' && ['long','long long'].includes(canonicalType(conversion)))) return
        const link = { owner: field.name, method: callee.id }
        this.nestedSubscripts.set(node.id, link)
        if (node.previousDecl) this.nestedSubscripts.set(node.previousDecl, link)
        return
      }
      if (array && type !== array.element && type !== 'const ' + array.element) return
      const forwarded = { field: field.name, subscript: callee.id }
      this.forwardedArrayFields.set(node.id, forwarded)
      if (node.previousDecl) this.forwardedArrayFields.set(node.previousDecl, forwarded)
      return
    }
    this.subscriptFields.set(node.id, field.name)
    if (node.previousDecl) this.subscriptFields.set(node.previousDecl, field.name)
  }

  private indexFunctionBody(body: Ast, localTypes?: Set<string>): void {
    const pending = [body]
    while (pending.length) {
      const statement = pending.pop()!
      if (localTypes) {
        if (statement.kind === 'UsingDirectiveDecl') localTypes.add('*')
        else if (['CXXRecordDecl', 'EnumDecl', 'TypeAliasDecl', 'TypedefDecl', 'UsingDecl', 'NamespaceAliasDecl'].includes(statement.kind || ''))
          localTypes.add(statement.name?.split('::').at(-1) || '*')
      }
      if (statement.kind === 'LabelStmt' && statement.declId) {
        this.labels.set(statement.declId, statement.name || '_')
        const offset = this.begins(statement)
        if (offset !== undefined) this.labelOffsets.set(statement.declId, offset)
      }
      if (statement.inner) pending.push(...statement.inner)
    }
  }

  /** A member accessor can select a different field on every return path.
   * Prove that all of them refer directly to this object. The value pass
   * will identify the selected field, without guessing from its contents. */
  private returnsReceiverField(body: Ast): boolean {
    const pending = [body]
    let budget = 512, returns = 0
    while (pending.length) {
      const part = pending.pop()!
      if (--budget < 0) return false
      if (part.kind === 'ReturnStmt') {
        const field = arrayOperand(part.inner?.[0])
        if (field?.kind !== 'MemberExpr' || field.valueCategory !== 'lvalue' || !field.isArrow ||
            field.inner?.[0]?.kind !== 'CXXThisExpr' || !this.scalarFieldIds.has(field.referencedMemberDecl)) return false
        returns++
        continue
      }
      // Only admit selection logic. A call, write or implicit cleanup
      // could change the object before a reference is returned.
      switch (part.kind) {
        case 'CompoundStmt': case 'IfStmt': case 'SwitchStmt':
        case 'CaseStmt': case 'DefaultStmt': case 'BreakStmt': case 'NullStmt':
        case 'ConstantExpr': case 'ParenExpr': case 'ImplicitCastExpr':
        case 'IntegerLiteral': case 'CXXBoolLiteralExpr': case 'CharacterLiteral':
        case 'DeclRefExpr': case 'MemberExpr': case 'CXXThisExpr':
          break
        case 'BinaryOperator':
          if (!['==', '!=', '<', '<=', '>', '>=', '&&', '||'].includes(part.opcode)) return false
          break
        case 'UnaryOperator':
          if (part.opcode !== '!') return false
          break
        default:
          return false
      }
      if (/\bvolatile\b/.test(canonicalType(part))) return false
      if (part.inner) pending.push(...part.inner)
    }
    return returns > 0
  }

  private function(node: Ast, context: Context): any {
    const children = node.inner || []
    const parameters = children.filter(child => child.kind === 'ParmVarDecl')
    const cpp = this.options.language === 'cpp'
    const methodDeclaration = cpp ? this.methodDeclarations.get(node.previousDecl) : undefined
    if (cpp) {
      if (node.id && node.kind === 'FunctionDecl') {
        const offset = this.begins(node)
        if (offset !== undefined) this.functionOffsets.set(node.id, offset)
      }
      if (node.id && methodDeclaration) this.methodDeclarations.set(node.id, methodDeclaration)
      const previous = this.parameterDefaults.get(node.previousDecl)
      const defaults = parameters.map((parameter, index) => {
        // Compiler-generated copy operations can read an unnamed source parameter.
        if (!parameter.name && parameter.id && parameter.isUsed)
          this.unnamedParameters.set(parameter.id, `<parameter.${index}>`)
        const value = parameter.inner?.filter(child => !child.kind?.endsWith('Attr')).at(-1)
        return value ? { node: value, context } : previous?.[index]
      })
      if (node.id) this.parameterDefaults.set(node.id, defaults)
      if (node.kind === 'CXXConstructorDecl') this.parameterDefaults.set(context.scopes.join('::') + '|' + node.type?.qualType, defaults)
    }
    const definition = children.find(child => child.kind === 'CompoundStmt' || child.kind === 'CXXTryStmt' ||
      child.kind === 'CoroutineBodyStmt')
    // The first child is the written function body. The remaining children
    // form Clang's protocol expansion, including duplicate source operands.
    const coroutine = definition?.kind === 'CoroutineBodyStmt'
    const body = coroutine ? definition?.inner?.[0] : definition
    if (coroutine && body?.kind !== 'CompoundStmt' && body?.kind !== 'CXXTryStmt')
      return this.unsupportedNode(definition!)
    if (!body) {
      const prototype: any = this.attach(UAST.noop(), node)
      prototype._meta.prototype = node.name
      return prototype
    }
    if (node.kind === 'CXXConstructorDecl' && node.mangledName) this.constructorBodies.add(node.mangledName)
    if (cpp && node.kind === 'FunctionDecl' && node.id && !node.variadic &&
        parameters.length === 1 && body.kind === 'CompoundStmt' && body.inner?.length === 1) {
      const statement = body.inner[0]
      const value = statement?.inner?.[0]
      const parameter = canonicalType(parameters[0])
      const returned = canonicalType(node).split('(')[0].trim()
      if (parameter.endsWith('&') && parameter === returned && ordinaryScalar(parameter.slice(0, -1).trim()) &&
          statement?.kind === 'ReturnStmt' && value?.kind === 'DeclRefExpr' &&
          parameters[0].id && value.referencedDecl?.id === parameters[0].id) {
        this.identityReferences.add(node.id)
        if (node.previousDecl) this.identityReferences.add(node.previousDecl)
      }
    }
    if (node.name === 'operator[]') this.indexAccessor(node, body)
    if (node.kind === 'CXXMethodDecl' && (!parameters.length || node.name === 'operator[]'))
      this.indexProjection(node, body, parameters)
    if ((node.name === 'operator()' && parameters.length === 2) || node.kind === 'CXXConversionDecl' ||
        (node.kind === 'CXXMethodDecl' && node.name !== 'operator[]' && parameters.length <= 1))
      this.indexStoragePath(node, body, parameters)
    const bodyStart = this.offset(body.range?.begin), bodyEnd = this.offset(body.range?.end)
    const functionContext: Context = { ...context, inFunction: true, counterScope: { body, parameters },
      bodyRange: bodyStart !== undefined && bodyEnd !== undefined ? [bodyStart, bodyEnd] : undefined }
    if (cpp) {
      functionContext.localTypes = new Set(context.localTypes)
      functionContext.cppBindings = { body }
      functionContext.fixedPointers = new Map()
      this.indexFunctionBody(body, functionContext.localTypes)
    } else {
      // Most C functions need no label lookup. Keep the original body for forward
      // targets and for labels inside expressions the converter later folds.
      functionContext.cLabels = { unindexedBody: body }
    }
    const functionType = node.type?.qualType || ''
    const trailingReturn = functionType.lastIndexOf(' -> ')
    // Clang prints "int (int)" but "int *(int)" and "int &(int)".
    // Leave parenthesized declarators (e.g. function pointers) intact.
    const adjacent = /^([^()]*[*&])\((?![*&])/.exec(functionType)
    const returnType = node.kind === 'CXXConstructorDecl' || node.kind === 'CXXDestructorDecl'
      ? 'void' : trailingReturn >= 0 ? functionType.slice(trailingReturn + 4) : adjacent?.[1] ?? functionType.split(' (')[0]
    // Clang nests instantiated functions next to their dependent pattern.
    // Use both the linkage name and template arguments to exclude the pattern.
    const concrete = cpp && node.kind === 'FunctionDecl' && !node.variadic &&
      (!context.inTemplate || (node.mangledName && children.some(c => c.kind === 'TemplateArgument')))
    // Require a single built-in subscript on two distinct by-value parameters.
    // No substitution of a call, pointer conversion or side-effecting index.
    if (concrete && node.id &&
        /[^&]&$/.test(returnType) && body.kind === 'CompoundStmt' && body.inner?.length === 1 &&
        body.inner[0].kind === 'ReturnStmt') {
      const result = arrayOperand(body.inner[0].inner?.[0])
      if (result?.kind === 'ArraySubscriptExpr' && result.valueCategory === 'lvalue' && result.inner?.length === 2 &&
          ordinaryScalar(canonicalType(result)) && canonicalType(result) === returnType.slice(0, -1).trim()) {
        const [owner, key] = result.inner.map(child => arrayOperand(child))
        const position = (n?: Ast) => n?.kind === 'DeclRefExpr' && n.referencedDecl?.id
          ? parameters.findIndex(p => p.id === n.referencedDecl.id) : -1
        const base = position(owner), index = position(key)
        if (base >= 0 && index >= 0 && base !== index && canonicalType(parameters[index]) === 'int' &&
            canonicalType(parameters[base]).endsWith('*') &&
            canonicalType(parameters[base]).slice(0, -1).trim() === canonicalType(result)) {
          this.arrayResults.set(node.id, { base, index })
          if (node.previousDecl) this.arrayResults.set(node.previousDecl, { base, index })
        }
      }
    }
    let functionBody = this.statement(this.lowerSimpleBackedges(body), functionContext)
    const initializers = cpp ? children.filter(child => child.kind === 'CXXCtorInitializer') : []
    if (initializers.length) {
      const statements = initializers.map(initializer => {
        const input = initializer.inner?.[0]
        const fieldDefault = input?.kind === 'CXXDefaultInitExpr' ? this.fieldDefaults.get(initializer.anyInit?.id) : undefined
        // A constructor can be defined in the project while its class is in an
        // external header. Clang can supply the actual initializer at the use
        // site even when that FieldDecl was filtered from the project tree.
        const rewritten = initializer.anyInit?.kind === 'FieldDecl' &&
          initializer.anyInit.id && input?.kind === 'CXXDefaultInitExpr' &&
          input.hasRewrittenInit === true && input.valueCategory === 'prvalue' && input.inner?.length === 1 &&
          canonicalType(input) && canonicalType(input) === canonicalType(initializer.anyInit)
          ? input.inner[0] : undefined
        // Clang rewrites context-sensitive defaults for this constructor.
        // Re-reading the FieldDecl would use an expression with no caller.
        const value = fieldDefault ? this.expression(rewritten || fieldDefault.node, { ...fieldDefault.context, inFunction: true, bodyRange: undefined })
          : this.directInitializer(rewritten || input, initializer.anyInit || {}, { ...context, inFunction: true, bodyRange: undefined })
        if (initializer.anyInit?.name) {
          // Clang's CXXCtorInitializer often has no range of its own. A trace
          // visits the write, not just the enclosing statement. Locate it at
          // the evaluated expression, including an in-class default, without
          // assigning that expression's declaration or node ID to the write.
          const expression = rewritten || fieldDefault?.node || input
          const origin = expression && this.begins(expression) !== undefined
            ? { kind: initializer.kind, range: expression.range, loc: expression.loc }
            : initializer
          const target = UAST.memberAccess(UAST.thisExpression(),
            this.identifier(initializer.anyInit.name, initializer, initializer.anyInit.id), false)
          const write = this.attach(UAST.assignmentExpression(target, value, '=', false), origin)
          return this.attach(UAST.expressionStatement(write), origin)
        }
        const owner = context.scopes.join('::')
        const base = this.directBases.get(owner)
        if (initializer.delegatingInit && input?.constructionKind === 'delegating' && !input.zeroing && value.type === 'NewExpression') {
          const symbol = this.constructorSymbols.get(owner)?.get(input.ctorType?.qualType)
          if (symbol) {
            const member = UAST.memberAccess(UAST.thisExpression(), UAST.identifier('_CTOR_'), false)
            member._meta.clangConstructorSymbol = symbol
            const call = this.attach(UAST.callExpression(member, value.arguments), input)
            return this.attach(UAST.expressionStatement(call), input)
          }
        }
        if (initializer.baseInit && base && input?.kind === 'CXXConstructExpr' &&
            input.constructionKind === 'non-virtual base' && value.type === 'NewExpression') {
          const signature = input.ctorType?.qualType
          if (!value.arguments.length && signature === 'void () noexcept' && this.emptyImplicitDefaults.has(base)) {
            const noop = this.attach(UAST.noop(), input)
            noop._meta.clangEmptyImplicitBaseConstructor = base
            return noop
          }
          const memberDefaults = this.implicitMemberDefaults.get(base)
          if (!value.arguments.length && memberDefaults && memberDefaults.signature === signature) {
            const writes = input.zeroing ? memberDefaults.fields.map(field =>
              this.baseFieldWrite(field.name, this.zeroScalar(field.type), input)) : []
            for (const { name, value: field } of memberDefaults.fields) {
              writes.push(this.baseFieldWrite(name, this.expression(field.node, { ...field.context, inFunction: true, bodyRange: undefined }), input))
            }
            const block = this.attach(UAST.scopedStatement(writes), input)
            block._meta.clangImplicitBaseMemberInitialization = base
            return block
          }
          // Value initialization may zero fields even when the default ctor is trivial.
          if (this.trivialDefaults.has(base) && !input.zeroing && !value.arguments.length && signature?.startsWith('void ()')) {
            const noop = this.attach(UAST.noop(), input)
            noop._meta.clangTrivialBaseConstructor = base
            return noop
          }
          const fields = this.zeroFields.get(base)
          if (input.zeroing && fields && !value.arguments.length && signature?.startsWith('void ()')) {
            const writes = fields.map(field => this.baseFieldWrite(field.name, this.zeroScalar(field.type), input))
            const block = this.attach(UAST.scopedStatement(writes), input)
            block._meta.clangZeroInitializedBase = base
            return block
          }
          const target = this.constructorSymbols.get(base)?.get(signature)
          if (!input.zeroing && target) {
            const member = UAST.memberAccess(UAST.superExpression(), UAST.identifier('_CTOR_'), false)
            member._meta.clangBaseConstructor = base
            member._meta.clangConstructorSymbol = target
            const call = this.attach(UAST.callExpression(member, value.arguments), input)
            return this.attach(UAST.expressionStatement(call), input)
          }
        }
        this.unsupported.set('base_or_delegating_constructor', (this.unsupported.get('base_or_delegating_constructor') || 0) + 1)
        return this.attach(UAST.expressionStatement(value), initializer.inner?.[0] || node)
      })
      functionBody = this.attach(UAST.scopedStatement([...statements, functionBody]), body)
    }
    const result: any = this.attach(UAST.functionDefinition(
      node.name ? this.identifier(node.name, node, node.id) : null,
      parameters.map(child => this.variable(child, context)),
      this.type(returnType), functionBody, node.storageClass ? [node.storageClass] : [],
    ), node)
    if (concrete && node.id &&
        /[^&]&$/.test(returnType) && body.kind === 'CompoundStmt' && body.inner?.length &&
        body.inner.at(-1)?.kind === 'ReturnStmt' && body.inner.at(-1)?.inner?.length === 1) {
      const local = this.localPointee(body, parameters)
      if (local) result._meta.clangReturnedPointee = local
      const origin = body.inner.length === 1 ? this.referenceOrigin(body.inner[0].inner![0], parameters)
        : local === 'typed' ? 'pointee' : undefined
      if (typeof origin === 'string') {
        result._meta.clangReferenceResult = origin
        this.referenceResults.set(node.id, origin)
        if (node.previousDecl) this.referenceResults.set(node.previousDecl, origin)
      } else if (origin) {
        const pending = this.forwardedReferences.get(origin.callee) || []
        pending.push({ definition: result, ids: node.previousDecl ? [node.id, node.previousDecl] : [node.id] })
        this.forwardedReferences.set(origin.callee, pending)
      }
    }
    if (context.scopes.length) {
      result._meta.namespace = context.scopes.join('::')
      result._meta.qualifiedName = [...context.scopes, node.name].join('::')
    }
    result._meta.languageLinkage = context.languageLinkage
    if (coroutine) {
      result._meta.clangCoroutine = true
      this.unsupported.set('coroutine_suspension_semantics', (this.unsupported.get('coroutine_suspension_semantics') || 0) + 1)
    }
    if (node.kind === 'CXXConstructorDecl') result._meta.isConstructor = true
    if (node.kind === 'CXXDestructorDecl') result._meta.isDestructor = true
    const localMethod = (node.id && this.methodDeclarations.get(node.id)) || methodDeclaration
    if (node.id && node.kind === 'CXXMethodDecl' && localMethod?.direct && !localMethod.staticMember &&
        result.returnType?._meta?.clangReference === 'lvalue' && this.returnsReceiverField(body)) {
      result._meta.clangReceiverReference = true
      this.receiverReferences.add(node.id)
      if (node.previousDecl) this.receiverReferences.add(node.previousDecl)
    }
    const fixedVirtual = this.fixedVirtuals.has(node.id!) || this.fixedVirtuals.has(node.previousDecl)
    if (node.virtual || node.yasaVirtual || fixedVirtual || children.some(child => child.kind === 'OverrideAttr')) {
      result._meta.clangVirtual = { dispatch: fixedVirtual ? 'final' : 'dynamic', symbol: node.mangledName }
      if (node.virtual && !fixedVirtual) {
        if (localMethod?.virtualSlot && !this.physicalSource) this.virtualDefinitions.push(localMethod.virtualSlot)
        else this.unsupported.set('cpp_virtual_dispatch', (this.unsupported.get('cpp_virtual_dispatch') || 0) + 1)
      }
    }
    if ((node.kind === 'CXXMethodDecl' || node.kind === 'CXXConversionDecl') &&
        (localMethod?.staticallyBound || localMethod?.virtualSlot)) {
      result._meta.clangSameUnitMethodDefinition = localMethod.symbol
      if (localMethod.staticallyBound && !localMethod.direct) result._meta.clangMethodLocal = true
    }
    // A static member decays to an ordinary function pointer, including in
    // a local class. Its spelling alone does not distinguish two such classes.
    if (localMethod?.callbackFamily) result._meta.clangVirtualCallback = localMethod.callbackFamily
    if (localMethod?.staticMember && context.inFunction) result._meta.clangLocalStaticMethod = localMethod.symbol
    if ((node.kind === 'CXXMethodDecl' || node.kind === 'CXXConversionDecl') && methodDeclaration?.direct) {
      result._meta.clangDirectMethodDefinition = methodDeclaration.symbol
    }
    return result
  }

  /** Inline only scalar initialization that can run independently of the base receiver type. */
  private simpleFieldInitializer(node: Ast, allowCalls = true): boolean {
    return simpleFieldInitializerKinds.has(node.kind || '') &&
      (node.kind !== 'CallExpr' || allowCalls && this.calleeReference(node.inner?.[0]).kind === 'FunctionDecl') &&
      (node.inner || []).every(child => this.simpleFieldInitializer(child, allowCalls))
  }

  private baseFieldWrite(name: string, value: any, origin: Ast) {
    const target = UAST.memberAccess(UAST.thisExpression(), this.identifier(name, origin), false)
    return this.attach(UAST.expressionStatement(this.attach(UAST.assignmentExpression(target, value, '=', false), origin)), origin)
  }

  private zeroScalar(type: string) {
    return type.endsWith('*') ? UAST.literal(null, 'null') :
      /\bbool$/.test(type) ? UAST.literal(false, 'boolean') : UAST.literal(0, 'number')
  }

  private functionDeclaration(node: Ast, context: Context): any {
    const owner = this.records.get(node.parentDeclContextId)
    if (!owner) return this.function(node, context)
    const definition = this.function(node, { ...context, scopes: owner.scopes, inTemplate: context.inTemplate || owner.inTemplate })
    if (definition._meta?.isConstructor && !owner.scopes.includes('anonymous_namespace') && !context.inFunction) {
      definition._meta.clangExternalConstructor = true
    }
    owner.ast.body.push(definition)
    const attached: any = this.attach(UAST.noop(), node)
    attached._meta.clangOutOfLineDefinition = { owner: owner.scopes.join('::'), declarationId: node.id }
    return attached
  }

  // Clang can intern the same dependent array type in several templates.
  // Its pretty-printed bound can then be the parameter of an earlier header
  // (also affected by which PCH was loaded). Use written parameters only for
  // an exact array pattern. Keep defaults, expressions and complex types intact.
  private nameArrayPattern(node: Ast, args: string[]): void {
    if (!node.name || !args.some((s) => /\[[a-zA-Z_]\w*\]$/.test(s))) return
    const offset = this.offset(node.loc)
    if (offset === undefined) return
    const nameEnd = offset + Buffer.byteLength(node.name)
    if (this.bytes.subarray(offset, nameEnd).toString() !== node.name) return
    const head = this.bytes.subarray(nameEnd, nameEnd + 4096).toString()
    const parameters = /^\s*<([^<>{};]+)>/.exec(head)?.[1]
    // Parentheses are safe to split only for an exact (&) or (&&) declarator.
    // In particular, commas inside a call cannot change argument positions.
    if (!parameters || /[()]/.test(parameters.replace(/\(\s*&&?\s*\)/g, ''))) return
    const written = parameters.split(',')
    if (written.length > args.length) return
    const params = (node.inner || []).filter((child) => formalParameterKinds.has(child.kind || ''))
    for (const [index, item] of written.entries()) {
      const array = /^([a-zA-Z_]\w*(?: \w+)*)( \(&&?\))?((?:\[[a-zA-Z_]\w*\])+)$/.exec(
        item
          .trim()
          .replace(/\s+/g, ' ')
          .replace(/\s*\(\s*(&&?)\s*\)/g, ' ($1)')
          .replace(/\s*([[\]])\s*/g, '$1')
      )
      const type = /^(.+?)( \(&&?\))?((?:\[[a-zA-Z_]\w*\])+)$/.exec(args[index])
      if (!array || !type || array[2] !== type[2]) continue
      // Match both west and east cv-qualifiers. The bound of "const T[N]"
      // is still a template parameter, but never match a differently qualified T.
      const qualifiers = (text: string) => text.split(' ').filter(s => s === 'const' || s === 'volatile').sort().join(' ')
      const element = array[1].split(' ').filter(s => s !== 'const' && s !== 'volatile').join(' ')
      const param = /^(?:(?:const|volatile) )*type-parameter-(\d+)-(\d+)$/.exec(type[1])
      if (
        array[1] !== type[1] &&
        !(
          param && qualifiers(array[1]) === qualifiers(type[1]) &&
          params.some(
            (p) =>
              p.kind === 'TemplateTypeParmDecl' &&
              p.name === element &&
              p.depth === Number(param[1]) &&
              p.index === Number(param[2])
          )
        )
      )
        continue
      const bounds = array[3].slice(1, -1).split('][')
      if (
        bounds.length === type[3].split('][').length &&
        bounds.every((bound) => params.some((p) => p.kind === 'NonTypeTemplateParmDecl' && p.name === bound))
      )
        args[index] = array[0]
    }
  }

  // In a single-inheritance chain, overriding methods inherit the original
  // slot even when aliases, namespace qualification or the return type differ.
  // Conversely, two identically printed typedef names need not be the same
  // type. Never let spelling override an explicit negative compiler answer.
  private overriddenSignature(base: string, method: Ast): string | undefined {
    if (method.kind !== 'CXXMethodDecl' || method.yasaVirtual === false) return
    const slots = this.virtualMethods.get(base)
    if (!slots) return
    if (method.yasaOverrides !== undefined) {
      if (method.yasaOverrides.length !== 1) return
      const target = method.yasaOverrides[0]
      const key = this.methodDeclarations.get(target)?.virtualSlot?.signature
      return key && slots.get(key)?.id === target && key.startsWith(method.name + '|') ? key : undefined
    }
    // Older JSON producers omit override identities.
    const key = method.name + '|' + method.type?.qualType
    if (slots.has(key)) return key
    if (!method.inner?.some(child => child.kind === 'OverrideAttr')) return
    // A compiler-checked override can spell f(const T) as f(T). Restrict the
    // fallback to plain by-value parameters in a flat parameter list. Neither
    // the pointee of const T* nor the trailing const on a method may change.
    const signature = (s: string) => s.replace(/^([^()<>]*\()([^()<>]*)(\)[^()<>]*)$/,
      (_, start: string, args: string, end: string) =>
        start + args.split(', ').map(p => p.replace(/^const ([\w: ]+)$/, '$1')).join(', ') + end)
    const wanted = signature(key)
    let match: string | undefined
    for (const candidate of slots.keys()) {
      if (!candidate.startsWith(method.name + '|') || signature(candidate) !== wanted) continue
      if (match) return
      match = candidate
    }
    return match
  }

  private memberLayout(node: Ast, external = false): Array<string | undefined> {
    // In Clang's semantic InitListExpr direct base subobjects precede the fields.
    // Anonymous aggregates occupy one slot; unnamed bitfields do not.
    const fields: Array<string | undefined> = (node.bases || []).map(() => undefined)
    for (const field of node.inner || []) {
      if (field.kind !== 'FieldDecl' || (!field.name && field.isBitfield)) continue
      if (!external && field.id && field.name && !field.isBitfield &&
          /^(?:unsigned )?(?:int|long|long long|short)$/.test(canonicalType(field)))
        this.integerFields.add(field.id)
      if (field.id && !field.name && field.isImplicit && (field.yasaAnonymousField ||
          /\(anonymous (?:struct |union )?at /.test(canonicalType(field)))) {
        // A real member named "_" is legal, and two anonymous subobjects
        // must not alias each other. Keep the same key for init and access.
        const slot = anonymousFieldName(fields.length)
        this.anonymousFields.set(field.id, slot)
        fields.push(slot)
      } else fields.push(field.name)
      if (external && field.id) {
        const begin = this.begins(field), nameOffset = this.offset(field.loc)
        if (begin !== undefined && nameOffset !== undefined)
          this.externalFieldSites.set(field.id, { begin, nameOffset })
      }
    }
    if (node.id) this.fieldsByDeclaration.set(node.id, fields)
    return fields
  }

  private record(node: Ast, context: Context, projectFields = false): any {
    const rootId = this.recordRoots.get(node.previousDecl) || node.previousDecl || node.id
    if (node.id && rootId) this.recordRoots.set(node.id, rootId)
    if (!node.completeDefinition) return this.attach(UAST.noop(), node)
    const supplied = (node.inner || []).filter(child => child.kind === 'TemplateArgument')
    const arguments_ = templateArgumentNames(supplied)
    if (node.kind === 'ClassTemplatePartialSpecializationDecl') this.nameArrayPattern(node, arguments_)
    const name = (node.name || 'anonymous_record') + (supplied.length ? '<' + arguments_.join(',') + '>' : '')
    const fields = this.memberLayout(node)
    const scopes = [...context.scopes, name]
    const qualifiedName = scopes.join('::')
    // For a complete nested deleter with no bases or pointer alias, the
    // standard's unique_ptr<T[], D>::pointer falls back to T*. Unknown
    // external or dependent deleters remain unresolved.
    for (const field of node.inner || []) {
      if (field.kind !== 'FieldDecl' || !field.id) continue
      const owner = /^std::(?:__\w+::)?unique_ptr<.+?\[\], (.+)>$/.exec(canonicalType(field))
      if (!owner) continue
      const deleter = node.inner?.find(d => d.kind === 'CXXRecordDecl' && d.completeDefinition &&
        d.name && qualifiedName + '::' + d.name === owner[1])
      if (deleter && !deleter.bases?.length && deleter.inner &&
          !deleter.inner.some(d => d.name === 'pointer' || d.kind?.startsWith('Using'))) {
        this.rawArrayOwners.add(field.id)
      }
    }
    this.recordFields.set(recordFieldKey(qualifiedName), fields)
    this.recordFields.set(recordFieldKey(name), fields)
    const result: any = this.attach(UAST.classDefinition(this.identifier(name, node, node.id), [], []), node)
    result._meta.kind = node.tagUsed || 'class'
    result._meta.qualifiedName = qualifiedName
    if (this.options.language === 'c') {
      // Same-type scalar members occupy the same bytes. Use the first field
      // as the storage key on reads/writes, keeping every declaration intact.
      // Bit fields and representation changes require a layout-aware model.
      if (node.tagUsed === 'union') {
        const fields = (node.inner || []).filter(child => child.kind === 'FieldDecl')
        const type = fields.length ? canonicalType(fields[0]) : ''
        if (fields.length > 1 && ordinaryScalar(type) && fields.every(field =>
          field.id && field.name && !field.isBitfield && canonicalType(field) === type)) {
          for (const field of fields) this.unionSlots.set(field.id!, fields[0].name!)
          result._meta.clangUnionStorage = fields[0].name
        }
      }
      // Match projectCGraphUnit after recording field identities, initializer
      // positions and union storage. Nested tags, bit widths and attributes
      // still go through declarations() for their side effects and diagnostics.
      if (projectFields && node.inner?.length && node.inner.every(field =>
        field.kind === 'FieldDecl' && field.id && field.name && field.type?.qualType &&
        !field.isImplicit && !field.isBitfield && !field.inner?.length &&
        !this.anonymousFields.has(field.id) && !this.hiddenFieldNames.has(field.id) &&
        this.includesDeclaration(field))) {
        result._meta.cGraphFields = node.inner.map(field => {
          const spelling = field.type.desugaredQualType || field.type.qualType
          let type = this.graphFieldTypes.get(spelling)
          if (!type) {
            type = this.type(spelling)
            this.graphFieldTypes.set(spelling, type)
          }
          return [field.name, type]
        })
        return result
      }
      result.body.push(...this.declarations(node.inner || [], { ...context, scopes }))
      orderRecordFields(result.body)
      return result
    }
    const indexMethod = (member: Ast) => {
      if ((member.kind === 'CXXMethodDecl' || member.kind === 'CXXConversionDecl') && member.id && member.mangledName) {
        // An implicit override need not have a virtual flag or an OverrideAttr in the JSON.
        // With polymorphic bases, keep dynamic dispatch unless this is a static member.
        const mayInheritVirtual =
          member.yasaVirtual ??
          (node.bases?.length && (context.inTemplate || !node.definitionData || node.definitionData.isPolymorphic))
        const staticallyBound = !context.inFunction && (member.storageClass === 'static' ||
          !mayInheritVirtual && !member.virtual && !member.inner?.some(child => child.kind === 'OverrideAttr'))
        const direct = staticallyBound && !scopes.includes('anonymous_namespace') && !member.mangledName.includes('GLOBAL__N_')
        this.methodDeclarations.set(member.id, {
          owner: scopes.join('::'),
          symbol: member.mangledName,
          direct,
          staticallyBound,
          staticMember: member.storageClass === 'static',
          conversion: member.kind === 'CXXConversionDecl',
        })
      }
    }
    for (const member of node.inner || []) {
      // The initializer and this->field must meet at the same declaration.
      // Keep the owner to separate fields with the same spelling in other classes.
      if (
        member.kind === 'FieldDecl' &&
        member.name &&
        member.id &&
        node.name &&
        !context.inFunction &&
        !context.inTemplate &&
        functionPointerPattern.test(canonicalType(member))
      )
        this.callbackFields.set(member.id, qualifiedName + '.' + member.name)
      // A complete-class context can use an enumerator declared later in the
      // class. Bind by Clang declaration ID, including implicit successors.
      if (member.kind === 'EnumDecl') this.enumEntries(member)
      // A concrete member template specialization has its own declaration
      // id and mangled symbol. Do not register the dependent pattern or
      // search through nested classes and using-shadow declarations.
      if (member.kind === 'FunctionTemplateDecl') {
        for (const instance of member.inner || []) {
          if (instance.kind === 'CXXMethodDecl' && instance.mangledName &&
              instance.inner?.some(child => child.kind === 'TemplateArgument')) indexMethod(instance)
        }
      } else indexMethod(member)
    }
    const finalClass = node.inner?.some(child => child.kind === 'FinalAttr') === true
    if (!node.bases?.length) {
      for (const method of node.inner || []) {
        if (method.virtual && method.id && (finalClass || method.inner?.some(attr => attr.kind === 'FinalAttr')))
          this.fixedVirtuals.add(method.id)
      }
    }
    if (!context.inFunction && node.kind === 'CXXRecordDecl' && node.definitionData?.dtor) {
      const dtors = (node.inner || []).filter(child => child.kind === 'CXXDestructorDecl')
      const candidate = dtors.length === 1 ? dtors[0] : undefined
      const method = candidate && candidate.mangledName ? { id: candidate.id, name: candidate.name,
        mangledName: candidate.mangledName, type: candidate.type } : undefined
      const simpleMembers = (node.inner || []).filter(child => child.kind === 'FieldDecl').every(field => {
        const type = canonicalType(field).replace(/(?:\[\d+\])+$/, '').trim()
        // cv-qualified pointers and named enums do not have member destructors.
        return isArithmetic(type) || /[*&]$/.test(withoutTopConst(type)) ||
          this.enumTypes.has(type.replace(/^const /, ''))
      })
      const children = node.inner || []
      const data = children.filter(child => child.kind === 'FieldDecl')
      // A reference data member is initialized with a location once. A later
      // assignment through that member changes the referent, not the binding.
      let referenceFields: Map<number, string> | undefined
      if (!node.bases?.length && node.tagUsed !== 'union' && node.definitionData.isAggregate &&
          !context.inTemplate && data.every(field => field.name && !field.isBitfield)) {
        for (const [index, field] of data.entries()) {
          const type = canonicalType(field)
          if (!field.id || field.hasInClassInitializer || !type.endsWith('&') || type.endsWith('&&')) continue
          const scalar = type.slice(0, -1).trim()
          if (!ordinaryScalar(scalar) || /\bconst\b/.test(scalar) && !scalar.endsWith('*')) continue
          referenceFields ??= new Map()
          referenceFields.set(index, field.id)
          this.referenceFieldIds.add(field.id)
        }
      }
      // A user-provided ordinary constructor does not by itself change an
      // implicit scalar copy. Keep aggregate-only structured binding separate.
      const scalarCopy = !node.bases?.length && node.tagUsed !== 'union' && !node.definitionData.isPolymorphic &&
        node.definitionData.copyCtor?.trivial && node.definitionData.dtor.trivial &&
        data.every(field => field.id && field.name && !field.isBitfield && !field.mutable && ordinaryScalar(canonicalType(field)))
      const bindingFields = scalarCopy && node.definitionData.isAggregate ? data.map(field => field.id!) : undefined
      // A trivial copy is a field-wise snapshot. Require the actual implicit
      // constructor selected by Clang, not just a one-argument construction.
      const implicitCopy = scalarCopy && data.length && !context.inTemplate
        ? children.find(c => c.kind === 'CXXConstructorDecl' && c.isImplicit && !c.explicitlyDeleted &&
            c.type?.qualType?.startsWith('void (const ') && c.type.qualType.includes(' &)'))?.type?.qualType
        : undefined
      const implicitMove = scalarCopy && data.length && !context.inTemplate && node.definitionData.moveCtor?.trivial
        ? children.find(c => c.kind === 'CXXConstructorDecl' && c.isImplicit && !c.explicitlyDeleted &&
            c.type?.qualType?.includes(' &&)'))?.type?.qualType : undefined
      const blockers = children.filter(c => c.name && /(?:Decl|Template)$/.test(c.kind || '')).map(c => c.name!)
      if (children.some(c => c.kind === 'UsingDirectiveDecl' || c.kind === 'UsingDecl')) blockers.push('*')
      const owner = scopes.join('::')
      this.destruction.set(owner, { owner, trivial: !!node.definitionData.dtor.trivial, method, simpleMembers,
        polymorphic: node.definitionData.isPolymorphic ? true : node.bases?.length ? undefined : false,
        implicitBody: !!candidate?.isImplicit || candidate?.explicitlyDefaulted === 'default',
        virtual: !!candidate?.virtual, final: finalClass || !!candidate?.inner?.some(c => c.kind === 'FinalAttr'),
        hasBases: !!node.bases?.length, lookupBlockers: new Set(blockers), bindingFields, referenceFields, implicitCopy, implicitMove,
        plainLayout: !children.some(c => c.kind === 'FieldDecl' || c.kind?.endsWith('Attr') && c.kind !== 'FinalAttr'),
        declaresDeallocator: children.some(c => c.name === 'operator delete' || c.kind === 'UsingDecl') })
    }
    for (const field of (node.inner || []).filter(child => child.kind === 'FieldDecl' && child.hasInClassInitializer)) {
      const initializer = field.inner?.filter(child => !child.kind?.endsWith('Attr')).at(-1)
      if (field.id && initializer) this.fieldDefaults.set(field.id, { node: initializer, name: field.name, context: { ...context, scopes } })
    }
    const owner = { ast: result, scopes, inTemplate: context.inTemplate }
    if (rootId) this.records.set(rootId, owner)
    if (node.id) this.records.set(node.id, owner)
    if (node.previousDecl) this.records.set(node.previousDecl, owner)

    const declaredMembers = (node.inner || []).filter(child => !child.isImplicit &&
      ['FieldDecl', 'CXXMethodDecl'].includes(child.kind || '') && child.name)
    const members = new Map<string, string | undefined>()
    const concrete = !context.inTemplate || node.kind === 'ClassTemplateSpecializationDecl' && node.completeDefinition
    if (!context.inFunction && !context.inTemplate && node.kind === 'CXXRecordDecl' && node.completeDefinition &&
        !node.bases?.length && node.tagUsed !== 'union' &&
        !node.inner?.some(child => child.kind === 'FieldDecl' || child.kind === 'IndirectFieldDecl'))
      this.fieldlessRoots.add(qualifiedName)
    let ownScalars: Set<string> | undefined
    for (const member of declaredMembers) {
      const method = member.id && member.kind === 'CXXMethodDecl' && member.yasaVirtual === false &&
        this.methodDeclarations.get(member.id)
      const symbol = method && method.direct && !method.staticMember && concrete &&
        !members.has(member.name!) ? method.symbol : undefined
      members.set(member.name!, symbol)
    }
    if (node.bases?.length) {
      result._meta.clangBases = node.bases.map((base: any) => ({ type: base.type?.qualType, access: base.access, isVirtual: base.isVirtual }))
      const base = node.bases[0]
      if (!context.inFunction && node.bases.length === 1 && !base.isVirtual && !node.definitionData?.isPolymorphic &&
          !node.inner?.some(child => child.kind === 'FieldDecl' || child.kind === 'IndirectFieldDecl'))
        this.transparentDerived.add(scopes.join('::'))
      const baseType = (base.type?.desugaredQualType || base.type?.qualType || '').replace(/^(?:struct|class)\s+/, '')
      // Record keys omit the leading scope operator. An explicitly global
      // name (also via an alias) must never fall back to an enclosing scope.
      const candidates = baseType.startsWith('::') ? [baseType.slice(2)] :
        [...context.scopes.map((_, i) => context.scopes.slice(0, context.scopes.length - i).join('::') + '::' + baseType), baseType]
      const known = candidates.find(name => this.recordMembers.has(name))
      // A stateless interface contributes no data slots. Its virtual methods
      // still require dispatch, but a nonvirtual getter returning this->field
      // can be proved from the derived declaration and body alone.
      if (concrete && !context.inFunction && node.bases.length === 1 && !base.isVirtual &&
          known && this.fieldlessRoots.has(known)) {
        const ids = declaredMembers.filter(field => field.kind === 'FieldDecl' && field.id && !field.isBitfield &&
          !this.recordMembers.get(known)!.has(field.name!) && ordinaryScalar(canonicalType(field))).map(field => field.id!)
        if (ids.length) ownScalars = new Set(ids)
      }
      const hidden = known ? declaredMembers.filter(child => child.name && this.recordMembers.get(known)!.has(child.name) &&
        !this.overriddenSignature(known, child)) : []
      const distinctMethods: { name: string; inherited: string; declared: string }[] = []
      const view = concrete && this.transparentDerived.has(qualifiedName)
      const distinct = known && (!context.inTemplate || view) && hidden.every(child => {
        if (child.kind === 'FieldDecl') return child.id && !child.isBitfield && ordinaryScalar(canonicalType(child)) &&
          this.scalarFields.get(known)?.has(child.name!)
        // Name hiding does not erase the base subobject. Calls already carry
        // the independently selected direct method, including operator=.
        const name = child.name!, inherited = this.recordMembers.get(known)?.get(name)
        // A data-less view can declare both const and mutable overloads.
        // Check each selected function, never choose one of them by name.
        const method = view && child.yasaVirtual === false && child.id && this.methodDeclarations.get(child.id)
        const declared = method && method.direct && !method.staticMember ? method.symbol : members.get(name)
        if (!inherited || !declared || inherited === declared) return false
        distinctMethods.push({ name, inherited, declared })
        return true
      })
      if (node.bases.length === 1 && !base.isVirtual && known && (!hidden.length || distinct) && !context.inFunction) {
        if (distinctMethods.length) result._meta.clangHiddenMethods = distinctMethods
        // Base::x and Derived::x occupy independent slots. Keep the base key
        // intact for code compiled against Base, and qualify only the new slot.
        for (const field of hidden) {
          if (field.kind !== 'FieldDecl') continue
          const storage = '<field:' + qualifiedName + '::' + field.name + '>'
          this.hiddenFieldNames.set(field.id!, storage)
          const index = fields.indexOf(field.name)
          if (index >= 0) fields[index] = storage
        }
        this.directBases.set(scopes.join('::'), known)
        result.supers = [this.identifier(known, node)]
        result._meta.clangInheritance = 'single_nonvirtual'
      } else {
        result._meta.clangInheritanceGap = node.bases.length > 1 ? 'multiple_bases' : base.isVirtual ? 'virtual_base' :
          !known ? 'unresolved_base' : hidden.length ? 'hidden_member' : 'local_class'
        this.unsupported.set('cpp_baseclass_semantics', (this.unsupported.get('cpp_baseclass_semantics') || 0) + 1)
      }
    }
    if (!context.inFunction) {
      // Clang's construction expression records the selected function type. Only bind it
      // when it identifies a unique ordinary constructor in this class, independently of inherited member lookup.
      const symbols = new Map<string, string | undefined>()
      const hasConstructorTemplate = node.inner?.some(child => child.kind === 'FunctionTemplateDecl' &&
        child.inner?.some(decl => decl.kind === 'CXXConstructorDecl'))
      if (!hasConstructorTemplate) {
        const scalarFieldsOnly = !node.bases?.length && node.tagUsed !== 'union' && (node.inner || []).every(child =>
          child.kind !== 'IndirectFieldDecl' && (child.kind !== 'FieldDecl' || ordinaryScalar(canonicalType(child))))
        for (const ctor of node.inner || []) {
          if (ctor.kind !== 'CXXConstructorDecl' || ctor.isImplicit || !ctor.type?.qualType) continue
          const signature = ctor.type.qualType
          const unsupported = symbols.has(signature) || ctor.explicitlyDefaulted || ctor.explicitlyDeleted
          symbols.set(signature, unsupported ? undefined : ctor.mangledName)
          if (
            !unsupported &&
            ctor.mangledName &&
            ctor.inner?.some((p) => p.kind === 'ParmVarDecl' && functionPointerPattern.test(canonicalType(p)))
          )
            this.callbackConstructors.add(ctor.mangledName)
          if (scalarFieldsOnly && ctor.mangledName && ctor.inner?.some(child => child.kind === 'CompoundStmt') &&
              ctor.inner.every(child => child.kind === 'CompoundStmt' && !child.inner?.length ||
                child.kind === 'ParmVarDecl' && ordinaryScalar(canonicalType(child)) ||
                child.kind === 'CXXCtorInitializer' && child.anyInit?.kind === 'FieldDecl' &&
                child.inner?.length === 1 && passiveScalarOperand(child.inner[0], true))) {
            this.scalarOnlyConstructors.add(ctor.mangledName)
          }
        }
      }
      this.constructorSymbols.set(scopes.join('::'), symbols)
      if (rootId && symbols.size) this.recordConstructors.set(rootId, symbols)
      if (!hasConstructorTemplate && symbols.size === 1 && this.callbackConstructors.size) {
        const ctor = node.inner?.find((c) => c.kind === 'CXXConstructorDecl' && !c.isImplicit)
        if (
          ctor &&
          ctor.mangledName &&
          this.callbackConstructors.has(ctor.mangledName) &&
          ctor.inner?.some((c) => c.kind === 'CompoundStmt' && !c.inner?.length)
        ) {
          const params = ctor.inner.filter((p) => p.kind === 'ParmVarDecl')
          for (const init of ctor.inner) {
            if (init.kind !== 'CXXCtorInitializer' || !this.callbackFields.has(init.anyInit?.id)) continue
            let value = init.inner?.[0]
            while (value?.kind === 'ImplicitCastExpr' || value?.kind === 'ParenExpr') value = value.inner?.[0]
            const ref = value?.kind === 'DeclRefExpr' && value.referencedDecl
            const index = ref?.kind === 'ParmVarDecl' ? params.findIndex((p) => p.id === ref.id) : -1
            if (index >= 0 && functionPointerPattern.test(canonicalType(params[index])))
              this.callbackInitializers.set(init.anyInit.id, { index, arity: params.length })
          }
        }
      }
    }
    if (!context.inFunction && (!node.bases?.length || result._meta.clangInheritance)) {
      for (const parent of result.supers) for (const [name, symbol] of this.recordMembers.get(parent.name) || [])
        if (!members.has(name)) members.set(name, symbol)
      const base = this.directBases.get(qualifiedName) || ''
      const scalarFields = new Set(this.scalarFields.get(base))
      for (const member of declaredMembers) {
        if (member.kind === 'FieldDecl' && !member.isBitfield && ordinaryScalar(canonicalType(member)))
          scalarFields.add(member.name!)
      }
      if (scalarFields.size) this.scalarFields.set(qualifiedName, scalarFields)
      const virtuals = new Map(this.virtualMethods.get(base))
      const slots = new Map(this.virtualCallbacks.get(base))
      for (const child of node.inner || []) {
        if (child.kind !== 'CXXMethodDecl') continue
        const signature = (base && this.overriddenSignature(base, child)) || `${child.name}|${child.type?.qualType}`
        const method = child.id && this.methodDeclarations.get(child.id)
        if (child.virtual || virtuals.has(signature)) {
          const slot = virtuals.get(signature)?.slot || { signature, exact: false, dynamic: false }
          if (method && child.id && !method.staticMember && !context.inTemplate) {
            method.virtualSlot = slot
            virtuals.set(signature, { slot, id: child.id, owner: qualifiedName, symbol: method.symbol })
          } else virtuals.set(signature, undefined)
        }
        // The virtual target stays dynamic. In a known single-inheritance
        // chain, overrides share the registered function-pointer arguments.
        if (
          method &&
          !method.staticMember &&
          virtuals.has(signature) &&
          child.inner?.some((p) => p.kind === 'ParmVarDecl' && functionPointerPattern.test(canonicalType(p)))
        ) {
          const family = slots.get(signature) || method.symbol
          slots.set(signature, family)
          method.callbackFamily = family
        }
      }
      if (slots.size) this.virtualCallbacks.set(qualifiedName, slots)
      if (virtuals.size) this.virtualMethods.set(qualifiedName, virtuals)
      const fields = (node.inner || []).filter(child => child.kind === 'FieldDecl' || child.kind === 'IndirectFieldDecl')
      // A fieldless, baseless class can have a nontrivial implicit constructor
      // solely because it is polymorphic. Its empty body has no source-level
      // calls or writes to instance fields.
      if (!node.bases?.length && !fields.length && node.tagUsed !== 'union') {
        const ctor = node.inner?.find(child => child.kind === 'CXXConstructorDecl' && child.isImplicit &&
          child.explicitlyDefaulted === 'default' && child.type?.qualType === 'void () noexcept' &&
          child.inner?.length === 1 && child.inner[0].kind === 'CompoundStmt' && !child.inner[0].inner?.length)
        if (ctor) this.emptyImplicitDefaults.add(scopes.join('::'))
      }
      if (!node.bases?.length && fields.length && node.tagUsed !== 'union' && fields.every(field =>
        field.kind === 'FieldDecl' && field.name && field.hasInClassInitializer && !field.isBitfield &&
        !/\bvolatile\b/.test(canonicalType(field)) &&
        (isArithmetic(canonicalType(field)) || canonicalType(field).endsWith('*')))) {
        const ctor = node.inner?.find(child => child.kind === 'CXXConstructorDecl' && child.isImplicit &&
          child.explicitlyDefaulted === 'default' && /^void \(\)(?: noexcept(?:\((?:true|false)\))?)?$/.test(child.type?.qualType || ''))
        const body = ctor?.inner?.at(-1)
        if (ctor && body?.kind === 'CompoundStmt' && !body.inner?.length &&
            ctor.inner?.length === fields.length + 1) {
          const initializers = ctor.inner.slice(0, -1).map((init, i) =>
            init.kind === 'CXXCtorInitializer' && init.anyInit?.id === fields[i].id &&
            init.inner?.length === 1 && init.inner[0].kind === 'CXXDefaultInitExpr'
              ? this.fieldDefaults.get(fields[i].id!) : undefined)
          if (initializers.every((value): value is DefaultValue => !!value && this.simpleFieldInitializer(value.node))) {
            this.implicitMemberDefaults.set(scopes.join('::'), {
              signature: ctor.type.qualType,
              fields: initializers.map((value, i) => ({ name: fields[i].name!, type: canonicalType(fields[i]), value })),
            })
          }
        }
      }
      if (node.definitionData?.defaultCtor?.trivial) {
        const owner = scopes.join('::')
        this.trivialDefaults.add(owner)
        if (!node.bases?.length && node.tagUsed !== 'union' && fields.every(field => field.name &&
          field.kind === 'FieldDecl' && !field.isBitfield && !field.hasInClassInitializer &&
          (isArithmetic(canonicalType(field)) || canonicalType(field).endsWith('*')))) {
          this.zeroFields.set(owner, fields.map(field => ({ name: field.name!, type: canonicalType(field) })))
        }
      }
      this.recordMembers.set(scopes.join('::'), members)
    }
    const baseOwner = this.transparentDerived.has(qualifiedName) && this.directBases.get(qualifiedName)
    const inherited = baseOwner && this.baseStorageFields.get(baseOwner)
    if (!node.bases?.length || inherited || ownScalars) {
      // A reference-to-array is spelled T (&)[N]. Its member expression
      // looks like an array after dereferencing, so use the declaration.
      const fields = inherited || ownScalars || new Set<string>(declaredMembers.filter(child => child.kind === 'FieldDecl' &&
        child.id && !/(?:&$|\(\s*&&?\s*\)\s*\[)/.test(canonicalType(child))).map(child => child.id!))
      if (!node.bases?.length && fields.size && node.tagUsed !== 'union' && !context.inFunction)
        this.baseStorageFields.set(qualifiedName, fields)
      if (!ownScalars && node.tagUsed !== 'union' && this.options.language === 'cpp') {
        for (const child of declaredMembers) {
          if (child.kind !== 'FieldDecl' || !child.id || child.isBitfield || !fields.has(child.id)) continue
          const type = canonicalType(child)
          if (ordinaryScalar(type)) this.scalarFieldIds.add(child.id)
          if (/^(?:const )?unsigned (?:int|long|long long)$/.test(type)) this.indexMembers.add(child.id)
          const element = /^std::(?:__\w+::)?vector<([^<>,]+)>$/.exec(type)?.[1]
          if (element && element !== 'bool' && ordinaryScalar(element)) this.vectorMembers.set(child.id, element)
        }
      }
      // Each instantiated member template has its own declaration ID. Index only
      // lvalue-reference results. indexAccessor still verifies the entire body.
      for (const member of node.inner || []) {
        if (inherited && member.name !== 'operator[]') continue
        if (member.name !== 'operator[]' && (node.tagUsed === 'union' ||
            (member.name !== 'operator()' && member.kind !== 'CXXConversionDecl' &&
             member.kind !== 'CXXMethodDecl'))) continue
        const methods = member.kind === 'FunctionTemplateDecl' ? member.inner || [] : [member]
        for (const method of methods) {
          if ((method.kind !== 'CXXMethodDecl' && method.kind !== 'CXXConversionDecl') ||
              !method.id || method.isImplicit || method.virtual || method.storageClass === 'static') continue
          if (ownScalars && (method.kind !== 'CXXMethodDecl' || method.yasaVirtual !== false ||
              method.inner?.some(child => child.kind === 'ParmVarDecl'))) continue
          const type = method.type?.qualType || ''
          const returnsReference = type.includes('->') ? /->.*[^&]&\s*$/.test(type) : /[^&]&\s*\(/.test(type)
          if ((returnsReference || method.yasaReturnsLValue === true || method.kind === 'CXXConversionDecl') && !/\bvolatile\b/.test(type))
            this.accessorOwnerFields.set(method.id, fields)
        }
      }
    }
    result.body.push(...this.declarations(node.inner || [], { ...context, scopes }))
    orderRecordFields(result.body)
    return result
  }

  /** Resolve the declaration, never a value, for two small counted-loop
   * idioms. A parameter can escape before the loop, so checking just the
   * loop body would not suffice. Stop on any use other than a value read
   * or the identified update, including reference binding/address-taking. */
  private parameterLoop(node: Ast, context: Context, loop: any): void {
    const scope = context.counterScope
    if (!scope || !loop.test || context.switchContainers?.has(node)) return
    const parts = node.inner || []
    const down = node.kind === 'WhileStmt'
    const test = down ? parts[0] : parts[2]
    const guard = test?.castKind === 'IntegralToBoolean' ? test.inner?.[0] : test
    let bound: Ast | undefined, index: string | undefined
    if (down) {
      if (parts.length !== 2 || guard?.kind !== 'UnaryOperator' || guard.opcode !== '--' || !guard.isPostfix) return
      bound = guard.inner?.[0]
    } else {
      const init = parts[0]?.inner?.[0], update = parts[3]
      const [left, right] = guard?.inner || []
      index = init?.id
      if (parts[0]?.kind !== 'DeclStmt' || parts[0].inner?.length !== 1 || init?.kind !== 'VarDecl' ||
          init.storageClass || init.tls || !index || canonicalType(init) !== 'int' ||
          init.inner?.length !== 1 || init.inner[0].kind !== 'IntegerLiteral' || String(init.inner[0].value) !== '0' ||
          parts[1]?.kind || guard?.kind !== 'BinaryOperator' || guard.opcode !== '<' ||
          left?.castKind !== 'LValueToRValue' || left.inner?.[0]?.referencedDecl?.id !== index ||
          update?.kind !== 'UnaryOperator' || update.opcode !== '++' || update.inner?.[0]?.referencedDecl?.id !== index ||
          right?.castKind !== 'LValueToRValue') return
      bound = right.inner?.[0]
    }
    const id = bound?.referencedDecl?.id
    if (!id || bound?.kind !== 'DeclRefExpr') return
    const param = scope.parameters.find(p => p.id === id)
    if (!param) return
    const type = canonicalType(param)
    if (type !== 'int' && type !== (down ? 'unsigned int' : 'const int')) return
    const pending = [scope.body]
    let budget = 2048
    while (pending.length) {
      const item = pending.pop()!
      if (--budget < 0 || item.kind?.endsWith('AsmStmt') || item.kind === 'LambdaExpr') return
      if ((down && item === guard) || (index && item === parts[3])) continue
      if (item.kind === 'ImplicitCastExpr' && item.castKind === 'LValueToRValue' &&
          item.inner?.[0]?.kind === 'DeclRefExpr' &&
          (item.inner[0].referencedDecl?.id === id || index && item.inner[0].referencedDecl?.id === index)) continue
      if (item.referencedDecl?.id === id || index && item.referencedDecl?.id === index) return
      for (const child of item.inner || []) pending.push(child)
    }
    const body = [parts.at(-1)!]
    while (body.length) {
      const item = body.pop()!
      if (!item || --budget < 0 || /^(?:Label|Case|Default|Goto|IndirectGoto|Return|Break|Continue|While|Do|For|CXXForRange)Stmt$/.test(item.kind || '')) return
      for (const child of item.inner || []) body.push(child)
    }
    // The index binding is already on the initializer, guard and update.
    // Avoid a second copy of its process-local Clang address in the proof.
    loop._meta.clangParameterLoop = { id, down }
    if (type === 'unsigned int') this.scalarWidths.push({ node: loop, type, use: 'counter' })
  }

  /** Resolve a simple signed integer loop before runtime scopes are attached to
   * the UAST. Preserve the loop and its body even when the first test fails. */
  private describeCounter(parts: Ast[]): { id: string; initial: number; bound: number; step?: number } | undefined {
    const [init, , test, update, body] = parts
    const index = init?.inner?.[0]
    if (init?.kind !== 'DeclStmt' || init.inner?.length !== 1 || index?.kind !== 'VarDecl' ||
        !index.id || index.storageClass || index.tls || canonicalType(index) !== 'int' ||
        index.inner?.length !== 1 || test?.kind !== 'BinaryOperator' ||
        !['<', '<=', '>', '>=', '==', '!='].includes(test.opcode)) return
    const [read, limit] = test.inner || []
    if (read?.castKind !== 'LValueToRValue' || read.inner?.[0]?.referencedDecl?.id !== index.id ||
        !limit || canonicalType(limit) !== 'int' || canonicalType(index.inner[0]) !== 'int') return
    const initial = this.enumConstant(index.inner[0])
    const bound = this.enumConstant(limit)
    if (initial === undefined || bound === undefined || initial < -32767n || initial > 32767n ||
        bound < -32767n || bound > 32767n) return
    const start = { id: index.id, initial: Number(initial), bound: Number(bound) }
    if (update?.kind !== 'UnaryOperator' || !['++', '--'].includes(update.opcode) ||
        update.inner?.[0]?.referencedDecl?.id !== index.id) return start
    // Only trust later tests when the step is the sole possible writer.
    // Bail out on address-taking, inline assembly, labels or large bodies.
    const pending = [body]
    let budget = 2048
    while (pending.length) {
      const item = pending.pop()!
      if (!item || --budget < 0 || item.kind === 'LabelStmt' || item.kind?.endsWith('AsmStmt')) return start
      if (item.kind === 'ImplicitCastExpr' && item.castKind === 'LValueToRValue' &&
          item.inner?.[0]?.referencedDecl?.id === index.id) continue
      if (item.referencedDecl?.id === index.id) return start
      for (const child of item.inner || []) pending.push(child)
    }
    return { ...start, step: update.opcode === '++' ? 1 : -1 }
  }

  private enumConstant(node: Ast | undefined): bigint | undefined {
    if (!node) return undefined
    if (node.kind === 'SubstNonTypeTemplateParmExpr') return this.enumConstant(substitutedArgument(node))
    if (node.value !== undefined) {
      if (node.value === true || node.value === 'true') return 1n
      if (node.value === false || node.value === 'false') return 0n
      return /^-?\d+$/.test(String(node.value)) ? BigInt(node.value) : undefined
    }
    if (['ConstantExpr', 'ParenExpr'].includes(node.kind || '') && node.inner?.length === 1) return this.enumConstant(node.inner[0])
    if (node.kind === 'UnaryOperator' && ['+', '-'].includes(node.opcode) && node.inner?.length === 1 &&
        /^(?:int|long|long long)$/.test(node.type?.qualType || '') && node.inner[0].kind === 'IntegerLiteral') {
      const value = this.enumConstant(node.inner[0])
      if (value !== undefined) return node.opcode === '-' ? -value : value
    }
    if (node.kind !== 'ImplicitCastExpr' || node.inner?.length !== 1) return undefined
    const value = this.enumConstant(node.inner[0])
    if (value === undefined) return undefined
    if (node.castKind === 'IntegralToBoolean') return value === 0n ? 0n : 1n
    if (node.castKind !== 'IntegralCast') return undefined
    const type = scalarValueType(node)
    const sourceType = scalarValueType(node.inner[0])
    const ranks: Record<string, number> = { 'signed char': 1, 'unsigned char': 1, short: 2, 'unsigned short': 2,
      int: 3, 'unsigned int': 3, long: 4, 'unsigned long': 4, 'long long': 5, 'unsigned long long': 5 }
    // A compiler-folded signed source value fits the corresponding unsigned
    // type when nonnegative; same-signedness non-narrowing conversions also
    // preserve it. This avoids assuming that the compilation target has 32-bit int.
    const sourceRank = ranks[sourceType], targetRank = ranks[type]
    if (sourceRank && targetRank >= sourceRank &&
        (type.startsWith('unsigned ') ? value >= 0n : !sourceType.startsWith('unsigned '))) return value
    // Only unwrap value-preserving casts within the target's guaranteed range.
    // Larger or implementation-dependent conversions retain a coverage diagnostic.
    const widths: Record<string, number> = { 'signed char': 8, 'unsigned char': 8, short: 16, 'unsigned short': 16,
      int: 16, 'unsigned int': 16, long: 32, 'unsigned long': 32, 'long long': 64, 'unsigned long long': 64 }
    const width = widths[type]
    if (!width) return undefined
    const unsigned = type.startsWith('unsigned ')
    const limit = 1n << BigInt(width - (unsigned ? 0 : 1))
    return value >= (unsigned ? 0n : -limit) && value < limit ? value : undefined
  }

  private enumEntries(node: Ast) {
    let next: bigint | undefined = 0n
    return (node.inner || [])
      .filter((child) => child.kind === 'EnumConstantDecl')
      .map((child) => {
      const expression = child.inner?.[0]
      const value = expression ? this.enumConstant(expression) : next
      next = value === undefined ? undefined : value + 1n
      if (child.id && value !== undefined) this.enumValues.set(child.id, value.toString())
        return { child, value, expression }
      })
  }

  private enumeration(node: Ast, context: Context, projectConstants = false): any {
    if (this.options.language === 'cpp' && node.name && !context.inFunction && !context.inTemplate)
      this.enumTypes.add([...context.scopes, node.name].join('::'))
    const entries = this.enumEntries(node)
    // enumEntries has already indexed each folded value by its TU-local ID.
    // Preserve the entire declaration if even one initializer needs lowering.
    if (projectConstants && entries.every(entry => entry.value !== undefined)) return
    const declarations = entries.map(({ child, value, expression }) => {
      const numeric = Number(value)
      let literal: any
      if (value === undefined) {
        literal = expression ? this.expression(expression, context) : this.attach(UAST.noop(), child)
        // Preserve the unresolved initializer/expression instead of discarding the
        // enum declaration. Consumers can distinguish a compiler-folded value from
        // one whose value is only available after template instantiation.
        literal._meta = { ...literal._meta, dependentEnumValue: true }
      } else literal = this.attach(UAST.literal(Number.isSafeInteger(numeric) ? numeric : value.toString(), 'number'), child)
      return this.attach(UAST.variableDeclaration(this.identifier(child.name || '_', child, child.id), literal, false, this.type(child.type?.qualType)), child)
    })
    const result: any = this.attach(UAST.classDefinition(this.identifier(node.name || 'anonymous_enum', node, node.id), declarations, []), node)
    result._meta.kind = 'enum'
    return result
  }

  private vectorExpression(node: Ast, context: Context): any {
    const shuffle = node.kind === 'ShuffleVectorExpr'
    const children = node.inner || []
    const sources = children.slice(0, shuffle ? 2 : 1)
    const from = fixedVector(sources[0])
    const other = fixedVector(sources[1])
    const to = fixedVector(node)
    // Even if a mask is dynamic or has unspecified lanes, keep operand side effects
    // in the graph. Do not turn an undefined lane (-1) into a read from lane zero.
    const partial = () =>
      this.attach(
        UAST.sequence([...children.map((child) => this.expression(child, context)), this.unsupportedNode(node)]),
        node
      )
    if (
      !from ||
      !to ||
      to.length > this.implicitArrayBudget ||
      (shuffle
        ? !other ||
          from.length !== other.length ||
          from.element !== other.element ||
          from.element !== to.element ||
          children.length !== to.length + 2
        : children.length !== 1 || from.length !== to.length)
    )
      return partial()
    const lanes = shuffle
      ? children
          .slice(2)
          .map((mask) => (mask.kind === 'ConstantExpr' && /^\d+$/.test(String(mask.value)) ? Number(mask.value) : NaN))
      : Array.from({ length: to.length }, (_, index) => index)
    if (lanes.some((index) => !Number.isSafeInteger(index) || index >= from.length * sources.length)) return partial()
    this.implicitArrayBudget -= to.length
    // Each source expression is evaluated once, even if the same lane occurs twice.
    const slot = (i: number) => this.identifier('<vector.source.' + i + '>', sources[i])
    const saved = sources.map((input, i) =>
      this.attach(
        UAST.variableDeclaration(slot(i), this.expression(input, context), false, this.type(canonicalType(input))),
        input
      )
    )
    const properties = lanes.map((lane, i) => {
      const read = this.attach(
        UAST.memberAccess(slot(Math.floor(lane / from.length)), UAST.literal(lane % from.length, 'number'), true),
        shuffle ? children[i + 2] : node
      )
      const value = shuffle ? read : this.attach(UAST.castExpression(read, this.type(to.element)), node)
      return UAST.objectProperty(UAST.literal(i, 'number'), value)
    })
    const array = this.attach(UAST.objectExpression(properties), node)
    array._meta.isArray = true
    const result = this.attach(UAST.sequence([...saved, array]), node)
    result._meta.clangVector = {
      operation: shuffle ? 'shuffle' : 'convert',
      sourceElementType: from.element,
      sourceLength: from.length,
      elementType: to.element,
      lanes,
    }
    return result
  }

  private arrayCopy(node: Ast, context: Context): any {
    const [common, element] = node.inner || []
    const shape = /^([^\[\]]+?)\s*\[(\d+)\]$/.exec(canonicalType(node))
    const count = Number(shape?.[2])
    const access = element?.inner?.[0]
    const [decay, index] = access?.inner || []
    if (!shape || !ordinaryScalar(shape[1]) || !Number.isSafeInteger(count) || count < 1 || count > this.implicitArrayBudget ||
        node.inner?.length !== 2 || common?.kind !== 'OpaqueValueExpr' || !common.id || common.inner?.length !== 1 ||
        element?.kind !== 'ImplicitCastExpr' || element.castKind !== 'LValueToRValue' || element.inner?.length !== 1 ||
        canonicalType(element) !== shape[1] || access?.kind !== 'ArraySubscriptExpr' || access.inner?.length !== 2 ||
        decay?.kind !== 'ImplicitCastExpr' || decay.castKind !== 'ArrayToPointerDecay' || decay.inner?.length !== 1 ||
        decay.inner[0].kind !== 'OpaqueValueExpr' || decay.inner[0].id !== common.id || index?.kind !== 'ArrayInitIndexExpr' ||
        /\b(?:volatile|_Atomic)\b/.test(canonicalType(common)))
      return this.unsupportedNode(node)
    this.implicitArrayBudget -= count
    const source = this.expression(common.inner[0], context)
    if (source.type === 'Noop') {
      this.implicitArrayBudget += count
      return this.unsupportedNode(node)
    }
    // Clang evaluates the opaque source once. Read each scalar into a fresh
    // array so a later write to the destination cannot change the source.
    const slot = () => this.identifier('<array.copy.source>', common)
    const saved = this.attach(UAST.variableDeclaration(slot(), source, false, this.type(canonicalType(common))), common)
    const properties = Array.from({ length: count }, (_, i) => UAST.objectProperty(UAST.literal(i, 'number'),
      this.attach(UAST.memberAccess(slot(), UAST.literal(i, 'number'), true), access)))
    const array = this.attach(UAST.objectExpression(properties), node)
    array._meta.isArray = true
    const result = this.attach(UAST.sequence([saved, array]), node)
    result._meta.clangArrayCopy = { length: count, elementType: shape[1] }
    return result
  }

  private fieldInitializerKey(node: Ast): string | undefined {
    const start = this.offset(node.range?.begin), end = this.offset(node.range?.end)
    if (start !== undefined && end !== undefined) return [start, end, node.kind, canonicalType(node)].join('|')
  }

  private objectFieldDefault(input: Ast, type: string, context: Context): any {
    let core = input
    let cleanup = false
    let boundTemporary = false
    while (core.kind === 'ExprWithCleanups' || core.kind === 'CXXBindTemporaryExpr') {
      if (core.inner?.length !== 1) return
      cleanup = true
      if (core.kind === 'CXXBindTemporaryExpr') boundTemporary = true
      core = core.inner[0]
    }
    if (core.valueCategory !== 'prvalue' || canonicalType(core) !== type || /\[[^\]]*\]$/.test(type)) return
    const record = context.inTemplate ? undefined : this.destructionRecord(type, context)
    const construct = core.kind === 'CXXConstructExpr' || core.kind === 'CXXTemporaryObjectExpr'
    if (construct) {
      if (core.constructionKind !== 'complete' || !core.ctorType?.qualType) return
    } else if (core.kind === 'InitListExpr') {
      // A semantic list containing member defaults is a record initializer even
      // when an inline namespace or specialization prevents a name lookup.
      if (!record && !core.inner?.some(child => child.kind === 'CXXDefaultInitExpr')) return
      if (core.inner?.some(child => child.kind === 'ImplicitValueInitExpr' && !ordinaryScalar(canonicalType(child)))) return
    } else if (core.kind !== 'CallExpr' || (!record && !boundTemporary)) return

    const signature = core.ctorType?.qualType
    const info = { type, kind: core.kind, signature, zeroBeforeConstructor: !!core.zeroing, cleanup }
    if (construct && core.zeroing && !core.inner?.length && record?.trivial && !cleanup &&
        /^void \(\)(?: noexcept)?$/.test(signature)) {
      const fields = this.zeroFields.get(record.owner)
      if (fields) {
        const result = this.attach(UAST.objectExpression(fields.map(field =>
          UAST.objectProperty(this.identifier(field.name, core), this.zeroScalar(field.type)))), core)
        result._meta.clangObjectFieldDefault = info
        return result
      }
    }
    const result = this.expression(core, context)
    if (result.type === 'Noop') return
    result._meta.clangObjectFieldDefault = info
    if (construct) {
      const symbol = record && this.constructorSymbols.get(record.owner)?.get(signature)
      if (symbol) result._meta.clangConstructorSymbol = symbol
      // A signature on a library type is sufficient to retain its construction,
      // but does not establish its field writes, zero-initialization or body.
      if (!symbol || core.zeroing || !this.scalarOnlyConstructors.has(symbol))
        this.unsupported.set('aggregate_default_constructor', (this.unsupported.get('aggregate_default_constructor') || 0) + 1)
    }
    if (cleanup || !record?.trivial)
      this.unsupported.set('aggregate_default_lifetime', (this.unsupported.get('aggregate_default_lifetime') || 0) + 1)
    return result
  }

  private aggregateElement(node: Ast, context: Context): any {
    if (node.kind !== 'CXXDefaultInitExpr' || !node.hasRewrittenInit || node.inner?.length !== 1 ||
        node.valueCategory !== 'prvalue') return this.expression(node, context)
    // Clang supplies the expression selected at this initialization site. A
    // reference to 'this' would need to bind to the aggregate being built.
    const expression = node.inner[0]
    const pending = [expression]
    while (pending.length) {
      const part = pending.pop()!
      // A nested member default has its own receiver and is checked when its
      // field is converted. Its failure need not erase the other members.
      if (part.kind === 'CXXDefaultInitExpr') continue
      if (part.kind === 'CXXThisExpr') return this.unsupportedNode(node)
      pending.push(...(part.inner || []), ...(part.array_filler || []))
    }
    const type = canonicalType(node)
    const fieldContext = { ...context, aggregateFieldDefault: true }
    // A named enum is a scalar even when Clang spells the field with an alias
    // and qualifies the enumerator differently. Only unwrap parentheses, never
    // a one-member aggregate or an unresolved reference with the same spelling.
    let core = expression
    while (core.kind === 'ParenExpr' && core.inner?.length === 1) core = core.inner[0]
    const enumerator = core.kind === 'DeclRefExpr' && core.referencedDecl?.kind === 'EnumConstantDecl' &&
      this.enumValues.has(core.referencedDecl.id)
    const result = ordinaryScalar(type) || enumerator
      ? this.expression(expression, fieldContext)
      : this.objectFieldDefault(expression, type, fieldContext)
    if (!result || result.type === 'Noop') return this.unsupportedNode(node)
    result._meta.clangAggregateFieldDefault = { kind: expression.kind, definition: result._meta.originalLocation }
    return this.attach(result, node)
  }

  private initializer(node: Ast, context: Context): any {
    const spelling = node.type?.desugaredQualType || node.type?.qualType || ''
    const fixed = fixedStdArray(spelling)
    const backing = node.inner?.[0]
    // Clang exposes the library aggregate's sole native array here. Project
    // both explicit elements and an implicitly zeroed backing array by index.
    if (fixed && node.inner?.length === 1 && backing && ['InitListExpr','ImplicitValueInitExpr'].includes(backing.kind || '') &&
        canonicalType(backing) === fixed.element + '[' + fixed.length + ']') {
      const result = this.attach(this.expression(backing, context), node)
      result._meta.clangStdArray = true
      return result
    }
    if (fixed) this.unsupported.set('std_array_initializer_layout', (this.unsupported.get('std_array_initializer_layout') || 0) + 1)
    const array = /\[(\d+)\]/.exec(spelling)
    const recordName = recordFieldKey(spelling.replace(/^(?:(?:const|volatile|restrict)\s+)*/, '').replace(/^(?:struct|class|union)\s+/, ''))
    const unionField = node.field && (this.unionSlots.get(node.field.id) || this.anonymousFields.get(node.field.id) || node.field.name)
    const fields = unionField ? [unionField] : node.yasaExternalLayout ?
      node.yasaExternalLayout.map((key: string | number | null) => typeof key === 'number' ? anonymousFieldName(key) : key) :
      this.fieldsByDeclaration.get(node.yasaInitRecord || node.type?.typeAliasDeclId) ??
      this.unnamedLayouts.get(spelling) ?? this.recordFields.get(recordName) ??
      (!node.yasaInitRecord && !array ? this.externalLayouts.get(recordName) : undefined)
    const references = this.referenceFieldIds.size && !array && !node.field
      ? this.destructionRecord(recordName, context)?.referenceFields : undefined
    const values = node.array_filler ? node.array_filler.slice(1) : node.inner || []
    const properties = values.map((child: Ast, index: number) => {
      const field = fields?.[index]
      let value = this.aggregateElement(child, context)
      const reference = references?.get(index)
      if (reference && child.valueCategory === 'lvalue') {
        value = this.attach(UAST.referenceExpression(value), child)
        value._meta.clangReferenceField = reference
      }
      const property = UAST.objectProperty(field ? this.identifier(field, child) : UAST.literal(index, 'number'), value)
      if (node.field?.name && node.field.name !== field) property.key._meta.clangFieldSpelling = node.field.name
      if (!field && child.kind === 'CXXDefaultInitExpr' && child.inner?.length === 1 && value._meta?.clangAggregateFieldDefault)
        this.pendingDefaultFieldNames.push({ key: this.fieldInitializerKey(child.inner[0]), property })
      return property
    })
    const result: any = this.attach(UAST.objectExpression(properties), node)
    result._meta.initializerList = true
    if (array) result._meta.isArray = true
    if (node.array_filler?.[0]) {
      result._meta.clangArrayDefault = this.expression(node.array_filler[0], context)
      if (array && values.length < Number(array[1])) {
        const missing = Number(array[1]) - values.length
        const element = String(node.array_filler[0].type?.desugaredQualType || node.array_filler[0].type?.qualType || '').replace(/\[\d+\]/g, '').trim()
        const scalar = /\*/.test(element) || /^(?:(?:const|volatile|restrict|signed|unsigned)\s+)*(?:char|short|int|long|long long|long double|float|double|bool|_Bool)(?: int)?$/.test(element)
        if (scalar && missing <= this.implicitArrayBudget) {
          this.implicitArrayBudget -= missing
          for (let index = values.length; index < Number(array[1]); index++) {
            properties.push(UAST.objectProperty(UAST.literal(index, 'number'), this.expression(node.array_filler[0], context)))
          }
          result._meta.clangArrayFilled = missing
        } else {
          result._meta.clangImplicitArrayTail = {
            count: missing,
            elementType: element,
            defaultValue: this.expression(node.array_filler[0], context),
            expanded: false,
          }
        }
      }
    }
    return result
  }

  private switch(node: Ast, context: Context): any {
    const children = [...(node.inner || [])]
    const body = children.pop()
    const condition = children.pop()
    // The body can be any statement, including a single unbraced case.
    const statements = body?.kind === 'CompoundStmt' ? body.inner || [] : body ? [body] : []
    const clauses: any[] = []
    let current: any
    const prefix: Ast[] = []
    for (const statement of statements) {
      if (statement.kind === 'CaseStmt' || statement.kind === 'DefaultStmt') break
      prefix.push(statement)
    }
    const hoist = this.options.language === 'c' && prefix.length > 0 && prefix.every(statement => statement.kind === 'DeclStmt' &&
      statement.inner?.every(decl => decl.kind === 'VarDecl' && !decl.init &&
        !(decl.inner || []).some(child => !child.kind?.endsWith('Attr'))))
    const declarations: any[] = []
    let holder: any
    let ownerIndex = -1
    const entries = new Map<Ast, string>()
    const containers = new Set<Ast>()
    // Enter a plain block at the label, not at its first instruction. A
    // nested switch owns its own labels. Do not bypass a declaration or
    // re-evaluate the test when jumping into the middle of a branch.
    const collect = (part: Ast): void => {
      if (part.kind === 'CompoundStmt') {
        for (const child of part.inner || []) {
          if (child.kind === 'DeclStmt') break
          collect(child)
        }
      } else if (part.kind === 'LabelStmt' || part.kind === 'AttributedStmt') {
        const child = part.inner?.find(item => !item.kind?.endsWith('Attr'))
        if (child) collect(child)
      } else if (part.kind === 'IfStmt' && !part.isConstexpr && part.inner?.length === (part.hasElse ? 3 : 2)) {
        const before = entries.size
        for (const arm of part.inner.slice(1)) collect(arm)
        if (entries.size > before) containers.add(part)
      } else if ((part.kind === 'DoStmt' || part.kind === 'WhileStmt') && part.inner?.length === 2) {
        // A switch can enter the middle of a loop. Preserve its normal
        // guard and back edge. Only the entry via a label skips the test.
        const before = entries.size
        collect(part.inner[part.kind === 'DoStmt' ? 0 : 1])
        if (entries.size > before) containers.add(part)
      } else if (part.kind === 'CaseStmt' || part.kind === 'DefaultStmt') {
        if (part.isGNURange) return
        const label = '<case@' + (this.begins(part) ?? 0) + ':' + clauses.length + '>'
        entries.set(part, label)
        const jump = this.attach(UAST.noop(), part)
        jump._meta.goto = label
        const test = part.kind === 'CaseStmt' ? this.expression(part.inner?.[0], context) : null
        const entry = this.attach(UAST.caseClause(test, jump), part)
        entry._meta.cCaseOwner = ownerIndex
        clauses.push(entry)
        const child = part.inner?.at(-1)
        if (child) collect(child)
      }
    }
    const append = (statement: Ast): void => {
      // An ordinary label may wrap a case/default label. It does not make
      // that case or its following statements a pre-switch unreachable prefix.
      const labels: Ast[] = []
      const attributes: string[] = []
      let labelled = statement
      while (labelled.kind === 'LabelStmt' || labelled.kind === 'AttributedStmt') {
        const target = labelled.inner?.find(child => !child.kind?.endsWith('Attr'))
        if (!target) break
        if (labelled.kind === 'LabelStmt') labels.push(labelled)
        else for (const attr of labelled.inner || []) if (attr.kind?.endsWith('Attr')) attributes.push(attr.kind)
        labelled = target
      }
      if (labelled !== statement && (labelled.kind === 'CaseStmt' || labelled.kind === 'DefaultStmt')) {
        const first = clauses.length
        append(labelled)
        if (attributes.length && clauses[first]) clauses[first]._meta.clangAttributes = attributes
        if (labels.length && clauses[first]) {
          let marker: any = this.attach(UAST.noop(), labels.at(-1)!)
          for (const label of [...labels].reverse()) {
            marker = this.attach(UAST.labeledStatement(this.identifier(label.name || '_', label), marker), label)
          }
          clauses[first].body.body.unshift(marker)
        }
        return
      }
      if (statement.kind === 'CaseStmt' || statement.kind === 'DefaultStmt') {
        const parts = statement.inner || []
        current = this.attach(UAST.caseClause(statement.kind === 'CaseStmt' ? this.expression(parts[0], context) : null, UAST.scopedStatement([])), statement)
        if (statement.isGNURange) {
          const low = this.enumConstant(parts[0]), high = this.enumConstant(parts[1])
          if (low !== undefined && high !== undefined && high >= low && high - low < 256n && Number(high - low + 1n) <= this.caseRangeBudget) {
            this.caseRangeBudget -= Number(high - low + 1n)
            for (let value = low; value <= high; value++) {
              const numeric = Number(value)
              current = this.attach(UAST.caseClause(this.attach(UAST.literal(Number.isSafeInteger(numeric) ? numeric : value.toString(), 'number'), parts[0]), UAST.scopedStatement([])), statement)
              current._meta.clangCaseRange = { low: low.toString(), high: high.toString(), expanded: true }
              clauses.push(current)
            }
          } else {
            current._meta.clangCaseRange = { upper: this.expression(parts[1], context), expanded: false }
            this.unsupported.set('case_range_control_flow', (this.unsupported.get('case_range_control_flow') || 0) + 1)
            clauses.push(current)
          }
          ownerIndex = clauses.length - 1
          if (parts[2]) append(parts[2])
          return
        }
        ownerIndex = clauses.length
        clauses.push(current)
        const next = statement.kind === 'CaseStmt' ? parts[1] : parts[0]
        if (next) append(next)
        return
      }
      if (!current && hoist) {
        declarations.push(...this.flatten([this.visit(statement, context)]))
        return
      }
      if (!current && !holder) {
        // A label inside this code may still be reachable. Keep its lexical
        // body exactly once, without making it a default or fallthrough arm.
        holder = this.attach(UAST.caseClause(UAST.noop() as any, UAST.scopedStatement([])), body!)
        holder._meta.unreachable = true
        holder._meta.clangSwitchPrefix = true
        ownerIndex = clauses.length
        clauses.push(holder)
      }
      const previous = entries.size
      collect(statement)
      const converted = this.statement(statement, entries.size === previous ? context :
        { ...context, switchEntries: entries, switchContainers: containers })
      const owner = current || holder
      owner.body.body.push(converted)
    }
    for (const statement of statements) append(statement)
    if (holder) {
      // Skipping pure unreachable expressions is exact. Declarations may
      // affect later names and jump targets may enter otherwise dead code.
      const uncertain = (part: Ast): boolean => part.kind === 'DeclStmt' || part.kind === 'LabelStmt' ||
        part.kind === 'GotoStmt' || part.kind === 'IndirectGotoStmt' ||
        ((part.kind === 'CaseStmt' || part.kind === 'DefaultStmt') && !entries.has(part)) ||
        !!part.inner?.some(uncertain)
      if (prefix.some(uncertain))
        this.unsupported.set('switch_pre_label_statement', (this.unsupported.get('switch_pre_label_statement') || 0) + holder.body.body.length)
    }
    const result = this.attach(UAST.switchStatement(this.expression(condition, context), clauses), node)
    if (hoist) {
      let name = '__yasa_switch_value_' + (this.begins(node) ?? 0)
      while (this.options.raw.includes(name)) name += '_'
      const temporary = this.identifier(name, condition!)
      const saved = this.attach(UAST.variableDeclaration(temporary, result.discriminant, false, this.type(condition?.type?.qualType)), condition!)
      result.discriminant = this.identifier(name, condition!)
      result._meta.clangSwitchDeclarations = true
      return this.attach(UAST.scopedStatement([...children.map(child => this.statement(child, context)), saved, ...declarations, result]), node)
    }
    return children.length ? this.attach(UAST.scopedStatement([...children.map(child => this.statement(child, context)), result]), node) : result
  }

  /** A named lvalue is safe to project repeatedly. Do not duplicate calls,
   * conversions, tuple getters, or a user-defined copy constructor. */
  private bindLocalAggregate(node: Ast, source: Ast, bindings: Ast[], owner: any, context: Context): 'alias' | 'copy' | undefined {
    const locals = context.cppBindings
    const type = canonicalType(node)
    if (!locals || !node.id || node.storageClass || !bindings.length || /&&$|\bvolatile\b/.test(type)) return
    const objectType = type.replace(/\s*&$/, '').replace(/^const /, '')
    const fields = this.destructionRecord(objectType, context)?.bindingFields
    if (!fields || fields.length !== bindings.length) return
    const projections: Ast[] = []
    for (const [index, binding] of bindings.entries()) {
      const field = binding.inner?.[0]
      if (field?.kind !== 'MemberExpr' || !field.name || field.referencedMemberDecl !== fields[index] ||
          field.inner?.[0]?.referencedDecl?.id !== node.id) return
      projections.push(field)
    }
    if (type.endsWith('&')) {
      if (!stableBindingOwner(locals, source, bindings)) return
      locals.aliases ??= new Map()
      bindings.forEach((binding, i) => locals.aliases!.set(binding.id!, { owner: source, field: projections[i] }))
      return 'alias'
    }
    if (source.kind === 'InitListExpr') return 'copy'
    if (source.kind !== 'CXXConstructExpr' || source.inner?.length !== 1) return
    const input = source.inner[0]
    const original = input.kind === 'ImplicitCastExpr' && input.castKind === 'NoOp' ? input.inner?.[0] : input
    if (original?.kind !== 'DeclRefExpr' || !['VarDecl', 'ParmVarDecl'].includes(original.referencedDecl?.kind) ||
        canonicalType(original).replace(/^const /, '') !== objectType) return
    // Copy the values into a distinct hidden object, preserving pointer values.
    const properties = projections.map(field => UAST.objectProperty(this.identifier(field.name!, field),
      this.expression({ ...field, inner: [original] }, context)))
    owner.init = this.attach(UAST.objectExpression(properties), source)
    owner.init._meta.initializerList = true
    return 'copy'
  }

  private structuredBinding(node: Ast, context: Context, rangeElement = false): any[] {
    const members = node.inner || []
    const source = members.find(child => child.kind !== 'BindingDecl' && !child.kind?.endsWith('Attr'))
    const bindings = members.filter(child => child.kind === 'BindingDecl')
    const name = '<binding.object.' + ++this.bindingSequence + '>'
    const owner = this.variable({ ...node, name, inner: rangeElement || !source ? [] : [source] }, context)
    owner._meta.clangStructuredBinding = bindings.map(child => child.name)
    const mode = source && !rangeElement ? this.bindLocalAggregate(node, source, bindings, owner, context) : undefined
    if (mode) owner._meta.clangBindingMode = mode
    const nested = { ...context, bindingObject: { id: node.id!, name } }
    let missing = false
    // Only an owned, const, trivially destroyed object with direct const scalar
    // fields is safe to read as independent values. Other bindings may alias.
    const type = canonicalType(node)
    const record = type.startsWith('const ') && !type.endsWith('&') ? this.destructionRecord(type.slice(6), context) : undefined
    let snapshot = !!(context.inFunction && record?.trivial && record.simpleMembers && !record.hasBases)
    const declarations = bindings.map(binding => {
      const first = binding.inner?.[0]
      const projection = first?.kind === 'VarDecl' ? first.inner?.find(child => !child.kind?.endsWith('Attr')) : first
      const direct = projection?.kind === 'MemberExpr' && projection.inner?.[0]?.referencedDecl?.id === node.id
      const fieldType = projection ? canonicalType(projection) : ''
      snapshot = snapshot && direct && fieldType.startsWith('const ') && ordinaryScalar(fieldType)
      if (!projection) missing = true
      // Tuple-like bindings contain Clang's implicit holding variable. Evaluate
      // its initializer (including ADL/member get) once, in binding order.
      const declaration = this.variable({ ...binding, type: first?.type || binding.type, inner: projection && mode !== 'alias' ? [projection] : [] }, nested)
      if (mode === 'alias') declaration._meta.clangBindingField = projection!.referencedMemberDecl
      return declaration
    })
    if (missing || !bindings.length) this.unsupported.set('structured_binding_pattern', (this.unsupported.get('structured_binding_pattern') || 0) + 1)
    if (!missing && !snapshot && !mode) this.unsupported.set('structured_binding_reference_semantics', (this.unsupported.get('structured_binding_reference_semantics') || 0) + 1)
    return [owner, ...declarations]
  }

  private typePredicate(node: Ast): boolean | undefined {
    if (this.options.language !== 'cpp') return undefined
    if (node.kind === 'TypeTraitExpr' && typeof node.yasaTraitResult === 'boolean') return node.yasaTraitResult
    const operation = /^(__is_same|__is_same_as|__is_enum)\s*\(/.exec(this.text(node))?.[1]
    if (!operation) return undefined
    const operand = (type: Ast | undefined): { id: string; kind: string; qualifiers: string } | undefined => {
      if (!type) return undefined
      let qualifiers = ''
      while (typePredicateWrappers.has(type.kind || '')) {
        if (type.inner?.length !== 1 || !type.inner[0] || type.isDependent || type.isInstantiationDependent) return undefined
        if (type.kind === 'QualType') {
          if (qualifiers || !type.qualifiers || !/^(?:const|volatile|restrict)(?: (?:const|volatile|restrict))*$/.test(type.qualifiers))
            return undefined
          qualifiers = type.qualifiers
        }
        type = type.inner[0]
      }
      if (!type.id || type.isDependent || type.isInstantiationDependent ||
          !['BuiltinType', 'RecordType', 'EnumType'].includes(type.kind || '')) return undefined
      return { id: type.id, kind: type.kind!, qualifiers }
    }
    const args = node.inner || []
    const a = args[0] && operand(args[0])
    if (!a) return undefined
    if (operation === '__is_enum' && args.length === 1) return a.kind === 'EnumType'
    if (args.length !== 2) return undefined
    const b = operand(args[1])
    if (!b) return undefined
    if (a.qualifiers !== b.qualifiers || a.kind !== b.kind) return false
    if (a.id === b.id) return true
    // Builtin types are unique in this Clang AST context. Different record
    // or enum IDs alone are insufficient evidence across redeclarations.
    return a.kind === 'BuiltinType' ? false : undefined
  }

  observeConstantMethod(owner: Ast, method: Ast, body: Ast): void {
    if (!method.id || !method.constexpr || method.virtual || !owner.completeDefinition ||
        !owner.definitionData || owner.definitionData.isPolymorphic || owner.bases?.length ||
        !['CXXRecordDecl', 'ClassTemplateSpecializationDecl'].includes(owner.kind || '')) return
    const statement = body.inner?.[0]
    if (body.inner?.length !== 1 || statement?.kind !== 'ReturnStmt' || statement.inner?.length !== 1) return
    const result = statement.inner[0]
    if (result?.kind === 'ImplicitCastExpr' && result.castKind === 'LValueToRValue' && result.inner?.length === 1) {
      const operand = result.inner[0]
      if (operand?.kind === 'DeclRefExpr' && operand.referencedDecl?.kind === 'VarDecl' && operand.referencedDecl.id &&
          scalarValueType(result) === scalarValueType(operand) && !/\bvolatile\b/.test(scalarValueType(operand)))
        this.constantMethods.set(method.id, { type: scalarValueType(result), constantId: operand.referencedDecl.id })
      return
    }
    const literal = result?.kind === 'SubstNonTypeTemplateParmExpr' ? substitutedArgument(result) : result
    if (!literal || !['IntegerLiteral', 'CXXBoolLiteralExpr'].includes(literal.kind || '') ||
        scalarValueType(literal) !== scalarValueType(result)) return
    const value = this.constantOperand(literal)
    if (value !== undefined) this.constantMethods.set(method.id, { type: scalarValueType(result), value })
  }

  observeConstantInitializer(declaration: Ast, initializer: Ast): void {
    if (!declaration.id || !declaration.constexpr || !declaration.init ||
        !['VarDecl','VarTemplateSpecializationDecl'].includes(declaration.kind || '') ||
        scalarValueType(initializer) !== scalarValueType(declaration) || /\bvolatile\b/.test(scalarValueType(initializer))) return
    if (initializer.kind === 'DeclRefExpr' && initializer.referencedDecl?.id) {
      this.constantAliases.set(declaration.id, initializer.referencedDecl.id)
      return
    }
    if (initializer.kind === 'TypeTraitExpr') {
      const value = this.typePredicate(initializer)
      if (value !== undefined) this.constantLiterals.set(declaration.id, value)
    }
    if (initializer.kind === 'CXXBoolLiteralExpr' && typeof initializer.value === 'boolean')
      this.constantLiterals.set(declaration.id, initializer.value)
    if (initializer.kind === 'IntegerLiteral' && /^-?\d+$/.test(String(initializer.value)) && Number.isSafeInteger(Number(initializer.value)))
      this.constantLiterals.set(declaration.id, Number(initializer.value))
  }

  private observedConstant(id: string): number | boolean | undefined {
    let current: string | undefined = id
    for (let depth = 0; current && depth <= 64; depth++) {
      const value = this.constantLiterals.get(current)
      if (value !== undefined) return value
      current = this.constantAliases.get(current)
    }
    return undefined
  }

  private variableTemplate(node: Ast, context: Context): any {
    const children = node.inner || []
    if (node.kind !== 'VarTemplateSpecializationDecl') {
      // A template pattern is a description; only instantiated definitions
      // initialize storage. Keep its spelling and parameters off the runtime path.
      const pattern = this.attach(UAST.noop(), node)
      pattern._meta.clangVariableTemplate = { pattern: true, name: node.name, spelling: this.text(node),
        parameters: children.filter(child => formalParameterKinds.has(child.kind || '')).map(child => this.templateParameter(child)) }
      this.unsupported.set('variable_template_pattern', (this.unsupported.get('variable_template_pattern') || 0) + 1)
      const instances = children.filter(child => child.kind === 'VarTemplateSpecializationDecl' && child.init)
      return this.attach(UAST.sequence([pattern, ...instances.map(child => this.variableTemplate(child, context))]), node)
    }
    if (!node.loc && !node.init) return UAST.sequence([])
    if (node.id && node.init) {
      if (this.seenVariableDefinitions.has(node.id)) return UAST.sequence([])
      this.seenVariableDefinitions.add(node.id)
    }
    const initializer = children.find(child => child.kind !== 'TemplateArgument' && !child.kind?.endsWith('Attr') && !child.kind?.endsWith('Comment'))
    const type = scalarValueType(node)
    if (!node.id || !node.mangledName || !node.constexpr || !node.init || !initializer || !isArithmetic(type) || /float|double|volatile/.test(type))
      return this.unsupportedNode(node)
    const name = '<variable.template.' + node.mangledName + '>'
    const declaration = this.variable({ ...node, name, inner: [] }, context)
    declaration._meta.clangVariableTemplate = { name: node.name, symbol: node.mangledName,
      initializerKind: initializer.kind, spelling: this.text(initializer) }
    this.variableTemplates.set(node.id, { declaration, initializer, type })
    return declaration
  }

  private templateReference(node: Ast, read: boolean): any {
    const expression = this.identifier(node.referencedDecl.name, node, node.referencedDecl.id)
    this.templateReferences.push({ id: node.referencedDecl.id, expression, read })
    return expression
  }

  private constantOperand(node: Ast, depth = 0): number | boolean | undefined {
    if (depth > 64) return undefined
    if (node.kind === 'SubstNonTypeTemplateParmExpr') {
      const replacement = substitutedArgument(node)
      return replacement ? this.constantOperand(replacement, depth + 1) : undefined
    }
    // This evaluator is used for constexpr initializers only. Clang has
    // validated the call; match its exact method and scalar result type.
    if (node.kind === 'CXXMemberCallExpr' && node.valueCategory === 'prvalue' &&
        node.inner?.length === 1 && node.inner[0]?.kind === 'MemberExpr') {
      const method = this.constantMethods.get(node.inner[0].referencedMemberDecl)
      if (!method || method.type !== scalarValueType(node)) return undefined
      return 'constantId' in method ? this.observedConstant(method.constantId) : method.value
    }
    if (node.kind === 'ImplicitCastExpr' && node.castKind === 'UserDefinedConversion') {
      const call = node.inner?.[0]
      const target = node.conversionFunc
      if (target?.kind === 'CXXConversionDecl' && target.id && call?.kind === 'CXXMemberCallExpr' &&
          call.inner?.[0]?.referencedMemberDecl === target.id && scalarValueType(node) === scalarValueType(call))
        return this.constantOperand(call, depth + 1)
      return undefined
    }
    if (node.kind === 'TypeTraitExpr') return this.typePredicate(node)
    if (node.kind === 'ImplicitCastExpr' && node.castKind === 'IntegralCast') {
      const value = this.enumConstant(node)
      return value !== undefined && Number.isSafeInteger(Number(value)) ? Number(value) : undefined
    }
    const children = node.inner || []
    if (node.kind === 'DeclRefExpr') {
      const id = node.referencedDecl?.id
      const known = this.observedConstant(id)
      if (known !== undefined) return known
      const instance = this.variableTemplates.get(id)
      if (!instance || scalarValueType(instance.initializer) !== scalarValueType(node)) return undefined
      const value = this.constantOperand(instance.initializer, depth + 1)
      if (value !== undefined) this.constantLiterals.set(id, value)
      return value
    }
    if (node.kind === 'CXXBoolLiteralExpr' && typeof node.value === 'boolean') return node.value
    if (node.kind === 'IntegerLiteral' && /^-?\d+$/.test(String(node.value)) && Number.isSafeInteger(Number(node.value))) return Number(node.value)
    if (children.length === 1 && (node.kind === 'ParenExpr' || node.kind === 'ExprWithCleanups' || node.kind === 'ImplicitCastExpr' &&
        ['NoOp','LValueToRValue'].includes(node.castKind)) && scalarValueType(node) === scalarValueType(children[0]))
      return this.constantOperand(children[0], depth + 1)
    if (node.kind === 'UnaryOperator' && node.opcode === '!' && children.length === 1) {
      const value = this.constantOperand(children[0], depth + 1)
      return typeof value === 'boolean' ? !value : undefined
    }
    if (node.kind === 'BinaryOperator' && ['&&','||'].includes(node.opcode) && children.length === 2) {
      const left = this.constantOperand(children[0], depth + 1)
      if (typeof left !== 'boolean') return undefined
      if (node.opcode === '&&' ? !left : left) return left
      const right = this.constantOperand(children[1], depth + 1)
      return typeof right === 'boolean' ? right : undefined
    }
    return undefined
  }

  private range(node: Ast, context: Context): any {
    const children = node.inner || []
    const range = children[1]?.inner?.find(child => child.kind === 'VarDecl')
    const binding = children[6]?.inner?.find(child => child.kind === 'VarDecl' || child.kind === 'DecompositionDecl')
    if (children.length !== 8 || !range || !binding) return this.unsupportedNode(node)
    if (binding.kind === 'DecompositionDecl') {
      const source = range.inner?.at(-1)
      const init = children[0]?.kind ? [this.statement(children[0], context)] : []
      const concrete = children.slice(2,6).every(child => child?.kind)
      const arrayReference = /\[\d+\]$/.test(source ? canonicalType(source) : '') && canonicalType(binding).endsWith('&')
      const bindingNodes = this.structuredBinding(binding, context, !concrete || arrayReference)
      const body = this.statement(children[7], context)
      if (!arrayReference) this.unsupported.set('range_iterator_semantics', (this.unsupported.get('range_iterator_semantics') || 0) + 1)
      if (concrete && !arrayReference) {
        // Retain the compiler-selected begin/end, comparison, increment and
        // element dereference, including calls with observable side effects.
        const setup = children.slice(1,4).flatMap(child => this.flatten([this.visit(child, context)]))
        const loopBody = this.attach(UAST.scopedStatement([...bindingNodes, body]), children[7])
        const loop = this.attach(UAST.forStatement(null, this.expression(children[4], context), this.expression(children[5], context), loopBody), node)
        return this.attach(UAST.scopedStatement([...init, ...setup, loop]), node)
      }
      const [element, ...locals] = bindingNodes
      const loopBody = this.attach(UAST.scopedStatement([...locals, body]), children[7])
      const loop = this.attach(UAST.rangeStatement(null, element, this.expression(source, context), loopBody), node)
      return init.length ? this.attach(UAST.scopedStatement([...init, loop]), node) : loop
    }
    const variable = this.variable({ ...binding, inner: [] }, context)
    variable.init = null
    const source = range.inner?.at(-1)
    // Built-in arrays have a numeric extent even when some elements have no
    // explicit initializer. Iterate that extent instead of enumerating object
    // keys. A class iterator may return a proxy, so keep that case separate.
    if (source && binding.id && context.cppBindings && variable._meta.reference === 'lvalue' &&
        binding.inner?.[0]?.kind === 'UnaryOperator' && binding.inner[0].opcode === '*') {
      const array = /^(.+)\[(\d+)\]$/.exec(canonicalType(source))
      if (array && Number.isSafeInteger(Number(array[2])) && ordinaryScalar(array[1]) &&
          canonicalType(binding).slice(0, -1).trim() === array[1] &&
          stableBindingOwner(context.cppBindings, source, [binding])) {
        const index = '<range.index.' + ++this.bindingSequence + '>'
        const key = () => this.identifier(index, binding)
        const initial = this.attach(UAST.variableDeclaration(key(), UAST.literal(0, 'number'), false, this.type('size_t')), binding)
        const test = this.attach(UAST.binaryExpression('<', key(), UAST.literal(Number(array[2]), 'number')), source)
        const next = this.attach(UAST.unaryExpression('++', key(), false), binding)
        const aliases = context.cppBindings.aliases ??= new Map()
        aliases.set(binding.id, { owner: source, index })
        variable.init = this.attach(UAST.memberAccess(this.expression(source, context), key(), true), binding)
        const body = this.attach(UAST.scopedStatement([variable, this.statement(children[7], context)]), children[7])
        const loop = this.attach(UAST.forStatement(initial, test, next, body), node)
        loop._meta.clangArrayRange = { binding: binding.id, extent: Number(array[2]) }
        return children[0]?.kind ? this.attach(UAST.scopedStatement([this.statement(children[0], context), loop]), node) : loop
      }
    }
    const result = this.attach(UAST.rangeStatement(null, variable, this.expression(source, context), this.statement(children[7], context)), node)
    return children[0]?.kind ? this.attach(UAST.scopedStatement([this.statement(children[0], context), result]), node) : result
  }

  private dependentIdentifier(node: Ast): any {
    const spelling = this.text(node)
    const { name, qualifier, argumentsText } = dependentSpelling(spelling, node.name)
    const id = this.identifier(name, node)
    if (qualifier !== undefined) id._meta.qualifier = qualifier
    id._meta.clangDependent = true
    id._meta.clangLookup = { spelling, argumentsText, usesADL: node.usesADL }
    if (node.lookups) {
      const candidates = node.lookups.map((c: any) => ({ id: c.id, name: c.name, kind: c.kind }))
      // An unresolved set has no selected overload. PCH deserialization can
      // reverse some entries. Retain every candidate, in most-recent-source
      // order only when we know all their positions. Never sort by AST address.
      if (candidates.length > 1 && candidates.every((c: any) => this.functionOffsets.has(c.id)))
        candidates.sort((a: any, b: any) => this.functionOffsets.get(b.id)! - this.functionOffsets.get(a.id)!)
      id._meta.clangCandidates = candidates
    }
    this.unsupported.set('dependent_name_resolution', (this.unsupported.get('dependent_name_resolution') || 0) + 1)
    return id
  }

  private lambda(node: Ast, context: Context): any {
    const record = (node.inner || []).find(child => child.kind === 'CXXRecordDecl')
    const template = record?.inner?.find(child => child.kind === 'FunctionTemplateDecl' && child.name === 'operator()')
    const method = record?.inner?.find(child => child.kind === 'CXXMethodDecl' && child.name === 'operator()')
      || template?.inner?.find(child => child.kind === 'CXXMethodDecl')
    if (!method) return this.unsupportedNode(node)
    const result = this.function(method, template ? { ...context, inTemplate: true } : context)
    result.id = null
    result._meta.cppLambda = { generic: !!template, captureSemantics: 'recorded_only', spelling: this.text(node).split('{')[0] }
    if (template) this.unsupported.set('generic_lambda_instantiation', (this.unsupported.get('generic_lambda_instantiation') || 0) + 1)
    const captures = (node.inner || []).filter(child => !['CXXRecordDecl', 'CompoundStmt', 'CoroutineBodyStmt'].includes(child.kind || ''))
    if (captures.length) {
      result._meta.clangCaptureInitializers = captures.map(child => this.expression(child, context))
      const fields = record?.inner?.filter(child => child.kind === 'FieldDecl') || []
      const bindings = result._meta.clangCaptureInitializers
      // A single closure can contain references and copies. Clang's fields and
      // initializers are in capture order, including implicit captures by default.
      // For [saved = input], Clang's initializer references input, while the
      // field location names saved. Only accept simple, verified value copies.
      const spelling = this.text(node)
      const ordinaryList = /^\[\s*(?:[=&]|&?\s*[a-zA-Z_]\w*)(?:\s*,\s*&?\s*[a-zA-Z_]\w*)*\s*\]/.test(spelling)
      const initNames: (string | null)[] | undefined = node.yasaInitCaptures
      const explicit = !initNames && !ordinaryList && !template ? /^\[([^\[\]]+)\]/.exec(spelling)?.[1].split(',') : undefined
      const snapshots: Array<{ name: string; value: any; pointer?: boolean }> = []
      const references: string[] = []
      const parameterReferences: string[] = []
      let capturesThis = false
      const aligned = initNames ? initNames.length === fields.length : ordinaryList || explicit?.length === fields.length
      const supported = aligned && fields.length === captures.length && fields.every((field, index) => {
        const value = bindings[index]
        const arrayCopy = value._meta?.clangArrayCopy
        const capture = captures[index]
        const type = canonicalType(field)
        if (capture.kind === 'CXXThisExpr' && type.endsWith('*') && type === canonicalType(capture)) {
          capturesThis = true
          return true
        }
        let source = arrayCopy ? capture.inner?.[0]?.inner?.[0] : capture
        while (source?.kind === 'ImplicitCastExpr' && source.inner?.length === 1) source = source.inner[0]
        if (!source) return false
        let name = source.kind === 'DeclRefExpr' && source.referencedDecl?.name
        const initName = initNames?.[index]
        if (initName) {
          // Clang resolves captures in the surrounding scope. Only snapshot
          // values when the field and initializer are independently consistent.
          if (type.endsWith('&') || arrayCopy || this.text(field) !== initName || value.type === 'Noop' ||
              /\bvolatile\b/.test(type) || scalarValueType(field) !== scalarValueType(capture)) return false
          name = initName
        } else if (!name || name === 'this') return false
        if (explicit) {
          const entry = /^\s*([a-zA-Z_]\w*)\s*(?:=\s*([a-zA-Z_]\w*))?\s*$/.exec(explicit[index])
          if (!entry || (entry[2] || entry[1]) !== name || type.endsWith('&') || arrayCopy ||
              this.text(field) !== entry[1] || /\bvolatile\b/.test(canonicalType(source))) return false
          name = entry[1]
        }
        if (type.endsWith('&') && capture.kind === 'DeclRefExpr') {
          references.push(name)
          if (source?.referencedDecl?.kind === 'ParmVarDecl' && canonicalType(source.referencedDecl).endsWith('&'))
            parameterReferences.push(name)
          return true
        }
        if (arrayCopy && isArithmetic(arrayCopy.elementType || '') && type === canonicalType(capture)) {
          snapshots.push({ name, value })
          return true
        }
        const plain = scalarValueType(field)
        if (isArithmetic(type)) snapshots.push({ name, value })
        else if (!/\bvolatile\b/.test(type) && (ordinaryScalar(plain) || functionPointerPattern.test(type))) {
          // Copy the pointer binding, not the pointed-to storage.
          snapshots.push({ name, value, pointer: true })
        } else return false
        return true
      })
      if (!supported) this.unsupported.set('lambda_capture_semantics', (this.unsupported.get('lambda_capture_semantics') || 0) + 1)
      else if (!snapshots.length && !capturesThis) result._meta.cppLambda.captureSemantics = 'lexical_reference'
      else {
        result._meta.cppLambda.captureSemantics = snapshots.some(item => item.value._meta?.clangArrayCopy) ? 'array_snapshot' : 'scalar_snapshot'
        result._meta.cppLambda.captures = snapshots
        if (capturesThis) result._meta.cppLambda.capturesThis = true
        if (references.length) result._meta.cppLambda.lexicalReferences = references
      }
      if (supported && parameterReferences.length) result._meta.cppLambda.referenceParameters = parameterReferences
    }
    return this.attach(result, node)
  }

  private allocationExpression(node: Ast, context: Context): any {
    const children = node.inner || []
    const firstInit = node.isArray ? 1 : 0
    // Clang orders the bound and initializer before the placement arguments. In C++17
    // allocation precedes initialization, so visit placement operands before the initializer.
    const init = children[firstInit]
    const hasInit = !!init && (!!node.initStyle || init.kind === 'CXXConstructExpr')
    const placement = node.isPlacement ? children.slice(firstInit + Number(hasInit)) : []
    const plainCtor = !node.isArray && !node.isPlacement && hasInit && init.kind === 'CXXConstructExpr'
    const element = (node.type?.qualType || '_').replace(/\s*\*$/, '')
    const ordered = [...children.slice(0, firstInit), ...placement, ...(hasInit ? [init] : [])]
    // Keep unfamiliar frontend shapes intact and partial.
    const mapped = ordered.length === children.length
    const allocation = node.operatorNewDecl
    const info = { array: !!node.isArray, placement: !!node.isPlacement, operator: allocation?.name,
      declarationId: allocation?.id, signature: allocation?.type?.qualType, initStyle: node.initStyle || 'default',
      failureCleanup: node.operatorDeleteDecl?.name }
    // Clang 23 spells the builtin allocation size parameter __size_t.
    const ordinarySize = /^void \*\((unsigned (?:int|long|long long)|(?:(?:std::)?size_t|__size_t))\)$/.test(
      info.signature || ''
    )
    const legacyOrdering = /^(?:gnu|c)\+\+(?:98|03|0x|11|1y|14)$/.test(this.options.languageVersion || '')
    // Before C++17 constructor arguments could run before allocation. Literal-only
    // arguments have the same values either way. Default arguments can call user code.
    const orderIndependent = plainCtor && (init.inner || []).every(child => passiveScalarOperand(child, false))
    // The reserved global placement overload returns its address unchanged.
    // Its operand is not a constructor argument. Model a storage write rather
    // than introducing a second object or an invocation of operator=.
    if (
      mapped &&
      !node.isArray &&
      node.isPlacement &&
      placement.length === 1 &&
      init?.kind === 'CXXConstructExpr' &&
      !init.zeroing &&
      allocation?.kind === 'FunctionDecl' &&
      allocation.name === 'operator new' &&
      /^void \*\([^,]+, void \*\) noexcept$/.test(info.signature || '')
    ) {
      const owner = this.destructionRecord(element, context)
      const symbol = owner && this.constructorSymbols.get(owner.owner)?.get(init.ctorType?.qualType)
      if (symbol) {
        const slot = () => this.attach(UAST.identifier('<new.placement>'), node)
        const cast = this.attach(
          UAST.castExpression(this.expression(placement[0], context), this.type(node.type?.qualType)),
          node
        )
        const save = this.attach(UAST.variableDeclaration(slot(), cast, false, this.type(node.type?.qualType)), node)
        const value = this.expression(init, context)
        value._meta.clangConstructorSymbol = symbol
        const destination = this.attach(UAST.dereferenceExpression(slot()), node)
        // As in the BinaryOperator visitor, pointer lvalues extend the shared LVal schema.
        const store = this.attach(UAST.assignmentExpression(slot(), value, '=', false), node)
        store.left = destination
        store._meta.clangPlacementInitialization = true
        const result = this.attach(
          UAST.sequence([save, this.attach(UAST.expressionStatement(store), node), slot()]),
          node
        )
        result._meta.clangAllocation = {
          ...info,
          lowering: 'placement_constructor',
          operandRoles: ['placement', 'initializer'],
        }
        // Retain a gap for hidden aliasing, cleanup and ambiguous evaluation
        // order. Only a simple, nonthrowing field initialization is complete.
        const simple =
          this.scalarOnlyConstructors.has(symbol) &&
          (init.inner || []).every((child) => passiveScalarOperand(child, !legacyOrdering))
        if (!simple)
          this.unsupported.set('cpp_allocation_semantics', (this.unsupported.get('cpp_allocation_semantics') || 0) + 1)
        return result
      }
    }
    if (mapped && hasInit && (!legacyOrdering || orderIndependent) && !node.isPlacement && allocation?.kind === 'FunctionDecl' && ordinarySize &&
        allocation.name === (node.isArray ? 'operator new[]' : 'operator new')) {
      const initialized = this.initializedAllocation(node, init, element, context)
      if (initialized) {
        initialized._meta.clangAllocation = { ...info, lowering: 'initialized_storage',
          operandRoles: node.isArray ? ['bound', 'initializer'] : ['initializer'] }
        return initialized
      }
      const record = node.isArray ? undefined : this.destructionRecord(element, context)
      const elided = record && init.valueCategory === 'prvalue' &&
        ['CallExpr', 'CXXMemberCallExpr'].includes(init.kind || '') &&
        (canonicalType(init) === record.owner || init.type?.qualType === element)
      if (plainCtor || elided) {
        // Expose the allocator on the normal path before evaluation of constructor
        // operands. With an elided construction the call result is the object itself.
        const size = this.attach(UAST.callExpression(this.identifier('sizeof', node), []), node)
        size._meta.typeArguments = [this.type(element)]
        const allocate = this.attach(UAST.callExpression(this.identifier(allocation.name, node, allocation.id), [size]), node)
        const value = this.expression(init, context)
        const signature = init.ctorType?.qualType || ''
        const selected = plainCtor && record && this.constructorSymbols.get(record.owner)?.get(signature)
        const exact = selected && !init.zeroing
        if (exact) value._meta.clangConstructorSymbol = selected
        const scalarOnly = exact && this.scalarOnlyConstructors.has(selected) && (init.inner || []).every(child => passiveScalarOperand(child, true))
        const complete = scalarOnly || exact && this.constructorBodies.has(selected) && /\bnoexcept(?:\(true\))?$/.test(signature) &&
          (init.inner || []).every(child => this.simpleFieldInitializer(child, false))
        const result = this.attach(UAST.sequence([
          this.attach(UAST.expressionStatement(allocate), node),
          value,
        ]), node)
        result._meta.clangAllocation = { ...info, lowering: complete ? 'resolved_constructor' : 'normal_path',
          elidedConstruction: !!elided, operandRoles: ['initializer'] }
        if (!complete) this.unsupported.set('cpp_allocation_semantics', (this.unsupported.get('cpp_allocation_semantics') || 0) + 1)
        return result
      }
    }
    if (mapped && node.isArray && !node.isPlacement && !hasInit && allocation?.kind === 'FunctionDecl' &&
        allocation.name === 'operator new[]' && isArithmetic(element)) {
      const bound = children[0]
      // For an uninitialized scalar array the ordinary global allocator takes exactly
      // the byte count, without a destructor cookie. Keep signed/dynamic bounds partial
      // when Clang may need to handle a negative bound or multiplication overflow.
      const sizeParameter = /^void \*\((unsigned (?:int|long|long long)|(?:(?:std::)?size_t|__size_t))\)$/.exec(
        info.signature || ''
      )?.[1]
      const sizeType = bound ? canonicalType(bound) : ''
      // Depending on the language standard, Clang can retain the signed
      // expression instead of emitting an implicit conversion to size_t.
      // Only a proven small nonnegative count is usable in that case.
      const sizeOperand =
        /^unsigned (?:int|long|long long)$/.test(sizeType) &&
        (sizeParameter === sizeType || /^(?:(?:std::)?size_t|__size_t)$/.test(sizeParameter || ''))
      if (bound && sizeParameter) {
        const input = bound.kind === 'ImplicitCastExpr' && bound.castKind === 'IntegralCast' ? bound.inner?.[0] : bound
        const loaded =
          input?.kind === 'ImplicitCastExpr' && input.castKind === 'LValueToRValue' ? input.inner?.[0] : undefined
        let count: number | undefined
        if (input?.kind === 'IntegerLiteral' && /^\d+$/.test(String(input.value))) {
          count = Number(input.value)
        } else if (input?.kind === 'DeclRefExpr' && input.referencedDecl?.kind === 'EnumConstantDecl') {
          count = Number(this.enumValues.get(input.referencedDecl.id))
        } else if (loaded?.kind === 'DeclRefExpr' && loaded.referencedDecl?.kind === 'VarDecl') {
          count = this.literalArrayBounds.get(loaded.referencedDecl.id)
        }
        const byteElements = /^(?:(?:signed|unsigned) )?char$/.test(element)
        // Byte arrays need no multiplication. A nonnegative literal that fits
        // even a 16-bit size_t is safe on every target for which Clang accepted it.
        const smallConstant = count !== undefined && count >= 0 && count <= (byteElements ? 0xffff : 1024)
        if (smallConstant || (byteElements && sizeOperand && input && canonicalType(input) === sizeType)) {
          let bytes = this.expression(bound, context)
          if (!byteElements) {
            const size = this.attach(UAST.callExpression(this.identifier('sizeof', node), []), node)
            size._meta.typeArguments = [this.type(element)]
            bytes = this.attach(UAST.binaryExpression('*', bytes, size), node)
          }
          const address = this.attach(UAST.callExpression(this.identifier(allocation.name, node, allocation.id), [bytes]), node)
          const cast = this.attach(UAST.castExpression(address, this.type(node.type?.qualType)), node)
          cast._meta.clangAllocation = { ...info, lowering: 'allocator_call', operandRoles: ['bound'] }
          return cast
        }
      }
    }
    if (mapped && !node.isArray && !hasInit && (isArithmetic(element) || element.endsWith('*')) &&
        allocation?.kind === 'FunctionDecl' && allocation.name === 'operator new') {
      // Default-initializing a scalar performs no store. The reserved global placement
      // overload returns its void* argument unchanged; a replaceable allocator must still be called.
      const signature = info.signature || ''
      const identity = placement.length === 1 && /^void \*\([^,]+, void \*\) noexcept$/.test(signature)
      const direct = !node.isPlacement && /^void \*\([^(),*]+\)$/.test(signature)
      if (identity || direct) {
        let address
        if (identity) address = this.expression(placement[0], context)
        else {
          const size = this.attach(UAST.callExpression(this.identifier('sizeof', node), []), node)
          size._meta.typeArguments = [this.type(element)]
          address = this.attach(UAST.callExpression(this.identifier(allocation.name, node, allocation.id), [size]), node)
        }
        const cast = this.attach(UAST.castExpression(address, this.type(node.type?.qualType)), node)
        cast._meta.clangAllocation = { ...info, lowering: identity ? 'placement_address' : 'allocator_call',
          operandRoles: identity ? ['placement'] : [] }
        return cast
      }
    }
    const result: any = plainCtor ? this.expression(init, context) : this.attach(UAST.newExpression(
      this.identifier(element, node), (mapped ? ordered : children).map(child => this.expression(child, context)),
    ), node)
    result._meta.clangAllocation = { ...info, operandRoles: plainCtor ? result.arguments.map(() => 'constructor_argument') :
        mapped ? [...(node.isArray ? ['bound'] : []), ...placement.map(() => 'placement'), ...(hasInit ? ['initializer'] : [])] : undefined }
    this.unsupported.set('cpp_allocation_semantics', (this.unsupported.get('cpp_allocation_semantics') || 0) + 1)
    return this.attach(result, node)
  }

  private initializedAllocation(node: Ast, init: Ast, element: string, context: Context): any {
    const scalar = (type: string) => !/\bvolatile\b/.test(type) && (isArithmetic(type) || type.endsWith('*'))
    const validValue = (value: Ast) => value.kind === 'ImplicitValueInitExpr' || value.kind === 'CXXScalarValueInitExpr' ||
      this.simpleFieldInitializer(value, false)
    let value
    let count = 1
    if (node.isArray) {
      const bound = node.inner?.[0]
      const literal = bound?.kind === 'ImplicitCastExpr' && bound.castKind === 'IntegralCast' ? bound.inner?.[0] : bound
      if (literal?.kind !== 'IntegerLiteral' || !/^\d+$/.test(String(literal.value)) || !scalar(element)) return
      count = Number(literal.value)
      if (count < 1 || count > 64 || !canonicalType(init).endsWith('[' + count + ']')) return
      const elements = init.kind === 'InitListExpr' ? init.array_filler?.slice(1) || init.inner || [] : []
      const filler = init.kind === 'ImplicitValueInitExpr' ? init : init.array_filler?.[0]
      // Each explicit element is evaluated once, in order, after allocation.
      // A throwing initializer would also need a failure path through operator delete[].
      const validElement = (value: Ast) => {
        if (validValue(value)) return true
        if (value.kind !== 'CallExpr' || value.inner?.length !== 1 || value.valueCategory !== 'prvalue' ||
            !ordinaryScalar(element) || canonicalType(value) !== element) return false
        const decay = value.inner[0]
        const ref = decay.kind === 'ImplicitCastExpr' && decay.castKind === 'FunctionToPointerDecay' &&
          decay.inner?.length === 1 ? decay.inner[0] : undefined
        const decl = ref?.kind === 'DeclRefExpr' ? ref.referencedDecl : undefined
        return decl?.kind === 'FunctionDecl' && /\(\) noexcept(?:\(true\))?$/.test(decl.type?.qualType || '')
      }
      if (!['InitListExpr', 'ImplicitValueInitExpr'].includes(init.kind || '') ||
          elements.length > count || !elements.every(validElement) ||
          elements.length < count && filler?.kind !== 'ImplicitValueInitExpr') return
      const properties = Array.from({ length: count }, (_, index) => UAST.objectProperty(
        UAST.literal(index, 'number'), index < elements.length ? this.expression(elements[index], context) : this.zeroScalar(element),
      ))
      value = this.attach(UAST.objectExpression(properties), init)
      value._meta.isArray = true
    } else if (init.kind === 'CXXConstructExpr' && !init.inner?.length) {
      // Only elide an empty implicit constructor. A user constructor can
      // observe zeroing, call another function, or require failure cleanup.
      const record = this.destructionRecord(element, context)
      const signature = init.ctorType?.qualType
      if (!record?.trivial || record.polymorphic || !/^void \(\)(?: noexcept(?:\(true\))?)?$/.test(signature || ''))
        return
      const zeros = init.zeroing ? this.zeroFields.get(record.owner) : undefined
      const defaults = this.implicitMemberDefaults.get(record.owner)
      if (zeros && zeros.every((field) => ordinaryScalar(field.type))) {
        value = this.attach(
          UAST.objectExpression(
            zeros.map((field) => UAST.objectProperty(this.identifier(field.name, init), this.zeroScalar(field.type)))
          ),
          init
        )
      } else if (
        defaults &&
        defaults.signature === signature &&
        defaults.fields.every((field) => ordinaryScalar(field.type) && passiveScalarOperand(field.value.node, false))
      ) {
        // Every field is overwritten by a side-effect-free initializer that
        // cannot read this, so no intermediate zero is observable.
        value = this.attach(
          UAST.objectExpression(
            defaults.fields.map((field) =>
              UAST.objectProperty(
                this.identifier(field.name, init),
                this.expression(field.value.node, { ...field.value.context, inFunction: true, bodyRange: undefined })
              )
            )
          ),
          init
        )
      } else return
    } else {
      const parts = init.kind === 'InitListExpr' ? init.inner || [] : [init]
      element = canonicalType(init) || element
      if (!scalar(element) || parts.length > 1 || !parts.every(validValue)) return
      value = parts.length ? this.expression(parts[0], context) : this.attach(this.zeroScalar(element), init)
    }
    const size = this.attach(UAST.callExpression(this.identifier('sizeof', node), []), node)
    size._meta.typeArguments = [this.type(element)]
    const bytes = node.isArray ? this.attach(UAST.binaryExpression('*', UAST.literal(count, 'number'), size), node) : size
    const allocation = node.operatorNewDecl
    const call = this.attach(UAST.callExpression(this.identifier(allocation.name, node, allocation.id), [bytes]), node)
    const instructions = [this.attach(UAST.expressionStatement(call), node)]
    if (!node.isArray) {
      const slot = () => this.attach(UAST.identifier('<new.storage>'), node)
      instructions.push(this.attach(UAST.variableDeclaration(slot(), value, false, this.type(element)), node))
      value = this.attach(UAST.referenceExpression(slot()), node)
      value._meta.clangHeapReference = true
    }
    return this.attach(UAST.sequence([...instructions, value]), node)
  }

  /** An anonymous namespace implicitly exposes names to its enclosing scope.
   * Clang can spell a construction as "Slot" even when the declaration is
   * inside that namespace. Resolve only a unique, visible constructor. */
  private callbackConstructor(type: string, signature: string, context: Context): string | undefined {
    const owner = type.replace(/(^|::)\(anonymous namespace\)(?=::)/g, '$1anonymous_namespace')
    const first = owner.split('::')[0]
    if (context.localTypes?.has(first) || context.localTypes?.has('*')) return
    const scopes = [...context.scopes]
    while (true) {
      const named = this.constructorSymbols.get([...scopes, owner].join('::'))
      const hidden = this.constructorSymbols.get([...scopes, 'anonymous_namespace', owner].join('::'))
      if (named || hidden) {
        if (named && hidden) return
        const symbol = (named || hidden)?.get(signature)
        return symbol && this.callbackConstructors.has(symbol) ? symbol : undefined
      }
      if (!scopes.length) return
      scopes.pop()
    }
  }

  /** Resolve unqualified record names through class scope only when no member or base hides the name. */
  private destructionRecord(type: string, context: Context): Destruction | undefined {
    if (type.startsWith('::')) return this.destruction.get(type.slice(2))
    const first = type.split('::')[0]
    if (context.localTypes?.has(first) || context.localTypes?.has('*')) return undefined
    const scopes = [...context.scopes]
    while (true) {
      const key = [...scopes, type].join('::')
      const imported = this.importedRecords.get(key)
      const record = this.destruction.get(key) || (imported ? this.destruction.get(this.records.get(this.recordRoots.get(imported) || imported)?.scopes.join('::') || '') : undefined)
      if (record || imported) return record
      const owner = this.destruction.get(scopes.join('::'))
      if (!owner) return undefined
      if (first === scopes.at(-1) && type === first) return owner
      let enclosing: Destruction | undefined = owner
      while (enclosing) {
        if (enclosing.lookupBlockers.has(first) || enclosing.lookupBlockers.has('*')) return undefined
        if (!enclosing.hasBases) break
        enclosing = this.destruction.get(this.directBases.get(enclosing.owner) || '')
        if (!enclosing) return undefined
      }
      scopes.pop()
    }
  }

  private destructionChain(record?: Destruction): Destruction[] | undefined {
    if (!record) return undefined
    const chain = [record]
    while (record.hasBases) {
      record = this.destruction.get(this.directBases.get(record.owner) || '')
      if (!record || chain.includes(record)) return undefined
      chain.push(record)
    }
    return chain
  }

  /** Keep unresolved deletes as operations too, so flattening a block cannot erase them. */
  private deleteExpression(node: Ast, context: Context): any {
    const input = node.inner?.[0]
    const pointerType = input ? canonicalType(input) : ''
    const element = pointeeType(pointerType)
    const op = node.operatorDeleteDecl
    const info = { array: !!node.isArray, global: !!node.isGlobal, pointerType, operator: op?.name,
      declarationId: op?.id, signature: op?.type?.qualType }
    // Clang may already qualify the pointer in `delete this`. The enclosing
    // class owns this expression, even in a namespace with shadowing names.
    const enclosing = context.scopes.join('::')
    const record =
      input?.kind === 'CXXThisExpr' &&
      element.replace(/(^|::)\(anonymous namespace\)(?=::)/g, '$1anonymous_namespace') === enclosing
        ? this.destruction.get(enclosing)
        : this.destructionRecord(element, context)
    let chain = this.destructionChain(record)
    const virtual = !!record?.virtual || !!chain?.some(r => r.virtual)
    const trivial = isArithmetic(element) || element.endsWith('*') || record?.trivial
    let exact = !!record?.final
    let operand = input
    let allocatedType = element
    if (!node.isArray && virtual && !exact && input) {
      // Follow compiler-proven upcasts only. Keep the original complete-object pointer for
      // both the destructor receiver and sized delete. User conversions can have side effects.
      const original = beforeUpcast(input)
      const read = original.kind === 'ImplicitCastExpr' && original.castKind === 'LValueToRValue' ? original.inner?.[0] : original
      const fromLocal = read?.kind === 'DeclRefExpr' ? context.fixedPointers?.get(read.referencedDecl?.id) : undefined
      const derived = fromLocal || this.destructionRecord(pointeeType(canonicalType(original)), context)
      const path = this.destructionChain(derived)
      if ((fromLocal || derived?.final || original.kind === 'CXXNewExpr' && !original.isArray) && record && path?.includes(record) &&
          (derived === record || path.every(r => r.plainLayout && !r.declaresDeallocator))) {
        exact = true
        chain = path
        operand = fromLocal ? input : original
        allocatedType = fromLocal ? fromLocal.owner : pointeeType(canonicalType(original))
      }
    }
    const modeled = chain && (!virtual || exact) && chain.every(r => r.trivial || r.implicitBody || r.method)
    const calls = chain && modeled ? chain.filter(r => !r.trivial && !r.implicitBody) : []
    const signature = op?.type?.qualType || ''
    const unsized = /^void \(void \*\)(?: noexcept)?$/.test(signature)
    const sized =
      /^void \(void \*, (?:unsigned (?:int|long|long long)|(?:(?:std::)?size_t|__size_t))\)(?: noexcept)?$/.test(
        signature
      )
    // Array cookies, destroying delete and aligned/class-specific deallocators need their own ABI lowering.
    const ordinary = (!node.isArray || isArithmetic(element) || element.endsWith('*')) && op?.kind === 'FunctionDecl' && (unsized || (!node.isArray && sized)) && op.id
    if (!ordinary || !(trivial || !node.isArray && modeled)) {
      const result = this.attach(UAST.unaryExpression('delete', this.expression(input, context), false), node)
      let nullable = input
      while (nullable?.inner?.length === 1 && (nullable.kind === 'ParenExpr' ||
        ['ImplicitCastExpr', 'CStyleCastExpr', 'CXXStaticCastExpr'].includes(nullable.kind || '') && nullable.castKind === 'NoOp'))
        nullable = nullable.inner[0]
      if (ordinary && (nullable?.castKind === 'NullToPointer' || nullable?.kind === 'CXXNullPtrLiteralExpr')) {
        result._meta.clangDelete = { ...info, lowering: 'null_operand' }
        return result
      }
      result._meta.clangDelete = { ...info, lowering: 'opaque', staticOwner: record?.owner,
        ...(virtual && !exact && !node.isArray ? { dispatch: 'virtual', target: 'dynamic_type_required' } : {}) }
      this.unsupported.set('cpp_delete_semantics', (this.unsupported.get('cpp_delete_semantics') || 0) + 1)
      return result
    }
    let pointer = this.expression(operand, context)
    let savedType = operand ? canonicalType(operand) : pointerType
    if (operand === input && exact && chain?.[0] !== record) {
      // Reload the immutable variable; its initializer may call user code and must never run twice.
      savedType = allocatedType + ' *'
      pointer = this.attach(UAST.castExpression(pointer, this.type(savedType)), input!)
    }
    const temp = () => this.attach(UAST.identifier('<delete.pointer>'), node)
    const saved = this.attach(UAST.variableDeclaration(temp(), pointer, false, this.type(savedType)), node)
    const effects = []
    for (const part of calls) {
      const destructor = part.method!
      const member = UAST.memberAccess(temp(), this.identifier(destructor.name!, node, destructor.id), false)
      member._meta.clangDestructorSymbol = destructor.mangledName
      member._meta.clangDestructorOwner = part.owner
      effects.push(this.attach(UAST.expressionStatement(this.attach(UAST.callExpression(member, []), node)), node))
    }
    const args = [temp()]
    if (sized) {
      const size = this.attach(UAST.callExpression(this.identifier('sizeof', node), []), node)
      size._meta.typeArguments = [this.type(allocatedType)]
      args.push(size)
    }
    const release = this.attach(UAST.callExpression(this.identifier(op.name, node, op.id), args), node)
    release._meta.clangDeallocation = true
    effects.push(this.attach(UAST.expressionStatement(release), node))
    const guard = this.attach(UAST.ifStatement(temp(), this.attach(UAST.scopedStatement(effects), node), null), node)
    guard._meta.clangDeleteGuard = true
    const result = this.attach(UAST.sequence([saved, guard]), node)
    result._meta.clangDelete = { ...info, lowering: 'guarded_calls', ...(virtual ? { dispatch: 'exact', completeObject: chain?.[0].owner } : {}) }
    if (!trivial && chain?.some(r => !r.simpleMembers || !r.implicitBody && !r.trivial &&
        (!r.method?.type?.qualType?.endsWith(' noexcept') && !r.method?.type?.qualType?.endsWith(' noexcept(true)')))) {
      this.unsupported.set('cpp_delete_semantics', (this.unsupported.get('cpp_delete_semantics') || 0) + 1)
    }
    return result
  }

  private unsupportedNode(node: Ast): any {
    const kind = node.kind || 'unknown'
    this.unsupported.set(kind, (this.unsupported.get(kind) || 0) + 1)
    const result: any = this.attach(UAST.noop(), node)
    result._meta = { ...result._meta, unhandled: { kind: 'Clang.' + kind } }
    return result
  }

  private calleeReference(node: Ast | undefined): { id?: string; kind?: string; name?: string } {
    if (!node) return {}
    if (node.referencedDecl) return node.referencedDecl
    if (node.referencedMemberDecl) return { id: node.referencedMemberDecl, kind: 'CXXMethodDecl' }
    return this.calleeReference(node.inner?.[0])
  }

  /** Clang JSON omits the qualifier on a bound MemberExpr. Check only the source
   * between the receiver and member identifier, then use Clang's exact declaration. */
  private qualifiedMethod(node: Ast): { owner: string; symbol: string } | undefined {
    const method = this.methodDeclarations.get(node.referencedMemberDecl)
    const receiver = node.inner?.[0]
    const memberStart = this.offset(node.range?.end)
    if (!method || !receiver || memberStart === undefined) return undefined
    let base = receiver
    while (base.kind === 'ImplicitCastExpr' && base.inner?.length === 1) base = base.inner[0]
    let qualifier: string
    if (base.kind === 'CXXThisExpr' && base.implicit) {
      const begin = this.begins(node)
      if (begin === undefined || begin >= memberStart) return undefined
      qualifier = this.bytes.toString('utf8', begin, memberStart).trim()
    } else {
      const final = receiver.range?.end
      const end = this.offset(final)
      if (Array.isArray(final) && final[2]) return undefined
      const length = Array.isArray(final) ? final[1] : final?.tokLen
      if (end === undefined || !length || end + length >= memberStart) return undefined
      const between = this.bytes.toString('utf8', end + length, memberStart).trim()
      const accessor = node.isArrow ? '->' : '.'
      if (!between.startsWith(accessor)) return undefined
      qualifier = between.slice(accessor.length).trim()
    }
    return /^(?:::)?\s*(?:[A-Za-z_]\w*\s*::\s*)+$/.test(qualifier)
      ? { owner: method.owner, symbol: method.symbol } : undefined
  }

  private arguments(nodes: Ast[], context: Context, key: string, parameterOffset = 0): any[] {
    const arguments_: any[] = []
    for (const [index, node] of nodes.entries()) {
      if (node.kind === 'CXXDefaultArgExpr' && !node.inner?.length) {
        arguments_.push(this.attach(UAST.noop(), node))
        this.pendingDefaults.push({ arguments: arguments_, index, key, context, parameterIndex: index + parameterOffset })
      } else {
        const argument = this.expression(node, context)
        if (this.options.language === 'cpp' && node.valueCategory === 'lvalue' && argument?._meta &&
            withoutTopConst(canonicalType(node)) !== canonicalType(node) && scalarLvalue(node))
          argument._meta.clangReadOnlyLvalue = true
        // Clang's implicit qualification cast may disappear during lowering.
        // Keep the qualification of the immediate pointee at an address
        // argument: const T * is read-only, const T ** can write a pointer.
        if (argument?.type === 'ReferenceExpression' || argument?.type === 'CastExpression') {
          const type = canonicalType(node)
          if (/^(?:const\s+[^*]+|.*\bconst\s*)\*\s*(?:restrict\s*)?$/.test(type))
            argument._meta.clangReadOnlyPointee = true
        }
        arguments_.push(argument)
      }
    }
    return arguments_
  }

  /** Template signatures belong to the declaration. Their defaults and constraints never run as statements. */
  private templateParameter(node: Ast): TemplateParameter {
    const children = node.inner || []
    const parameter: TemplateParameter = { kind: node.kind!, name: node.name, depth: node.depth,
      index: node.index, pack: !!node.isParameterPack, type: canonicalType(node) || undefined }
    if (node.kind === 'TemplateTemplateParmDecl') {
      parameter.parameters = children.filter(child => formalParameterKinds.has(child.kind || ''))
        .map(child => this.templateParameter(child))
    }
    if (node.defaultArg) {
      const argument = children.find(child => child.kind === 'TemplateArgument') || node.defaultArg
      const type = canonicalType(argument) || undefined
      parameter.defaultArgument = { spelling: this.text(argument) || type, type,
        inheritedFrom: node.defaultArg['inherited from']?.id }
      // Keep the spelling for plain Clang JSON. Only accept a compiler link to
      // a retained, matching primary template. A name alone cannot select one.
      const proof = node.kind === 'TemplateTemplateParmDecl' && node.yasaDefaultTemplate
      const target = proof && this.templateTargets.get(proof.declarationId)
      if (target && target.kind === proof.kind && target.qualifiedName === proof.qualifiedName)
        parameter.defaultArgument.target = target
      if (!parameter.defaultArgument.spelling || (node.kind === 'TemplateTemplateParmDecl' && !parameter.defaultArgument.target))
        this.unsupported.set('template_default_binding', (this.unsupported.get('template_default_binding') || 0) + 1)
    }
    const requirements = children.filter(child => !formalParameterKinds.has(child.kind || '') &&
      child.kind !== 'TemplateArgument' && !child.kind?.endsWith('Attr'))
    if (requirements.length) {
      parameter.requirements = requirements.map(child => ({ kind: child.kind, spelling: this.text(child) }))
      this.unsupported.set('template_parameter_constraint', (this.unsupported.get('template_parameter_constraint') || 0) + 1)
    }
    return parameter
  }

  /** In an instantiated function Clang lists pack elements and expanded parameters
   * but does not serialize the computed integer on SizeOfPackExpr itself. */
  private indexFunctionPacks(children: Ast[]): void {
    const templateParameters = children.filter(child => formalParameterKinds.has(child.kind || ''))
    if (!templateParameters.some(param => param.isParameterPack)) return
    const functions = children.filter(child => child.kind === 'FunctionDecl')
    const primary = functions.find(fn => !fn.inner?.some(child => child.kind === 'TemplateArgument'))
    if (!primary) return
    const formalParams = (primary.inner || []).filter(param => param.kind === 'ParmVarDecl')
    const formalPacks = formalParams.filter(param => param.isParameterPack)
    for (const fn of functions) {
      if (!fn.mangledName) continue
      const members = fn.inner || []
      const args = members.filter(child => child.kind === 'TemplateArgument')
      const params = members.filter(child => child.kind === 'ParmVarDecl')
      const body = members.find(child => child.kind === 'CompoundStmt' || child.kind === 'CXXTryStmt')
      if (!body || args.length !== templateParameters.length || params.some(param => param.isParameterPack)) continue
      const sizes = new Map<string, number>()
      for (const param of templateParameters) {
        const arg = args[param.index]
        if (param.name && param.isParameterPack && arg?.isPack && (arg.inner || []).every(item => item.kind === 'TemplateArgument'))
          sizes.set(param.name, arg.inner?.length || 0)
      }
      if (formalPacks.length === 1 && formalPacks[0].name) {
        const name = formalPacks[0].name
        const count = params.length - (formalParams.length - 1)
        if (params.filter(param => param.name === name).length === count) sizes.set(name, count)
      }
      const pending = [body]
      const expressions: Ast[] = []
      let hasBindingDeclaration = false
      while (pending.length) {
        const expr = pending.pop()!
        if (expr.kind === 'SizeOfPackExpr' && expr.name && sizes.has(expr.name)) expressions.push(expr)
        // Nested callables/classes and C++26 binding packs can introduce their own pack names.
        if (expr.kind === 'DecompositionDecl') { hasBindingDeclaration = true; break }
        if (expr.kind === 'LambdaExpr' || expr.kind?.endsWith('Decl') && expr.kind !== 'VarDecl') continue
        pending.push(...(expr.inner || []))
      }
      if (!hasBindingDeclaration) for (const expr of expressions) this.instantiatedPackSizes.set(expr, sizes.get(expr.name!)!)
    }
  }

  /** A built-in C++ assignment yields an lvalue. Save its outer RHS before
   * selecting a destination (required since C++17) and return the final store. */
  private compoundTarget(node: Ast, left: any, right: any): any {
    const [target, operand] = node.inner || []
    if (this.options.language !== 'cpp' || target?.valueCategory !== 'lvalue' || !operand ||
        !ordinaryScalar(canonicalType(target)) || !ordinaryScalar(canonicalType(operand))) return
    const name = '<assignment.rhs.' + ++this.bindingSequence + '>'
    const store = (dest: any): any => {
      if (dest.type === 'ConditionalExpression') {
        const yes = store(dest.consequent), no = store(dest.alternative)
        if (yes && no) return { ...dest, consequent: yes, alternative: no }
        return
      }
      if (dest.type !== 'Identifier' && dest.type !== 'MemberAccess' && dest.type !== 'DereferenceExpression') return
      if (dest.type === 'MemberAccess' && !['Identifier','ThisExpression'].includes(dest.object.type)) return
      if (dest.type === 'DereferenceExpression' && node.opcode !== '=') return
      const write = UAST.assignmentExpression(UAST.identifier('_'), this.identifier(name, operand), node.opcode, false)
      write.left = dest
      return this.attach(write, node)
    }
    const prefix: any[] = []
    let write
    if (left.type === 'ConditionalExpression') write = store(left)
    // Reusing a plain variable is safe. Replaying a subscript or a receiver
    // expression here could run a call or increment twice.
    if (left.type === 'AssignmentExpression' && left.left.type === 'Identifier' &&
        left.left._meta?.clangDeclarationId) {
      prefix.push(this.attach(UAST.expressionStatement(left), target))
      write = store({ ...left.left, _meta: { ...left.left._meta } })
    }
    if (!write) return
    const saved = this.attach(UAST.variableDeclaration(this.identifier(name, operand), right, false,
      this.type(canonicalType(operand))), operand)
    const sequence = this.attach(UAST.sequence([saved, ...prefix, write]), node)
    sequence._meta.clangAssignmentResult = true
    return sequence
  }

  visit(node: Ast, context: Context = { scopes: [], languageLinkage: this.options.language === 'c' ? 'C' : 'C++' }): any {
    const children = node.inner || []
    if (node.kind?.endsWith('Attr')) {
      const attribute: any = this.attach(UAST.noop(), node)
      attribute._meta.clangAttribute = node.kind
      return attribute
    }
    switch (node.kind) {
      case 'NamespaceDecl': return this.attach(UAST.sequence(this.declarations(children, { ...context, scopes: [...context.scopes, node.name || 'anonymous_namespace'] })), node)
      case 'LinkageSpecDecl': return this.attach(UAST.sequence(this.declarations(children, { ...context, languageLinkage: node.language || context.languageLinkage })), node)
      case 'ClassTemplateDecl':
      case 'TypeAliasTemplateDecl':
      case 'FunctionTemplateDecl': {
        if (node.kind === 'FunctionTemplateDecl') {
          this.indexFunctionPacks(children)
          // Unresolved lookups can reference the template itself, not its pattern.
          const offset = this.begins(node)
          if (node.id && offset !== undefined) this.functionOffsets.set(node.id, offset)
        }
        const members = children.filter(child => ['CXXRecordDecl', 'ClassTemplateSpecializationDecl', 'FunctionDecl',
          'CXXMethodDecl', 'CXXConstructorDecl', 'CXXConversionDecl', 'TypeAliasDecl'].includes(child.kind || ''))
        const definitions = this.declarations(members, { ...context, inTemplate: true })
        if (node.kind === 'ClassTemplateDecl' || node.kind === 'FunctionTemplateDecl') orderTemplateInstances(definitions, members)
        if (node.name && (node.kind === 'ClassTemplateDecl' || node.kind === 'TypeAliasTemplateDecl')) {
          const kind = node.kind === 'ClassTemplateDecl' ? 'CXXRecordDecl' : 'TypeAliasDecl'
          const primary = definitions.find(item => item._meta?.clang?.kind === kind)
          const declarationId = primary?._meta.clang.id
          if (declarationId) this.templateTargets.set(declarationId, {
            declarationId, kind, qualifiedName: [...context.scopes, node.name].join('::'),
          })
        }
        const parameters = children.filter(child => formalParameterKinds.has(child.kind || '')).map(child => this.templateParameter(child))
        for (const definition of definitions) definition._meta.clangTemplate = { name: node.name, kind: node.kind, parameters }
        return this.attach(UAST.sequence(definitions), node)
      }
      case 'VarTemplateDecl':
      case 'VarTemplatePartialSpecializationDecl':
      case 'VarTemplateSpecializationDecl': return this.variableTemplate(node, context)
      case 'CXXRecordDecl':
      case 'RecordDecl':
      case 'ClassTemplateSpecializationDecl': return this.record(node, context)
      case 'ClassTemplatePartialSpecializationDecl': return this.record(node, { ...context, inTemplate: true })
      case 'FunctionDecl':
      case 'CXXMethodDecl':
      case 'CXXConstructorDecl':
      case 'CXXDestructorDecl':
      case 'CXXConversionDecl': return this.functionDeclaration(node, context)
      case 'EnumDecl': return this.enumeration(node, context)
      case 'GenericSelectionExpr': {
        const selected = children.find(child => child.selected)
        return selected?.inner?.length ? this.expression(selected.inner.at(-1), context) : this.unsupportedNode(node)
      }
      case 'InitListExpr': return this.initializer(node, context)
      case 'ShuffleVectorExpr':
      case 'ConvertVectorExpr':
        return this.vectorExpression(node, context)
      case 'ArrayInitLoopExpr': return this.arrayCopy(node, context)
      case 'CXXDefaultArgExpr':
        return children[0] ? this.expression(children[0], { ...context, bodyRange: undefined }) : this.unsupportedNode(node)
      case 'CXXStdInitializerListExpr': {
        const result: any = this.attach(UAST.castExpression(this.expression(children[0], context), this.type(node.type?.qualType)), node)
        result._meta.clangStdInitializerList = true
        this.unsupported.set('initializer_list_object_semantics', (this.unsupported.get('initializer_list_object_semantics') || 0) + 1)
        return result
      }
      case 'ParenListExpr': {
        const result: any = this.attach(UAST.tupleExpression(children.map(child => this.expression(child, context))), node)
        result._meta.clangParenthesizedInitializer = true
        this.unsupported.set('dependent_parenthesized_initialization', (this.unsupported.get('dependent_parenthesized_initialization') || 0) + 1)
        return result
      }

      case 'TypeTraitExpr': {
        const predicate = this.typePredicate(node)
        if (predicate !== undefined) return this.attach(UAST.literal(predicate, 'boolean'), node)
        if (this.options.language !== 'c' || !this.text(node).startsWith('__builtin_types_compatible_p')) return this.unsupportedNode(node)
        const result: any = this.attach(UAST.callExpression(this.identifier('__builtin_types_compatible_p', node), []), node)
        result._meta.typeArguments = children.map(child => this.type(child.type?.desugaredQualType || child.type?.qualType))
        return result
      }
      case 'AtomicExpr': {
        // Clang groups atomic operands by semantic role, not by source argument order.
        // This adapter consumes preprocessed text; distinct operand ranges recover the
        // original argument positions without imposing a runtime evaluation order.
        const operands = children.map(child => ({ child, offset: this.begins(child) }))
        const ordered = operands.length > 0 && operands.every(operand => operand.offset !== undefined) &&
          new Set(operands.map(operand => operand.offset)).size === operands.length
        const name = node.name || /^\s*(__[a-zA-Z0-9_]*atomic[a-zA-Z0-9_]*)\s*\(/.exec(this.text(node))?.[1]
        if (ordered) operands.sort((left, right) => left.offset! - right.offset!)
        const result: any = this.attach(UAST.callExpression(this.identifier(ordered && name ? name : '__clang_atomic_expr', node),
          operands.map(operand => this.expression(operand.child, context))), node)
        const MEMORY_ORDER = ['relaxed', 'consume', 'acquire', 'release', 'acq_rel', 'seq_cst']
        const isCompareExchange = /compare_exchange/.test(name || '')
        const orderValue = (child: any): number | undefined => {
          if (!child) return undefined
          if (child.kind === 'IntegerLiteral' && child.value !== undefined) {
            const value = Number(child.value)
            if (value >= 0 && value <= 5) return value
          }
          const declared = child.referencedDecl?.name || ''
          const named = /^memory_order_(relaxed|consume|acquire|release|acq_rel|seq_cst)$/.exec(declared)
          if (named) return MEMORY_ORDER.indexOf(named[1])
          for (const inner of child.inner || []) {
            const value = orderValue(inner)
            if (value !== undefined) return value
          }
          return undefined
        }
        const candidates = children.slice(1).map(child => orderValue(child))
          .filter((value: number | undefined): value is number => value !== undefined)
        // compare_exchange carries success/failure orders before the trailing weak flag.
        const memoryOrders = isCompareExchange ? candidates.slice(0, 2)
          : [orderValue(children[1])].filter((value: number | undefined): value is number => value !== undefined)
        result._meta.clangAtomic = { builtin: name, argumentOrder: ordered ? 'source' : 'clang_ast',
          result: /_fetch_(?:add|sub|and|or|xor|nand|min|max)$/.test(name || '') ? 'previous_value' :
            /_(?:add|sub|and|or|xor|nand|min|max)_fetch$/.test(name || '') ? 'updated_value' : 'builtin_defined',
          resultType: node.type?.qualType,
          memoryOrder: memoryOrders.length ? memoryOrders.map(value => ({ value, name: MEMORY_ORDER[value] })) : null }
        if (!memoryOrders.length) {
          this.unsupported.set('atomic_memory_semantics', (this.unsupported.get('atomic_memory_semantics') || 0) + 1)
        }
        if (!ordered || !name) this.unsupported.set('atomic_operand_mapping', (this.unsupported.get('atomic_operand_mapping') || 0) + 1)
        return result
      }
      case 'StmtExpr': {
        const result: any = this.attach(UAST.sequence((children[0]?.inner || []).map(child => this.visit(child, context))), node)
        result._meta.gnuStatementExpression = true
        result._meta.clangStatementExpression = { scope: 'lexical', resultType: node.type?.qualType, yieldsValue: canonicalType(node) !== 'void',
          valueCategory: node.valueCategory }
        if (this.options.language === 'cpp') {
          const trivial = hasTrivialStatementLifetime(node)
          result._meta.clangStatementExpression.lifetime = trivial ? 'trivial' : 'unmodeled'
          if (!trivial) this.unsupported.set('cpp_statement_expression_lifetime', (this.unsupported.get('cpp_statement_expression_lifetime') || 0) + 1)
        }
        return result
      }
      case 'CompoundLiteralExpr': {
        const result: any = this.attach(UAST.castExpression(this.expression(children[0], context), this.type(node.type?.desugaredQualType || node.type?.qualType)), node)
        result._meta.compoundLiteral = true
        return result
      }
      case 'VAArgExpr': {
        const result: any = this.attach(UAST.callExpression(this.identifier('__builtin_va_arg', node), children.map(child => this.expression(child, context))), node)
        result._meta.typeArguments = [this.type(node.type?.desugaredQualType || node.type?.qualType)]
        return result
      }
      case 'OffsetOfExpr': {
        const result: any = this.attach(UAST.callExpression(this.identifier('offsetof', node), children.map(child => this.expression(child, context))), node)
        // Clang omits the field path from JSON. Retain its exact spelling for consumers.
        result._meta.clangOffsetOf = this.text(node)
        if (children.length) this.unsupported.set('offsetof_index_evaluation', (this.unsupported.get('offsetof_index_evaluation') || 0) + 1)
        return result
      }
      case 'ImplicitValueInitExpr':
      case 'CXXScalarValueInitExpr': {
        const type = node.type?.desugaredQualType || node.type?.qualType || ''
        if (/\[\d+\]/.test(type) && !/\([^)]*\*[^)]*\)\s*\[/.test(type)) return this.initializer({ ...node, kind: 'InitListExpr', array_filler: [
          { ...node, kind: 'ImplicitValueInitExpr', type: { qualType: type.replace(/\[\d+\]/, '') } },
        ] }, context)
        return this.attach(/\*/.test(type) ? UAST.literal(null, 'null') : /bool/.test(type) ? UAST.literal(false, 'boolean') : UAST.literal(0, 'number'), node)
      }
      case 'UnresolvedLookupExpr':
      case 'DependentScopeDeclRefExpr': return this.dependentIdentifier(node)
      case 'CXXDependentScopeMemberExpr':
      case 'UnresolvedMemberExpr': {
        const base = children[0] ? this.expression(children[0], context) : UAST.thisExpression()
        const spelling = this.text(node)
        const { name, argumentsText } = dependentSpelling(spelling, node.member || node.name)
        const member = this.identifier(name, node)
        const expression: any = this.attach(UAST.memberAccess(base, member, false), node)
        expression._meta.clangDependent = true
        if (node.isArrow) expression._meta.pointer = true
        expression._meta.clangLookup = { spelling, argumentsText, implicitReceiver: !children[0],
          templateArguments: node.explicitTemplateArgs?.map((arg: Ast) => ({ spelling: this.text(arg), type: arg.type?.qualType })) }
        this.unsupported.set('dependent_member_resolution', (this.unsupported.get('dependent_member_resolution') || 0) + 1)
        return expression
      }
      case 'CXXNoexceptExpr': {
        if (children.length !== 1) return this.unsupportedNode(node)
        const operand = children[0]
        const ref = operand.inner?.[0]
        const decl = ref?.kind === 'ImplicitCastExpr' && ref.castKind === 'FunctionToPointerDecay' &&
          ref.inner?.[0]?.kind === 'DeclRefExpr' ? ref.inner[0].referencedDecl : undefined
        const simpleCall = operand.kind === 'CallExpr' && operand.inner?.length === 1 && decl?.kind === 'FunctionDecl' &&
          (canonicalType(operand) === 'void' || ordinaryScalar(canonicalType(operand))) && /\(\) noexcept(?:\(true\))?$/.test(decl.type?.qualType || '')
        const spelling = this.text(operand)
        if (simpleCall || passiveScalarOperand(operand, false) || operand.kind === 'CXXThrowExpr') {
          const result = this.attach(UAST.literal(operand.kind !== 'CXXThrowExpr', 'boolean'), node)
          result._meta.clangNoexcept = { operand: spelling }
          return result
        }
        // The operand is never executed, including when its exception specification
        // depends on template substitution or on an implicit conversion/destructor.
        const result = this.attach(UAST.callExpression(this.identifier('noexcept', node), []), node)
        result._meta.clangNoexcept = { operand: spelling }
        this.unsupported.set('noexcept_value_unresolved', (this.unsupported.get('noexcept_value_unresolved') || 0) + 1)
        return result
      }
      case 'CXXTypeidExpr': {
        const operand = children[0]
        if (!node.typeArg && children.length !== 1) return this.unsupportedNode(node)
        const spelling = node.typeArg?.desugaredQualType || node.typeArg?.qualType || (operand ? canonicalType(operand) : '')
        const plain = spelling.replace(/^(?:(?:const|volatile|class|struct)\s+)*/, '')
        const record = operand && !context.inTemplate ? this.destructionRecord(plain, context) : undefined
        // Dependent calls can have a provisional prvalue category until substitution.
        let evaluation: 'unevaluated' | 'evaluated' | 'deferred' = 'deferred'
        if (node.typeArg || ordinaryScalar(plain) || record?.polymorphic === false ||
            record && operand.valueCategory === 'prvalue') evaluation = 'unevaluated'
        else if (record?.polymorphic && ['lvalue','xvalue'].includes(operand.valueCategory)) evaluation = 'evaluated'
        const args = evaluation === 'evaluated' ? [this.expression(operand, context)] : []
        const result = this.attach(UAST.callExpression(this.identifier('typeid', node), args), node)
        result._meta.typeArguments = [this.type(spelling)]
        result._meta.clangTypeid = { evaluation, form: node.typeArg ? 'type' : 'expression', spelling: this.text(node) }
        if (evaluation === 'deferred') result._meta.clangTypeid.operand = this.expression(operand, context)
        // std::type_info identity, dynamic lookup and std::bad_typeid are not modeled.
        this.unsupported.set('typeid_rtti_semantics', (this.unsupported.get('typeid_rtti_semantics') || 0) + 1)
        return result
      }
      case 'UnaryExprOrTypeTraitExpr': {
        const result: any = this.attach(UAST.callExpression(this.identifier(node.name || 'sizeof', node), children.map(child => this.expression(child, context))), node)
        if (node.argType) result._meta.typeArguments = [this.type(node.argType.qualType)]
        if (node.name === 'sizeof' && !node.yasaVlaSize && !node.yasaVlaBounds) {
          const type = node.argType?.desugaredQualType || node.argType?.qualType ||
            (children.length === 1 ? canonicalType(children[0]) : '')
          if (isArithmetic(type) && ordinaryScalar(type))
            this.scalarWidths.push({ node: result, type: withoutTopConst(type), use: 'size' })
        }
        if (node.yasaVlaSize) result._meta.clangVlaSize = node.yasaVlaSize
        if (node.yasaVlaBounds) {
          const saved = node.yasaVlaBounds.map((id: string) => this.arrayExtents.get(id)).filter(Boolean)
          if (saved.length) result._meta.clangSavedBounds = saved
        }
        return result
      }
      case 'AttributedStmt': {
        const statement = this.statement(children.find(child => !child.kind?.endsWith('Attr')), context)
        const attributes = children.filter(child => child.kind?.endsWith('Attr')).map(child => child.kind)
        statement._meta = { ...statement._meta, clangAttributes: [...attributes, ...(statement._meta?.clangAttributes || [])] }
        // Preserve the statement's own kind and line when a pragma starts earlier.
        return statement.loc ? statement : this.attach(statement, node)
      }
      case 'LabelStmt': return this.attach(UAST.labeledStatement(this.identifier(node.name || '_', node), this.statement(children[0], context)), node)
      case 'GotoStmt': {
        if (context.cLabels?.unindexedBody) {
          this.indexFunctionBody(context.cLabels.unindexedBody)
          context.cLabels.unindexedBody = undefined
        }
        const statement: any = this.attach(UAST.noop(), node)
        statement._meta.goto = this.labels.get(node.targetLabelDeclId) || node.targetLabelDeclId
        const target = this.labelOffsets.get(node.targetLabelDeclId)
        const start = this.begins(node)
        statement._meta.gotoTargetOffset = target ?? null
        statement._meta.gotoKind = target === undefined || start === undefined || target === start ? 'unknown'
          : target > start ? 'forward' : 'backward'
        return statement
      }
      case 'StaticAssertDecl': {
        const assertion: any = this.attach(UAST.noop(), node)
        assertion._meta.clangStaticAssert = this.text(node)
        return assertion
      }
      case 'GCCAsmStmt': {
        const text = this.text(node)
        if (!children.length && /^(?:asm|__asm|__asm__)\s*(?:(?:volatile|__volatile|__volatile__)\s*)?\(\s*""\s*\)$/.test(text.trim())) {
          const statement: any = this.attach(UAST.noop(), node)
          statement._meta.emptyInlineAssembly = true
          return statement
        }
        // Clang exposes input operands as child expressions but does not put the
        // assembly template or clobbers in AST JSON. Retain the operand statements
        // and preserve the complete source spelling for consumers; execution
        // semantics remain explicitly unmodeled.
        const statement: any = this.attach(UAST.sequence(children.map(child => this.statement(child, context))), node)
        statement._meta.gnuAsm = { text, volatile: /^(?:asm|__asm|__asm__)\s+(?:volatile|__volatile|__volatile__)\b/.test(text.trim()), modeled: false }
        return statement
      }
      case 'FriendDecl': return this.attach(UAST.sequence(this.declarations(children, { ...context, scopes: context.scopes.slice(0, -1) })), node)
      case 'DecompositionDecl': return this.attach(UAST.sequence(this.structuredBinding(node, context)), node)
      case 'VarDecl':
      case 'ParmVarDecl':
      case 'FieldDecl': return this.variable(node, context)
      case 'CompoundStmt': return this.compound(node, children, context)
      case 'YasaVariableArrayBound': {
        // The size is evaluated before its declarator. Making it an initializer
        // would assign the length to the array, or repeat it when a typedef is used.
        const extent = children[0]
        if (!extent || !node.declarationId || children.length !== 1) return this.unsupportedNode(node)
        const result: any = this.attach(UAST.expressionStatement(this.expression(extent, context)), extent)
        result._meta.clangArrayBound = { declarationId: node.declarationId, dimension: node.dimension }
        if (extent.id) this.arrayExtents.set(extent.id, result._meta.clangArrayBound)
        return result
      }
      case 'DeclStmt': return this.attach(UAST.sequence(children.map(child => this.visit(child, context))), node)
      case 'CoyieldExpr':
      case 'CoawaitExpr':
      case 'DependentCoawaitExpr': {
        const yielding = node.kind === 'CoyieldExpr'
        let operand = children[0]
        if (yielding && operand?.kind === 'CXXMemberCallExpr' && operand.inner?.[0]?.name === 'yield_value') {
          // promise.yield_value(x) contains exactly one evaluation of x.
          operand = operand.inner[1]
        }
        if (!operand?.kind) return this.unsupportedNode(node)
        const result: any = this.attach(UAST.yieldExpression(this.expression(operand, context)), node)
        result._meta.clangSuspension = yielding ? 'yield' : 'await'
        return result
      }
      case 'CoreturnStmt': {
        // co_return; has a null first child followed by the implicit promise call.
        const argument = children[0]?.kind ? this.expression(children[0], context) : null
        const result: any = this.attach(UAST.returnStatement(argument), node)
        result._meta.clangCoroutineReturn = true
        return result
      }
      case 'ReturnStmt': return this.attach(UAST.returnStatement(children[0] ? this.expression(children[0], context) : null), node)
      case 'DeclRefExpr': {
        const alias = context.cppBindings?.aliases?.get(node.referencedDecl?.id)
        if (alias) {
          const owner = alias.owner.referencedDecl
          const storage = this.identifier(owner.name, node, owner.id)
          let access = storage
          if (alias.index)
            access = this.attach(UAST.memberAccess(storage, this.identifier(alias.index, node), true), node)
          else if (alias.field)
            access = this.attach(UAST.memberAccess(storage, this.identifier(alias.field.name!, node, alias.field.referencedMemberDecl), false), node)
          access._meta.clangBindingId = node.referencedDecl.id
          return access
        }
        if (node.referencedDecl?.kind === 'VarTemplateSpecializationDecl') return this.templateReference(node, false)
        if (context.bindingObject && node.referencedDecl?.kind === 'DecompositionDecl' && node.referencedDecl.id === context.bindingObject.id)
          return this.identifier(context.bindingObject.name, node, context.bindingObject.id)
        const value = this.enumValues.get(node.referencedDecl?.id)
        if (value !== undefined) return this.attach(UAST.literal(Number.isSafeInteger(Number(value)) ? Number(value) : value, 'number'), node)
        const ref = this.identifier(
          node.referencedDecl?.name || node.name || this.unnamedParameters.get(node.referencedDecl?.id) || '_',
          node,
          node.referencedDecl?.id
        )
        if (node.referencedDecl?.kind === 'CXXMethodDecl' && node.referencedDecl.id) this.methodReferences.push(ref)
        return ref
      }
      case 'CXXThisExpr': return this.attach(UAST.thisExpression(), node)
      case 'IntegerLiteral': {
        const value = Number(node.value)
        return this.attach(UAST.literal(Number.isSafeInteger(value) ? value : String(node.value), 'number'), node)
      }
      case 'FloatingLiteral': return this.attach(UAST.literal(Number.isFinite(Number(node.value)) ? Number(node.value) : String(node.value), 'number'), node)
      case 'CXXBoolLiteralExpr': return this.attach(UAST.literal(!!node.value, 'boolean'), node)
      case 'CharacterLiteral': return this.attach(UAST.literal(node.value, 'number'), node)
      case 'SourceLocExpr': {
        const location = node.yasaSourceLocation ?? this.directSourceSite(node, context)
        if (!location) return this.unsupportedNode(node)
        const result = this.attach(UAST.literal(location.value, location.kind === 'line' ? 'number' : 'string'), node)
        result._meta.clangSourceLocation = location.kind
        return result
      }
      case 'PredefinedExpr': {
        const predefined: any = children[0] ? this.expression(children[0], context) : this.attach(UAST.literal(node.name || '', 'string'), node)
        predefined._meta = { ...predefined._meta, clangPredefined: node.name || '__func__' }
        return this.attach(predefined, node)
      }
      case 'StringLiteral': {
        try {
          const decoded = decodeClangString(node.value)
          const literal: any = decoded.codeUnits ? this.attach(UAST.objectExpression(
            [...decoded.codeUnits, 0].map((value, index) => UAST.objectProperty(UAST.literal(index, 'number'), UAST.literal(value, 'number'))),
          ), node) : this.attach(UAST.literal(decoded.value, 'string'), node)
          if (decoded.codeUnits) literal._meta.isArray = true
          literal._meta.clangStringEncoding = decoded.encoding
          if (decoded.bytes) literal._meta.clangStringBytes = decoded.bytes
          return literal
        } catch {
          this.unsupported.set('StringLiteralEncoding', (this.unsupported.get('StringLiteralEncoding') || 0) + 1)
          return this.attach(UAST.literal(node.value, 'string'), node)
        }
      }
      case 'CXXNullPtrLiteralExpr':
      case 'GNUNullExpr': return this.attach(UAST.literal(null, 'null'), node)
      case 'SizeOfPackExpr': {
        if (!node.name) return this.unsupportedNode(node)
        const size = node.yasaPackLength ?? this.instantiatedPackSizes.get(node)
        if (size !== undefined) {
          const literal = this.attach(UAST.literal(size, 'number'), node)
          literal._meta.clangSizeOfPack = node.name
          return literal
        }
        // A primary template names its pack without evaluating any of its elements.
        return this.attach(UAST.callExpression(this.identifier('sizeof...', node), [this.identifier(node.name, node)]), node)
      }
      case 'ConstantExpr': {
        const operand = children[0]
        if (children.length === 1 && operand.kind === 'SizeOfPackExpr' && /^\d+$/.test(String(node.value)) &&
            Number.isSafeInteger(Number(node.value))) {
          const literal = this.attach(UAST.literal(Number(node.value), 'number'), node)
          literal._meta.clangSizeOfPack = operand.name
          return literal
        }
        return operand ? this.visit(operand, context) : this.unsupportedNode(node)
      }
      case 'ImplicitCastExpr': {
        if (this.options.language === 'c' && node.castKind === 'ArrayToPointerDecay' &&
            children[0]?.kind === 'DeclRefExpr' && children[0].referencedDecl?.kind === 'VarDecl' &&
            /\[\d+\]$/.test(canonicalType(children[0]))) {
          const array = this.expression(children[0], context)
          array._meta.clangArrayDecay = { declaration: children[0].referencedDecl.id, type: canonicalType(node) }
          return array
        }
        if (node.castKind === 'LValueToRValue' && children.length === 1 && children[0].referencedDecl?.kind === 'VarTemplateSpecializationDecl')
          return this.templateReference(children[0], true)
        if (node.castKind === 'IntegralToBoolean' && children.length === 1) {
          const cast = this.attach(UAST.castExpression(this.expression(children[0], context), this.type(canonicalType(node))), node)
          cast._meta.clangIntegralToBoolean = true
          return cast
        }
        if (node.castKind === 'IntegralCast' && children.length === 1 && canonicalType(children[0]) === 'bool' &&
            canonicalType(node) === 'int') {
          const cast = this.attach(UAST.castExpression(this.expression(children[0], context), this.type('int')), node)
          cast._meta.clangBooleanToInteger = true
          return cast
        }
        // An intervening store in a narrower integer must not disappear
        // between a byte count and the pointer arithmetic that consumes it.
        if (node.castKind === 'IntegralCast' && children.length === 1 && needsIntegerCast(node, children[0])) {
          const cast = this.attach(UAST.castExpression(this.expression(children[0], context), this.type(canonicalType(node))), node)
          this.scalarWidths.push({ node: cast, type: scalarValueType(node), use: 'integer' })
          return cast
        }
        if (context.aggregateFieldDefault && children.length === 1 &&
            ['IntegralCast', 'FloatingCast', 'IntegralToFloating', 'FloatingToIntegral',
              'FloatingToBoolean', 'PointerToBoolean'].includes(node.castKind))
          return this.attach(UAST.castExpression(this.expression(children[0], context), this.type(canonicalType(node))), node)
        return children[0] ? this.visit(children[0], context) : this.unsupportedNode(node)
      }
      case 'ParenExpr':
      case 'ExprWithCleanups':
      case 'MaterializeTemporaryExpr':
      case 'CXXBindTemporaryExpr': return children[0] ? this.visit(children[0], context) : this.unsupportedNode(node)
      case 'SubstNonTypeTemplateParmExpr': {
        const replacement = substitutedArgument(node)
        return replacement ? this.visit(replacement, context) : this.unsupportedNode(node)
      }
      case 'BuiltinBitCastExpr': {
        if (children.length !== 1) return this.unsupportedNode(node)
        const result = this.attach(UAST.callExpression(this.identifier('__builtin_bit_cast', node), [this.expression(children[0], context)]), node)
        result._meta.clangBitCast = { from: canonicalType(children[0]), to: canonicalType(node) }
        result._meta.typeArguments = [this.type(canonicalType(node))]
        this.unsupported.set('bit_cast_representation', (this.unsupported.get('bit_cast_representation') || 0) + 1)
        return result
      }
      case 'CStyleCastExpr':
      case 'CXXStaticCastExpr':
      case 'CXXReinterpretCastExpr':
      case 'CXXConstCastExpr':
      case 'CXXDynamicCastExpr':
      case 'CXXFunctionalCastExpr': {
        const operand = children.at(-1)
        const cast = this.attach(UAST.castExpression(this.expression(operand, context), this.type(node.type?.qualType)), node)
        const type = scalarValueType(node)
        // Clang has resolved both spellings, including typedefs. Only a
        // no-op cast preserves the element scale across a change of name.
        if (node.castKind === 'NoOp' && operand && type.endsWith(' *') && canonicalType(operand).endsWith(' *') &&
            !/\bvolatile\b/.test(type + ' ' + canonicalType(operand))) cast._meta.clangNoOpPointer = true
        if (node.castKind === 'BitCast' && operand && type.endsWith(' *') &&
            isArithmetic(type.slice(0, -2)) && !/\bvolatile\b/.test(type)) {
          if (bytePointer.test(canonicalType(operand)))
            this.scalarWidths.push({ node: cast, type: type.slice(0, -2), use: 'byteCast' })
          else {
            const field = byteFieldOrigin(cast.expression)
            if (field) this.pendingByteCasts.push({ node: cast, type: type.slice(0, -2), field })
          }
        } else if (node.castKind === 'IntegralCast' && smallInteger.test(type))
          this.scalarWidths.push({ node: cast, type, use: 'integer' })
        return cast
      }
      case 'CXXRewrittenBinaryOperator': {
        if (children.length !== 1) return this.unsupportedNode(node)
        // Clang's semantic expression already contains the chosen overload, operand
        // permutation, and any negation/comparison with zero. Visit it exactly once.
        const result = this.expression(children[0], context)
        if (result.type === 'Noop') return this.unsupportedNode(node)
        result._meta.clangRewrittenComparison = { semanticKind: children[0].kind }
        return this.attach(result, node)
      }
      case 'BinaryOperator':
      case 'CompoundAssignOperator': {
        const left = this.expression(children[0], context), right = this.expression(children[1], context)
        // Check the RHS *after* implicit conversions. An incompatible pointer
        // would have been converted to the destination type by Clang.
        if (node.opcode === '=' && left?._meta?.clang?.kind === 'MemberExpr' &&
            children[1] && bytePointer.test(canonicalType(children[1]))) {
          const field = byteFieldOrigin(left)
          if (field) this.byteFields.add(field)
        }
        if (node.opcode === '<=>') {
          // The shared binary operator schema cannot encode a comparison-category
          // object. Preserve both operands for symbolic evaluation by the analyzer.
          const result = this.attach(UAST.tupleExpression([left, right]), node)
          result._meta.clangThreeWayComparison = { resultType: canonicalType(node) }
          this.unsupported.set('three_way_comparison_category', (this.unsupported.get('three_way_comparison_category') || 0) + 1)
          return result
        }
        if (node.opcode === '->*' || node.opcode === '.*') {
          const target = memberTarget(children[1], context.cppBindings)
          const method = target?.id && target.kind === 'CXXMethodDecl' ? this.methodDeclarations.get(target.id) : undefined
          if (target?.name && (target.kind === 'FieldDecl' || method?.staticallyBound)) {
            const property = this.identifier(target.name, children[1], target.id)
            const access = this.attach(UAST.memberAccess(left, property, false), node)
            access._meta.cppMemberPointer = node.opcode
            access._meta.clangMemberPointerTarget = { id: target.id, kind: target.kind, name: target.name }
            if (node.opcode === '->*') access._meta.pointer = true
            if (method?.direct) {
              access._meta.clangDirectMethod = method.symbol
              access._meta.clangQualifiedMethod = { owner: method.owner, symbol: method.symbol }
            }
            return access
          }
          const member: any = this.attach(UAST.memberAccess(left, right, true), node)
          member._meta.cppMemberPointer = node.opcode
          this.unsupported.set('member_pointer_resolution', (this.unsupported.get('member_pointer_resolution') || 0) + 1)
          return member
        }
        if (node.opcode === '=' || node.kind === 'CompoundAssignOperator') {
          const referenceCall = left.type === 'CallExpression' && children[0]?.valueCategory === 'lvalue'
          if (referenceCall && node.opcode === '=' && children[0].kind === 'CallExpr' &&
              this.identityReferences.has(left.callee?._meta?.clangDeclarationId)) {
            const input = children[0].inner?.[1]
            if (input?.kind === 'DeclRefExpr' && input.referencedDecl?.kind === 'VarDecl' &&
                left.arguments.length === 1 && left.arguments[0].type === 'Identifier' &&
                ordinaryScalar(canonicalType(input))) {
              // C++17 evaluates the RHS first. Keep the real call for the call
              // graph and write through the returned lvalue, never its value.
              const name = '<reference.rhs.' + ++this.bindingSequence + '>'
              const save = this.attach(UAST.variableDeclaration(this.identifier(name, node), right, false,
                this.type(canonicalType(children[1]))), children[1])
              const write = this.attach(UAST.assignmentExpression(this.expression(input, context),
                this.identifier(name, node), '=', false), node)
              const result = this.attach(UAST.sequence([save, this.attach(UAST.expressionStatement(left), children[0]), write]), node)
              result._meta.clangReturnedReference = { argument: 0, declaration: input.referencedDecl.id }
              return result
            }
          }
          const dependentTarget = left.type === 'CallExpression' && children[0]?.kind === 'CXXOperatorCallExpr' &&
            children[0]?.type?.qualType === '<dependent type>'
          if (!UAST.isLVal(left) && left.type !== 'DereferenceExpression' && !referenceCall && !dependentTarget) {
            // A dependent temporary or call can acquire an overloaded operator
            // or a writable reference at instantiation. Keep the subexpressions
            // without manufacturing a declaration or assigning to a temporary.
            const complex = left.type === 'ConditionalExpression' || left.type === 'AssignmentExpression' ||
              left._meta?.clangAssignmentResult || left._meta?.clangReturnedReference || left._meta?.clangDeferredAssignment
            if (complex) {
              const lowered = this.compoundTarget(node, left, right)
              if (lowered) return lowered
            }
            const dependent = canonicalType(node) === '<dependent type>'
            if (complex || dependent && (left.type === 'NewExpression' || left.type === 'CallExpression')) {
              const deferred = this.attach(UAST.tupleExpression([left, right]), node)
              deferred._meta.clangDeferredAssignment = { operator: node.opcode }
              const gap = dependent ? 'dependent_assignment_target' : 'assignment_location_semantics'
              this.unsupported.set(gap, (this.unsupported.get(gap) || 0) + 1)
              return deferred
            }
            return this.unsupportedNode(node)
          }
          if (dependentTarget) this.unsupported.set('dependent_assignment_target', (this.unsupported.get('dependent_assignment_target') || 0) + 1)
          // Clang lvalues include dereferences and reference-returning calls beyond the shared LVal schema.
          // Preserve both operands while reporting unresolved write-back semantics for calls.
          const assignment = UAST.assignmentExpression(UAST.identifier('_'), right, node.opcode, false)
          assignment.left = left
          if (referenceCall) this.referenceAssignments.push(assignment)
          if (dependentTarget) assignment._meta = { ...assignment._meta, clangDependentAssignment: true }
          return this.attach(assignment, node)
        }
        return this.attach(UAST.binaryExpression(node.opcode, left, right), node)
      }
      case 'UnaryOperator': {
        const argument = this.expression(children[0], context)
        if (node.opcode === '__extension__') return argument
        const result = node.opcode === '&' ? UAST.referenceExpression(argument)
          : node.opcode === '*' ? UAST.dereferenceExpression(argument)
          : UAST.unaryExpression(node.opcode, argument, !!node.isPostfix)
        const value = this.attach(result, node)
        if ((node.opcode === '++' || node.opcode === '--') && argument?._meta?.clang?.kind === 'MemberExpr' &&
            this.integerFields.has(argument.property?._meta?.clangDeclarationId)) value._meta.clangIntegerFieldUpdate = true
        return value
      }
      case 'ChooseExpr': {
        const condition = children[0]
        const conditionValue = this.enumConstant(condition)
        const selected = conditionValue === undefined ? undefined : conditionValue === 0n ? children[2] : children[1]
        if (selected) {
          const result: any = this.attach(this.expression(selected, context), node)
          result._meta = { ...result._meta, clangChooseExpr: { evaluated: true, selected: conditionValue === 0n ? 'false' : 'true' } }
          return result
        }
        const result: any = this.attach(UAST.conditionalExpression(this.expression(condition, context),
          this.expression(children[1], context), this.expression(children[2], context)), node)
        result._meta.clangChooseExpr = { evaluated: false, selected: 'unknown' }
        return result
      }
      case 'ConditionalOperator': return this.attach(UAST.conditionalExpression(this.expression(children[0], context), this.expression(children[1], context), this.expression(children[2], context)), node)
      case 'CXXFoldExpr': {
        // The first slot is overload lookup information, followed by the
        // written LHS and RHS. Either side can be absent in a unary fold.
        const fold = node.yasaFold
        if (!fold || children.length !== 3) return this.unsupportedNode(node)
        const left = fold.direction === 'left'
        const pattern = children[left ? 2 : 1], init = children[left ? 1 : 2]
        if (!pattern?.kind) return this.unsupportedNode(node)
        const seed = init?.kind ? this.expression(init, context) : undefined
        const spread = this.attach(UAST.spreadElement(this.expression(pattern, context)), pattern)
        spread._meta.clangPackExpansion = { instantiated: false, expansionCount: null }
        const elements = !seed ? [spread] : left ? [seed, spread] : [spread, seed]
        const result = this.attach(UAST.tupleExpression(elements), node)
        result._meta.clangFoldExpression = { operator: fold.operator, direction: fold.direction,
          patternIndex: left && seed ? 1 : 0, instantiated: false }
        // Only a concrete instantiation determines the expansions, short
        // circuiting and final operator overloads. Keep this gap visible.
        this.unsupported.set('CXXFoldExpr', (this.unsupported.get('CXXFoldExpr') || 0) + 1)
        return result
      }
      case 'PackExpansionExpr': {
        if (children.length !== 1) return this.unsupportedNode(node)
        const result: any = this.attach(UAST.spreadElement(this.expression(children[0], context)), node)
        result._meta.clangPackExpansion = { instantiated: false, expansionCount: node.numExpansions ?? null }
        // Preserve the pattern without pretending a dependent pack is one call
        // or that its cardinality and evaluation have already been resolved.
        this.unsupported.set('PackExpansionExpr', (this.unsupported.get('PackExpansionExpr') || 0) + 1)
        return result
      }
      case 'UserDefinedLiteral':
      case 'CallExpr':
      case 'CXXMemberCallExpr': {
        const callee = children[0]
        if (callee?.kind === 'CXXPseudoDestructorExpr' && children.length === 1 && callee.inner?.length === 1) {
          const receiver = callee.inner[0]
          // Evaluate the object expression once. Lifetime end and any destructor
          // selected after template substitution still need a lifetime model.
          const result = this.attach(UAST.unaryExpression('void', this.expression(receiver, context), false), node)
          result._meta.clangPseudoDestructor = { receiverType: canonicalType(receiver), spelling: this.text(callee) }
          this.unsupported.set('pseudo_destructor_lifetime', (this.unsupported.get('pseudo_destructor_lifetime') || 0) + 1)
          return result
        }
        const target = this.expression(callee, context)
        const ref = target._meta?.clangMemberPointerTarget || this.calleeReference(callee)
        const id = target.type === 'MemberAccess' ? target.property?._meta?.clangDeclarationId : target._meta?.clangDeclarationId
        const call = this.attach(UAST.callExpression(target, this.arguments(children.slice(1), context, ref.id || '')), node)
        if (node.kind === 'CallExpr' && node.valueCategory === 'lvalue' && ref.kind === 'FunctionDecl' &&
            id && id === ref.id && target.type === 'Identifier' && ordinaryScalar(scalarValueType(node)))
          this.arrayResultCalls.push({ id, call })
        if (id && id === ref.id && (ref.kind === 'CXXMethodDecl' || ref.kind === 'CXXConversionDecl')) {
          let storage: 'direct' | 'indexed' | undefined
          if (target.type === 'MemberAccess' && node.valueCategory === 'lvalue') {
            if (children.length === 1 ||
                (target.property?.name === 'operator()' && children.length === 3 && !children.slice(1).some(convertedIndex)))
              storage = 'direct'
            else if (children.length === 2 && children[1].kind !== 'CXXDefaultArgExpr' && !convertedIndex(children[1]))
              storage = 'indexed'
          }
          this.methodCalls.push({ call, id, storage })
        }
        if (target._meta?.clangExactVirtual) call._meta.clangSameUnitMethod = target._meta.clangQualifiedMethod.symbol
        const builtin = node.kind === 'CXXMemberCallExpr' && this.stringMethods.get(id)
        if (builtin) call._meta.clangCppBuiltin = builtin
        // Both explicit spellings access the same slot as bracket syntax.
        if (node.kind === 'CXXMemberCallExpr' && node.valueCategory === 'lvalue' &&
            target.type === 'MemberAccess' && (target.property?.name === 'at' || target.property?.name === 'operator[]') &&
            call.arguments.length === 1) {
          const sequence = this.sequenceElements.get(id) ||
            checkedSequenceElement(this.sequenceCandidates.get(id), children[0], children[1], node)
          if (sequence) {
            call._meta.clangStdSubscript = sequence
            call._meta.clangIndexedReference = '<std::' + sequence + '.elements>'
          }
        }
        return call
      }
      case 'CXXOperatorCallExpr': {
        const callee = this.expression(children[0], context)
        if (callee.name === 'operator()' && children[1]?.type?.qualType?.includes('(lambda at ')) {
          return this.attach(UAST.callExpression(this.expression(children[1], context), this.arguments(children.slice(2), context, this.calleeReference(children[0]).id || '')), node)
        }
        const reference = this.calleeReference(children[0])
        const args = this.arguments(children.slice(1), context, reference.id || '', reference.kind === 'CXXMethodDecl' ? -1 : 0)
        // A reversed operator candidate can have its textual range in argument
        // order, with the end before the start. Its callee points to the operator token.
        const start = this.begins(node), end = this.offset(node.range?.end)
        const location = start !== undefined && end !== undefined && end < start && children[0]?.range
          ? { ...node, range: children[0].range } : node
        const call = this.attach(UAST.callExpression(callee, args), location)
        if (reference.kind === 'CXXMethodDecl' && reference.id) this.operatorCalls.push({
          call, id: reference.id, storageCandidate: callee.name === 'operator()' && node.valueCategory === 'lvalue' &&
            children.length === 4 && !children.slice(2).some(convertedIndex),
        })
        if (callee.name === 'operator[]' && reference.kind === 'CXXMethodDecl' && call.arguments.length === 2) {
          const conversion = children[2] && convertedIndex(children[2]) ? canonicalType(children[2]) : undefined
          const receiver = canonicalType(children[1]).replace(/^const /, '')
          const map = children[2] && mapAccess(receiver, node, children[2], reference.id || '')
          // A same-width change of signedness can change the numeric key.
          // Never apply that one step to a previously narrowed expression.
          const bits = conversion ? signedIndexWidth(children[2]) : undefined
          const signedBits = bits && !convertedIndex(children[2].inner![0]) ? bits : undefined
          // The built-in promotion of bool to int is exactly 0 or 1 on
          // every target. Keep the cast at the call site, even for ! and ==.
          const key = children[2]
          const booleanIndex = conversion === 'int' && key.kind === 'ImplicitCastExpr' &&
            key.castKind === 'IntegralCast' && key.inner?.length === 1 && scalarValueType(key.inner[0]) === 'bool'
          this.subscriptCalls.push({ call, conversion, signedBits, booleanIndex, map, lvalue: node.valueCategory === 'lvalue' })
          const fixed = fixedStdArray(receiver)
          if (fixed && node.valueCategory === 'lvalue' && [fixed.element, 'const ' + fixed.element].includes(canonicalType(node)))
            call._meta.clangContainerCandidate = 'array'
          if (node.valueCategory === 'lvalue' && this.ownedArrayElement(children[1], canonicalType(node)))
            call._meta.clangContainerCandidate = 'unique_ptr'
          const container = /^std::(?:__\w+::)?(vector|basic_string)<([^<>,]+)>$/.exec(receiver)
          const alias = !container && /^std::(?:__\w+::)?(string|wstring|u8string|u16string|u32string)$/.exec(receiver)
          const element = container?.[2].trim() || (alias ? standardStringAliases[alias[1]] : undefined)
          if (element && element !== 'bool' && node.valueCategory === 'lvalue' &&
              (canonicalType(node) === element || canonicalType(node) === 'const ' + element || canonicalType(node) === element + ' const')) {
            call._meta.clangContainerCandidate = container?.[1] || 'basic_string'
          }
        }
        return call
      }
      case 'MemberExpr': {
        const external: FieldSite | undefined = node.yasaExternalField || this.externalFieldSites.get(node.referencedMemberDecl)
        if (external?.slot !== undefined) this.anonymousFields.set(node.referencedMemberDecl, anonymousFieldName(external.slot))
        const result: any = this.attach(UAST.memberAccess(this.expression(children[0], context), this.identifier(node.name || '_', { ...node, range: { begin: node.range?.end, end: node.range?.end } }, node.referencedMemberDecl), false), node)
        if (external) {
          const originAt = (offset: number) => {
            const at = this.coordinates.location(offset)
            return mapOrigin(this.options.sourceMap, at.line, at.column)
          }
          const begin = originAt(external.begin), at = originAt(external.nameOffset)
          if (at?.system && begin?.system && begin.file === at.file && begin.physicalFile === at.physicalFile)
            result.property._meta.clangExternalField = {
              sourcefile: at.file, physicalFile: at.physicalFile, line: at.line, beginLine: begin.line
            }
        }
        if (node.isArrow) {
          result._meta.pointer = true
          const receiver = result.object
          if (receiver?.type === 'ReferenceExpression' && receiver._meta?.clang?.kind === 'UnaryOperator' &&
              receiver.argument?._meta?.clang?.kind === 'DeclRefExpr' &&
              receiver.argument.type === 'Identifier' && !/\bvolatile\b/.test(receiver._meta.clang.type))
            receiver._meta.clangDirectReceiver = true
        }
        const unionSlot = this.unionSlots.get(node.referencedMemberDecl)
        if (unionSlot && result.property.name !== unionSlot) {
          result.property._meta.clangFieldSpelling = result.property.name
          result.property.name = unionSlot
        }
        if (this.referenceFieldIds.has(node.referencedMemberDecl)) {
          const access = this.attach(UAST.dereferenceExpression(result), node)
          access._meta.clangReferenceField = node.referencedMemberDecl
          return access
        }
        const qualified = this.qualifiedMethod(node)
        if (qualified) result._meta.clangQualifiedMethod = qualified
        const slot = this.methodDeclarations.get(node.referencedMemberDecl)?.virtualSlot
        if (slot && !qualified) {
          const receiver = children[0]
          const exact = !node.isArrow && receiver?.kind === 'DeclRefExpr' &&
            context.cppBindings?.exactReceivers?.get(receiver.referencedDecl?.id)
          const target = exact && this.virtualMethods.get(exact)?.get(slot.signature)
          if (target && target.slot === slot) {
            slot.exact = true
            result._meta.clangQualifiedMethod = { owner: target.owner, symbol: target.symbol }
            result._meta.clangExactVirtual = { receiver: exact, selected: target.id, declared: node.referencedMemberDecl }
          } else slot.dynamic = true
        }
        return result
      }
      case 'ArraySubscriptExpr': return this.attach(UAST.memberAccess(this.expression(children[0], context), this.expression(children[1], context), true), node)
      case 'CXXNewExpr': return this.allocationExpression(node, context)
      case 'CXXDeleteExpr': return this.deleteExpression(node, context)
      case 'CXXUnresolvedConstructExpr':
      case 'CXXConstructExpr':
      case 'CXXTemporaryObjectExpr': {
        if (node.kind === 'CXXUnresolvedConstructExpr') this.unsupported.set('dependent_construction', (this.unsupported.get('dependent_construction') || 0) + 1)
        const arguments_ = children.flatMap(child => child.kind === 'ParenListExpr' ? child.inner || [] : [child])
        const type = canonicalType(node)
        const result = this.attach(
          UAST.newExpression(
            this.identifier(node.type?.qualType || '_', node),
            this.arguments(arguments_, context, `${type}|${node.ctorType?.qualType}`)
          ),
          node
        )
        if (arguments_.length && node.ctorType?.qualType && this.callbackConstructors.size) {
          const symbol = this.callbackConstructor(type, node.ctorType.qualType, context)
          if (symbol) result._meta.clangCallbackConstructor = symbol
        }
        if (node.kind === 'CXXConstructExpr' && node.constructionKind === 'complete' && arguments_.length &&
            node.ctorType?.qualType && !context.inTemplate) {
          const name = type.replace(/^(?:const )?(?:(?:struct|class) )?/, '')
          const owner = this.destructionRecord(name, context)
          // For a type alias the spelled class may be absent from the
          // caller's scope. Clang's RecordType id still selects the concrete
          // owner, even for a nested specialization with enum arguments.
          const tag = this.aliasRecords.get(node.type?.typeAliasDeclId)
          const byId = tag ? this.recordConstructors.get(this.recordRoots.get(tag) || tag) : undefined
          const overloads = tag ? byId : owner && this.constructorSymbols.get(owner.owner)
          // Require the exact signature even when there is only one declared
          // constructor: a copy or move can have the same argument count.
          const selected = overloads && (overloads.size > 1 || byId || name.includes('::')) &&
            overloads.get(node.ctorType.qualType)
          if (selected) result._meta.clangConstructorSymbol = selected
          const from = canonicalType(arguments_[0]).replace(/^(?:const )?(?:(?:struct|class) )?/, '')
          const record = name === from && arguments_.length === 1 ? owner : undefined
          // Moving these scalar fields leaves the original values unchanged.
          if (record?.implicitCopy === node.ctorType.qualType && arguments_[0].valueCategory === 'lvalue')
            result._meta.clangTrivialCopy = 'copy'
          else if (record?.implicitMove === node.ctorType.qualType && arguments_[0].valueCategory === 'xvalue')
            result._meta.clangTrivialCopy = 'move'
        }
        return result
      }
      case 'LambdaExpr': return this.lambda(node, context)
      case 'IfStmt': {
        const parts = [...children]
        const alternative = node.hasElse ? parts.pop() : undefined
        const consequent = parts.pop()
        const condition = parts.pop()
        // In an instantiated if constexpr, Clang supplies the result of constant
        // evaluation. Its source expression is not executed at runtime.
        const test = node.isConstexpr && condition?.kind === 'ConstantExpr' && scalarValueType(condition) === 'bool' &&
          ['true', 'false'].includes(String(condition.value))
          ? this.attach(UAST.literal(String(condition.value) === 'true', 'boolean'), condition)
          : this.expression(condition, context)
        const result = this.attach(UAST.ifStatement(test, this.statement(consequent, context), alternative ? this.statement(alternative, context) : null), node)
        if (context.switchContainers?.has(node)) result._meta.clangContainsCase = true
        return parts.length ? this.attach(UAST.scopedStatement([...this.flatten(parts.map(child => this.statement(child, context))), result]), node) : result
      }
      case 'CaseStmt':
      case 'DefaultStmt': {
        const entry = context.switchEntries?.get(node)
        if (entry) {
          const label = this.attach(UAST.labeledStatement(this.identifier(entry, node), this.statement(children.at(-1), context)), node)
          label._meta.clangSwitchEntryLabel = true
          return label
        }
        // Labels nested inside a compound statement cannot be flattened without
        // changing scope and dispatch. Retain the subtree and report that gap.
        let name = '__yasa_nested_case_' + (this.begins(node) ?? 0)
        while (this.options.raw.includes(name)) name += '_'
        const result: any = this.attach(UAST.labeledStatement(this.identifier(name, node), this.statement(children.at(-1), context)), node)
        result._meta.clangCaseTest = node.kind === 'CaseStmt' ? this.expression(children[0], context) : null
        if (node.isGNURange) result._meta.clangCaseRange = { upper: this.expression(children[1], context), expanded: false }
        result._meta.clangNestedSwitchLabel = true
        this.unsupported.set('nested_switch_label_control_flow', (this.unsupported.get('nested_switch_label_control_flow') || 0) + 1)
        return result
      }
      case 'SwitchStmt': return this.switch(node, context)
      case 'CXXForRangeStmt': return this.range(node, context)
      case 'CXXTryStmt': return this.attach(UAST.tryStatement(this.statement(children[0], context), children.slice(1).map(child => this.visit(child, context))), node)
      case 'OpaqueValueExpr': {
        const source = context.catchInput
        if (!source || node !== source.operand) return this.unsupportedNode(node)
        const object = this.identifier('<exception-object>', node)
        object._meta.clangExceptionObject = { declarationId: source.declarationId }
        return object
      }
      case 'CXXCatchStmt': {
        const catchInput = this.catchInput(children[0])
        const parameter = children[0]?.kind ? this.variable(children[0], { ...context, catchInput }) : null
        // The UAST consumer binds an exception only to a catch parameter.
        // A declaration with no initializer would otherwise be an uninitialized local.
        if (parameter) parameter._meta.isCatchParam = true
        if (parameter && catchInput) {
          // The common analyzer binds the thrown value directly. Retain the
          // constructor call and flag its unmodelled side effects separately.
          parameter._meta.clangCatchCopy = { constructorType: catchInput.constructorType }
          this.unsupported.set('catch_copy_semantics', (this.unsupported.get('catch_copy_semantics') || 0) + 1)
        }
        const clause: any = this.attach(UAST.catchClause(parameter ? [parameter] : [], this.statement(children.at(-1), context)), node)
        if (!parameter) clause._meta.cppCatchAll = true
        return clause
      }
      case 'CXXThrowExpr': return this.attach(UAST.throwStatement(children[0] ? this.expression(children[0], context) : null), node)
      case 'WhileStmt': {
        const condition = this.expression(children.at(-2), context)
        const declarations = children.slice(0, -2).map(child => this.visit(child, context))
        const test = declarations.length ? UAST.sequence([...this.flatten(declarations), condition]) : condition
        const result = this.attach(UAST.whileStatement(test, this.statement(children.at(-1), context), false), node)
        this.parameterLoop(node, context, result)
        if (context.switchContainers?.has(node)) result._meta.clangContainsCase = true
        return result
      }
      case 'DoStmt': {
        const result: any = this.attach(UAST.whileStatement(this.expression(children[1], context), this.statement(children[0], context), true), node)
        if (context.switchContainers?.has(node)) result._meta.clangContainsCase = true
        if (node.yasaBackedge) result._meta.clangStructuredBackedge = node.yasaBackedge
        return result
      }
      case 'ForStmt': {
        const condition = children[2]?.kind ? this.expression(children[2], context) : null
        const test = children[1]?.kind ? UAST.sequence([...this.flatten([this.visit(children[1], context)]), condition]) : condition
        const loop = this.attach(UAST.forStatement(children[0]?.kind ? this.visit(children[0], context) : null, test, children[3]?.kind ? this.expression(children[3], context) : null, this.statement(children[4], context)), node)
        const counter = this.describeCounter(children)
        if (counter) loop._meta.clangIntCounter = counter
        else this.parameterLoop(node, context, loop)
        return loop
      }
      case 'BreakStmt': return this.attach(UAST.breakStatement(), node)
      case 'ContinueStmt': return this.attach(UAST.continueStatement(), node)
      case 'EmptyDecl': {
        const empty: any = this.attach(UAST.noop(), node)
        empty._meta.emptyDeclaration = true
        return empty
      }
      case 'NullStmt':
      case 'AccessSpecDecl':
      case 'TypedefDecl':
      case 'TypeAliasDecl': {
        // Match the alias by declaration ID, not by its spelling in a
        // potentially shadowing scope. Do not unwrap pointers or arrays.
        this.indexRecordAlias(node)
        const alias: any = this.attach(UAST.noop(), node)
        alias._meta.typedef = { name: node.name, type: this.type(node.type?.desugaredQualType || node.type?.qualType) }
        return alias
      }
      case 'NamespaceAliasDecl': {
        const result: any = this.attach(UAST.noop(), node)
        // Clang references carry their resolved declaration IDs; aliases have no
        // runtime operation, but keep the source-level relationship for consumers.
        result._meta.clangNamespaceAlias = { name: node.name, target: node.aliasedNamespace }
        return result
      }
      case 'UnresolvedUsingValueDecl':
      case 'UnresolvedUsingTypenameDecl':
      case 'UsingDecl': {
        const declaration = this.attach(UAST.noop(), node)
        const dependent = node.kind !== 'UsingDecl'
        const targets: Ast[] = []
        declaration._meta.clangUsing = { name: node.name, spelling: this.text(node), dependent, targets }
        const offset = this.offset(node.range?.end)
        this.lastUsing = !dependent && offset !== undefined ? { offset, targets } : undefined
        if (dependent) this.unsupported.set('dependent_using_resolution', (this.unsupported.get('dependent_using_resolution') || 0) + 1)
        return declaration
      }
      case 'UsingShadowDecl':
        this.indexImportedRecord(node, context.inFunction ? undefined : context.scopes)
        return this.attach(UAST.noop(), node)
      case 'ExplicitInstantiationDecl': {
        // Clang 23 emits this directive separately from the specialization.
        // Its children describe written types/arguments and are unevaluated.
        const definition = node.templateSpecializationKind === 'explicit_instantiation_definition'
        const declaration = node.templateSpecializationKind === 'explicit_instantiation_declaration'
        if ((!definition && !declaration) || !node.specializationDeclId || (node.isExternTemplate && definition))
          return this.unsupportedNode(node)
        const directive = this.attach(UAST.noop(), node)
        directive._meta.clangExplicitInstantiation = {
          kind: definition ? 'definition' : 'declaration',
          specializationDeclId: node.specializationDeclId,
          spelling: this.text(node),
        }
        if (definition) this.explicitDefinitions.push(directive)
        return directive
      }
      case 'UsingDirectiveDecl':
      case 'TemplateArgument': return this.attach(UAST.noop(), node)
      case 'TemplateTemplateParmDecl':
      case 'NonTypeTemplateParmDecl':
      case 'TemplateTypeParmDecl': {
        const declaration = this.attach(UAST.noop(), node)
        declaration._meta.clangTemplateParameter = this.templateParameter(node)
        return declaration
      }
      default: return this.unsupportedNode(node)
    }
  }

  observeLibraryMethod(node: Ast, owner?: Ast, namespaces: string[] = []): void {
    const standard = owner?.kind === 'ClassTemplateSpecializationDecl' && /^std(?:::(?:__1|__cxx11))?$/.test(namespaces.join('::'))
    const stringMethod = standard && owner.name === 'basic_string' && ['assign', 'append', 'c_str', 'data'].includes(node.name || '')
    const sequence = standard && node.yasaSequenceElement && owner.name === node.yasaSequenceElement
    const candidate = standard && node.yasaVirtual === undefined && !node.yasaSequenceElement &&
      ['array', 'vector', 'basic_string'].includes(owner.name || '') &&
      (node.name === 'at' || node.name === 'operator[]') && node.storageClass !== 'static' && !node.virtual &&
      /^(?:const_)?reference \(size_type\)(?: const)?(?: noexcept)?$/.test(node.type?.qualType || '')
    if (!node.id || (!stringMethod && !sequence && !candidate && node.name !== 'operator[]')) return
    const offset = this.begins(node)
    if (offset === undefined || !mapOrigin(this.options.sourceMap, this.coordinates.lineAt(offset))?.system) return
    if (stringMethod) this.stringMethods.set(node.id, `basic_string.${node.name}`)
    if (sequence) this.sequenceElements.set(node.id, node.yasaSequenceElement)
    if (candidate && owner?.name) this.sequenceCandidates.set(node.id, owner.name)
    if (node.name === 'operator[]') this.systemSubscripts.add(node.id)
  }

  private indexRecordAlias(node: Ast): void {
    const type = node.inner?.[0]
    const target = type?.kind === 'ElaboratedType' ? type.inner?.[0] : type
    // Only the actual aliased type may identify the record. A template
    // argument, pointer, or reference to a record is not that record.
    let actual = target
    while (actual?.kind === 'TypedefType' && actual.inner?.length === 1) actual = actual.inner[0]
    if (actual?.kind === 'TemplateSpecializationType') actual = actual.inner?.at(-1)
    if (node.id && actual?.kind === 'RecordType' && actual.decl?.id)
      this.aliasRecords.set(node.id, actual.decl.id)
    const fields = target?.kind === 'RecordType' && this.fieldsByDeclaration.get(target.decl?.id)
    if (node.id && fields) this.fieldsByDeclaration.set(node.id, fields)
  }

  /** The standalone reader supplies complete namespace subtrees, including omitted library headers. */
  indexLibraryDeclarations(node: Ast, namespaces: string[] = [], owner?: Ast): void {
    if (node.kind === 'NamespaceDecl') namespaces = [...namespaces, node.name || '']
    if (node.kind === 'CXXMethodDecl') this.observeLibraryMethod(node, owner, namespaces)
    if (node.kind === 'TypedefDecl' || node.kind === 'TypeAliasDecl') this.indexRecordAlias(node)
    if (node.completeDefinition) {
      // The standalone Clang JSON format omits the declaration identity
      // on InitListExpr. Prefer aliases and keep only unambiguous tag names.
      if (node.id && (node.kind === 'RecordDecl' || node.kind === 'CXXRecordDecl') && !this.includesDeclaration(node)) {
        const fields = this.memberLayout(node, true)
        if (node.name && (!owner || ['NamespaceDecl', 'LinkageSpecDecl'].includes(owner.kind || ''))) {
          const key = [...namespaces, node.name].join('::')
          this.externalLayouts.set(key, this.externalLayouts.has(key) ? null : fields)
        }
      }
      for (const method of node.inner || []) {
        if (!method.constexpr || (method.kind !== 'CXXMethodDecl' && method.kind !== 'CXXConversionDecl')) continue
        const body = method.inner?.find(child => child.kind === 'CompoundStmt')
        if (body) this.observeConstantMethod(node, method, body)
      }
    }
    if (node.constexpr && node.init && ['VarDecl','VarTemplateSpecializationDecl'].includes(node.kind || '')) {
      for (const child of node.inner || []) {
        const wrapped = child.kind === 'SubstNonTypeTemplateParmExpr' ||
          child.kind === 'ImplicitCastExpr' && child.castKind === 'LValueToRValue' && child.inner?.[0]?.kind === 'DeclRefExpr'
        const initializer = wrapped ? child.inner?.at(-1) : child
        if (initializer) this.observeConstantInitializer(node, initializer)
      }
    }
    if (['NamespaceDecl', 'LinkageSpecDecl', 'ClassTemplateDecl', 'VarTemplateDecl', 'ClassTemplateSpecializationDecl', 'CXXRecordDecl', 'RecordDecl'].includes(node.kind || ''))
      for (const child of node.inner || []) this.indexLibraryDeclarations(child, namespaces, node)
  }

  private indexImportedRecord(node: Ast, scopes: string[] | undefined): void {
    // Clang's implicit using-shadow references the declaration actually introduced by a using-declaration.
    const target = node.target
    if (target?.id && this.lastUsing && this.lastUsing.offset === this.begins(node)) {
      this.lastUsing.targets.push({ id: target.id, kind: target.kind, name: target.name, type: target.type })
    }
    if (scopes && target?.kind === 'CXXRecordDecl' && target.id && this.includesDeclaration(node))
      this.importedRecords.set([...scopes, target.name].join('::'), target.id)
  }

  /** Restore duplicate C layouts in declaration order, including nested tags and TU-local enum IDs. */
  restoreCLayout(node: Ast, scope = ''): void {
    if (this.options.language === 'c' && node.kind === 'RecordDecl' && Array.isArray(node.cRecordFields) &&
        node.cRecordFields.every((name: unknown) => typeof name === 'string')) {
      const name = node.name || 'anonymous_record'
      const qualified = scope ? scope + '::' + name : name
      if (node.id) this.fieldsByDeclaration.set(node.id, node.cRecordFields)
      this.recordFields.set(recordFieldKey(qualified), node.cRecordFields)
      this.recordFields.set(recordFieldKey(name), node.cRecordFields)
      if (node.cNestedLayouts !== undefined) {
        if (!Array.isArray(node.cNestedLayouts)) throw new Error('Invalid nested Clang C layouts')
        for (const child of node.cNestedLayouts) this.restoreCLayout(child, qualified)
      }
      return
    }
    if (this.options.language === 'c' && node.kind === 'EnumDecl' && Array.isArray(node.cEnumValues)) {
      for (const item of node.cEnumValues) {
        if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== 'string' ||
            typeof item[1] !== 'string' || !/^-?\d+$/.test(item[1])) throw new Error('Invalid Clang enum layout')
        this.enumValues.set(item[0], item[1])
      }
      return
    }
    throw new Error('Invalid Clang C layout')
  }

  add(node: Ast): any[] {
    if (node.kind === 'UsingShadowDecl') this.indexImportedRecord(node, [])
    if (node.isImplicit || !this.includesDeclaration(node)) return []
    // Only direct children of the compile unit participate in graph projection.
    // Nested declarations and non-graph exports keep the full visitor.
    const lean = this.options.leanGraph && this.options.language === 'c'
    let converted
    if (lean && node.kind === 'EnumDecl') converted = this.enumeration(node, { scopes: [], languageLinkage: 'C' }, true)
    else if (lean && node.kind === 'RecordDecl') converted = this.record(node, { scopes: [], languageLinkage: 'C' }, true)
    else converted = this.visit(node)
    const declarations = this.flatten([converted])
    this.body.push(...declarations)
    return declarations
  }

  private templateConstantValue(id: string, initializer: Ast, type: string): number | boolean | undefined {
    return this.observedConstant(id) ?? (scalarValueType(initializer) === type ? this.constantOperand(initializer) : undefined)
  }

  async finishWithCompilerValues(resolveConstants = this.options.resolveConstants): Promise<any> {
    if (resolveConstants && this.variableTemplates.size) {
      const targets = new Map<string, string>()
      const unique = new Map<string, string | null>()
      for (const [id, { declaration, initializer, type }] of this.variableTemplates) {
        const symbol = declaration._meta.clangVariableTemplate.symbol
        unique.set(symbol, unique.has(symbol) ? null : id)
        const value = this.templateConstantValue(id, initializer, type)
        if (value === undefined) targets.set(symbol, type)
        else this.constantLiterals.set(id, value)
      }
      for (const symbol of targets.keys()) if (!unique.get(symbol)) targets.delete(symbol)
      if (targets.size) {
        for (const [symbol, value] of await resolveConstants(targets)) {
          const id = unique.get(symbol)
          if (!id || !targets.has(symbol)) continue
          this.constantLiterals.set(id, value)
          this.variableTemplates.get(id)!.declaration._meta.clangVariableTemplate.valueSource = 'compiler-ir'
        }
      }
    }
    const result = this.finish()
    for (const { node, type, field } of this.pendingByteCasts) {
      if (!this.byteFields.has(field)) continue
      node._meta.clangByteAlias = node.expression._meta.clang.type
      this.scalarWidths.push({ node, type, use: 'byteCast' })
    }
    if (this.scalarWidths.length && this.options.resolveScalarLayout) {
      const layout = await this.options.resolveScalarLayout()
      if (layout) for (const { node, type, use } of this.scalarWidths) {
        const size = layout.bytes.get(type)
        if (!size || !node._meta) continue
        if (use === 'byteCast') node._meta.clangElementBytes = size
        else if (use === 'counter') node._meta.clangParameterLoop.bits = layout.bits * size
        else if (use === 'integer') node._meta.clangIntegerCast = {
          bits: layout.bits * size, unsigned: type === 'char' ? layout.unsignedChar : type.startsWith('unsigned '),
        }
        else node._meta.clangSizeBytes = size
      }
    }
    return result
  }

  finish(): any {
    if (this.explicitDefinitions.length) {
      // Out-of-line definitions and nested classes can follow the directive.
      // Never count a missing body as a successful definition.
      const emitted = new Set<string>()
      const pending = [...this.body]
      while (pending.length) {
        const item = pending.pop()
        if (!item) continue
        if (item.type === 'ClassDefinition' && Array.isArray(item.body)) pending.push(...item.body)
        if (
          (item.type === 'ClassDefinition' ||
            item.type === 'FunctionDefinition' ||
            item.type === 'VariableDeclaration') &&
          item._meta?.clang?.id
        )
          emitted.add(item._meta.clang.id)
      }
      for (const directive of this.explicitDefinitions) {
        const instance = directive._meta.clangExplicitInstantiation
        if (emitted.has(instance.specializationDeclId)) continue
        const kind = 'explicit_instantiation_body'
        this.unsupported.set(kind, (this.unsupported.get(kind) || 0) + 1)
        instance.missingDefinition = true
      }
    }
    for (const [id, { declaration, initializer, type }] of this.variableTemplates) {
      const value = this.templateConstantValue(id, initializer, type)
      if (value === undefined) {
        this.unsupported.set('variable_template_constant_value', (this.unsupported.get('variable_template_constant_value') || 0) + 1)
        continue
      }
      this.constantLiterals.set(id, value)
      declaration.init = this.attach(UAST.literal(value, typeof value === 'boolean' ? 'boolean' : 'number'), initializer)
    }
    for (const { id, expression, read } of this.templateReferences) {
      const instance = this.variableTemplates.get(id)
      if (!instance) continue
      const name = instance.declaration.id.name
      const value = this.constantLiterals.get(id)
      if (read && value !== undefined) {
        delete expression.name
        Object.assign(expression, UAST.literal(value, typeof value === 'boolean' ? 'boolean' : 'number'))
        expression._meta.clangVariableTemplateRead = name
      } else expression.name = name
    }
    for (const pending of this.pendingDefaults) {
      const value = this.parameterDefaults.get(pending.key)?.[pending.parameterIndex]
      const key = pending.key + ':' + pending.parameterIndex
      if (value && !pending.context.defaultStack?.includes(key)) {
        pending.arguments[pending.index] = this.expression(value.node, {
          ...value.context, defaultStack: [...(pending.context.defaultStack || []), key],
        })
      } else this.unsupported.set('CXXDefaultArgExpr', (this.unsupported.get('CXXDefaultArgExpr') || 0) + 1)
    }
    if (this.pendingDefaultFieldNames.length) {
      // Nested record definitions can follow an inline constructor using them.
      // Match the exact initializer token range in this translation unit, kind and type.
      const names = new Map<string, string | null>()
      for (const field of this.fieldDefaults.values()) {
        const key = this.fieldInitializerKey(field.node)
        if (key && field.name) names.set(key, names.has(key) && names.get(key) !== field.name ? null : field.name)
      }
      for (const { key, property } of this.pendingDefaultFieldNames) {
        const name = key && names.get(key)
        if (name) property.key = UAST.identifier(name)
        else this.unsupported.set('aggregate_default_field_binding', (this.unsupported.get('aggregate_default_field_binding') || 0) + 1)
      }
    }
    // An instantiated body may refer to methods emitted later, including static
    // addresses taken as callback arguments. Resolve only the compiler-selected ID.
    for (const ref of this.methodReferences) {
      const method = this.methodDeclarations.get(ref._meta.clangDeclarationId)
      if (method?.virtualSlot) method.virtualSlot.dynamic = true
      if (method?.staticMember)
        ref._meta.clangStaticMethodAddress = { symbol: method.symbol, local: !method.direct }
    }
    // Keep the diagnostic for mixed or unobserved slots. One provable call
    // does not justify treating every invocation of the method as nonvirtual.
    for (const slot of this.virtualDefinitions.splice(0)) {
      if (!slot.exact || slot.dynamic)
        this.unsupported.set('cpp_virtual_dispatch', (this.unsupported.get('cpp_virtual_dispatch') || 0) + 1)
    }
    for (const { call, id, storage } of this.methodCalls) {
      const method = this.methodDeclarations.get(id)
      const target = call.callee
      if (method?.direct && (target.type === 'Identifier' || target.type === 'MemberAccess')) {
        target._meta.clangDirectMethod = method.symbol
        if (method.conversion && target.type === 'MemberAccess')
          target._meta.clangQualifiedMethod = { owner: method.owner, symbol: method.symbol }
        // A call after an out-of-line definition refers to the definition
        // itself, while a call before it can refer to the earlier declaration.
        if (storage === 'direct' || storage === 'indexed' && (this.accessorOwnerFields.has(id) ||
            this.storageAccessors.has(id) || this.subscriptFields.has(id) ||
            this.vectorAccessors.has(id) || this.forwardedConstViews.has(id) || this.receiverReferences.has(id)))
          this.storageCalls.push({ call, id })
      }
      if (method?.staticallyBound && !target._meta?.clangExactVirtual) call._meta.clangSameUnitMethod = method.symbol
      if (method?.callbackFamily) call._meta.clangVirtualCallback = method.callbackFamily
    }
    // A specialization may refer to an operator from a class instantiated later.
    // Resolve by Clang ID once all declarations and default arguments are present,
    // then separate the implicit receiver from the formal parameters.
    for (const { call, id, storageCandidate } of this.operatorCalls) {
      const method = this.methodDeclarations.get(id)
      if (method?.staticallyBound) call._meta.clangSameUnitMethod = method.symbol
      const callee = call.callee
      if (!method?.direct || method.staticMember || !call.arguments.length ||
          !(callee.name === 'operator()' || callee.name === 'operator=' && call.arguments.length === 2)) continue
      const [receiver, ...parameters] = call.arguments
      call.callee = { ...UAST.memberAccess(receiver, callee, false), loc: call.loc,
        _meta: { clangDirectMethod: method.symbol } }
      if (callee.name === 'operator()')
        call.callee._meta.clangQualifiedMethod = { owner: method.owner, symbol: method.symbol }
      if (storageCandidate) this.storageCalls.push({ call, id })
      call.arguments = parameters
    }
    for (const { call, conversion, signedBits, booleanIndex, map, lvalue } of this.subscriptCalls) {
      const id = call.callee._meta?.clangDeclarationId
      const container = this.systemSubscripts.has(id) && (lvalue && this.sequenceElements.get(id) || call._meta.clangContainerCandidate || map?.kind)
      delete call._meta.clangContainerCandidate
      const forwarded = this.forwardedArrayFields.get(id)
      const nested = this.nestedSubscripts.get(id)
      const innerField = nested && this.subscriptFields.get(nested.method)
      const field = this.subscriptFields.get(id) || innerField ||
        (forwarded && this.systemSubscripts.has(forwarded.subscript) ? forwarded.field : undefined)
      const method = this.methodDeclarations.get(id)
      if (!field && !container && !method?.direct) continue
      const [receiver, index] = call.arguments
      call.callee = { ...UAST.memberAccess(receiver, call.callee, false), loc: call.loc }
      if (method?.direct) call.callee._meta = { ...call.callee._meta, clangDirectMethod: method.symbol }
      call.arguments = [index]
      if (lvalue && !conversion && method?.direct && this.receiverReferences.has(id)) {
        // Every exit returns a field of this receiver. The selected name
        // remains a run-time decision, even for a known subscript.
        call._meta.clangLvalueCall = true
        call._meta.clangReferenceResult = 'field'
        continue
      }
      if (lvalue && method?.direct && !conversion && this.vectorAccessors.has(id)) {
        this.storageCalls.push({ call, id })
        continue
      }
      const projection = lvalue && method?.direct && !conversion && this.projectedVectors.get(id)
      if (projection && this.systemSubscripts.has(projection.subscript)) {
        const getter = this.methodDeclarations.get(projection.getter)
        const reader = this.indexGetters.get(projection.getter)
        if (getter?.direct && reader && reader.type === projection.type) {
          call._meta.clangStoragePath = [projection.field, '<std::vector.elements>', 0]
          call._meta.clangIndexProjection = { field: reader.field, getter: getter.symbol }
          continue
        }
      }
      if (field && conversion) {
        // The general bool promotion already supplied the cast. The index
        // annotation belongs on that same node, not a second conversion.
        call.arguments[0] = booleanIndex && index._meta?.clangBooleanToInteger
          ? index : { ...UAST.castExpression(index, this.type(conversion)), loc: index.loc }
        if (booleanIndex) {
          call.arguments[0]._meta = { ...call.arguments[0]._meta, clangBooleanIndex: true }
        } else if (signedBits) {
          call.arguments[0]._meta = { ...call.arguments[0]._meta, clangSignedIndexBits: signedBits }
        } else {
          this.unsupported.set('index_conversion_semantics', (this.unsupported.get('index_conversion_semantics') || 0) + 1)
          continue
        }
      }
      if (!field && !container) continue
      call._meta.clangIndexedReference = container ? '<std::' + container + '.elements>' : field
      if (innerField && nested) call._meta.clangIndexedOwner = nested.owner
      if (container) call._meta.clangStdSubscript = container
      if (container && map?.stringKey !== undefined) call._meta.clangStringKey = map.stringKey
      if (container && map?.signedCast) {
        call.arguments[0] = { ...UAST.castExpression(index, this.type(map.signedCast.type)), loc: index.loc }
        call.arguments[0]._meta.clangSignedIndexBits = map.signedCast.bits
      }
    }
    // Finalize after all out-of-line definitions. Strings are field names,
    // numbers refer to already evaluated arguments, not literal subscripts.
    for (const { call, id } of this.storageCalls) {
      const forward = this.forwardedConstViews.get(id)
      const checked = this.vectorAccessors.get(forward || id)
      if (checked && this.sequenceElements.get(checked.method) === 'vector' &&
          (!forward || this.methodDeclarations.get(forward)?.direct)) {
        call._meta.clangStoragePath = [checked.field, '<std::vector.elements>', 0]
        continue
      }
      const access = this.storageAccessors.get(id)
      if (!access) {
        const pointer = this.subscriptFields.get(id)
        if (pointer) call._meta.clangIndexedReference = pointer
        else if (this.receiverReferences.has(id)) {
          call._meta.clangLvalueCall = true
          call._meta.clangReferenceResult = 'field'
        }
        continue
      }
      const { field, index, row, view } = access
      if (row === undefined) {
        call._meta.clangStoragePath = index === undefined ? [field] : [field, index]
        continue
      }
      const inner = view && this.rowViews.get(view)
      if (view && !inner) continue
      call._meta.clangStoragePath = inner ? [field, row, inner, 1 - row] : [field, row, 1 - row]
    }
    // Follow declarations in either source order. A cycle or an external
    // declaration with no proven storage origin cannot seed this worklist.
    const resolved = [...this.referenceResults.keys()]
    for (const id of resolved) {
      for (const { definition, ids } of this.forwardedReferences.get(id) || []) {
        definition._meta.clangReferenceResult = 'forward'
        for (const key of ids) if (!this.referenceResults.has(key)) {
          this.referenceResults.set(key, 'forward')
          resolved.push(key)
        }
      }
    }
    for (const { id, call } of this.arrayResultCalls) {
      const result = this.arrayResults.get(id)
      if (result && call.arguments[result.index] && call.arguments[result.base])
        call._meta.clangArrayResult = result
      else {
        call._meta.clangLvalueCall = true
        const origin = this.referenceResults.get(id)
        if (origin) call._meta.clangReferenceResult = origin
      }
    }
    for (const ref of this.elementReferences) {
      if (ref.init._meta?.clangIndexedReference || ref.init._meta?.clangStoragePath || ref.init._meta?.clangArrayResult)
        ref._meta.clangElementReference = true
      // Only the original Clang initializer can distinguish an actual
      // lvalue from a converted temporary after implicit casts are elided.
      else if (ref.init._meta?.clangLvalueCall) ref._meta.clangStorageReference = true
    }
    for (const assignment of this.referenceAssignments) {
      if ((assignment.left._meta?.clangIndexedReference || assignment.left._meta?.clangStoragePath ||
           assignment.left._meta?.clangArrayResult || assignment.left._meta?.clangReferenceResult) &&
          supportsIndexedAssignment(assignment.operator)) continue
      this.unsupported.set('assignment_location_semantics', (this.unsupported.get('assignment_location_semantics') || 0) + 1)
    }
    const result: any = UAST.compileUnit(this.body, 'php' as any, this.options.languageVersion || (this.options.language === 'c' ? 'c11' : 'c++17'), this.options.sourcefile, '0.0.0')
    result.language = this.options.language
    result.loc = { sourcefile: this.options.sourcefile, start: { line: 1, column: 1 }, end: this.coordinates.location(this.bytes.length) }
    result._meta = { ...result._meta, parseErrors: [], clangBackend: { status: this.unsupported.size ? 'partial' : 'converted', unsupported: Object.fromEntries(this.unsupported), semanticCoverage: 'experimental_subset', input: 'compiler_preprocessed', locationSpace: 'preprocessed' } }
    return result
  }
}

/** Stream top-level declarations so system headers do not require a full AST JSON in memory. */
export async function convertClangAstFile(file: string, options: ClangUastOptions): Promise<any> {
  if (!options.validated) await readCompilerDeclarations(file)
  const JSONStream = require('JSONStream')
  const converter = new ClangUastConverter(options)
  return new Promise((resolve, reject) => {
    const input = fs.createReadStream(file)
    const parser = JSONStream.parse('inner.*')
    const fail = (error: Error) => { input.destroy(); parser.destroy(); reject(error) }
    input.on('error', fail)
    parser.on('error', fail)
    parser.on('data', (node: Ast) => {
      try { converter.indexLibraryDeclarations(node); converter.add(node) } catch (error) { fail(error as Error) }
    })
    parser.on('end', () => resolve(converter.finishWithCompilerValues()))
    input.pipe(parser)
  })
}
