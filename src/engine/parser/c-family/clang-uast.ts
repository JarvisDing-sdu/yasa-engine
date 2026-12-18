/** Experimental Clang AST adapter. Compiler-resolved structure is retained with coverage diagnostics. */
import * as fs from 'fs'
import * as UAST from '@ant-yasa/uast-spec'
import { mapOrigin, RawCoordinates } from './source-map'
import type { SourceSegment } from './source-map'
import { readCompilerDeclarations, typePredicateWrappers } from './compiler-declarations'
import { supportsIndexedAssignment } from './indexed-reference'
import type { ConstantResolver } from './compiler-constants'
import { decodeClangString } from './clang-string'
import { memberTarget, stableBindingOwner, type LocalCppBindings } from './clang-cpp-bindings'

type Ast = { kind?: string; id?: string; name?: string; inner?: Ast[]; [key: string]: any }
type Context = { scopes: string[]; languageLinkage: string; inFunction?: boolean; inTemplate?: boolean; aggregateFieldDefault?: boolean; defaultStack?: string[]; localTypes?: Set<string>; fixedPointers?: Map<string, Destruction>; bindingObject?: { id: string; name: string }; cppBindings?: LocalCppBindings; cLabels?: { unindexedBody?: Ast } }
type Destruction = {
  owner: string; trivial: boolean; method?: Ast; implicitBody: boolean; simpleMembers: boolean
  virtual: boolean; final: boolean; hasBases: boolean; plainLayout: boolean; declaresDeallocator: boolean
  polymorphic?: boolean
  bindingFields?: string[]
  referenceFields?: Map<number, string>
  lookupBlockers: Set<string>
}
type DefaultValue = { node: Ast; context: Context }
type VirtualSlot = { signature: string; exact: boolean; dynamic: boolean }
type VirtualTarget = { slot: VirtualSlot; owner: string; symbol: string; id: string }
const formalParameterKinds = new Set(['TemplateTypeParmDecl', 'NonTypeTemplateParmDecl', 'TemplateTemplateParmDecl'])
type TemplateParameter = {
  kind: string; name?: string; depth?: number; index?: number; pack: boolean; type?: string
  parameters?: TemplateParameter[]
  defaultArgument?: { spelling?: string; type?: string; inheritedFrom?: string }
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
  const name = declared || /([A-Za-z_]\w*)$/.exec(prefix)?.[1] || '_'
  const before = prefix.endsWith(name) ? prefix.slice(0, -name.length).replace(/\btemplate\s*$/, '').trimEnd() : ''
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
  languageVersion?: string
  raw: string
  sourceMap: SourceSegment[]
  resolveConstants?: ConstantResolver
  validated?: boolean
  originalSourcefile?: string
  retainedRanges?: Array<{ begin: number; end: number }>
}

export class ClangUastConverter {
  private implicitArrayBudget = 4096
  private caseRangeBudget = 4096
  private coordinates: RawCoordinates
  private bytes: Buffer
  private physicalSource?: string
  private unsupported = new Map<string, number>()
  private readonly body: any[] = []
  private readonly recordFields = new Map<string, Array<string | undefined>>()
  private readonly recordMembers = new Map<string, Set<string>>()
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
  private readonly unnamedParameters = new Map<string, string>()
  private readonly labels = new Map<string, string>()
  private readonly records = new Map<string, { ast: any; scopes: string[]; inTemplate?: boolean }>()
  private readonly parameterDefaults = new Map<string, Array<DefaultValue | undefined>>()
  private readonly fieldDefaults = new Map<string, DefaultValue & { name?: string }>()
  private readonly pendingDefaultFieldNames: { key?: string; property: any }[] = []
  private readonly subscriptOwnerFields = new Map<string, Set<string>>()
  private readonly subscriptFields = new Map<string, string>()
  private readonly forwardedArrayFields = new Map<string, { field: string; subscript: string }>()
  // Array deleters may replace T* with a user-defined pointer whose subscript
  // has arbitrary semantics. Only trust a proven raw-pointer field by decl ID.
  private readonly rawArrayOwners = new Set<string>()
  private readonly systemSubscripts = new Set<string>()
  private readonly stringMethods = new Map<string, string>()
  private readonly subscriptCalls: any[] = []
  private readonly referenceAssignments: any[] = []
  private readonly identityReferences = new Set<string>()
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
      if (this.physicalSource && position.line >= 1 && position.line <= this.options.sourceMap[0].generatedEndLine) {
        value._meta.originalLocation = { sourcefile: this.physicalSource, physicalFile: this.physicalSource, start: { line: position.line } }
      } else {
        const origin = mapOrigin(this.options.sourceMap, position.line)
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

  private identifier(name: string, node: Ast, declarationId?: string): any {
    const located = node.loc ? { ...node, range: { begin: node.loc, end: node.loc } } : node
    const storage = declarationId && this.hiddenFieldNames.get(declarationId)
    const id: any = this.attach(UAST.identifier(storage || name), located)
    // A generated local has no token of its own. Its borrowed position can
    // coincide with a function name in the compiler's reference index.
    if (!declarationId && name.startsWith('<') && name.endsWith('>')) id._meta = { ...id._meta, clangSynthetic: true }
    if (declarationId) {
      id._meta.clangDeclarationId = declarationId
      if (storage) id._meta.clangFieldSpelling = name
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
    for (const node of nodes) {
      if (node.kind === 'UsingShadowDecl') this.indexImportedRecord(node, context.scopes)
      else if (!node.isImplicit && this.includesDeclaration(node)) retained.push(this.visit(node, context))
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

  private variable(node: Ast, context: Context): any {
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
      // Only non-const scalar lvalue references require the caller's storage.
      // A const reference may bind to a materialized conversion temporary.
      const type = canonicalType(node)
      if (type.endsWith('&')) {
        const referred = type.slice(0, -1).trim()
        if (ordinaryScalar(referred) && (!isArithmetic(referred) || !/\bconst\b/.test(referred)))
          result._meta.clangWritableReference = true
      }
    }
    if (/&&?$/.test(node.type?.qualType || '')) result._meta.reference = node.type.qualType.endsWith('&&') ? 'rvalue' : 'lvalue'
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

  /** Recognize a direct reference to this->field[index], including a pointer view of void storage. */
  private indexAccessor(node: Ast, body: Ast): void {
    if (!node.id) return
    const fields = this.subscriptOwnerFields.get(node.id) || this.subscriptOwnerFields.get(node.previousDecl)
    if (!fields) return
    if (body.inner?.length !== 1 || body.inner[0].kind !== 'ReturnStmt') return
    let subscript = body.inner[0].inner?.[0]
    // Returning a const reference can add a qualification conversion around
    // the element. Do not strip conversions that materialize a new value.
    while (subscript?.valueCategory === 'lvalue' && subscript.inner?.length === 1 &&
        (subscript.kind === 'ParenExpr' || subscript.kind === 'ImplicitCastExpr' && subscript.castKind === 'NoOp')) {
      subscript = subscript.inner[0]
    }
    if (subscript?.valueCategory !== 'lvalue') return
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
    const field = unwrap(subscript.inner?.[indirect ? 1 : 0])
    let index = subscript.inner?.[indirect ? 2 : 1]
    if (indirect && index?.kind === 'ImplicitCastExpr' && index.castKind === 'IntegralCast' &&
        index.inner?.length === 1 && ['int','unsigned int'].includes(canonicalType(index.inner[0]))) index = index.inner[0]
    index = unwrap(index)
    const params = node.inner?.filter(child => child.kind === 'ParmVarDecl')
    if (field?.kind !== 'MemberExpr' || !field.name || !fields.has(field.referencedMemberDecl) || field.inner?.[0]?.kind !== 'CXXThisExpr') return
    if (params?.length !== 1 || !params[0].id || index?.kind !== 'DeclRefExpr' || index.referencedDecl?.id !== params[0].id) return
    if (indirect) {
      const array = fixedStdArray(canonicalType(field))
      const callee = this.calleeReference(subscript.inner?.[0])
      const type = canonicalType(subscript)
      if (!callee.id || callee.kind !== 'CXXMethodDecl') return
      if (array ? type !== array.element && type !== 'const ' + array.element : !this.ownedArrayElement(field, type)) return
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

  private function(node: Ast, context: Context): any {
    const children = node.inner || []
    const parameters = children.filter(child => child.kind === 'ParmVarDecl')
    const cpp = this.options.language === 'cpp'
    const methodDeclaration = cpp ? this.methodDeclarations.get(node.previousDecl) : undefined
    if (cpp) {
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
    const body = children.find(child => child.kind === 'CompoundStmt' || child.kind === 'CXXTryStmt')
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
    const functionContext: Context = { ...context, inFunction: true }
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
    const returnType = node.kind === 'CXXConstructorDecl' || node.kind === 'CXXDestructorDecl'
      ? 'void' : trailingReturn >= 0 ? functionType.slice(trailingReturn + 4) : functionType.split(' (')[0]
    let functionBody = this.statement(this.lowerSimpleBackedges(body), functionContext)
    const initializers = cpp ? children.filter(child => child.kind === 'CXXCtorInitializer') : []
    if (initializers.length) {
      const statements = initializers.map(initializer => {
        const input = initializer.inner?.[0]
        const fieldDefault = input?.kind === 'CXXDefaultInitExpr' ? this.fieldDefaults.get(initializer.anyInit?.id) : undefined
        const value = fieldDefault ? this.expression(fieldDefault.node, { ...fieldDefault.context, inFunction: true })
          : this.directInitializer(input, initializer.anyInit || {}, { ...context, inFunction: true })
        if (initializer.anyInit?.name) {
          return this.attach(UAST.expressionStatement(UAST.assignmentExpression(
                UAST.memberAccess(
                  UAST.thisExpression(),
                  this.identifier(initializer.anyInit.name, initializer, initializer.anyInit.id),
                  false
                ),
                value,
                '=',
                false
          )), initializer.inner?.[0] || node)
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
              writes.push(this.baseFieldWrite(name, this.expression(field.node, { ...field.context, inFunction: true }), input))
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
    if (context.scopes.length) {
      result._meta.namespace = context.scopes.join('::')
      result._meta.qualifiedName = [...context.scopes, node.name].join('::')
    }
    result._meta.languageLinkage = context.languageLinkage
    if (node.kind === 'CXXConstructorDecl') result._meta.isConstructor = true
    if (node.kind === 'CXXDestructorDecl') result._meta.isDestructor = true
    const localMethod = (node.id && this.methodDeclarations.get(node.id)) || methodDeclaration
    const fixedVirtual = this.fixedVirtuals.has(node.id!) || this.fixedVirtuals.has(node.previousDecl)
    if (node.virtual || fixedVirtual || children.some(child => child.kind === 'OverrideAttr')) {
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
    const written = /^\s*<([^<>{}();]+)>/.exec(head)?.[1].split(',')
    if (!written || written.length > args.length) return
    const params = (node.inner || []).filter((child) => formalParameterKinds.has(child.kind || ''))
    for (const [index, item] of written.entries()) {
      const array = /^([a-zA-Z_]\w*(?: \w+)*)((?:\[[a-zA-Z_]\w*\])+)$/.exec(
        item
          .trim()
          .replace(/\s+/g, ' ')
          .replace(/\s*([[\]])\s*/g, '$1')
      )
      const type = /^(.+?)((?:\[[a-zA-Z_]\w*\])+)$/.exec(args[index])
      if (!array || !type) continue
      const param = /^type-parameter-(\d+)-(\d+)$/.exec(type[1])
      if (
        array[1] !== type[1] &&
        !(
          param &&
          params.some(
            (p) =>
              p.kind === 'TemplateTypeParmDecl' &&
              p.name === array[1] &&
              p.depth === Number(param[1]) &&
              p.index === Number(param[2])
          )
        )
      )
        continue
      const bounds = array[2].slice(1, -1).split('][')
      if (
        bounds.length === type[2].split('][').length &&
        bounds.every((bound) => params.some((p) => p.kind === 'NonTypeTemplateParmDecl' && p.name === bound))
      )
        args[index] = array[0]
    }
  }

  private record(node: Ast, context: Context): any {
    const rootId = this.recordRoots.get(node.previousDecl) || node.previousDecl || node.id
    if (node.id && rootId) this.recordRoots.set(node.id, rootId)
    if (!node.completeDefinition) return this.attach(UAST.noop(), node)
    const arguments_ = (node.inner || []).filter(child => child.kind === 'TemplateArgument').map(child => child.type?.qualType ?? child.value ?? '?')
    if (node.kind === 'ClassTemplatePartialSpecializationDecl') this.nameArrayPattern(node, arguments_)
    const name = (node.name || 'anonymous_record') + (arguments_.length ? '<' + arguments_.join(',') + '>' : '')
    // In Clang's semantic InitListExpr direct base subobjects precede the fields.
    // Anonymous aggregates occupy one slot; unnamed bitfields do not.
    const fields = [...(node.bases || []).map(() => undefined), ...(node.inner || [])
      .filter(child => child.kind === 'FieldDecl' && (child.name || !child.isBitfield)).map(child => child.name)]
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
      result.body.push(...this.declarations(node.inner || [], { ...context, scopes }))
      return result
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
        return isArithmetic(type) || /[*&]$/.test(type)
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
      const bindingFields = !node.bases?.length && node.tagUsed !== 'union' && node.definitionData.isAggregate &&
        node.definitionData.copyCtor?.trivial && node.definitionData.dtor.trivial &&
        data.every(field => field.id && field.name && !field.isBitfield && !field.mutable && ordinaryScalar(canonicalType(field)))
        ? data.map(field => field.id!) : undefined
      const blockers = children.filter(c => c.name && /(?:Decl|Template)$/.test(c.kind || '')).map(c => c.name!)
      if (children.some(c => c.kind === 'UsingDirectiveDecl' || c.kind === 'UsingDecl')) blockers.push('*')
      const owner = scopes.join('::')
      this.destruction.set(owner, { owner, trivial: !!node.definitionData.dtor.trivial, method, simpleMembers,
        polymorphic: node.definitionData.isPolymorphic ? true : node.bases?.length ? undefined : false,
        implicitBody: !!candidate?.isImplicit || candidate?.explicitlyDefaulted === 'default',
        virtual: !!candidate?.virtual, final: finalClass || !!candidate?.inner?.some(c => c.kind === 'FinalAttr'),
        hasBases: !!node.bases?.length, lookupBlockers: new Set(blockers), bindingFields, referenceFields,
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
    if (node.bases?.length) {
      result._meta.clangBases = node.bases.map((base: any) => ({ type: base.type?.qualType, access: base.access, isVirtual: base.isVirtual }))
      const base = node.bases[0]
      const baseType = (base.type?.desugaredQualType || base.type?.qualType || '').replace(/^(?:struct|class)\s+/, '')
      const candidates = [...context.scopes.map((_, i) => context.scopes.slice(0, context.scopes.length - i).join('::') + '::' + baseType), baseType]
      const known = candidates.find(name => this.recordMembers.has(name))
      const hidden = known ? declaredMembers.filter(child => child.name && this.recordMembers.get(known)!.has(child.name) &&
            !(
              child.kind === 'CXXMethodDecl' &&
              this.virtualMethods.get(known)?.has(`${child.name}|${child.type?.qualType}`)
            )
        ) : []
      const distinctFields = known && !context.inTemplate && hidden.every(child =>
        child.kind === 'FieldDecl' && child.id && !child.isBitfield && ordinaryScalar(canonicalType(child)) &&
        this.scalarFields.get(known)?.has(child.name!))
      if (node.bases.length === 1 && !base.isVirtual && known && (!hidden.length || distinctFields) && !context.inFunction) {
        // Base::x and Derived::x occupy independent slots. Keep the base key
        // intact for code compiled against Base, and qualify only the new slot.
        for (const field of hidden) {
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
      const members = new Set<string>(declaredMembers.map(child => child.name!))
      for (const base of result.supers) for (const member of this.recordMembers.get(base.name) || []) members.add(member)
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
        const signature = `${child.name}|${child.type?.qualType}`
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
    if (!node.bases?.length) {
      const fields = new Set<string>(declaredMembers.filter(child => child.kind === 'FieldDecl' && child.id).map(child => child.id!))
      // Each instantiated member template has its own declaration ID. Index only
      // lvalue-reference results. indexAccessor still verifies the entire body.
      for (const member of node.inner || []) {
        if (member.name !== 'operator[]') continue
        const methods = member.kind === 'FunctionTemplateDecl' ? member.inner || [] : [member]
        for (const method of methods) {
          if (method.kind !== 'CXXMethodDecl' || !method.id || method.isImplicit || method.virtual) continue
          const type = method.type?.qualType || ''
          const returnsReference = type.includes('->') ? /->.*[^&]&\s*$/.test(type) : /[^&]&\s*\(/.test(type)
          if (returnsReference && !/\bvolatile\b/.test(type)) this.subscriptOwnerFields.set(method.id, fields)
        }
      }
    }
    result.body.push(...this.declarations(node.inner || [], { ...context, scopes }))
    return result
  }

  /** Resolve a simple signed C loop before runtime scopes are attached to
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

  private enumeration(node: Ast, context: Context): any {
    const declarations = this.enumEntries(node).map(({ child, value, expression }) => {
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
    const result = ordinaryScalar(type) ? this.expression(expression, fieldContext) : this.objectFieldDefault(expression, type, fieldContext)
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
    const fields = node.field?.name ? [this.unionSlots.get(node.field.id) || node.field.name] : this.recordFields.get(recordName)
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
    const clauses: any[] = []
    let current: any
    const prefix: Ast[] = []
    for (const statement of body?.inner || []) {
      if (statement.kind === 'CaseStmt' || statement.kind === 'DefaultStmt') break
      prefix.push(statement)
    }
    const hoist = this.options.language === 'c' && prefix.length > 0 && prefix.every(statement => statement.kind === 'DeclStmt' &&
      statement.inner?.every(decl => decl.kind === 'VarDecl' && !decl.init &&
        !(decl.inner || []).some(child => !child.kind?.endsWith('Attr'))))
    const declarations: any[] = []
    const append = (statement: Ast): void => {
      // An ordinary label may wrap a case/default label. It does not make
      // that case or its following statements a pre-switch unreachable prefix.
      const labels: Ast[] = []
      let labelled = statement
      while (labelled.kind === 'LabelStmt' && labelled.inner?.[0]) {
        labels.push(labelled)
        labelled = labelled.inner[0]
      }
      if (labels.length && (labelled.kind === 'CaseStmt' || labelled.kind === 'DefaultStmt')) {
        const first = clauses.length
        append(labelled)
        if (clauses[first]) {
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
          if (parts[2]) append(parts[2])
          return
        }
        clauses.push(current)
        const next = statement.kind === 'CaseStmt' ? parts[1] : parts[0]
        if (next) append(next)
      } else if (current) current.body.body.push(this.statement(statement, context))
      else if (hoist) declarations.push(...this.flatten([this.visit(statement, context)]))
      else this.unsupported.set('switch_pre_label_statement', (this.unsupported.get('switch_pre_label_statement') || 0) + 1)
    }
    for (const statement of body?.inner || []) append(statement)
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
    if (node.lookups) id._meta.clangCandidates = node.lookups.map((candidate: any) => ({ id: candidate.id, name: candidate.name, kind: candidate.kind }))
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
    const captures = (node.inner || []).filter(child => !['CXXRecordDecl', 'CompoundStmt'].includes(child.kind || ''))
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
      const explicit = !ordinaryList && !template ? /^\[([^\[\]]+)\]/.exec(spelling)?.[1].split(',') : undefined
      const snapshots: Array<{ name: string; value: any; pointer?: boolean }> = []
      const references: string[] = []
      const parameterReferences: string[] = []
      let capturesThis = false
      const supported = (ordinaryList || explicit?.length === fields.length) && fields.length === captures.length && fields.every((field, index) => {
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
        let name = source?.kind === 'DeclRefExpr' && source.referencedDecl?.name
        if (!source || !name || name === 'this') return false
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
      if (!['InitListExpr', 'ImplicitValueInitExpr'].includes(init.kind || '') ||
          elements.length > count || !elements.every(validValue) ||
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
                this.expression(field.value.node, { ...field.value.context, inFunction: true })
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

  private calleeReference(node: Ast | undefined): { id?: string; kind?: string } {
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
      // Clang JSON can give the spelling of a default template without its declaration ID.
      if (node.kind === 'TemplateTemplateParmDecl' || !parameter.defaultArgument.spelling)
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
        if (node.kind === 'FunctionTemplateDecl') this.indexFunctionPacks(children)
        const members = children.filter(child => ['CXXRecordDecl', 'ClassTemplateSpecializationDecl', 'FunctionDecl',
          'CXXMethodDecl', 'CXXConstructorDecl', 'CXXConversionDecl', 'TypeAliasDecl'].includes(child.kind || ''))
        const definitions = this.declarations(members, { ...context, inTemplate: true })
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
      case 'CXXDefaultArgExpr': return children[0] ? this.expression(children[0], context) : this.unsupportedNode(node)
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
        return result
      }
      case 'AttributedStmt': {
        const statement = this.statement(children.find(child => !child.kind?.endsWith('Attr')), context)
        statement._meta = { ...statement._meta, clangAttributes: children.filter(child => child.kind?.endsWith('Attr')).map(child => child.kind) }
        return this.attach(statement, node)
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
      case 'DeclStmt': return this.attach(UAST.sequence(children.map(child => this.visit(child, context))), node)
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
        if (node.referencedDecl?.kind === 'CXXMethodDecl') {
          const method = this.methodDeclarations.get(node.referencedDecl.id)
          if (method?.virtualSlot) method.virtualSlot.dynamic = true
          if (method?.staticMember)
            ref._meta.clangStaticMethodAddress = { symbol: method.symbol, local: !method.direct }
        }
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
        const size = this.instantiatedPackSizes.get(node)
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
      case 'CXXFunctionalCastExpr': return this.attach(UAST.castExpression(this.expression(children.at(-1), context), this.type(node.type?.qualType)), node)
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
            const temporaryAssignment = node.opcode === '=' && children[0]?.kind === 'CXXUnresolvedConstructExpr'
            if ((temporaryAssignment || node.kind === 'CompoundAssignOperator') && canonicalType(node) === '<dependent type>' &&
                (left.type === 'NewExpression' || left.type === 'CallExpression')) {
              const deferred = this.attach(UAST.tupleExpression([left, right]), node)
              deferred._meta.clangDeferredAssignment = { operator: node.opcode }
              this.unsupported.set('dependent_assignment_target', (this.unsupported.get('dependent_assignment_target') || 0) + 1)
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
        return this.attach(result, node)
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
        const method = id && id === ref.id && this.methodDeclarations.get(id)
        if (method?.direct && (target.type === 'Identifier' || target.type === 'MemberAccess')) {
          target._meta.clangDirectMethod = method.symbol
          if (method.conversion && target.type === 'MemberAccess')
            target._meta.clangQualifiedMethod = { owner: method.owner, symbol: method.symbol }
        }
        const call = this.attach(UAST.callExpression(target, this.arguments(children.slice(1), context, ref.id || '')), node)
        if (method?.staticallyBound) call._meta.clangSameUnitMethod = method.symbol
        if (target._meta?.clangExactVirtual) call._meta.clangSameUnitMethod = target._meta.clangQualifiedMethod.symbol
        if (method?.callbackFamily) call._meta.clangVirtualCallback = method.callbackFamily
        const builtin = node.kind === 'CXXMemberCallExpr' && this.stringMethods.get(id)
        if (builtin) call._meta.clangCppBuiltin = builtin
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
        const operatorMethod = reference.id ? this.methodDeclarations.get(reference.id) : undefined
        if (operatorMethod?.staticallyBound) call._meta.clangSameUnitMethod = operatorMethod.symbol
        // Clang includes the implicit object argument of a non-static operator.
        // In UAST it is the receiver, separate from the declared parameters.
        if (operatorMethod?.direct && !operatorMethod.staticMember && reference.kind === 'CXXMethodDecl' &&
            ((callee.name === 'operator=' && args.length === 2) || (callee.name === 'operator()' && args.length))) {
          const [receiver, ...parameters] = args
          call.callee = { ...UAST.memberAccess(receiver, callee, false), loc: call.loc,
            _meta: { clangDirectMethod: operatorMethod.symbol } }
          if (callee.name === 'operator()')
            call.callee._meta.clangQualifiedMethod = { owner: operatorMethod.owner, symbol: operatorMethod.symbol }
          call.arguments = parameters
        }
        if (callee.name === 'operator[]' && reference.kind === 'CXXMethodDecl' && call.arguments.length === 2) {
          this.subscriptCalls.push(call)
          const receiver = canonicalType(children[1]).replace(/^const /, '')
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
        const result: any = this.attach(UAST.memberAccess(this.expression(children[0], context), this.identifier(node.name || '_', { ...node, range: { begin: node.range?.end, end: node.range?.end } }, node.referencedMemberDecl), false), node)
        if (node.isArrow) result._meta.pointer = true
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
        return parts.length ? this.attach(UAST.scopedStatement([...this.flatten(parts.map(child => this.statement(child, context))), result]), node) : result
      }
      case 'CaseStmt':
      case 'DefaultStmt': {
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
      case 'CXXCatchStmt': {
        const parameter = children[0]?.kind ? this.variable(children[0], context) : null
        // The UAST consumer binds an exception only to a catch parameter.
        // A declaration with no initializer would otherwise be an uninitialized local.
        if (parameter) parameter._meta.isCatchParam = true
        const clause: any = this.attach(UAST.catchClause(parameter ? [parameter] : [], this.statement(children.at(-1), context)), node)
        if (!parameter) clause._meta.cppCatchAll = true
        return clause
      }
      case 'CXXThrowExpr': return this.attach(UAST.throwStatement(children[0] ? this.expression(children[0], context) : null), node)
      case 'WhileStmt': {
        const condition = this.expression(children.at(-2), context)
        const declarations = children.slice(0, -2).map(child => this.visit(child, context))
        const test = declarations.length ? UAST.sequence([...this.flatten(declarations), condition]) : condition
        return this.attach(UAST.whileStatement(test, this.statement(children.at(-1), context), false), node)
      }
      case 'DoStmt': {
        const result: any = this.attach(UAST.whileStatement(this.expression(children[1], context), this.statement(children[0], context), true), node)
        if (node.yasaBackedge) result._meta.clangStructuredBackedge = node.yasaBackedge
        return result
      }
      case 'ForStmt': {
        const condition = children[2]?.kind ? this.expression(children[2], context) : null
        const test = children[1]?.kind ? UAST.sequence([...this.flatten([this.visit(children[1], context)]), condition]) : condition
        const loop = this.attach(UAST.forStatement(children[0]?.kind ? this.visit(children[0], context) : null, test, children[3]?.kind ? this.expression(children[3], context) : null, this.statement(children[4], context)), node)
        const counter = this.options.language === 'c' && this.describeCounter(children)
        if (counter) loop._meta.clangIntCounter = counter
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
    const stringMethod = owner?.kind === 'ClassTemplateSpecializationDecl' && owner.name === 'basic_string' &&
      /^std(?:::(?:__1|__cxx11))?$/.test(namespaces.join('::')) && ['assign', 'append', 'c_str', 'data'].includes(node.name || '')
    if (!node.id || (!stringMethod && node.name !== 'operator[]')) return
    const offset = this.begins(node)
    if (offset === undefined || !mapOrigin(this.options.sourceMap, this.coordinates.lineAt(offset))?.system) return
    if (stringMethod) this.stringMethods.set(node.id, `basic_string.${node.name}`)
    else this.systemSubscripts.add(node.id)
  }

  /** The standalone reader supplies complete namespace subtrees, including omitted library headers. */
  indexLibraryDeclarations(node: Ast, namespaces: string[] = [], owner?: Ast): void {
    if (node.kind === 'NamespaceDecl') namespaces = [...namespaces, node.name || '']
    if (node.kind === 'CXXMethodDecl') this.observeLibraryMethod(node, owner, namespaces)
    if (node.completeDefinition) {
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
    if (['NamespaceDecl', 'LinkageSpecDecl', 'ClassTemplateDecl', 'VarTemplateDecl', 'ClassTemplateSpecializationDecl', 'CXXRecordDecl'].includes(node.kind || ''))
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
    const declarations = this.flatten([this.visit(node)])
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
    return this.finish()
  }

  finish(): any {
    // Keep the diagnostic for mixed or unobserved slots. One provable call
    // does not justify treating every invocation of the method as nonvirtual.
    for (const slot of this.virtualDefinitions.splice(0)) {
      if (!slot.exact || slot.dynamic)
        this.unsupported.set('cpp_virtual_dispatch', (this.unsupported.get('cpp_virtual_dispatch') || 0) + 1)
    }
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
    for (const call of this.subscriptCalls) {
      const id = call.callee._meta?.clangDeclarationId
      const container = this.systemSubscripts.has(id) && call._meta.clangContainerCandidate
      delete call._meta.clangContainerCandidate
      const forwarded = this.forwardedArrayFields.get(id)
      const field = this.subscriptFields.get(id) || (forwarded && this.systemSubscripts.has(forwarded.subscript) ? forwarded.field : undefined)
      const method = this.methodDeclarations.get(id)
      if (!field && !container && !method?.direct) continue
      const [receiver, index] = call.arguments
      call.callee = { ...UAST.memberAccess(receiver, call.callee, false), loc: call.loc }
      if (method?.direct) call.callee._meta = { ...call.callee._meta, clangDirectMethod: method.symbol }
      call.arguments = [index]
      if (!field && !container) continue
      call._meta.clangIndexedReference = container ? '<std::' + container + '.elements>' : field
      if (container) call._meta.clangStdSubscript = container
    }
    for (const assignment of this.referenceAssignments) {
      if (assignment.left._meta?.clangIndexedReference && supportsIndexedAssignment(assignment.operator)) continue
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
