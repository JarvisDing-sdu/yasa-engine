/* eslint-disable @typescript-eslint/no-require-imports */
const Analyzer: typeof import('../../common/analyzer').Analyzer = require('../../common/analyzer')
const CheckerManager = require('../../common/checker-manager')
const BasicRuleHandler = require('../../../../checker/common/rules-basic-handler')
const Parser = require('../../../parser/parser')
const AstUtil = require('../../../../util/ast-util')
const SourceLine = require('../../common/source-line')
const logger: import('../../../../util/logger').Logger = require('../../../../util/logger')(__filename)
const { ErrorCode } = require('../../../../util/error-code')
const Statistics = require('../../../../util/statistics')
const config = require('../../../../config')
const constValue = require('../../../../util/constant')
const EntryPointConfig = require('../../common/entrypoint/current-entrypoint')
const { executeViaEntryPointExecutor } =
  require('../../common/entrypoint/entrypoint-executor') as typeof import('../../common/entrypoint/entrypoint-executor')
const { handleException } = require('../../common/exception-handler')
const { applyCLibraryModel } = require('./builtins/c-builtins')
const StateUtil = require('../../../util/state-util')
import { stringContent, supportsIndexedAssignment, usesReceiverElements, type StorageIndex } from '../../../parser/c-family/indexed-reference'
import { BinaryExprValue } from '../../common/value/binary-expr'
import { joinTargets, type CLocation, type CTarget } from './storage-location'
import { bytePointerSource, elementSteps, integerCastOperand, integerTypeOf } from './element-offset'
import { comparisonChoice, correlatedIntegers, impliedArm, indexCondition, integerChoices, type IndexCondition } from './integer-choice'
import { convertInteger, foldConstant, countedLoopTest, exactIterations, fitsLoopBudget, maxExactIterations, proveTailSteps, maxTailSteps, type TailSteps } from './c-const-eval'
const { CTypeIndex } = require('./c-types')
const { CCallbackIndex } = require('./c-callbacks')
const MemState = require('../../common/memState')
const { recordCallbackBranchEnd, snapshotCallback } = require('../../common/memStateBVT')
const Scope = require('../../common/scope')
const { lodashCloneWithTag } = require('../../../../util/clone-util')

const {
  valueUtil: {
    ValueUtil: { Scoped, ObjectValue, UndefinedValue, VoidValue, PrimitiveValue, SymbolValue, UnionValue },
  },
} = require('../../common')

/** 字符串→数值转换：返回值不再携带注入类污点 */
const NUMERIC_CONVERSIONS = new Set([
  'atoi',
  'atol',
  'atoll',
  'atof',
  'strtol',
  'strtoll',
  'strtoul',
  'strtoull',
  'strtoimax',
  'strtoumax',
  'strtod',
  'strtof',
  'strtold',
])

/** parser-C 把这些运算符表示为同名 CallExpression */
const COMPILE_TIME_OPERATORS = new Set(['sizeof', 'sizeof...', 'alignof', '_Alignof', '__alignof__', 'offsetof', '__builtin_types_compatible_p'])

/**
 * 数组、struct/union 以及 typedef 名（无法区分时按聚合处理）
 * @param varType - 变量类型节点
 * @returns 是否聚合类型
 */
function isAggregateType(varType: any): boolean {
  if (!varType) return false
  if (varType.type === 'ArrayType') return true
  if (varType.type === 'ScopedType') return ['struct', 'union'].includes(varType._meta?.kind)
  return false
}

/**
 * @param node - 表达式
 * @returns 去掉类型转换后的表达式
 */
function stripCasts(node: any): any {
  let current = node
  while (current?.type === 'CastExpression') current = current.expression
  return current
}

// Only inspect evaluated operands. Re-executing the expression for an
// index like slots[i++ == 1] would advance the counter twice.
function booleanIndex(value: any): number | undefined {
  if (!value || value.taint?.isTaintedRec) return
  const literal = (x: any) => x?.type === 'Literal' && !x.taint?.isTaintedRec &&
    (typeof x.value === 'boolean' || (Number.isSafeInteger(x.value) && x.value >= 0 && x.value <= 32767))
  if (literal(value)) return Number(!!value.value)
  if (value.type === 'UnaryExpression' && value.operator === '!' && literal(value.argument))
    return Number(!value.argument.value)
  if (value.type === 'BinaryExpression' && ['==', '!='].includes(value.operator) &&
      literal(value.left) && literal(value.right)) return foldConstant(value)
}

/**
 * @param node - 表达式
 * @returns 是否为可写的存储位置（变量、字段、下标）
 */
function isLocation(node: any): boolean {
  return node?.type === 'Identifier' || node?.type === 'MemberAccess'
}

// Avoid walking the entire reachable store for a read-only expression.
// Unknown nodes, calls (including overloaded operators) and deep trees
// default to the conservative fork and join. This does not evaluate the AST.
function mayWrite(node: any, depth = 0): boolean {
  if (depth === 5) return true
  switch (node?.type) {
    case 'Identifier': case 'Literal': case 'ThisExpression': return false
    case 'CastExpression': return mayWrite(node.expression, depth + 1)
    case 'UnaryExpression':
      return !['!', '~', '+', '-'].includes(node.operator) || mayWrite(node.argument, depth + 1)
    case 'BinaryExpression':
      return mayWrite(node.left, depth + 1) || mayWrite(node.right, depth + 1)
    case 'ConditionalExpression':
      return mayWrite(node.test, depth + 1) || mayWrite(node.consequent, depth + 1) || mayWrite(node.alternative, depth + 1)
    default: return true
  }
}

/**
 * @param value - 函数值或函数值的并集
 * @returns 其中的函数定义
 */
function definitionsOf(value: any): any[] {
  if (!value || typeof value !== 'object') return []
  if (value.vtype === 'union' && Array.isArray(value.value)) return value.value.filter((v: any) => v?.vtype === 'fclos')
  return value.vtype === 'fclos' ? [value] : []
}

/**
 * @param fclos - 函数值
 * @returns 是否定义在配置未决定的 #if 分支中
 */
function isConditional(fclos: any): boolean {
  return !!fclos?.ast?.fdef?._meta?.conditional
}


/** Project a C translation unit onto its external declarations without changing the diagnostic AST. */
function cFileScopeNode(node: any): any {
  let children: Record<string, unknown>
  switch (node?.type) {
    case 'FunctionDefinition':
    case 'ClassDefinition':
    case 'VariableDeclaration':
    case 'ImportExpression':
      return node
    case 'Noop':
      return node._meta?.goto ? undefined : node
    case 'CompileUnit':
    case 'Sequence': {
      const key = node.type === 'CompileUnit' ? 'body' : 'expressions'
      const items = node[key]
      if (!Array.isArray(items)) return node
      const kept = items.map(cFileScopeNode).filter(Boolean)
      if (items.length === kept.length && items.every((item, i) => item === kept[i])) return node
      children = { [key]: kept }
      break
    }
    case 'IfStatement': {
      // Unresolved macro alternatives can each expand to a declaration.
      if (!node.test?._meta?.preprocessorChoice) return undefined
      const consequent = cFileScopeNode(node.consequent)
      const alternative = cFileScopeNode(node.alternative)
      if (!consequent && !alternative) return undefined
      if (consequent === node.consequent && alternative === node.alternative) return node
      children = { consequent: consequent || { type: 'Noop', loc: node.loc }, alternative: alternative || null }
      break
    }
    default:
      // Recovered statements have no execution context at file scope.
      return undefined
  }
  // processInstruction registers every node by hash. Give the projection its own
  // identity so lookups for the source unit still return the full recovered AST.
  return { ...node, ...children, _meta: { ...node._meta, nodehash: undefined } }
}

/** 不可达代码中仍需处理的定义（函数、struct） */
const HOISTED = new Set(['FunctionDefinition', 'ClassDefinition'])

/** 突然完成（abrupt completion）的种类 */
type Abrupt = 'return' | 'break' | 'continue' | 'goto'

/**
 * 当前执行路径的控制流状态。`dead` 表示当前路径已经因 return/break/continue/goto
 * 离开顺序执行；`pending` 是已执行到的 goto 的目标标签，执行到这些标签时路径恢复。
 */
interface ControlFlow {
  exactLoop?: any
  receiverReturn?: { observed: boolean; target?: CTarget }
  tail?: TailSteps
  dead: boolean
  reasons: Set<Abrupt>
  breakTarget?: { reached: boolean }
  // Clang declaration IDs are local to this invocation. A full-graph root
  // has no concrete receiver, and a bounded loop is not a trip-count proof.
  receiverWrites?: Set<string>
  uncertainWrites?: Set<string>
  // Equal decisions are shared only within the current function invocation.
  indexInputs?: Map<string, object>
  // An address passed into a conditional call still belongs to the caller's arm.
  argumentArms?: Map<CLocation, any>
  optionalWrites?: Set<string>
  pointerStores?: Map<string, { value: any; escaped: boolean }>
  arrayExtents?: Map<string, any>
  pending: Set<string>
  /** 标签 → 各条 goto 跳转时的变量快照，在标签处与顺序到达的路径合并 */
  labelStates: Map<string, ScopeSnapshot[]>
}

/** 从当前块到函数作用域各层 scope 的变量值 */
type ScopeSnapshot = Array<{ scope: any; fields: Map<string, any> }>

type ArrayCursor = { array: any; offset: number; length: number; type: string }

// A read through const T* still addresses the T array. Adding const to the
// *inner* object of T** is a different conversion. Never drop a qualifier.
function addsElementConst(from: string, to: string): boolean {
  return from.indexOf('*') === from.length - 1 && to === 'const ' + from
}

/** 分支（if 的两臂、switch 的 case）执行结束时的控制流状态 */
interface BranchResult {
  dead: boolean
  reasons: Set<Abrupt>
  /** 进入分支时的变量快照（单分支 if 需要丢弃 return 分支的写入时记录） */
  before?: ScopeSnapshot
}

/**
 * @returns 顺序执行中的控制流状态
 */
function liveFlow(): ControlFlow {
  return { dead: false, reasons: new Set(), pending: new Set(), labelStates: new Map() }
}

/**
 * 语句（块）中是否含有给定集合中的标签：跳转目标可能在嵌套块里
 * @param node - 语句
 * @param labels - 标签名
 * @returns 是否包含
 */
function containsLabel(node: any, labels: Set<string>): boolean {
  if (!node || labels.size === 0) return false
  if (node.type === 'LabeledStatement') return labels.has(node.label?.name) || containsLabel(node.body, labels)
  if (node.type === 'ScopedStatement') return (node.body || []).some((s: any) => containsLabel(s, labels))
  if (node.type === 'SwitchStatement' && node._meta?.clang?.kind === 'SwitchStmt')
    return node.cases.some((c: any) => c._meta?.cCaseOwner === undefined && containsLabel(c.body, labels))
  if (node.type === 'ForStatement' && node._meta?.clang?.kind === 'ForStmt' && !node.init && node.test?.type !== 'Sequence')
    return containsLabel(node.body, labels)
  if (node._meta?.clangContainsCase) {
    if (node.type === 'IfStatement') return containsLabel(node.consequent, labels) || containsLabel(node.alternative, labels)
    if (node.type === 'WhileStatement') return containsLabel(node.body, labels)
  }
  return false
}

/**
 * C 语言分析器
 *
 * C 没有模块系统：非 static 的函数在链接时全局可见。每个 .c/.h 文件有自己的
 * 模块 scope（承载 static 函数与文件级变量），非 static 函数额外注册到 topScope，
 * 以便跨文件调用无需解析 #include。
 */
class CAnalyzer extends Analyzer {
  private lambdaCaptureSequence = 0
  private indexedWrite?: { call: any; receiver?: any; index?: any; returned?: CTarget }
  // Capture the location when an lvalue is evaluated, never by replaying the
  // argument in the callee. Two different cells can hold the very same value.
  private evaluatedLocations?: Map<any, CTarget | undefined>
  // Replacing a cell invalidates the record by construction. Never identify
  // independent reference bindings just because their contents look alike.
  private readonly possibleWrites = new WeakMap<object, { targets: CLocation[]; index: number; untouched: any; written: any }>()
  private indexConditions?: WeakMap<object, IndexCondition>
  private unsignedInts?: WeakSet<object>
  private indexBindings?: WeakMap<object, WeakMap<object, CLocation[]>>
  // Two arrays can be updated through the same index on the same line.
  // Registering their unions under a shared identity would replace one
  // value while the other array still refers to it.
  private referenceSequence = 0

  protected withLocations<T>(targets: any[], evaluate: () => T): T {
    if (config.makeAllCG || !targets.length) return evaluate()
    const locations = this.evaluatedLocations ??= new Map()
    // Recursive calls can re-enter the same syntax node with an outer
    // observation still pending. An empty slot and an absent slot differ.
    const previous = new Map<any, CTarget | undefined>()
    for (const expr of new Set(targets)) {
      if (locations.has(expr)) previous.set(expr, locations.get(expr))
      locations.set(expr, undefined)
    }
    try {
      return evaluate()
    } finally {
      for (const expr of targets) {
        if (previous.has(expr)) locations.set(expr, previous.get(expr))
        else locations.delete(expr)
      }
      if (!locations.size) this.evaluatedLocations = undefined
    }
  }

  protected evaluatedLocation(node: any, state: any): CLocation | undefined {
    const loc = this.evaluatedTarget(node, state)
    return Array.isArray(loc) ? undefined : loc
  }

  protected evaluatedTarget(node: any, state: any): CTarget | undefined {
    const loc = this.evaluatedLocations?.get(node)
    if (Array.isArray(loc)) return loc
    if (!loc?.scope || !loc.node) return
    if (node._meta?.clangIndexedReference && !node._meta.clangStoragePath) {
      const storage = this.indexedTarget(node, loc.scope, state)
      return storage && { ...loc, scope: storage }
    }
    return loc
  }

  protected watchingLocation(node: any): boolean {
    return this.evaluatedLocations?.has(node) === true
  }

  protected rememberLocation(node: any, location: CTarget | undefined) {
    if (this.evaluatedLocations?.has(node)) this.evaluatedLocations.set(node, location)
    if (this.indexedWrite && this.indexedWrite.call === node) this.indexedWrite.returned = location
  }

  // A return value or a chosen arm can expose another expression's storage.
  // Propagate only the location observed during that evaluation. Do not
  // replay the expression or infer an alias from equality of scalar values.
  private forwardLocation(node: any, target: any, state: any, evaluate: () => any): any {
    return this.withLocations([target], () => {
      const value = evaluate()
      const location = this.evaluatedTarget(target, state)
      this.rememberLocation(node, location)
      return value
    })
  }

  private rememberElement(expr: any, scope: any, index: any) {
    if (this.evaluatedLocations?.has(expr) && scope && index)
      this.evaluatedLocations.set(expr, { scope, node: index, member: true })
  }

  private indirectField(node: any): boolean {
    return !config.makeAllCG && node?.type === 'MemberAccess' && !node.computed &&
      node._meta?.pointer === true && node._meta.clang?.kind === 'MemberExpr' && node.object?.type !== 'ThisExpression'
  }

  override processMemberAccess(scope: any, node: any, state: any): any {
    const arrow = this.indirectField(node)
    if (arrow || this.evaluatedLocations?.has(node)) {
      // An explicit address can be a separate value from the record it
      // points to. Use the same live storage for p->field and (*p).field.
      const receiver = this.processInstruction(scope, node.object, state)
      const object = arrow ? this.readPointee(receiver, node.object, state) : receiver
      const property = node.computed ? this.processInstruction(scope, node.property, state) : node.property
      if (arrow && object && property) this.rememberLocation(node, { scope: object, node: property, member: true })
      else this.rememberElement(node, object, property)
      node = { ...node, object, property }
    }
    let member = super.processMemberAccess(scope, node, state)
    if (this.languageId === 'c' && !node.computed && this.arrayStorage.has(member))
      member = this.readArrayAlias(member, state)
    const qualified = node._meta?.clangQualifiedMethod
    if (qualified) {
      // Explicit qualification suppresses virtual dispatch but keeps the
      // already evaluated object as the receiver of the selected base body.
      const names = new Set([qualified.owner, qualified.owner.split('::').at(-1)])
      for (const name of names) {
        const owner = this.processInstruction(scope, { type: 'Identifier', name }, state)
        if (name !== qualified.owner && owner?.ast?.cdef?._meta?.qualifiedName !== qualified.owner) continue
        const method = owner?.getMemberValue?.(node.property.name)
        if (method?.vtype !== 'fclos') continue
        const candidates = [method.ast?.fdef, ...(method.overloaded || [])]
        const selected = candidates.find(fn => fn?._meta?.clang?.mangledName === qualified.symbol)
        if (!selected) continue
        const bound = lodashCloneWithTag(method)
        bound.ast.node = selected
        bound.ast.fdef = selected
        bound.overloaded = undefined
        bound._this = member._this
        return bound
      }
      return new UndefinedValue()
    }
    if (node._meta?.clangDestructorOwner && member.vtype !== 'fclos') {
      // The pointer may originate outside this translation unit. A nonvirtual destructor
      // has a static target even when the object's field values are unknown.
      const owner = this.processInstruction(scope, { type: 'Identifier', name: node._meta.clangDestructorOwner }, state)
      const target = owner?.getMemberValue?.(node.property.name)
      if (target?.vtype === 'fclos' && target.ast?.fdef?._meta?.clang?.mangledName === node._meta.clangDestructorSymbol) {
        const bound = lodashCloneWithTag(target)
        bound._this = member._this
        member = bound
      }
    }
    // Clang gives the selected operator's function type even when runtime argument values
    // no longer distinguish int from long (or a const receiver from a mutable receiver).
    const clang = node.property?._meta?.clang
    const methodSymbol = node._meta?.clangConstructorSymbol || node._meta?.clangDestructorSymbol
    const indexedCall = node.property?.name === 'operator[]' && clang?.kind === 'DeclRefExpr' && clang.type
    if (!methodSymbol && !indexedCall) return member
    if (member.vtype !== 'fclos') return methodSymbol ? new UndefinedValue() : member
    const overloads = member.overloaded?.filter(() => true) || []
    let selected
    if (methodSymbol) {
      selected = member.ast?.fdef?._meta?.clang?.mangledName === methodSymbol ? member.ast.fdef :
        overloads.find((fn: any) => fn._meta?.clang?.mangledName === methodSymbol)
      // The translation unit may contain only the declaration of the selected body.
      if (!selected) return new UndefinedValue()
    } else {
      const matching = overloads.filter((fn: any) => fn._meta?.clang?.type === clang.type)
      selected = matching.length === 1 ? matching[0] :
        matching.find((fn: any) => fn._meta?.clang?.id === node.property._meta.clangDeclarationId)
      if (!selected) return member
    }
    if (overloads.length <= 1 && selected === member.ast.fdef && (!overloads.length || selected === overloads[0])) return member
    const bound = lodashCloneWithTag(member)
    bound.ast = selected
    bound.ast.fdef = selected
    bound.overloaded = undefined
    return bound
  }

  override buildCallArgs(node: any, argvalues: any[], fclos: any) {
    // Identifier lookup resets the receiver of a plain function. A lambda
    // capturing this retains the receiver from its lexical creation scope.
    if (fclos?.ast?.fdef?._meta?.cppLambda?.capturesThis && fclos.parent?._this) fclos._this = fclos.parent._this
    const args = super.buildCallArgs(node, argvalues, fclos)
    const returned = node._meta?.clangArrayResult
    if (returned) {
      // Keep the real invocation, including both argument evaluations.
      const receiver = argvalues[returned.base]
      const index = this.cellIndex(node.arguments[returned.index], argvalues[returned.index])
      this.rememberElement(node, receiver, index)
      if (this.indexedWrite?.call === node && this.indexedWrite) {
        this.indexedWrite.receiver = receiver
        this.indexedWrite.index = index
      }
      return args
    }
    if (node._meta?.clangIndexedReference && !node._meta.clangStoragePath)
      this.rememberElement(node, args.receiver, argvalues[0])
    const write = this.indexedWrite
    if (write && write.call === node && !node._meta?.clangStoragePath && !node._meta?.clangLvalueCall) {
      write.receiver = args.receiver
      write.index = argvalues[0]
    }
    return args
  }

  // Keep explicit array initializers and subsequent reads/writes in one store.
  // Only unwrap an actual array value, never an arbitrary constructor argument.
  private indexedElements(owner: any): any {
    const type = owner?.ast?.node?._meta?.clang?.type
    const array = owner?.arguments?.[0]
    return type && /^std::(?:__\w+::)?unique_ptr<.+\[\](?:, .+)?>$/.test(type) &&
      array?.ast?.node?._meta?.isArray ? array : owner
  }

  /** Follow only the member path proved by the converter. Never run the
   * receiver or its index again when writing through an operator[] result. */
  private indexedStorage(receiver: any, node: any, state: any, create: boolean): any {
    const owner = node._meta.clangIndexedOwner
    const leaf = node._meta.clangIndexedReference
    for (const name of owner ? [owner, leaf] : [leaf]) {
      const field = { type: 'Identifier', name, loc: node.loc }
      let storage = this.getMemberValueNoCreate(receiver, field, state)
      if (!storage || ['undefine', 'uninitialized', 'symbol'].includes(storage.vtype)) {
        if (!create) return
        storage = new ObjectValue(receiver.qid, { sid: name, parent: receiver })
        this.saveVarInCurrentScope(receiver, field, storage, state)
      }
      receiver = storage
    }
    return receiver
  }

  /** All intermediate values must fit even a 16-bit int. Refuse a negative
   * unsigned operand/result, unknown conversion, labelled value or deep tree.
   * Operands have already run once (including side effects such as i++). */
  private indexNumber(expr: any, value: any, depth = 0): number | undefined {
    if (!value || depth > 8 || value.cNumericTaint || value.taint?.isTainted || value.taint?.isTaintedRec ||
        /\bvolatile\b/.test(integerTypeOf(expr))) return
    if (value.type === 'Literal')
      return Number.isSafeInteger(value.value) && Math.abs(value.value) <= 32767 ? value.value : undefined
    // In data[j+1], j may carry an evaluated product. Read its captured
    // operands only when the store preserved the integer type. Do not
    // traverse a fresh binding, a narrowing conversion or a volatile read.
    const saved = value.ast?.node
    if (saved && (expr?.type === 'Identifier' || expr?.type === 'MemberAccess') &&
        (saved.type === 'BinaryExpression' || saved.type === 'UnaryExpression') &&
        integerTypeOf(expr).replace(/^const /, '') === integerTypeOf(saved))
      return this.indexNumber(saved, value, depth + 1)
    const clang = expr?._meta?.clang
    const resolved = integerTypeOf(expr)
    if (!clang || !/^(?:unsigned )?(?:int|long|long long)$/.test(resolved) || expr.operator !== value.operator) return
    const unsigned = resolved.startsWith('unsigned')
    if (clang.kind === 'UnaryOperator' && value.operator === '-' && !unsigned) {
      const n = this.indexNumber(expr.argument, value.argument, depth + 1)
      return n === undefined ? undefined : -n
    }
    if (clang.kind !== 'BinaryOperator' || value.type !== 'BinaryExpression' || !['+', '-', '*'].includes(value.operator)) return
    const left = this.indexNumber(expr.left, value.left, depth + 1)
    const right = this.indexNumber(expr.right, value.right, depth + 1)
    return this.smallArithmetic(value.operator, left, right, unsigned)
  }

  private smallArithmetic(op: string, left: number | undefined, right: number | undefined, unsigned = false): number | undefined {
    if (left === undefined || right === undefined) return
    let result: number
    switch (op) {
      case '+': result = left + right; break
      case '-': result = left - right; break
      case '*': result = left * right; break
      case '<<':
        // Avoid JS's modulo-32 shift count. Require a valid shift and a
        // representable result even on a 16-bit C target.
        if (left < 0 || right < 0 || right >= 16) return
        result = left * (2 ** right)
        break
      // Both inputs are below 2^15. With no sign bits their bitwise
      // result does not depend on target width or signed representation.
      case '|': case '&': case '^':
        if (left < 0 || right < 0) return
        return op === '|' ? left | right : op === '&' ? left & right : left ^ right
      default: return
    }
    if (Math.abs(result) > 32767 || unsigned && (left < 0 || right < 0 || result < 0)) return
    return result
  }

  private cellIndex(expr: any, value: any): any {
    if (!expr || !value || value.type === 'Literal') return value
    const number = this.indexNumber(expr, value)
    if (number === undefined) return value
    return new PrimitiveValue(value.qid, '<index_' + number + '>', number, 'number', 'Literal', expr.loc)
  }

  /** Follow the same storage as direct field and field[row].field[column]
   * access. The path refers to arguments already evaluated by the call. */
  private storageCell(node: any, args: any, state: any): any {
    const path: (string | StorageIndex)[] = node._meta.clangStoragePath
    const write = this.indexedWrite?.call === node ? this.indexedWrite : undefined
    const lookup = (part: StorageIndex | string) => {
      if (typeof part === 'string') return { type: 'Identifier', name: part, loc: node.loc }
      if (typeof part === 'object') {
        const literal = (n: number) => new PrimitiveValue(args?.receiver?.qid, '<index_' + n + '>', n, 'number', 'Literal', node.loc)
        if ('constant' in part) return literal(part.constant)
        const arg = this.cellIndex(node.arguments[part.argument], args?.args?.[part.argument]?.value)
        if (!arg) return
        const next = arg.type === 'Literal' && Number.isSafeInteger(arg.value) ? arg.value + part.offset : undefined
        if (next !== undefined && next >= 0 && next <= 32767 && !arg.taint?.isTaintedRec) return literal(next)
        // The argument was already evaluated. Keep a symbolic sum for an
        // unknown or target-dependent index, not an alias for the argument.
        const sum = new BinaryExprValue(arg.qid, '+', arg, literal(part.offset), node, node.loc)
        if (arg.taint?.isTaintedRec) sum.taint?.mergeFrom([arg])
        return sum
      }
      const arg = args?.args?.[part]?.value
      const projection = node._meta.clangIndexProjection
      if (projection && arg) return this.getMemberValueNoCreate(arg, { type: 'Identifier', name: projection.field }, state)
      return this.cellIndex(node.arguments[part], arg)
    }
    let storage = args?.receiver
    for (const part of path.slice(0, -1)) {
      if (!storage) return new UndefinedValue()
      const key = lookup(part)
      if (!key) return new UndefinedValue()
      let element = this.getMemberValueNoCreate(storage, key, state)
      if (!element || ['undefine', 'uninitialized', 'symbol'].includes(element.vtype)) {
        if (!write) return new UndefinedValue()
        element = new ObjectValue(storage.qid, { sid: String(key.name ?? key.value), parent: storage })
        this.saveVarInScopeRec(storage, key, element, state)
      }
      storage = element
    }
    const index = lookup(path[path.length - 1])
    if (!index || !storage) return new UndefinedValue()
    this.rememberElement(node, storage, index)
    if (write) {
      write.receiver = storage
      write.index = index
    }
    return this.readIndexedCell(storage, index, state)
  }

  // Looking up a missing concrete cell must not copy labels from a different
  // key. Keep the general read when an aggregate or a symbolic update applies.
  protected readIndexedCell(storage: any, index: any, state: any): any {
    if (!storage || !index) return new UndefinedValue()
    const cell = this.cursorSubscript(storage, index, state)
    if (cell) {
      storage = cell.scope
      index = cell.node
    }
    if ((storage.vtype === 'object' || storage.vtype === 'array') && index.type === 'Literal' &&
        (Number.isSafeInteger(index.value) || typeof index.value === 'string') &&
        !storage.updates?.size && !storage.taint?.hasTags() &&
        !Object.prototype.hasOwnProperty.call(storage.value || {}, index.value)) return new UndefinedValue()
    return this.getMemberValueNoCreate(storage, index, state) ?? new UndefinedValue()
  }

  private indexedTarget(node: any, receiver: any, state: any): any {
    if (node._meta?.clangStoragePath || node._meta?.clangArrayResult || node._meta?.clangLvalueCall) return receiver
    return this.indexedElements(usesReceiverElements(node) ? receiver : this.indexedStorage(receiver, node, state, true))
  }

  // Capture the same evaluated operands as an immediate indexed write.
  // The initializer still runs exactly once through the declaration hooks.
  protected declareElement(scope: any, node: any, state: any): { value: any; storage?: any; index?: any } {
    const init = node.init
    if (config.makeAllCG) return { value: super.processVariableDeclaration(scope, node, state) }
    if (init.type === 'MemberAccess') {
      const storage = this.processInstruction(scope, init.object, state)
      const index = this.processInstruction(scope, init.property, state)
      const captured = { ...init, object: storage, property: index }
      const value = super.processVariableDeclaration(scope, { ...node, init: captured }, state)
      return { value, storage, index }
    }
    const previous = this.indexedWrite
    const location: NonNullable<typeof this.indexedWrite> = { call: init }
    this.indexedWrite = location
    try {
      const value = super.processVariableDeclaration(scope, node, state)
      const { receiver, index } = location
      const storage = receiver && index && this.indexedTarget(init, receiver, state)
      return { value, storage, index }
    } finally {
      this.indexedWrite = previous
    }
  }

  saveVarInScope(scope: any, node: any, value: any, state: any, oldValue: any = null): any {
    const write = this.indexedWrite
    if (write && write.call === node && write.returned) {
      this.writeTarget(write.returned, value, state, node)
      return value
    }
    if (write && write.call === node && write.receiver && write.index) {
      return this.saveVarInScopeRec(this.indexedTarget(node, write.receiver, state), write.index, value, state)
    }
    // A returned reference can have an unknown target. resolveIndices
    // would execute the entire call again, including any i++ arguments.
    // Without a concrete destination there is no sound strong update.
    if (write && write.call === node && node._meta?.clangLvalueCall && !config.makeAllCG) return value
    return super.saveVarInScope(scope, node, value, state, oldValue)
  }

  /** 文件名 → 模块 scope */
  protected moduleScopes = new Map<string, any>()

  /** 当前 entrypoint 的截止时间（ms）；超过后在函数调用边界停止执行 */
  private entryPointDeadline: number | undefined

  /** 已超时的 entrypoint 数 */
  private timedOutEntryPoints = 0

  /**
   * Read completion evidence for drivers that require strict coverage reporting.
   * @returns {number} Entrypoints that exhausted their time budget.
   */
  getTimedOutCEntryPointCount(): number {
    return this.timedOutEntryPoints
  }

  /**
   * 地址值 → 它指向的存储位置（scope + Identifier/MemberAccess）。`*e = v` 与 `*e`
   * 通过 e 当前值查表，逐级定位多级指针指向的位置。
   */
  private pointees = new WeakMap<object, CLocation>()
  private resolvingPointees = new Set<object>()
  // A decayed array can be passed through a formal or a copied pointer field.
  // Track storage by the evaluated value, never by a parameter or field name.
  private readonly arrayStorage = new WeakMap<object, CLocation>()
  // The value of a pointer is copied independently of the array it addresses.
  // Never update a cursor in place: aliases and postfix results retain their position.
  private arrayCursors?: WeakMap<object, ArrayCursor>
  private cursorSequence = 0
  private addressSequence = 0
  private aggregateSequence = 0

  private arrayCursor(value: any, node: any): ArrayCursor | undefined {
    if (config.makeAllCG || !value || this.addresses.has(value)) return
    if (node?.type === 'CastExpression' && node._meta?.clangNoOpPointer && node.expression)
      return this.arrayCursor(value, node.expression)
    const spelling = node?._meta?.clang?.type
    if (!spelling?.endsWith('*') || /\bvolatile\b/.test(spelling)) return
    const type = spelling.replace(/\s*\*/g, '*')
    const known = this.arrayCursors?.get(value)
    if (known) {
      if (known.type === type) return known
      return addsElementConst(known.type, type) ? { ...known, type } : undefined
    }
    const init = value.ast?.node?._meta
    if (!init?.isArray || value.vtype !== 'object') return
    const extent = /^([^()[\]]+)\[([1-9]\d*)\]$/.exec(init.clang?.type || '')
    if (!extent || !Number.isSafeInteger(Number(extent[2]))) return
    const stored = (extent[1] + '*').replace(/\s*\*/g, '*')
    if (stored !== type && !addsElementConst(stored, type)) return
    return { array: value, offset: 0, length: Number(extent[2]), type }
  }

  private arrayPointee(value: any, node: any, state: any): CLocation | undefined {
    const cursor = this.arrayCursor(value, node)
    return cursor && this.cursorCell(cursor, 0, node, state)
  }

  // Create a fresh pointer value while keeping the same storage. A one-past
  // position is valid here, but cursorCell never dereferences it.
  private shiftedCursor(scope: any, value: any, node: any, delta: number, result?: any): any {
    const cursor = this.arrayCursor(value, node)
    if (!cursor) return
    const offset = cursor.offset + delta
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > cursor.length) return
    const updated = result ?? new ObjectValue(scope.qid, { sid: '<cursor_' + ++this.cursorSequence + '>', parent: scope })
    this.arrayCursors ??= new WeakMap()
    this.arrayCursors.set(updated, { ...cursor, offset })
    return updated
  }

  private cursorCell(cursor: ArrayCursor, relative: number, node: any, state: any): CLocation | undefined {
    const offset = cursor.offset + relative
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= cursor.length) return
    const array = this.readArrayAlias(cursor.array, state)
    const index = new PrimitiveValue(array.qid, '<index_' + offset + '>', offset, 'number', 'Literal', node.loc)
    return { scope: array, node: index, member: true }
  }

  // p[k] and *(p + k) share a location. At this layer both the pointer and
  // subscript have already been evaluated (including a postfix k++).
  private cursorSubscript(scope: any, node: any, state: any): CLocation | undefined {
    const cursor = this.arrayCursors?.get(scope)
    if (!node) return
    // The same expression can index an array directly or through a pointer.
    // Normalize the evaluated key for both reads and writes, never the UAST.
    if (!cursor) {
      if (config.makeAllCG || node.type !== 'BinaryExpression' || !scope?.ast?.node?._meta?.isArray) return
      const index = this.cellIndex(node.ast?.node, node)
      if (index?.type === 'Literal' && index.value >= 0) return { scope, node: index, member: true }
      return
    }
    // A negative subscript can be valid, including from the one-past position.
    // Fold the evaluated signed expression only, then check the absolute slot.
    const index = this.cellIndex(node.ast?.node, node)
    if (index?.type === 'Literal' && Number.isSafeInteger(index.value) && !index.taint?.isTaintedRec)
      return this.cursorCell(cursor, index.value, index, state)
  }

  // a[i] writes exactly one cell even when i is not yet known. Reuse the
  // reference write model only for a complete, in-bounds set of targets.
  // An independent choice between identical numbers is not the same index.
  private indexTargets(scope: any, index: any, state: any): CTarget | undefined {
    if (config.makeAllCG || index?.vtype !== 'union') return
    const cursor = this.arrayCursors?.get(scope)
    const meta = scope?.ast?.node?._meta
    if (!cursor && (!meta?.isArray || scope.vtype !== 'object')) return
    const length = cursor?.length ?? Number(/^[^()[\]]+\[([1-9]\d*)\]$/.exec(meta.clang?.type)?.[1])
    if (!Number.isSafeInteger(length)) return
    const indices = integerChoices(index)
    if (!indices) return
    const array = cursor ? this.readArrayAlias(cursor.array, state) : scope
    const offsets = indices.map(n => (cursor?.offset ?? 0) + n)
    if (offsets.some(n => !Number.isSafeInteger(n) || n < 0 || n >= length)) return
    this.indexBindings ??= new WeakMap()
    let stored = this.indexBindings.get(index)
    const last = stored?.get(scope)
    if (last?.length === offsets.length && last.every((c, i) => c.scope === array && c.node.value === offsets[i])) return last
    const cells = offsets.map(n => ({
      scope: array, member: true,
      node: new PrimitiveValue(array.qid, '<index_' + n + '>', n, 'number', 'Literal', index.loc),
    }))
    if (cells.length === 1) return cells[0]
    const condition = this.indexConditions?.get(index)
    if (condition && indices.length === 2 && condition.yes === indices[0] && condition.no === indices[1])
      this.indexConditions?.set(cells, condition)
    if (!stored) {
      stored = new WeakMap()
      this.indexBindings.set(index, stored)
    }
    stored.set(scope, cells)
    return cells
  }

  getMemberValue(scope: any, node: any, state: any, filter: any = null): any {
    if (!filter && node?.vtype === 'union') {
      const targets = this.indexTargets(scope, node, state)
      if (targets) return Array.isArray(targets) ? this.readChoices(targets, state, node) : this.readLocation(targets, state)
    }
    const cell = this.cursorSubscript(scope, node, state)
    return cell ? super.getMemberValue(cell.scope, cell.node, state, filter) : super.getMemberValue(scope, node, state, filter)
  }

  saveVarInScopeRec(scope: any, node: any, value: any, state: any): any {
    if (value && node?.vtype === 'union') {
      const targets = this.indexTargets(scope, node, state)
      if (targets) return this.writeTarget(targets, value, state, node)
    }
    const cell = this.cursorSubscript(scope, node, state)
    return cell ? super.saveVarInScopeRec(cell.scope, cell.node, value, state) : super.saveVarInScopeRec(scope, node, value, state)
  }

  private readArrayAlias(value: any, state: any): any {
    const target = this.arrayStorage.get(value)
    if (!target) return value
    const current = this.getMemberValueNoCreate(target.scope, target.node, state)
    if (!current || typeof current !== 'object' || current.vtype === 'undefine') return value
    if (current !== value) this.arrayStorage.set(current, target)
    return current
  }

  override processIdentifier(scope: any, node: any, state: any): any {
    const value = super.processIdentifier(scope, node, state)
    if (this.languageId !== 'c' || !value || typeof value !== 'object' || config.makeAllCG) return value
    if (node._meta?.clangArrayDecay && this.types.isArray(this.types.typeOf(node))) {
      this.arrayStorage.set(value, { scope: this.getDefScope(scope, node), node })
    } else if (this.arrayStorage.has(value) && this.types.isPointer(this.types.typeOf(node))) {
      return this.readArrayAlias(value, state)
    }
    return value
  }

  /** `&x` 为标量/指针变量创建的地址值 */
  private addresses = new WeakSet<object>()

  /** 声明类型索引 */
  protected readonly types = new CTypeIndex(config.cgAlgo === 'SUMMARY')

  /** Language id reported to the entrypoint executor */
  protected readonly languageId: string = 'c'

  /** C struct, union and enum tags share a namespace distinct from ordinary identifiers. */
  protected override classScopeName(name: string | undefined): string | undefined {
    return this.languageId === 'c' && name ? `tag ${name}` : super.classScopeName(name)
  }

  /**
   * @param file - 文件名
   * @returns 是否为头文件
   */
  protected isHeaderFile(file: string): boolean {
    return file.endsWith('.h')
  }

  /**
   * @param file - 文件名
   * @returns 是否为源文件（编译单元）
   */
  protected isSourceFile(file: string): boolean {
    return file.endsWith('.c')
  }

  /**
   * @param fclos - 函数值
   * @returns 是否定义在头文件中
   */
  protected isHeaderDefinition(fclos: any): boolean {
    return this.isHeaderFile(String(fclos?.ast?.fdef?.loc?.sourcefile ?? ''))
  }

  /** 函数指针字段的回调汇总（--dumpAllCG） */
  protected callbacks = new CCallbackIndex(this.types)

  /** 当前函数体的控制流状态；每次函数调用独立 */
  private flow: ControlFlow = liveFlow()

  // Per compiler-resolved definition, collect direct *parameter stores as
  // the common checker visits them. A null value means the writes differ
  // or their values depend on the invocation.
  private readonly graphOutputs = new WeakMap<object, Map<number, number | null>>()

  /** A previously interpreted pointer store can change a later caller. */
  hasGraphOutputs(definition: object): boolean {
    return this.graphOutputs.has(definition)
  }

  /**
   * @param options - 分析选项
   */
  constructor(options: any) {
    const projectExecution = typeof options.projectExecution === 'function' ? options.projectExecution : undefined
    const checkerManager = projectExecution
      ? undefined
      : new CheckerManager(options, options.checkerIds, options.checkerPackIds, options.printers, BasicRuleHandler)
    super(checkerManager, options, projectExecution)
    this.enableNestedSourceLineIsolation = true
    this.options = options
    this.mainEntryPoints = []
    this.sourceScope = {
      complete: false,
      value: [],
    }
  }

  /**
   * 单文件预处理
   * @param source - 源代码
   * @param fileName - 文件名
   */
  async preProcess4SingleFile(source: any, fileName: any) {
    this.initTopScope()
    this.state = this.initState(this.topScope)
    await Parser.ensureInitialized(this.languageId)

    this.performanceTracker.start('preProcess.parseCode')
    const { options } = this
    options.sourcefile = fileName
    this.sourceCodeCache.set(fileName, source.split(/\n/))
    if (this.languageId === 'c' && config.rawClang) {
      const { withRawClangAsts } = require('../../../parser/c/raw-clang-store') as typeof import('../../../parser/c/raw-clang-store')
      this.uast = await withRawClangAsts(config.rawClang, [fileName], dir =>
        Parser.parseSingleFile(fileName, { ...options, cClangUastDir: dir }, this.sourceCodeCache))
      if (!this.uast) throw new Error(`Failed to load Clang UAST for ${fileName}`)
    } else {
      this.uast = Parser.parseSingleFile(fileName, options, this.sourceCodeCache)
    }
    this.performanceTracker.end('preProcess.parseCode')

    if (this.uast) {
      this.performanceTracker.start('preProcess.processModule')
      this.processModule(this.uast, fileName)
      this.performanceTracker.end('preProcess.processModule')
    }
  }

  /**
   * 预处理阶段：解析所有 C 源文件与头文件
   * @param dir - 项目目录
   */
  async preProcess(dir: any) {
    await this.scanModules(dir)
  }

  /**
   * @param dir - 项目目录
   */
  async scanModules(dir: any) {
    await Parser.ensureInitialized(this.languageId)

    this.performanceTracker.start('preProcess.parseCode')
    const astMap = await Parser.parseProject(dir, this.options, this.sourceCodeCache)
    this.performanceTracker.end('preProcess.parseCode')

    if (!astMap || Object.keys(astMap).length === 0) {
      handleException(
        null,
        '未找到 C 源文件',
        'find no target compileUnit of the project: no c file found in source path'
      )
      process.exitCode = ErrorCode.no_valid_source_file
      return
    }

    this.performanceTracker.start('preProcess.processModule')
    // Headers first so that a definition in a .c file wins over a header's
    // static inline or macro-generated duplicate.
    const filenames = Object.keys(astMap).sort((a, b) => Number(this.isSourceFile(a)) - Number(this.isSourceFile(b)))
    for (const filename of filenames) {
      const ast = astMap[filename]
      if (ast) this.processModule(ast, filename)
    }
    this.performanceTracker.end('preProcess.processModule')
  }

  /**
   * @param ast - CompileUnit
   * @param filename - 文件名
   * @returns 模块导出值
   */
  processModule(ast: any, filename: any) {
    if (!ast) {
      Statistics.fileIssues[filename] = 'Parsing Error'
      handleException(
        null,
        `CAnalyzer.processModule: ${filename} 解析失败`,
        `Error occurred in CAnalyzer.processModule: ${filename} parse error`
      )
      return
    }
    let m = this.topScope.context.modules.members.get(filename)
    if (m && typeof m === 'object') return m

    const moduleUnit = this.languageId === 'c' && ast.type === 'CompileUnit' ? cFileScopeNode(ast) : ast
    this.types.annotate(moduleUnit)
    this.callbacks.collect(moduleUnit, filename)
    const modClos = this.initModuleScope(ast, filename)
    this.importHeaderStatics(ast, modClos)
    this.topScope.context.modules.members.set(filename, modClos.getFieldValue('module.exports'))
    m = this.processModuleDirect(moduleUnit, filename, modClos)
    this.moduleScopes.set(filename, modClos)
    if (m && typeof m === 'object') {
      m.ast = ast
      this.topScope.context.modules.members.set(filename, m)
      this.fileManager[filename] = { uuid: m.uuid, astNode: m.ast.node }
    }
    return m
  }

  protected moduleScopeId(file: string): string {
    const prefix = file.substring(config.maindirPrefix?.length)
    const lastDotIndex = prefix.lastIndexOf('.')
    return lastDotIndex >= 0 ? prefix.substring(0, lastDotIndex) : prefix
  }

  /**
   * @param node - CompileUnit
   * @param file - 文件路径
   * @returns 模块 scope
   */
  override initModuleScope(node: any, file: any) {
    if (!file) return
    const sid = this.moduleScopeId(file)
    const modClos = new Scoped('<global>', {
      sid,
      parent: this.topScope,
      decls: {},
      ast: node,
    })
    modClos.ast.fdef = node
    ;(modClos as any)._this = modClos
    ;(modClos as any).isCModule = true

    // A source file and its same-stem header have different translation-unit identities.
    const mod = new ObjectValue(modClos.qid, { sid: 'module', parent: modClos, ast: node })
    modClos.value.module = mod
    const exp = new ObjectValue(modClos.qid, { sid: 'module.exports', parent: modClos, ast: node })
    mod.value.exports = exp
    modClos.value.exports = exp
    return modClos
  }

  /**
   * @param node - CompileUnit
   * @param filename - 文件名
   * @param modClos - 模块 scope
   * @returns 模块导出值
   */
  processModuleDirect(node: any, filename: any, modClos: any) {
    if (!node || node.type !== 'CompileUnit') {
      handleException(
        null,
        `节点类型应为 CompileUnit，但实际为 ${node?.type}`,
        `node type should be CompileUnit, but ${node?.type}`
      )
      return undefined
    }
    modClos = modClos || this.initModuleScope(node, filename)
    this.entry_fclos = modClos
    this.thisFClos = modClos

    const state = this.initState(modClos)
    // 每个编译单元从可达状态开始：解析错误恢复可能在文件顶层留下 return/break，
    // 它们不能让之后处理的文件整体被当作不可达代码跳过
    this.flow = liveFlow()
    this.processInstruction(modClos, node, state)

    if (this.checkerManager && this.checkerManager.checkAtEndOfCompileUnit) {
      this.checkerManager.checkAtEndOfCompileUnit(this, null, null, state, null)
    }
    return modClos.getFieldValue('module.exports')
  }

  /**
   * 文件级函数的链接：
   * - 非 static 函数具有外部链接，注册到 topScope 供其它文件调用；
   * - 头文件中的 static（inline）函数属于包含它的每个编译单元，由 importHeaderStatics 放入
   *   各 .c 的模块 scope；topScope 中只保留一份，供无法解析 #include 的编译单元回退使用；
   * - 同名函数在配置未决定的 #if 分支中各有一份定义时（`_meta.conditional`），
   *   调用处可能调用其中任意一个：保存为各定义的并集，而不是取第一个。
   * @param scope - 当前 scope
   * @param node - FunctionDefinition
   * @param state - 状态
   * @returns 函数值
   */
  override processFunctionDefinition(scope: any, node: any, state: any): any {
    const capture = node._meta?.cppLambda
    if (capture?.captureSemantics === 'scalar_snapshot' || capture?.captureSemantics === 'array_snapshot' || capture?.referenceParameters?.length) {
      const position = node.loc?.start
      const captured = Scope.createSubScope(`<capture_${position?.line}_${position?.column}_${++this.lambdaCaptureSequence}>`, scope, 'scope')
      for (const binding of capture.captures || []) {
        const value = this.processInstruction(scope, binding.value, state)
        // A copied pointer keeps its original target, even when the outer
        // variable is rebound. Reference captures resolve through the parent.
        const shareTarget = binding.pointer || binding.value._meta?.clangArrayCopy
        captured.setMemberValue(binding.name, shareTarget ? value : lodashCloneWithTag(value))
      }
      if (capture.capturesThis) captured._this = this.thisFClos
      return super.processFunctionDefinition(captured, node, state)
    }

    const name = node?.id?.name
    const previous = scope?.isCModule && name && node.body ? scope.getMemberValue?.(name) : undefined
    const fclos = super.processFunctionDefinition(scope, node, state)
    if (!scope?.isCModule || !name || !node.body || !fclos) return fclos
    const isStatic = (node.modifiers || []).includes('static')
    const inHeader = this.isHeaderFile(String(node.loc?.sourcefile ?? ''))
    let value = fclos
    if (previous && previous !== fclos && (node._meta?.conditional || definitionsOf(previous).some(isConditional))) {
      value = this.unionDefinitions(scope, name, [previous, fclos])
      scope.setMemberValue(name, value)
    }
    if (isStatic && !inHeader) return fclos
    const existing = this.topScope.value[name]
    if (!existing) {
      this.topScope.value[name] = value
    } else if (value !== fclos || (node._meta?.conditional && definitionsOf(existing).some(isConditional))) {
      this.topScope.value[name] = this.unionDefinitions(this.topScope, name, [existing, value])
    } else if (definitionsOf(existing).every((f: any) => this.isHeaderDefinition(f)) && !inHeader) {
      // .c 中的定义优先于头文件中的同名定义
      this.topScope.value[name] = value
    }
    return fclos
  }

  /**
   * @param scope - scope
   * @param name - 函数名
   * @param values - 函数值（可含已有的并集）
   * @returns 各定义的并集
   */
  private unionDefinitions(scope: any, name: string, values: any[]): any {
    const union = new UnionValue(undefined, undefined, `${scope.qid}.<union@def:${name}>`, undefined)
    for (const f of [...new Set(values.flatMap(definitionsOf))]) union.appendValue(f)
    return union
  }

  /**
   * 编译单元包含（直接或间接）的头文件中的 static 函数在该编译单元内可见。
   * @param ast - .c 文件的 CompileUnit
   * @param modClos - 模块 scope
   */
  private importHeaderStatics(ast: any, modClos: any): void {
    for (const header of ast?._meta?.includes || []) {
      const headerScope = this.moduleScopes.get(header)
      if (!headerScope) continue
      for (const key of Object.keys(headerScope._field || {})) {
        const value = headerScope.getMemberValue(key)
        const defs = definitionsOf(value)
        if (defs.length && defs.every((f: any) => (f.ast?.fdef?.modifiers || []).includes('static'))) {
          modClos.setMemberValue(key, value)
        }
      }
    }
  }

  override processUnaryExpression(scope: any, node: any, state: any): any {
    if (!config.makeAllCG && node.operator === '!' && node._meta?.clang?.kind === 'UnaryOperator') {
      const result = super.processUnaryExpression(scope, node, state)
      const truth = this.conditionalChoice(node.argument, result.argument, state)
      return truth === undefined ? result : this.logicalValue(scope, node, !truth)
    }
    // A built-in sign produces a value, never the storage of its operand.
    // Fold only safe signed ints and exactly integral float/double literals.
    // Preserve +/-0.0 as symbolic so we never discard a floating zero sign.
    const sign = node._meta?.clang
    const source = node.argument?._meta?.clang
    const signedInt = sign?.type === 'int' && /^(?:const )?int$/.test(source?.type)
    const realLiteral = source?.kind === 'FloatingLiteral' && sign?.type === source.type &&
      /^(?:float|double)$/.test(source.type) && node.argument.type === 'Literal'
    if ((node.operator === '+' || node.operator === '-') && sign?.kind === 'UnaryOperator' &&
        (signedInt || realLiteral) &&
        !config.makeAllCG && !state.einfo?.loop_stack?.length) {
      const symbolic = super.processUnaryExpression(scope, node, state)
      const operand: any = symbolic.argument
      const n = this.indexNumber(node.argument, operand)
      if (operand?.type !== 'Literal' || n === undefined || operand.taint?.isTainted ||
          this.isNumericTaint(operand)) return symbolic
      if (realLiteral && n === 0) return symbolic
      const value = node.operator === '-' && n !== 0 ? -n : n
      const id = (node.operator === '-' ? '<negative_' : '<positive_') + n + '>'
      return new PrimitiveValue(scope.qid, id, value, 'number', 'Literal', node.loc)
    }
    if (config.makeAllCG && (node.operator === '++' || node.operator === '--') &&
        state.einfo?.loop_stack?.length && node.argument?.type === 'Identifier') {
      const id = node.argument._meta?.clangDeclarationId
      if (id) (this.flow.uncertainWrites ??= new Set()).add(id)
    }
    // Clang represents built-in prefix and postfix updates with the same
    // UnaryOperator. Preserve the old value for i++ and commit exactly one write.
    const field = !config.makeAllCG && node._meta?.clangIntegerFieldUpdate && node.argument?.type === 'MemberAccess'
    const builtinUpdate = (node.operator === '++' || node.operator === '--') &&
      (node.argument?.type === 'Identifier' || field) && node._meta?.clang?.kind === 'UnaryOperator' &&
      !/\bvolatile\b/.test(integerTypeOf(node.argument))
    const pointerUpdate = builtinUpdate && !config.makeAllCG && node._meta.clang.type?.endsWith('*')
    const updateType = builtinUpdate ? integerTypeOf(node) : ''
    const integerUpdate = /^(?:unsigned )?(?:int|long|long long|short)$/.test(updateType)
    const loops = state.einfo?.loop_stack
    const bounded = !config.makeAllCG && loops?.length === 1 && this.flow?.exactLoop === loops[0]
    if ((pointerUpdate || integerUpdate) && (!loops?.length || bounded)) {
      // Capture the already evaluated receiver (including e.g. rows[i++]).
      // A second traversal here could update a different object's field.
      let location: CLocation | undefined
      const symbolic = field ? this.withLocations([node.argument], () => {
        const value = super.processUnaryExpression(scope, node, state)
        location = this.evaluatedLocation(node.argument, state)
        return value
      }) : super.processUnaryExpression(scope, node, state)
      if (field && !location?.member) return symbolic
      const current: any = symbolic.argument
      if (pointerUpdate) {
        const updated = this.shiftedCursor(scope, current, node.argument, node.operator === '++' ? 1 : -1)
        if (!updated) return symbolic
        this.saveVarInScope(scope, node.argument, updated, state, current)
        return node.isSuffix ? current : updated
      }
      if (current?.type !== 'Literal' || !Number.isSafeInteger(current.value) || current.taint?.isTaintedRec ||
          current.taint?.isTainted || this.isNumericTaint(current)) return symbolic
      let next = current.value + (node.operator === '++' ? 1 : -1)
      const proof = bounded && loops[0]._meta?.clangParameterLoop
      const wraps = proof?.down && updateType === 'unsigned int' && proof.id === node.argument._meta?.clangDeclarationId && next === -1
      if (wraps) {
        // The final n-- is evaluated even when it returns zero.
        const converted = convertInteger(next, { unsigned: true, bits: proof.bits })
        if (converted === undefined) return symbolic
        next = converted
      }
      // Only fold inside the range guaranteed even for a 16-bit int.
      if (!wraps && (next < (updateType.startsWith('unsigned') ? 0 : -32767) || next > 32767)) return symbolic
      const id = '<update_' + (node.argument.name ?? node.argument.property?.name) + '_' + node.loc?.start?.line + '_' + node.loc?.start?.column + '_' + next + '>'
      const updated = new PrimitiveValue(scope.qid, id, next, 'number', 'Literal', node.loc)
      if (wraps) (this.unsignedInts ??= new WeakSet()).add(updated)
      if (location) {
        this.writePointee(location, updated, state)
        if (!node.isSuffix) this.rememberLocation(node, location)
      } else this.saveVarInScope(scope, node.argument, updated, state, current)
      return node.isSuffix ? current : updated
    }
    if (node._meta?.clangPseudoDestructor) {
      this.processInstruction(scope, node.argument, state)
      return new VoidValue()
    }
    if (!node._meta?.clangDelete) return super.processUnaryExpression(scope, node, state)
    this.processInstruction(scope, node.argument, state)
    return new UndefinedValue()
  }

  /** GNU statement expressions yield their last value inside a local block scope. */
  override processSequence(scope: any, node: any, state: any): any {
    const deleting = node._meta?.clangDelete?.lowering === 'guarded_calls'
    const allocation = node._meta?.clangAllocation?.lowering
    if (!deleting && !node._meta?.gnuStatementExpression && !node._meta?.clangArrayCopy && !node._meta?.clangVector &&
        allocation !== 'initialized_storage' && allocation !== 'placement_constructor')
      return super.processSequence(scope, node, state)
    const start = node.loc?.start
    const block = Scope.createSubScope(`<statement_expression_${start?.line}_${start?.column}>`, scope, 'scope')
    const value = super.processSequence(block, node, state)
    return deleting || node._meta.clangStatementExpression?.yieldsValue === false ? new UndefinedValue() : value
  }

  // Values in the same scope are looked up by symbolic id. Two conversions
  // at different sites (or loop iterations) must not overwrite one another.
  private convertedScalar(scope: any, node: any, kind: string, value: number | boolean): any {
    return new PrimitiveValue(scope.qid, '<' + kind + '_' + value + '>', value,
      typeof value === 'boolean' ? 'boolean' : 'number', 'Literal', node.loc)
  }

  override processCastExpression(scope: any, node: any, state: any): any {
    const value = super.processCastExpression(scope, node, state)
    if (!config.makeAllCG && node._meta?.clangBooleanToInteger && value?.vtype === 'primitive' &&
        value.type === 'Literal' && typeof value.value === 'boolean' &&
        !value.taint?.isTainted && !value.taint?.isTaintedRec && !this.isNumericTaint(value))
      return this.convertedScalar(scope, node, 'bool_to_int', Number(value.value))
    const conversion = node._meta?.clangIntegerCast
    if (!config.makeAllCG && conversion) {
      const integer = convertInteger(integerCastOperand(node.expression, value), conversion)
      if (integer !== undefined) {
        if (value.type === 'Literal' && value.value === integer) return value
        const converted = this.convertedScalar(scope, node, 'integer_cast', integer)
        if (conversion.unsigned && integerTypeOf(node) === 'unsigned int')
          (this.unsignedInts ??= new WeakSet()).add(converted)
        return converted
      }
    }
    if (!config.makeAllCG && value?.type === 'BinaryExpression' && bytePointerSource(node)) {
      const path = elementSteps(node, value)
      if (path) {
        let current = path.base
        for (const step of path.steps) {
          current = this.shiftedCursor(scope, current, node, step)
          if (!current) return value
        }
        return current
      }
    }
    if (node._meta?.clangBooleanIndex) {
      const key = booleanIndex(value)
      if (key !== undefined) return this.convertedScalar(scope, node, 'bool_index', key)
    }
    const bits = node._meta?.clangSignedIndexBits
    if ((bits === 8 || bits === 16 || bits === 32) && value?.type === 'Literal' &&
        Number.isSafeInteger(value.value)) {
      const signed = Number(BigInt.asIntN(bits, BigInt(value.value)))
      if (signed === value.value) return value
      const converted = this.convertedScalar(scope, node, 'signed_index', signed)
      if (value.taint?.isTainted) converted.taint?.copyFrom(value.taint)
      return converted
    }
    if (node._meta?.clangIntegralToBoolean && value?.type === 'Literal' &&
        Number.isSafeInteger(value.value) && !value.taint?.isTaintedRec && !value.taint?.isTainted && !this.isNumericTaint(value))
      return this.convertedScalar(scope, node, 'integral_to_bool', value.value !== 0)
    return value
  }

  override processExpressionStatement(scope: any, node: any, state: any): any {
    const value = super.processExpressionStatement(scope, node, state)
    const bound = node._meta?.clangArrayBound
    if (bound) {
      // The storage is per invocation. Re-evaluating n at sizeof(a) after
      // n was reassigned would not recover the size at the declaration.
      const extents = this.flow.arrayExtents ??= new Map()
      extents.set(bound.declarationId + '/' + bound.dimension, lodashCloneWithTag(value))
    }
    return value
  }

  /**
   * 一般的 sizeof 和 alignof 不求值。Clang 标出的变长数组需要计算长度或执行操作数。
   * @param scope - 当前 scope
   * @param node - CallExpression
   * @param state - 状态
   * @returns 调用结果
   */
  override processCallExpression(scope: any, node: any, state: any): any {
    const callee = node?.callee
    if (node._meta?.clangNoexcept) return new UndefinedValue()
    if (node._meta?.clangTypeid) {
      if (node._meta.clangTypeid.evaluation === 'evaluated') this.processInstruction(scope, node.arguments[0], state)
      return new UndefinedValue()
    }
    if (node._meta?.clangBitCast) {
      return super.processUnaryExpression(scope, { ...node, type: 'UnaryExpression', operator: '__builtin_bit_cast', argument: node.arguments[0], isSuffix: false }, state)
    }
    if (node._meta?.clangStdSubscript) {
      const receiver = this.processInstruction(scope, callee.object, state)
      const argument = this.processInstruction(scope, node.arguments[0], state)
      const associative = node._meta.clangStdSubscript === 'map' || node._meta.clangStdSubscript === 'unordered_map'
      // The argument (including a temporary string construction) was evaluated
      // once. Use a disjoint key space even for names such as "constructor".
      const key = node._meta.clangStringKey
      const index = !associative ? argument : key === undefined ? this.cellIndex(node.arguments[0], argument) :
        new PrimitiveValue(scope.qid, '<map-key>', '<key:' + key + '>', 'string', 'Literal', node.loc)
      const write = this.indexedWrite
      this.rememberElement(node, receiver, index)
      if (write && write.call === node) {
        write.receiver = receiver
        write.index = index
      }
      const storage = usesReceiverElements(node) ? this.indexedElements(receiver) :
        this.getMemberValueNoCreate(receiver, { type: 'Identifier', name: node._meta.clangIndexedReference }, state)
      if (associative || node._meta.clangStdSubscript === 'vector') return this.readIndexedCell(storage, index, state)
      // A summarized string supplies the default character until that index is explicitly written.
      if (node._meta.clangStdSubscript === 'basic_string' && Object.prototype.hasOwnProperty.call(receiver.value || {}, stringContent.name) &&
          !Object.prototype.hasOwnProperty.call(storage?.value || {}, index?.value))
        return this.getMemberValueNoCreate(receiver, stringContent, state)
      return storage ? this.getMemberValue(storage, index, state) : new UndefinedValue()
    }
    if (node._meta?.clangVlaSize || node._meta?.clangSavedBounds) {
      // A type operand exposes its written bounds. An expression operand
      // still runs, but its array elements are not part of the size.
      const values: any[] = []
      if (node._meta.clangVlaSize) {
        for (const arg of node.arguments) {
          const value = this.processInstruction(scope, arg, state)
          if (node._meta.clangVlaSize === 'type') values.push(value)
        }
      }
      for (const bound of node._meta.clangSavedBounds || [])
        values.push(this.flow.arrayExtents?.get(bound.declarationId + '/' + bound.dimension))
      const bytes = new PrimitiveValue(scope.qid, '<sizeof>', null, 'number', 'Literal', node.loc)
      if (values.some(value => value?.taint?.isTaintedRec)) {
        bytes.taint?.mergeFrom(values)
        for (const value of values) if (value?.taint?.hasTags()) bytes.taint?.mergeTracesFrom(value.taint)
      }
      return this.propagateNumeric(bytes, values)
    }
    if (callee?.type === 'Identifier' && (COMPILE_TIME_OPERATORS.has(callee.name) ||
        (callee.name === '__alignof' && node._meta?.clang?.kind === 'UnaryExprOrTypeTraitExpr'))) {
      const bytes = callee.name === 'sizeof' && !config.makeAllCG ? node._meta?.clangSizeBytes : undefined
      return new PrimitiveValue(scope.qid, `<${callee.name}>`, bytes ?? null, 'number', 'Literal', node.loc)
    }
    const result = super.processCallExpression(scope, node, state)
    if (config.makeAllCG) {
      // An unknown pointee is represented by its pointer's last stored
      // value. Passing the pointer to another function can invalidate it.
      const external = callee?._meta?.cFamilySymbol?.library
      const definition = result?.type === 'FunctionCall' && result.ast?.node === node && result.callee?.ast?.fdef
      const outputs = definition ? this.graphOutputs.get(definition) : undefined
      if (this.flow.pointerStores || external || outputs) {
        for (let i = 0; i < (node.arguments?.length || 0); i++) {
          const arg = stripCasts(node.arguments[i])
          const stored = arg?.type === 'Identifier' && this.flow.pointerStores?.get(arg._meta?.clangDeclarationId)
          if (stored) stored.escaped = true
          if ((external || outputs?.has(i)) && arg?.type === 'ReferenceExpression' &&
              !node.arguments[i]._meta?.clangReadOnlyPointee) {
            this.invalidateGraphLiteral(scope, stripCasts(arg.argument), state, outputs?.get(i))
          }
        }
      }
      this.reportCallbackTargets(scope, node, state)
    }
    if (callee?.type === 'Identifier' && NUMERIC_CONVERSIONS.has(callee.name)) {
      // 整数无法携带命令/路径/SQL/格式串注入，但仍由输入决定：保留为数值污点，供长度类 sink 使用
      if (!result?.taint?.isTaintedRec || typeof result !== 'object') {
        return new PrimitiveValue(scope.qid, `<${callee.name}>`, null, 'number', 'Literal', node.loc)
      }
      this.markNumeric(result)
      return result
    }
    return result
  }

  resolveParameterCallbacks(callee: any, formal: any, owner: any): any[] {
    const targets: any[] = []
    for (const candidate of this.callbacks.invokedParameter(callee, formal, owner)) {
      for (const fn of this.callbackDefinitions(candidate)) {
        if (fn.ast?.fdef?.type === 'FunctionDefinition') targets.push(fn)
      }
    }
    return targets
  }

  hasResolvedVariableCallback(callee: any, formal: any): boolean {
    for (const candidate of this.callbacks.candidatesForFormal(callee, formal)) {
      if (this.callbackDefinitions(candidate).length) return true
    }
    return false
  }

  protected callbackDefinitions({ name, file }: { name: string; file: string }): any[] {
    return definitionsOf(this.moduleScopes.get(file)?.value?.[name] ?? this.topScope.value[name])
  }

  /**
   * 完整调用图：通过函数指针字段的调用（`x->f(...)`），把汇总中写入该字段的每个函数
   * 报告给调用图 checker。只记录调用边，不执行候选函数，污点分析不受影响。
   * @param scope - 当前 scope
   * @param node - CallExpression
   * @param state - 状态
   */
  private reportCallbackTargets(scope: any, node: any, state: any): void {
    if (!this.checkerManager?.checkAtFunctionCallBefore) return
    for (const candidate of this.callbacks.candidatesFor(node?.callee)) {
      for (const fclos of this.callbackDefinitions(candidate)) {
        this.checkerManager.checkAtFunctionCallBefore(this, scope, node, state, {
          fclos,
          pcond: state.pcond,
          entry_fclos: this.entry_fclos,
          einfo: state.einfo,
          state,
          analyzer: this,
          ainfo: this.ainfo,
        })
      }
    }
  }

  /**
   * @param value - 值
   * @returns 是否只携带数值污点（atoi 等转换的结果及其算术运算）
   */
  isNumericTaint(value: any): boolean {
    return !!value && typeof value === 'object' && value.cNumericTaint === true
  }

  /**
   * @param value - 标记为数值污点的值
   */
  markNumeric(value: any): void {
    if (value && typeof value === 'object') value.cNumericTaint = true
  }

  /**
   * 算术结果：所有带污点的操作数都是数值污点时，结果仍是数值污点
   * @param result - 运算结果
   * @param operands - 操作数
   * @returns result
   */
  private propagateNumeric(result: any, operands: any[]): any {
    const tainted = operands.filter((v) => v?.taint?.isTaintedRec)
    if (tainted.length > 0 && tainted.every((v) => this.isNumericTaint(v))) this.markNumeric(result)
    return result
  }

  /**
   * @param node - 表达式
   * @returns 声明类型
   */
  cTypeOf(node: any): any {
    return this.types.typeOf(node)
  }

  /**
   * @param scope - scope
   * @param sid - 名称
   * @param node - 产生该值的节点
   * @returns 不带污点的新值
   */
  newCValue(scope: any, sid: string, node: any): any {
    return new ObjectValue(scope.qid, { sid, parent: scope, ast: node })
  }

  /**
   * 库函数写入输出参数：`*p` 形式的目标按指针模型写入被指向的位置
   * @param scope - scope
   * @param target - 位置（Identifier / MemberAccess / DereferenceExpression）
   * @param value - 值
   * @param state - 状态
   */
  writeCLocation(scope: any, target: any, value: any, state: any): void {
    // The external call has already evaluated its arguments. An output
    // written through a pointer updates the array, not the pointer variable.
    const storage = this.arrayStorage.get(this.outputArguments?.find(arg => arg.node === target)?.value)
    if (storage) {
      this.writePointee(storage, value, state)
      return
    }
    if (target?.type === 'DereferenceExpression') {
      const pointerNode = stripCasts(target.argument)
      const pointerValue = this.processInstruction(scope, pointerNode, state)
      const pointee = pointerValue && typeof pointerValue === 'object' ? this.pointees.get(pointerValue) : undefined
      if (pointee) this.writePointee(pointee, value, state)
      else if (isLocation(pointerNode)) this.saveVarInScope(scope, pointerNode, value, state)
      return
    }
    this.saveVarInScope(scope, target, value, state)
  }

  private readLocation(loc: CLocation, state: any): any {
    return loc.member ? this.readIndexedCell(loc.scope, loc.node, state) :
      this.processInstruction(loc.scope, loc.node, state)
  }

  private previousChoice(value: any, targets: CLocation[], index: number, readAlternatives?: any[], depth = 0): any {
    const last = this.possibleWrites.get(value)
    if (!last) return value
    const selected = readAlternatives !== undefined
    if (last.targets === targets && last.index === index) return selected ? last.written : last.untouched
    const guard = this.indexConditions?.get(targets)
    const prior = this.indexConditions?.get(last.targets)
    if (!guard || !prior) return value
    const before = last.targets[last.index], now = targets[index]
    if (before.scope !== now.scope || before.node.value !== now.node.value) return value
    // Cell 0 belongs to the true arm. Reads select that cell, while a
    // write preserves its previous contents only on the opposite arm.
    const oldArm = impliedArm(prior, guard, selected === (index === 0))
    if (oldArm === (last.index === 0)) return last.written
    // For a[i]=x; a[j]=y; read(a[i]), the j store can contribute y,
    // but its untouched side still refers to the earlier i store. Carry
    // the read condition through that side only. At the depth limit keep
    // the complete remaining union rather than dropping any candidates.
    if (readAlternatives && depth < 4 && this.possibleWrites.has(last.untouched) && integerChoices(value)) {
      if (oldArm === undefined) readAlternatives.push(last.written)
      return this.previousChoice(last.untouched, targets, index, readAlternatives, depth + 1)
    }
    return oldArm === undefined ? value : last.untouched
  }

  protected readChoices(cells: CLocation[], state: any, node: any): any {
    const alternatives: any[] = []
    const current = cells.map((cell, index) => {
      const value = this.readLocation(cell, state)
      // Reading the same reference after r=v yields v in each selected
      // branch. An intervening store replaces the merged object.
      return this.previousChoice(value, cells, index, alternatives)
    })
    current.push(...alternatives)
    if (current.every(v => v === current[0])) return current[0]
    const union = new UnionValue(undefined, undefined, '<reference-read:' + ++this.referenceSequence + '>', node.ast?.node ?? node)
    for (const value of current) union.appendValue(value)
    return union
  }

  protected writeTarget(target: CTarget, value: any, state: any, node: any): void {
    if (!Array.isArray(target)) return this.writePointee(target, value, state)
    // An unknown predicate makes each distinct target a possible write.
    // Snapshot the old contents before updating any of the destinations.
    const writes = target.map((cell, index) => {
      const before = this.readLocation(cell, state)
      // For r=v1 followed by r=v2 the untouched branch still has its
      // original contents. Do not leave v1 at both possible locations.
      const untouched = this.previousChoice(before, target, index)
      const merged = new UnionValue(undefined, undefined, '<reference-write:' + ++this.referenceSequence + ':' + index + '>', node.ast?.node ?? node)
      merged.appendValue(untouched)
      merged.appendValue(value)
      this.possibleWrites.set(merged, { targets: target, index, untouched, written: value })
      return merged
    })
    target.forEach((cell, index) => this.writePointee(cell, writes[index], state))
  }

  private writePointee(location: CLocation, value: any, state: any): void {
    if (!state?.brs) state = this.flow?.argumentArms?.get(location) ?? state
    if (location.member) {
      if (state?.brs) state.br_index = 0
      this.saveVarInScopeRec(location.scope, location.node, value, state)
    } else {
      this.saveVarInScope(location.scope, location.node, value, state)
    }
  }

  /**
   * 未初始化的结构体/数组局部变量按空聚合对象初始化，使 `p.inner.v = x`、`g[1][0] = x`
   * 这类多级写入能落到同一对象上（引擎对 uninit 值不会逐级创建子对象）。
   * @param scope - 当前 scope
   * @param node - VariableDeclaration
   * @param state - 状态
   * @returns 变量值
   */
  override processVariableDeclaration(scope: any, node: any, state: any): any {
    const storage: string[] = node._meta?.storage || []
    if (scope?.isCModule && storage.includes('extern') && !node.init) {
      // `extern T x;` 只是声明：读写都应落到定义处（topScope 中的全局变量）
      return new UndefinedValue()
    }
    // 非 static 的文件级变量具有外部链接，存放在 topScope 供所有文件共享
    const target = scope?.isCModule && !storage.includes('static') ? this.topScope : scope
    if (target !== scope && this.topScope.value[node.id?.name] && !node.init) {
      return this.topScope.value[node.id.name]
    }
    if (!node.init && !node._meta?.isParameter && isAggregateType(node.varType)) {
      const init = { type: 'ObjectExpression', properties: [], loc: node.loc, _meta: { aggregateName: node.id?.name } }
      return super.processVariableDeclaration(target, { ...node, init }, state)
    }
    const init = this.types.keyInitializer(node.init, node.varType)
    // 存放在 topScope 的变量，其初始化器仍按本编译单元的名字解析（如 `{ my_static_fn }`），
    // 否则本文件的 static 函数/变量在 topScope 中找不到
    const declared = target !== scope && init ? { ...node, init: this.processInstruction(scope, init, state) } : { ...node, init }
    const value = super.processVariableDeclaration(target, declared, state)
    // `struct S b = a;`：b 是 a 的副本，而不是同一个对象
    if (init && init.type !== 'ObjectExpression' && !init._meta?.clangTrivialCopy &&
        !node.varType?._meta?.clangReference && this.types.isStruct(node.varType)) {
      const copy = this.copyAggregate(value, node.varType, target)
      if (copy !== value) this.saveVarInCurrentScope(target, node.id, copy, state)
      return copy
    }
    return value
  }

  // NewExpression also occurs in arguments and returns. Take a snapshot of
  // the evaluated object here, without bypassing the common expression hooks.
  override buildNewObject(fdef: any, fclos: any, state: any, node: any, scope: any, callInfo: any): any {
    if (!config.makeAllCG && !config.miniSaveContextEnvironment && node?.type === 'NewExpression' &&
        node._meta?.clangTrivialCopy && callInfo?.callArgs?.args?.length === 1) {
      const source = callInfo.callArgs.args[0].value
      // Clang has proved that every field is scalar, so there are no nested
      // arrays or records to clone. Pointer fields still refer to their owners.
      if (source?.vtype === 'object' && !this.addresses.has(source))
        return this.copyAggregate(source, undefined, scope)
    }
    return super.buildNewObject(fdef, fclos, state, node, scope, callInfo)
  }

  /**
   * struct 按值复制：每个字段是独立的存储，嵌套 struct 与数组成员递归复制，
   * 指针成员只复制指针值（仍指向同一被指对象）。
   * @param value - 源对象
   * @param type - 声明类型
   * @param scope - 新对象所在 scope
   * @param depth - 递归深度
   * @returns 副本；不是对象值时原样返回
   */
  private copyAggregate(value: any, type: any, scope: any, depth = 0): any {
    if (!value || typeof value !== 'object' || value.vtype !== 'object' || depth > 16 || this.addresses.has(value)) {
      return value
    }
    const fieldTypes = this.types.fieldsOf(type)
    const elementType = this.types.isArray(type) ? this.types.elementOf(type) : undefined
    // A source and a snapshot can live in the same frame. Reusing its sid
    // makes both objects share a store key, so clearing one clears the other.
    const sid = config.makeAllCG ? value.sid : '<aggregate_copy_' + ++this.aggregateSequence + '>'
    const copy = new ObjectValue(scope.qid, { sid, parent: scope })
    if (value.taint?.isTainted) copy.taint?.copyFrom(value.taint)
    const keys = new Set<string>([
      ...Object.keys(value._field || {}),
      ...(value.members ? [...value.members.keys()] : []),
    ])
    for (const key of keys) {
      const member = value.getMemberValue(key)
      const memberType = fieldTypes ? fieldTypes.get(key) : elementType
      const byValue = memberType && (this.types.isStruct(memberType) || this.types.isArray(memberType))
      // 成员副本放在外层副本之下：同一行的嵌套初始化列表 sid 相同（`<object_行_行>`），
      // 若与外层副本同处一个 scope，二者 qid 冲突，成员值会丢失
      copy.setMemberValue(key, byValue ? this.copyAggregate(member, memberType, copy, depth + 1) : member)
    }
    return copy
  }

  /**
   * 按值传递的 struct 形参是实参的副本：被调函数修改形参不影响调用方。
   * @param fscope - 被调函数 scope
   * @param params - 形参
   * @param state - 状态
   * @param node - 调用节点
   */
  protected override onParamsBound(fscope: any, params: any[], state: any, node: any): void {
    super.onParamsBound(fscope, params, state, node)
    if (this.languageId === 'c' && !config.makeAllCG) {
      for (const bound of state.callInfo?.boundCall?.params || []) {
        const storage = this.arrayStorage.get(bound.value)
        const param = params[bound.index]
        if (!storage || !param?.id || !this.types.isPointer(param.varType)) continue
        const local = this._getMemberValueDirect(fscope, param.id, state, false, 0, new Set())
        if (local && typeof local === 'object') this.arrayStorage.set(local, storage)
      }
    }
    for (const param of params || []) {
      if (!param?.id || param.varType?._meta?.clangReference || !this.types.isStruct(param.varType)) continue
      const value = this._getMemberValueDirect(fscope, param.id, state, false, 0, new Set())
      const copy = this.copyAggregate(value, param.varType, fscope)
      if (copy !== value) this.saveVarInCurrentScope(fscope, param.id, copy, state)
    }
  }

  /**
   * 多级下标写入（`g[1][0] = x`）前先物化中间层对象，否则写入落在临时值上丢失。
   * @param scope - 当前 scope
   * @param node - AssignmentExpression
   * @param state - 状态
   * @returns 赋值结果
   */
  // Fold only the observed operands of built-in integer arithmetic. An
  // expression may still carry a label, depend on a joined write or originate
  // in a sampled loop. In those cases leave its symbolic value untouched.
  private smallIntResult(node: any, value: any, state: any): number | undefined {
    const loops = state.einfo?.loop_stack
    if (config.makeAllCG || !this.flow || (loops?.length && (loops.length !== 1 || loops[0] !== this.flow.exactLoop)) || this.flow.optionalWrites ||
        !/^(?:unsigned )?(?:int|long|long long)$/.test(integerTypeOf(node)) || value?.type !== 'BinaryExpression' ||
        value.taint?.isTaintedRec || value.taint?.isTainted || this.isNumericTaint(value)) return
    const compound = node._meta.clang.kind === 'CompoundAssignOperator'
    if (!compound && node._meta.clang.kind !== 'BinaryOperator') return
    const right = compound ? node.cOriginalRight : node.right
    const type = integerTypeOf(node)
    const unsigned = type.startsWith('unsigned')
    const lhs = integerTypeOf(node.left).replace(/^const /, '')
    const rhs = integerTypeOf(right).replace(/^const /, '')
    // Require a type witness for the result. Allow small promoted operands
    // only where their conversion leaves the actual integer unchanged.
    const promoted = (t: string) => /^(?:(?:signed |unsigned )?char|(?:unsigned )?short)$/.test(t)
    if (lhs !== type && (compound || type !== 'int' || !promoted(lhs))) return
    if (rhs !== type && rhs !== 'int' && !promoted(rhs)) return
    const precise = (expr: any, operand: any) => {
      if (operand?.type !== 'Literal' || operand.value < 0 && integerTypeOf(expr).includes('unsigned') ||
          operand.taint?.isTainted || operand.taint?.isTaintedRec || this.isNumericTaint(operand)) return false
      const writes = this.flow.uncertainWrites
      if (!writes?.size) return true
      const key = this.graphLocation(expr)
      return !writes.has(expr._meta.clangDeclarationId) && (!key || !writes.has(key)) &&
        !writes.has(expr.object?._meta?.clangDeclarationId) && expr.type !== 'DereferenceExpression'
    }
    if (!precise(node.left, value.left) || !precise(right, value.right)) return
    if ((compound ? node.operator.slice(0, -1) : node.operator) !== value.operator) return
    return this.smallArithmetic(value.operator, this.indexNumber(node.left, value.left), this.indexNumber(right, value.right), unsigned)
  }

  protected override compoundAssignmentResult(node: any, value: BinaryExprValue, state: any): any {
    const n = this.smallIntResult(node, value, state)
    return n === undefined ? value : new PrimitiveValue(value.qid, '<int_' + n + '>', n, 'number', 'Literal', node.loc)
  }

  override processAssignmentExpression(scope: any, node: any, state: any): any {
    // C++17 sequences a compound assignment's RHS before evaluating its target.
    // This is also a permitted evaluation order for compiler-produced C expressions.
    if (node?._meta?.clang?.kind === 'CompoundAssignOperator') {
      const right = this.processInstruction(scope, node.right, state)
      const step = !config.makeAllCG && node._meta.clang.type?.endsWith('*') &&
        (node.operator === '+=' || node.operator === '-=')
      node = { ...node, cOriginalRight: node.right, right: step ? this.cellIndex(node.right, right) : right }
    }
    // The shared evaluator reads the old element and later resolves its
    // location again. Freeze a changing subscript for both operations, after
    // the RHS, and keep the original UAST intact for subsequent executions.
    if (node?.left?.type === 'MemberAccess') {
      let target = node.left
      while (target?.type === 'MemberAccess') {
        if (target.computed && target._meta?.clang?.kind === 'ArraySubscriptExpr' &&
            target.property?.type !== 'Literal' && (target !== node.left || target.property?.type !== 'Identifier')) break
        target = target.object
      }
      if (target?.type === 'MemberAccess') {
        const right = this.processInstruction(scope, node.right, state)
        const freeze = (member: any): any => {
          if (member?.type !== 'MemberAccess') return member
          const object = freeze(member.object)
          const property = member.computed && member.property?.type !== 'Literal'
            ? this.processInstruction(scope, member.property, state) : member.property
          return { ...member, object, property }
        }
        node = { ...node, left: freeze(node.left), right }
      }
    }
    const compoundPointer = !config.makeAllCG && node?._meta?.clang?.kind === 'CompoundAssignOperator' &&
      node.left?.type === 'DereferenceExpression'
    if ((compoundPointer || this.indirectField(node?.left) || node?.left?._meta?.clangIndexedReference || node?.left?._meta?.clangStoragePath ||
         node?.left?._meta?.clangArrayResult || node?.left?._meta?.clangLvalueCall) &&
        supportsIndexedAssignment(node.operator)) {
      // The read has already evaluated the pointer or call. Write back to
      // the observed location, even for *next(&a[i++]) += n.
      const previous = this.indexedWrite
      this.indexedWrite = { call: node.left }
      try {
        return super.processAssignmentExpression(scope, node, state)
      } finally {
        this.indexedWrite = previous
      }
    }
    if (node?.left?.type === 'DereferenceExpression' && node.operator === '=') {
      return this.assignThroughPointer(scope, node, state)
    }
    if (node?.left?.type === 'MemberAccess' && node.left.object?.type === 'MemberAccess') {
      this.materializeMember(scope, node.left.object, state)
    }
    const value = super.processAssignmentExpression(scope, node, state)
    // Retain the exact value saved and reported by the shared evaluator.
    if (!config.makeAllCG && (node.operator === '+=' || node.operator === '-=') &&
        node.left?.type === 'Identifier' && node._meta?.clang?.kind === 'CompoundAssignOperator' &&
        node._meta.clang.type?.endsWith('*') && value?.right?.type === 'Literal' &&
        Number.isSafeInteger(value.right.value) && !value.right.taint?.isTaintedRec) {
      this.shiftedCursor(scope, value.left, node.left, node.operator === '+=' ? value.right.value : -value.right.value, value)
    }
    if (config.makeAllCG && node.operator === '=') {
      const left = node.left
      if (left?.object?.type === 'ThisExpression' && left.property?._meta?.clangDeclarationId)
        (this.flow.receiverWrites ??= new Set()).add(left.property._meta.clangDeclarationId)
      if (this.flow.optionalWrites || this.flow.uncertainWrites) {
        const key = this.graphLocation(left)
        if (key) {
          this.flow.optionalWrites?.add(key)
          this.flow.uncertainWrites?.delete(key)
        }
      }
    }
    // `b = a;`（struct 类型）：复制而不是让 b 与 a 共享对象
    const leftType = node?.operator === '=' ? this.types.typeOf(node.left) : undefined
    if (leftType && this.types.isStruct(leftType) && isLocation(node.left)) {
      const copy = this.copyAggregate(value, leftType, scope)
      if (copy !== value) this.saveVarInScope(scope, node.left, copy, state)
      return copy
    }
    return value
  }

  /**
   * `*p = v`：写入 p 所指向的存储位置。位置由 `&x` 产生的地址值确定，
   * 多级解引用（`**r = v`）逐级读取中间指针的当前值。
   * @param scope - 当前 scope
   * @param node - AssignmentExpression，left 为 DereferenceExpression
   * @param state - 状态
   * @returns 写入的值
   */
  private assignThroughPointer(scope: any, node: any, state: any): any {
    let value = this.processInstruction(scope, node.right, state)
    if (!value || typeof value !== 'object') {
      value = new PrimitiveValue(scope.qid, `<literal_${value}>`, value, null, 'Literal', node.right?.loc)
    }
    // In *(T *)(bytes + n * sizeof(T)), the outer cast defines the unit
    // of the store. Preserve it for evaluation, including a postfix n++.
    const pointerNode = !config.makeAllCG && bytePointerSource(node.left.argument)
      ? node.left.argument : stripCasts(node.left.argument)
    if (config.makeAllCG && pointerNode?.type === 'Identifier' && pointerNode._meta?.clangDeclarationId) {
      const def = state.callstack?.[state.callstack.length - 1]?.ast?.fdef
      const index = def?.parameters?.findIndex((param: any) =>
        param.id?._meta?.clangDeclarationId === pointerNode._meta.clangDeclarationId)
      if (index >= 0) {
        const writes = this.graphOutputs.get(def) ?? new Map<number, number | null>()
        const constant = foldConstant(node.right) ?? null
        writes.set(index, writes.has(index) && writes.get(index) !== constant ? null : constant)
        this.graphOutputs.set(def, writes)
      }
    }
    const pointerValue = this.processInstruction(scope, pointerNode, state)
    const pointee = this.pointees.get(pointerValue) ?? this.arrayPointee(pointerValue, pointerNode, state)
    value = SourceLine.addSrcLineInfo(value, node, node.loc?.sourcefile, 'Var Pass:', AstUtil.prettyPrintAST(node.left))
    const leftType = this.types.typeOf(node.left)
    if (
      leftType &&
      this.types.isStruct(leftType) &&
      !this.addresses.has(pointerValue) &&
      pointerValue?.vtype === 'object'
    ) {
      // `*ps = b`：struct 的存储就是被指对象，逐字段覆盖其内容
      const copy = this.copyAggregate(value, leftType, scope)
      if (copy !== pointerValue && copy?.vtype === 'object') {
        const keys = new Set<string>([
          ...Object.keys(copy._field || {}),
          ...(copy.members ? [...copy.members.keys()] : []),
        ])
        for (const key of keys) pointerValue.setMemberValue(key, copy.getMemberValue(key))
        return pointerValue
      }
    }
    if (pointee) {
      this.writePointee(pointee, value, state)
    } else if (!this.addresses.has(pointerValue) && isLocation(pointerNode)) {
      // 指向未知存储（参数、堆）：引擎中指针与被指内容是同一个值，写入指针变量本身
      this.saveVarInScope(scope, pointerNode, value, state)
      if (config.makeAllCG && pointerNode.type === 'Identifier' && pointerNode._meta?.clangDeclarationId) {
        (this.flow.pointerStores ??= new Map()).set(pointerNode._meta.clangDeclarationId, { value, escaped: false })
      }
    }
    return value
  }

  private addressOfLocation(scope: any, target: any, location: CLocation, fresh: boolean): any {
    // Repeated calls can evaluate the same &obj->field at different
    // receivers. A shared store key would redirect previously saved pointers.
    const suffix = fresh ? '#' + ++this.addressSequence : ''
    const address = new ObjectValue(scope.qid, { sid: `&${AstUtil.prettyPrintAST(target)}${suffix}`, parent: scope })
    this.pointees.set(address, location)
    this.addresses.add(address)
    return address
  }

  /**
   * `&x`：标量/指针变量的地址是独立于 x 当前值的地址值，记录它指向的位置；
   * struct/数组（以及类型未知时）的存储就是其对象本身，沿用对象引用。
   * @param scope - 当前 scope
   * @param node - ReferenceExpression
   * @param state - 状态
   * @returns 地址值
   */
  override processReferenceExpression(scope: any, node: any, state: any): any {
    const target = stripCasts(node?.argument)
    // In (&object)->field the built-in address is immediately consumed.
    // An external record may lack a local type definition; its value is the
    // receiver even then. Preserve standalone addresses and overloaded &.
    if (!config.makeAllCG && node._meta?.clangDirectReceiver && target?.type === 'Identifier' &&
        target === node.argument) return this.processInstruction(scope, target, state)
    // Built-in &*p preserves the pointer, including its current array offset.
    // Reading *p here would replace that location with its current contents.
    // C++ overloaded operators are calls and must still execute.
    if (!config.makeAllCG && node._meta?.clang?.kind === 'UnaryOperator' &&
        target === node.argument && target?.type === 'DereferenceExpression' &&
        target._meta?.clang?.kind === 'UnaryOperator')
      return this.processInstruction(scope, target.argument, state)
    if (!config.makeAllCG && node._meta?.clang?.kind === 'UnaryOperator' && target === node.argument &&
        target?.type === 'CallExpression' && (target._meta?.clangLvalueCall || target._meta?.clangArrayResult ||
          target._meta?.clangIndexedReference || target._meta?.clangStoragePath)) {
      return this.withLocations([target], () => {
        const value = this.processInstruction(scope, target, state)
        const loc = this.evaluatedLocation(target, state)
        if (!loc) return value
        if (loc.member && loc.node.type === 'Literal' && Number.isSafeInteger(loc.node.value) && !loc.node.taint?.isTaintedRec) {
          const ptr = this.shiftedCursor(scope, loc.scope, node, loc.node.value)
          if (ptr) return ptr
        }
        return this.addressOfLocation(scope, target, loc, true)
      })
    }
    const targetType = this.types.typeOf(target)
    let location: CLocation = { scope, node: target }
    const arrayElement = !config.makeAllCG && node._meta?.clang?.kind === 'UnaryOperator' &&
      target === node.argument && target?.computed && target._meta?.clang?.kind === 'ArraySubscriptExpr'
    const field = !config.makeAllCG && node._meta?.clang?.kind === 'UnaryOperator' &&
      target === node.argument && !target?.computed && target?._meta?.clang?.kind === 'MemberExpr' &&
      targetType && !this.types.isStruct(targetType) && !this.types.isArray(targetType)
    if ((this.languageId === 'c' || arrayElement || field) && target?.type === 'MemberAccess') {
      // &a[f()] evaluates a and f() once. Dereferencing that address later
      // reads the current element of the captured array, even if a was rebound.
      const receiver = this.processInstruction(scope, target.object, state)
      const property = target.computed ? this.processInstruction(scope, target.property, state) : target.property
      const key = arrayElement ? this.cellIndex(target.property, property) : property
      if (arrayElement && key?.type === 'Literal' && Number.isSafeInteger(key.value) && !key.taint?.isTaintedRec) {
        const pointer = this.shiftedCursor(scope, receiver, node, key.value)
        if (pointer) return pointer
      }
      location = { scope: receiver, node: key, member: true }
    }
    if (isLocation(target) && (node._meta?.clangHeapReference ||
        targetType && !this.types.isStruct(targetType) && !this.types.isArray(targetType))) {
      return this.addressOfLocation(scope, target, location, !!location.member && !config.makeAllCG)
    }
    if (location.member) {
      const member = this.processMemberAccess(scope, { ...target, object: location.scope, property: location.node }, state)
      node = { ...node, argument: member }
    }
    const value = super.processReferenceExpression(scope, node, state)
    if (value && typeof value === 'object' && isLocation(target)) {
      this.pointees.set(value, location)
    }
    return value
  }

  /**
   * @param scope - 当前 scope
   * @param member - MemberAccess 节点
   * @param state - 状态
   */
  private materializeMember(scope: any, member: any, state: any): void {
    if (member.object?.type === 'MemberAccess') this.materializeMember(scope, member.object, state)
    const existing = this.getMemberValueNoCreate(scope, member, state)
    if (existing && !['undefine', 'uninitialized', 'symbol'].includes(existing.vtype)) return
    const obj = new ObjectValue(scope.qid, { sid: AstUtil.prettyPrintAST(member), parent: scope })
    this.saveVarInScope(scope, member, obj, state)
  }

  /**
   * 当前路径不可达（return/break/continue/goto 之后）时跳过语句，直到 goto 的目标标签。
   * @param scope - 当前 scope
   * @param node - 指令
   * @param state - 状态
   * @param prePostFlag - 前/后处理标记
   * @returns 指令结果
   */
  override processInstruction(scope: any, node: any, state: any, prePostFlag?: any): any {
    const { flow } = this
    if (
      flow.dead &&
      node &&
      typeof node === 'object' &&
      !node.vtype &&
      !Array.isArray(node) &&
      !HOISTED.has(node.type) &&
      !containsLabel(node, flow.pending)
    ) {
      return new UndefinedValue()
    }
    return super.processInstruction(scope, node, state, prePostFlag)
  }

  /**
   * 当前路径以 return/break/continue/goto 结束
   * @param kind - 种类
   * @param label - goto 目标
   */
  private abrupt(kind: Abrupt, label?: string): void {
    this.flow.dead = true
    this.flow.reasons = new Set([kind])
    if (label) this.flow.pending.add(label)
  }

  /**
   * @param scope - 当前 scope
   * @param node - YieldExpression
   * @param state - 状态
   * @returns 返回值
   */
  override processYieldExpression(scope: any, node: any, state: any): any {
    if (!node._meta?.clangSuspension) return super.processYieldExpression(scope, node, state)
    // Retain effects of the written operand. Neither the yielded payload nor
    // the awaitable is the enclosing function's ordinary return value.
    if (node.argument) this.processInstruction(scope, node.argument, state)
    return new UndefinedValue()
  }

  override processReturnStatement(scope: any, node: any, state: any): any {
    if (node._meta?.clangCoroutineReturn && node.argument) {
      this.processInstruction(scope, node.argument, state)
      node = { ...node, argument: null }
    }
    const capture = this.flow.receiverReturn
    const ret = capture && node.argument ? this.withLocations([node.argument], () => {
      const value = super.processReturnStatement(scope, node, state)
      const target = this.evaluatedTarget(node.argument, state)
      capture.target = capture.observed ? joinTargets(capture.target, target) : target
      capture.observed = true
      return value
    }) : super.processReturnStatement(scope, node, state)
    this.abrupt('return')
    return ret
  }

  /**
   * @param scope - 当前 scope
   * @param node - BreakStatement
   * @param state - 状态
   * @returns UndefinedValue
   */
  override processBreakStatement(scope: any, node: any, state: any): any {
    if (this.flow.breakTarget) this.flow.breakTarget.reached = true
    this.abrupt('break')
    return super.processBreakStatement(scope, node, state)
  }

  /**
   * @param scope - 当前 scope
   * @param node - ContinueStatement
   * @param state - 状态
   * @returns UndefinedValue
   */
  override processContinueStatement(scope: any, node: any, state: any): any {
    this.abrupt('continue')
    return super.processContinueStatement(scope, node, state)
  }

  /**
   * parser 把 `goto L` 表示为带 `_meta.goto` 的 Noop：跳过后续语句直到标签 L
   * @param scope - 当前 scope
   * @param node - Noop
   * @param state - 状态
   * @returns 结果
   */
  override processNoop(scope: any, node: any, state: any): any {
    const label = node?._meta?.goto
    if (label) {
      const states = this.flow.labelStates.get(label) ?? []
      states.push(this.snapshotScopes(scope, state))
      this.flow.labelStates.set(label, states)
      this.abrupt('goto', label)
    }
    return super.processNoop(scope, node, state)
  }

  /**
   * 记录当前函数内各层 scope 的变量值（goto 跳转时的状态）
   * @param scope - 当前 scope
   * @returns 快照
   */
  private snapshotScopes(scope: any, state?: any): ScopeSnapshot {
    const snapshot: ScopeSnapshot = []
    for (let s = scope, depth = 0; s && !s.isCModule && s !== this.topScope && depth < 64; s = s.parent, depth++) {
      const keys = new Set(Object.keys(s._field || {}))
      if (s.members) for (const key of s.members.keys()) keys.add(key)
      const fields = new Map<string, any>()
      for (const key of keys) fields.set(key, snapshotCallback(s.getMemberValue(key), state))
      snapshot.push({ scope: s, fields })
    }
    return snapshot
  }

  /**
   * 把快照中的变量恢复为快照时的值
   * @param snapshot - 快照
   */
  private restoreScopes(snapshot: ScopeSnapshot): void {
    for (const { scope, fields } of snapshot) {
      for (const [key, value] of fields) {
        if (value && scope.getMemberValue(key) !== value) scope.setMemberValue(key, value)
      }
    }
  }

  /**
   * 在标签处合并 goto 跳转来的状态：路径不可达时（只能经 goto 到达）取各次跳转状态的并，
   * 顺序可达时再与当前值合并。
   * @param label - 标签
   * @param resuming - 是否仅能经 goto 到达
   */
  private joinLabelStates(label: string, resuming: boolean): void {
    const snapshots = this.flow.labelStates.get(label)
    if (!snapshots) return
    this.flow.labelStates.delete(label)
    const byScope = new Map<any, Map<string, any[]>>()
    for (const snapshot of snapshots) {
      for (const { scope, fields } of snapshot) {
        const merged = byScope.get(scope) ?? new Map<string, any[]>()
        for (const [key, value] of fields) {
          const values = merged.get(key)
          if (values) values.push(value)
          else merged.set(key, [value])
        }
        byScope.set(scope, merged)
      }
    }
    for (const [scope, fields] of byScope) {
      for (const [key, values] of fields) {
        const candidates = resuming ? values : [scope.getMemberValue(key), ...values]
        const distinct = [...new Set(candidates.filter((v) => v && typeof v === 'object'))]
        if (distinct.length === 0) continue
        let value = distinct[0]
        if (distinct.length > 1) {
          value = new UnionValue(undefined, undefined, `${scope.qid}.<union@label:${label}:${key}>`, undefined)
          for (const v of distinct) value.appendValue(v)
        }
        if (value !== scope.getMemberValue(key)) scope.setMemberValue(key, value)
      }
    }
  }

  /**
   * 标签语句：路径因 goto 不可达且标签是其目标时恢复执行。
   * @param scope - 当前 scope
   * @param node - LabeledStatement
   * @param state - 状态
   * @returns 语句结果
   */
  processLabeledStatement(scope: any, node: any, state: any): any {
    const { flow } = this
    const label = node?.label?.name
    const resuming = flow.dead && flow.pending.has(label)
    if (label) flow.pending.delete(label)
    if (resuming) {
      flow.dead = false
      flow.reasons = new Set()
    }
    if (!flow.dead && label) this.joinLabelStates(label, resuming)
    return node?.body ? this.processInstruction(scope, node.body, state) : new UndefinedValue()
  }

  /**
   * if/switch 的一个分支：从可达状态开始执行，结束时记录分支的控制流状态。
   * @param scope - 当前 scope
   * @param node - 分支包装节点（type `CBranch`）
   * @param state - 状态
   * @returns UndefinedValue
   */
  processCBranch(scope: any, node: any, state: any): any {
    const { flow } = this
    flow.dead = false
    flow.reasons = new Set()
    if (this.languageId === 'c' && config.makeAllCG) state.cLocalCallbackBranch = true
    const before = node.snapshot ? this.snapshotScopes(scope) : undefined
    if (node.optionalWrites) this.trackOptionalWrites(() => this.processInstruction(scope, node.body, state))
    else this.processInstruction(scope, node.body, state)
    node.results.push({ dead: flow.dead, reasons: flow.reasons, before })
    if (state.cLocalCallbackBranch) {
      // A break/continue can reach the enclosing loop or switch exit; keep its callback values.
      const leavesJoin = flow.dead && [...flow.reasons].every(reason => reason === 'return' || reason === 'goto')
      recordCallbackBranchEnd(state, !leavesJoin)
    }
    flow.dead = false
    flow.reasons = new Set()
    return new UndefinedValue()
  }

  /** CBranch.results contains interpreter state. Only source syntax determines termination. */
  protected override branchContainsTerminator(consequent: any, includeRevert: boolean): boolean {
    const body = consequent?.type === 'CBranch' ? consequent.body : consequent
    const indexed = this.languageId === 'c' ? this.types?.branchExits.get(body) : undefined
    return indexed ?? super.branchContainsTerminator(body, includeRevert)
  }

  /**
   * 包装分支，使每个分支从可达状态开始并记录其结束状态
   * @param body - 分支语句
   * @param results - 结果收集
   * @returns 包装节点
   */
  private branch(body: any, results: BranchResult[]): any {
    if (!body || (body.type === 'Noop' && !body._meta?.goto)) return body
    return { type: 'CBranch', body, results, loc: body.loc, _meta: {} }
  }

  /**
   * 汇合分支：所有执行到的分支都突然完成时，if 之后不可达。
   * @param results - 分支结果
   * @param exhaustive - 分支是否覆盖所有路径（有 else / default）
   * @param exclude - 在此语句处被消耗的种类（switch 的 break）
   */
  private joinBranches(results: BranchResult[], exhaustive: boolean, exclude?: Abrupt): void {
    const { flow } = this
    const allDead =
      exhaustive && results.length > 0 && results.every((r) => r.dead && !(exclude && r.reasons.has(exclude)))
    flow.dead = allDead
    flow.reasons = new Set(allDead ? results.flatMap((r) => [...r.reasons]) : [])
  }

  /**
   * 常量条件（`if (0)`、`if (1 - 1)`）只执行可达分支；其余情况两个分支都执行，
   * 两者都 return/goto 时之后的语句不可达。
   * @param scope - 当前 scope
   * @param node - IfStatement
   * @param state - 状态
   * @returns 语句结果
   */
  override processIfStatement(scope: any, node: any, state: any): any {
    if (node._meta?.clangContainsCase && this.flow.dead) {
      const arm = containsLabel(node.consequent, this.flow.pending) ? node.consequent : node.alternative
      return this.processInstruction(scope, arm, state)
    }
    const constant = foldConstant(node?.test)
    if (constant !== undefined) {
      const taken = constant ? node.consequent : node.alternative
      return taken ? this.processInstruction(scope, taken, state) : new UndefinedValue()
    }
    return super.processIfStatement(scope, node, state)
  }

  /** Do not prune a branch with a pre-call literal after a possible output write.
   * Only invalidate scalar locals. Never evaluate an argument or a store twice. */
  private invalidateGraphLiteral(scope: any, local: any, state: any, written?: number | null): void {
    if (local?.type !== 'Identifier' || !local._meta?.clangDeclarationId || local._meta.cFamilySymbol) return
    const old = this.getMemberValueNoCreate(scope, local, state)
    if (old?.type !== 'Literal' || written != null && Number(old.value) === written) return
    const unknown = new SymbolValue(scope.qid, {
      sid: `<output:${local.name}@${local.loc?.start?.line}:${local.loc?.start?.column}>`, ast: local, loc: local.loc,
    })
    this.saveVarInScope(scope, local, unknown, state)
  }

  /** Distinguish two objects with the same field, even if their spelling is shadowed. */
  private graphLocation(node: any): string | undefined {
    if (node?.type === 'Identifier') return node._meta?.clangDeclarationId
    if (node?.type !== 'MemberAccess' || node.computed) return
    const owner = node.object?.type === 'ThisExpression' ? 'this' : node.object?._meta?.clangDeclarationId
    const member = node.property?._meta?.clangDeclarationId
    if (owner && member) return owner + '.' + member
  }

  // Keep compiler constants and writes proven in the same invocation. A
  // literal left over from a different root, an escaped output parameter or
  // a sampled loop iteration cannot rule out another target in the full graph.
  private uncertainGraphValue(expression: any, test: any, state: any): boolean {
    if (!config.makeAllCG || test?.type !== 'Literal') return false
    const read = stripCasts(expression)
    if (this.flow.uncertainWrites) {
      const key = this.graphLocation(read)
      if (key && this.flow.uncertainWrites.has(key)) return true
    }
    if (read?.type === 'MemberAccess' && read.object?.type === 'ThisExpression' &&
        state.callstack?.length === 1 && !/^const\b/.test(read._meta?.clang?.type || '')) {
      const id = read.property?._meta?.clangDeclarationId
      return !!id && !this.flow.receiverWrites?.has(id)
    }
    if (read?.type === 'DereferenceExpression') {
      const pointer = stripCasts(read.argument)
      const store = this.flow.pointerStores?.get(pointer?._meta?.clangDeclarationId)
      return !!store?.escaped && store.value === test
    }
    return false
  }

  protected override processIfBranches(scope: any, node: any, state: any, test: any): any {
    if (node.test?.type === 'BinaryExpression' || node.test?.type === 'Identifier' || node.test?.operator === '!') {
      const choice = this.conditionalChoice(node.test, test, state)
      if (choice !== undefined)
        test = new PrimitiveValue(scope.qid, '<comparison>', choice, 'boolean', 'Literal', node.test.loc)
    }
    if (!config.makeAllCG && this.languageId === 'c' && test?.type === 'BinaryExpression') {
      const definition = state.callstack?.at(-1)?.ast?.fdef
      this.flow.tail ??= proveTailSteps(definition, node, test.left)
      const tail = this.flow.tail
      if (tail && tail.guard === node)
        test = new PrimitiveValue(scope.qid, '<tail_guard>', tail.remaining === 0, 'boolean', 'Literal', node.test.loc)
    }
    if (config.makeAllCG && node.test?.type === 'UnaryExpression' && node.test.operator === '!' &&
        test?.type === 'UnaryExpression' && test.operator === '!') {
      const operand = test.argument
      if (operand?.type === 'Literal' && typeof operand.value === 'boolean' &&
          !this.uncertainGraphValue(node.test.argument, operand, state)) {
        test = new PrimitiveValue(scope.qid, '<boolean_not>', !operand.value, 'boolean', 'Literal', node.test.loc)
      }
    }
    if (this.uncertainGraphValue(node.test, test, state)) test = undefined
    if (node._meta?.clangDeleteGuard && test?.type === 'Literal' &&
        ((test.literalType === 'null' && test.value === null) || test.value === 0)) return new UndefinedValue()
    // A proven branch can return, break or continue. Wrapping it in CBranch
    // would reset that flow state as though there were another reachable path.
    if (test?.type === 'Literal' && typeof test.value === 'boolean')
      return super.processIfBranches(scope, node, state, test)
    const results: BranchResult[] = []
    const consequent = this.branch(node.consequent, results)
    const alternative = this.branch(node.alternative, results)
    // `if (c) { ...; return; }`：只有不进入分支的路径会继续执行，分支内的写入不应流到 if 之后
    // （条件本身的副作用保留：快照在进入分支时、条件求值之后记录）
    if (alternative === node.alternative && consequent?.type === 'CBranch') {
      consequent.snapshot = this.types.branchExits.get(node.consequent) !== false
    }
    if (config.makeAllCG) {
      if (consequent?.type === 'CBranch' && alternative === node.alternative) consequent.optionalWrites = true
      if (alternative?.type === 'CBranch' && consequent === node.consequent) alternative.optionalWrites = true
    }
    const ret = super.processIfBranches(scope, { ...node, consequent, alternative }, state, test)
    const result = results[0]
    if (results.length === 1 && result.dead && result.before && [...result.reasons].every((r) => r === 'return')) {
      this.restoreScopes(result.before)
    }
    // A bare semicolon has no CBranch result. In "if (x) ; else return;"
    // the empty arm still reaches the next statement.
    this.joinBranches(results, consequent !== node.consequent && alternative !== node.alternative)
    return ret
  }

  /**
   * switch：每个 case 独立执行；break 在 switch 处被消耗。
   * @param scope - 当前 scope
   * @param node - SwitchStatement
   * @param state - 状态
   * @returns 语句结果
   */
  override processSwitchStatement(scope: any, node: any, state: any): any {
    return this.withBreakTarget(() => this.processSwitchCases(scope, node, state))
  }

  protected override processSwitchBranches(scope: any, node: any, state: any, test: any): any {
    // An unresolved subscript can carry the Literal type and value of the
    // property key. In switch (p[0]) that zero says nothing about *p.
    const unknown = test?.vtype === 'symbol' || this.uncertainGraphValue(node.discriminant, test, state)
    return super.processSwitchBranches(scope, node, state, unknown ? undefined : test)
  }

  /** Enter a block at its selected case label, bypassing its preceding initializers. */
  processCSwitchEntry(scope: any, node: any, state: any): any {
    const { flow } = this
    const pending = flow.pending
    flow.pending = new Set([node.label])
    this.abrupt('goto')
    try {
      return this.processInstruction(scope, node.body, state)
    } finally {
      flow.pending.delete(node.label)
      for (const target of flow.pending) pending.add(target)
      flow.pending = pending
    }
  }

  private processSwitchCases(scope: any, node: any, state: any): any {
    // Only select a branch for literal integer discriminants. General constant
    // folding can erase side effects or target-dependent casts.
    const literalInteger = (expression: any): number | undefined => {
      if (expression?.type === 'Literal' && Number.isSafeInteger(expression.value)) return expression.value
      if (expression?.type === 'UnaryExpression' && ['+', '-'].includes(expression.operator)) {
        const value = literalInteger(expression.argument)
        return value === undefined ? undefined : expression.operator === '-' ? -value : value
      }
      return undefined
    }
    const selected = literalInteger(node.discriminant)
    const all = node.cases || []
    const clauses = all.filter((c: any) => !c._meta?.clangSwitchPrefix)
    const dispatchBody = (c: any) => {
      const owner = all[c._meta?.cCaseOwner]
      return owner ? { type: 'CSwitchEntry', body: owner.body, label: c.body._meta.goto, loc: c.loc } : c.body
    }
    const startAt = (arms: any[], index: number) => {
      // Nested labels are alternate entries into code already in the owning
      // clause. Only the directly selected entry may dispatch into that body.
      const following = arms.slice(index + 1).filter((c: any) => c._meta?.cCaseOwner === undefined)
      const result = this.processInstruction(scope, [dispatchBody(arms[index]), ...following.map((c: any) => c.body)], state)
      if (this.flow.dead && this.flow.reasons.size === 1 && this.flow.reasons.has('break')) {
        this.flow.dead = false
        this.flow.reasons.clear()
      }
      return result
    }
    // A forward goto enters the stored body without evaluating the selector
    // or any statement preceding its target, even before the first case.
    if (this.flow.dead && this.flow.pending.size) {
      const target = all.findIndex((c: any) => c._meta?.cCaseOwner === undefined && containsLabel(c.body, this.flow.pending))
      if (target >= 0) return startAt(all, target)
    }
    if (selected !== undefined && clauses.every((c: any) => !c.test || literalInteger(c.test) !== undefined) &&
        clauses.every((c: any) => !c._meta?.clangCaseRange || c._meta.clangCaseRange.expanded)) {
      let index = clauses.findIndex((c: any) => c.test && literalInteger(c.test) === selected)
      if (index < 0) index = clauses.findIndex((c: any) => !c.test)
      return index < 0 ? new UndefinedValue() : startAt(clauses, index)
    }
    const results: BranchResult[] = []
    const cases = clauses.map((c: any) => ({ ...c, body: this.branch(dispatchBody(c), results) }))
    const ret = super.processSwitchStatement(scope, { ...node, cases }, state)
    const hasDefault = cases.some((c: any) => !c.test || c.test.type === 'Noop')
    this.joinBranches(results, hasDefault, 'break')
    return ret
  }

  /**
   * 三目运算符：条件为常量时只求值被选中的分支
   * @param scope - 当前 scope
   * @param node - ConditionalExpression
   * @param state - 状态
   * @returns 值
   */
  override processConditionalExpression(scope: any, node: any, state: any): any {
    const constant = foldConstant(node?.test)
    if (constant === undefined) return super.processConditionalExpression(scope, node, state)
    return this.selectedArm(scope, node, state, constant !== 0)
  }

  private selectedArm(scope: any, node: any, state: any, choice: boolean): any {
    const arm = choice ? node.consequent : node.alternative
    if (!this.watchingLocation(node)) return this.processInstruction(scope, arm, state)
    return this.forwardLocation(node, arm, state, () => this.processInstruction(scope, arm, state))
  }

  // A member access can also return a symbolic key. Require a resolved
  // declaration and receiver before trusting a stored literal as a guard.
  private resolvedScalar(expr: any): boolean {
    const clang = expr?._meta?.clang
    if (!clang || !['int', 'bool', '_Bool'].includes(clang.type)) return false
    switch (expr.type) {
      case 'Literal':
        return clang.kind === 'IntegerLiteral' || clang.kind === 'CXXBoolLiteralExpr'
      case 'UnaryExpression':
        return expr.operator === '!' && clang.kind === 'UnaryOperator'
      case 'BinaryExpression':
        return clang.kind === 'BinaryOperator' &&
          ['&&', '||', '<', '<=', '>', '>=', '==', '!='].includes(expr.operator)
      case 'MemberAccess': {
        const id = this.graphLocation(expr)
        return clang.kind === 'MemberExpr' && expr.object?.type === 'Identifier' &&
          !expr.object._meta?.cFamilySymbol && !!id && !this.flow.uncertainWrites?.has(id) &&
          !this.flow.uncertainWrites?.has(expr.object._meta?.clangDeclarationId)
      }
      case 'AssignmentExpression': {
        const target = expr.left
        if (clang.kind !== 'CompoundAssignOperator' || target?._meta?.clang?.type !== 'int') return false
        // An indexed compound assignment already returned the value stored
        // in the array. Do not resolve the index again (it can contain i++).
        const array = target.type === 'MemberAccess' && target.computed &&
          target._meta.clang.kind === 'ArraySubscriptExpr' && target.object?.type === 'Identifier' &&
          !target.object._meta?.cFamilySymbol && /^int\[\d+\]$/.test(target.object._meta?.clang?.type)
        const id = this.graphLocation(array ? target.object : target)
        return !!id && !this.flow.uncertainWrites?.has(id)
      }
      case 'CallExpression': {
        const symbol = expr.callee?._meta?.cFamilySymbol
        return clang.kind === 'CallExpr' && symbol?.kind === 'function' && !symbol.library
      }
      default:
        return false
    }
  }

  // Only specialize an unambiguous, unlabelled read on this invocation.
  // A sampled loop, an uncertain write or a whole-graph pass is not proof.
  private conditionalChoice(expr: any, value: any, state: any): boolean | undefined {
    if (config.makeAllCG || state.einfo?.loop_stack?.length || this.flow.optionalWrites || !value ||
        value.taint?.isTaintedRec || value.taint?.isTainted || this.isNumericTaint(value)) return
    const read = expr?._meta?.clangIntegralToBoolean ? expr.expression : expr
    const clang = read?._meta?.clang
    // The address of an observed array element (including one-past) is
    // non-null. An arbitrary abstract object is not evidence of that.
    if (read?.type === 'Identifier' && clang?.kind === 'DeclRefExpr' && clang.type?.endsWith('*') &&
        read._meta.clangDeclarationId && !read._meta.cFamilySymbol && value.vtype === 'object' &&
        !this.flow.uncertainWrites?.has(read._meta.clangDeclarationId) && this.arrayCursor(value, read)) return true
    if (value.vtype === 'primitive' && value.type === 'Literal') {
      if (this.resolvedScalar(read)) {
        if (typeof value.value === 'boolean') return value.value
        if (Number.isSafeInteger(value.value) && Math.abs(value.value) <= 32767) return value.value !== 0
        return
      }
      if (read?.type === 'CastExpression') {
        // C++ can wrap the real conversion in a no-op cast of the same type.
        const cast = read._meta?.clangIntegerCast ? read :
          clang?.type === read.expression?._meta?.clang?.type ? read.expression : undefined
        const layout = cast?._meta?.clangIntegerCast
        if (!layout || /\bvolatile\b/.test(integerTypeOf(cast.expression))) return
        const location = this.graphLocation(cast.expression)
        if (location && this.flow.uncertainWrites?.has(location)) return
        if (typeof value.value === 'boolean' && expr._meta?.clangIntegralToBoolean) return value.value
        if (typeof value.value === 'number' && convertInteger(value.value, layout) === value.value) return value.value !== 0
        return
      }
    }
    if (read?.type === 'BinaryExpression')
      return comparisonChoice(read, value, this.flow.uncertainWrites, this.indexConditions, this.unsignedInts)
    if (read?.type !== 'Identifier' || clang?.kind !== 'DeclRefExpr' || !read._meta.clangDeclarationId ||
        read._meta.cFamilySymbol || this.flow.uncertainWrites?.has(read._meta.clangDeclarationId) ||
        !/^(?:const )?(?:bool|_Bool|(?:unsigned )?(?:short|int|long|long long))$/.test(clang.type)) return
    if (value.type === 'BinaryExpression' && /^(?:const )?(?:int|bool|_Bool)$/.test(clang.type)) {
      const n = this.smallIntResult(value.ast?.node, value, state)
      if (n !== undefined) return n !== 0
    }
    if (value.type !== 'Literal') return
    if (typeof value.value === 'boolean') return value.value
    if (Number.isSafeInteger(value.value) && Math.abs(value.value) <= 32767 &&
        !(value.value < 0 && /\bunsigned\b/.test(clang.type))) return value.value !== 0
  }

  protected override processConditionalBranches(scope: any, node: any, state: any, test: any): any {
    let joinWrites = false
    if (node._meta?.clang?.kind === 'ConditionalOperator') {
      const choice = this.conditionalChoice(node.test, test, state)
      if (choice !== undefined) return this.selectedArm(scope, node, state, choice)
      joinWrites = !config.makeAllCG && (mayWrite(node.consequent) || mayWrite(node.alternative))
      if (this.watchingLocation(node)) {
        return this.withLocations([node.consequent, node.alternative], () => {
          const result = super.processConditionalBranches(scope, node, state, test, joinWrites)
          this.rememberLocation(node, joinTargets(
            this.evaluatedTarget(node.consequent, state), this.evaluatedTarget(node.alternative, state)))
          return result
        })
      }
    }
    const result = super.processConditionalBranches(scope, node, state, test, joinWrites)
    if (!config.makeAllCG && !state.einfo?.loop_stack?.length && !this.flow.optionalWrites &&
        node._meta?.clang?.kind === 'ConditionalOperator' && this.types.stableComparisons.has(node.test)) {
      const id = node.test.left._meta.clangDeclarationId
      const inputs = this.flow.indexInputs ??= new Map<string, object>()
      const input = inputs.get(id) ?? {}
      const condition = indexCondition(node, test, result, input)
      if (condition && !this.flow.uncertainWrites?.has(id)) {
        inputs.set(id, input)
        this.indexConditions ??= new WeakMap()
        this.indexConditions.set(result, condition)
      }
    }
    return result
  }

  private jointArithmetic(scope: any, node: any, state: any, result: any): any {
    if (!this.indexConditions || config.makeAllCG || state.einfo?.loop_stack?.length || this.flow.optionalWrites ||
        node._meta?.clang?.type !== 'int' || !['+', '-', '*'].includes(node.operator)) return
    const pairs = correlatedIntegers(node, result, this.indexConditions, this.flow.uncertainWrites)
    if (!pairs) return
    const outputs = new Set<number>()
    for (const [a, b] of pairs) {
      const n = this.smallArithmetic(node.operator, a, b)
      if (n === undefined) return
      outputs.add(n)
    }
    const literal = (n: number) => new PrimitiveValue(scope.qid, '<int_' + n + '>', n, 'number', 'Literal', node.loc)
    if (outputs.size === 1) return literal(outputs.values().next().value!)
    const union = new UnionValue(undefined, undefined, '<arithmetic:' + ++this.referenceSequence + '>', node)
    for (const n of outputs) union.appendValue(literal(n))
    return union
  }

  private logicalValue(scope: any, node: any, truth: boolean): any {
    const bool = node._meta?.clang?.type === 'bool'
    return new PrimitiveValue(scope.qid, '<logical_' + Number(truth) + '>', bool ? truth : Number(truth),
      bool ? 'boolean' : 'number', 'Literal', node.loc)
  }

  // The left operand is sequenced before the right. An unknown guard
  // leaves two possible stores, including the one where the RHS was skipped.
  private processLogical(scope: any, node: any, state: any): any {
    const and = node.operator === '&&'
    const left = this.processInstruction(scope, node.left, state)
    const take = this.conditionalChoice(node.left, left, state)
    if (take === !and) return this.logicalValue(scope, node, !and)
    let right
    if (take === undefined && mayWrite(node.right)) {
      const other = MemState.cloneScope(scope, state)
      const branches = MemState.forkStates(state)
      this.processLRScopeInternal(branches[0], branches[1], state, left)
      branches[0].expressionArm = branches[1].expressionArm = true
      right = this.processInstruction(and ? scope : other, node.right, branches[and ? 0 : 1])
      MemState.unionValues([scope, other], branches, state.brs)
    } else {
      right = this.processInstruction(scope, node.right, state)
    }
    const result = CAnalyzer.binaryExpressionResult(this, scope, node, state, left, right)
    const truth = this.conditionalChoice(node.right, right, state)
    if ((take !== undefined || truth === !and) && truth !== undefined && !result.taint?.isTaintedRec &&
        !result.taint?.isTainted && !this.isNumericTaint(left) && !this.isNumericTaint(right))
      return this.logicalValue(scope, node, truth)
    return this.propagateNumeric(result, [left, right])
  }

  override processBinaryExpression(scope: any, node: any, state: any): any {
    // The built-in comma operator sequences both operands and discards
    // only the first value. An overloaded C++ comma is a CallExpression.
    if (node?.operator === ',') {
      this.processInstruction(scope, node.left, state)
      return this.processInstruction(scope, node.right, state)
    }
    if (node?.operator === '&&' || node?.operator === '||') {
      const left = foldConstant(node.left)
      if (left !== undefined && (node.operator === '&&') === (left === 0)) {
        return this.logicalValue(scope, node, node.operator === '||')
      }
      if (!config.makeAllCG && node._meta?.clang?.kind === 'BinaryOperator')
        return this.processLogical(scope, node, state)
    }
    const result = super.processBinaryExpression(scope, node, state)
    // Clang's result type distinguishes pointer +/- integer from a pointer
    // difference. The operands have already been evaluated, including i++.
    if (!config.makeAllCG && (node.operator === '+' || node.operator === '-') &&
        node._meta?.clang?.kind === 'BinaryOperator' && node._meta.clang.type?.endsWith('*')) {
      const left = this.cellIndex(node.left, result.left)
      const reversed = node.operator === '+' && left?.type === 'Literal'
      const step = reversed ? left : this.cellIndex(node.right, result.right)
      if (step?.type === 'Literal' && Number.isSafeInteger(step.value) && !step.taint?.isTaintedRec) {
        const ptr = this.shiftedCursor(scope, reversed ? result.right : result.left, node,
          node.operator === '+' ? step.value : -step.value)
        if (ptr) return ptr
      }
    }
    // Fold from the operands the shared evaluator already observed. A later
    // pointer store may overwrite one of them before the result is read.
    if (['<', '<=', '>', '>=', '==', '!='].includes(node.operator) &&
        result?.left?.vtype === 'primitive' && result?.right?.vtype === 'primitive') {
      const truth = this.conditionalChoice(node, result, state)
      if (truth !== undefined) return this.logicalValue(scope, node, truth)
    }
    if ((node.operator === '+' || node.operator === '-' || node.operator === '*' || node.operator === '<<') &&
        result?.left?.vtype === 'primitive' && result?.right?.vtype === 'primitive') {
      const n = this.smallIntResult(node, result, state)
      if (n !== undefined)
        return new PrimitiveValue(scope.qid, '<int_' + n + '>', n, 'number', 'Literal', node.loc)
    }
    return this.jointArithmetic(scope, node, state, result) ?? this.propagateNumeric(result, [result?.left, result?.right])
  }

  override processTupleExpression(scope: any, node: any, state: any): any {
    // A fold pattern describes zero or more calls. Evaluating it once would
    // introduce effects even for an empty pack. Instantiations have their own
    // concrete expressions, including the identity for an empty expansion.
    if (node._meta?.clangFoldExpression?.instantiated === false) return new SymbolValue(scope.qid, {
      sid: `<fold@${node.loc?.start?.line}:${node.loc?.start?.column}>`, ast: node, loc: node.loc,
    })
    const deferred = node._meta?.clangDeferredAssignment
    if (deferred) {
      const [target, operand] = node.elements
      // C++17 evaluates the RHS first. Keep the result symbolic until lookup
      // establishes the operator and the location it can modify.
      const right = this.processInstruction(scope, operand, state)
      return super.processBinaryExpression(scope, { ...node, type: 'BinaryExpression', operator: deferred.operator, left: target, right }, state)
    }
    if (!node._meta?.clangThreeWayComparison) return super.processTupleExpression(scope, node, state)
    const [left, right] = node.elements
    return super.processBinaryExpression(scope, { ...node, type: 'BinaryExpression', operator: '<=>', left, right }, state)
  }

  /** A break on one branch still reaches the loop/switch exit when the other branch returns. */
  private withBreakTarget<T>(run: () => T): T {
    if (this.languageId !== 'c') return run()
    const flow = this.flow
    const outer = flow.breakTarget
    const target = { reached: false }
    flow.breakTarget = target
    try {
      const result = run()
      if (target.reached) {
        flow.dead = false
        flow.reasons = new Set()
      }
      return result
    } finally {
      flow.breakTarget = outer
    }
  }

  /**
   * 执行一轮循环体
   * @param scope - 当前 scope
   * @param body - 循环体
   * @param state - 状态
   * @returns 循环体突然完成的种类；顺序执行到末尾时为 undefined
   */
  private runLoopBody(scope: any, body: any, state: any, resumeAtLabel = false): Set<Abrupt> | undefined {
    const { flow } = this
    if (!resumeAtLabel) flow.dead = false
    this.processInstruction(scope, body, state)
    const reasons = flow.dead ? flow.reasons : undefined
    flow.dead = false
    flow.reasons = new Set()
    return reasons
  }

  /**
   * 循环按两轮展开（与引擎基类一致），并处理 break/continue/return：
   * 条件为常量 0 时不执行；循环体无条件 break/return 时只执行一轮；
   * 确定进入且以 return/goto 离开时，循环之后不可达。
   * @param scope - 当前 scope
   * @param node - ForStatement / WhileStatement
   * @param state - 状态
   * @param postTest - do-while
   */
  private runLoop(scope: any, node: any, state: any, postTest: boolean): void {
    if (!config.makeAllCG && !postTest && state.einfo?.loop_stack?.length === 1) {
      const trips = exactIterations(node) ?? this.parameterTrips(scope, node, state)
      if (trips !== undefined) {
        const flow = this.flow
        const previous = flow.exactLoop
        flow.exactLoop = node
        try {
          return this.runLoopRounds(scope, node, state, false, trips)
        } finally {
          flow.exactLoop = previous
        }
      }
    }
    if (!config.makeAllCG || postTest || !node.test || foldConstant(node.test) !== undefined)
      return this.runLoopRounds(scope, node, state, postTest)
    this.trackOptionalWrites(() => this.runLoopRounds(scope, node, state, postTest))
  }

  /** A one-sided branch or a zero-trip loop might perform no writes.
   * Inside the block, assignments still hold. On exit only writes from a
   * path that reaches the join can affect the subsequent condition. */
  private trackOptionalWrites(run: () => void): void {
    const flow = this.flow
    const outer = flow.optionalWrites
    const writes = new Set<string>()
    flow.optionalWrites = writes
    try {
      run()
    } finally {
      flow.optionalWrites = outer
      if (writes.size && !(flow.dead && flow.reasons.size === 1 && flow.reasons.has('return'))) {
        flow.uncertainWrites ??= new Set()
        const uncertain = flow.uncertainWrites
        for (const key of writes) {
          outer?.add(key)
          uncertain.add(key)
        }
      }
    }
  }

  /** Read the bound without replaying any part of the test. The proof is
   * structural, the actual trip count belongs to this invocation only. */
  private parameterTrips(scope: any, node: any, state: any): number | undefined {
    const proof = node._meta?.clangParameterLoop
    if (!proof?.id || this.flow.optionalWrites || this.flow.uncertainWrites?.has(proof.id)) return
    const test = node.test?._meta?.clangIntegralToBoolean ? node.test.expression : node.test
    if (proof.down) {
      if (node.type !== 'WhileStatement' || test?.type !== 'UnaryExpression' || test.operator !== '--' || !test.isSuffix) return
    } else {
      const index = test?.left?._meta?.clangDeclarationId
      const init = node.init?.type === 'Sequence' ? node.init.expressions?.[0] : node.init
      if (node.type !== 'ForStatement' || !index || test.operator !== '<' || init?.init?.value !== 0 ||
          init.id?._meta?.clangDeclarationId !== index || node.update?.operator !== '++' ||
          node.update.argument?._meta?.clangDeclarationId !== index) return
    }
    const bound = proof.down ? test.argument : test.right
    if (bound?.type !== 'Identifier' || bound._meta?.clangDeclarationId !== proof.id ||
        !/^(?:int|const int|unsigned int)$/.test(integerTypeOf(bound)) ||
        (integerTypeOf(bound) === 'unsigned int' && ![16, 32].includes(proof.bits))) return
    const value = this.getMemberValueNoCreate(scope, bound, state)
    if (value?.vtype !== 'primitive' || value.type !== 'Literal' || !Number.isSafeInteger(value.value) ||
        value.value < 0 || value.value > maxExactIterations || value.taint?.isTaintedRec || value.taint?.isTainted ||
        this.isNumericTaint(value)) return
    return value.value
  }

  private runLoopRounds(scope: any, node: any, state: any, postTest: boolean, trips?: number): void {
    let entered = postTest
    let exitReasons: Set<Abrupt> | undefined
    const useCounter = this.languageId === 'c' || trips !== undefined || (!config.makeAllCG && fitsLoopBudget(node))
    // Include the false condition check, even for a zero-trip loop. The
    // counter proof bounds body executions, not the number of tests.
    const checks = trips === undefined ? 2 : trips + 1
    for (let round = 0; round < checks; round++) {
      if (!(postTest && round === 0)) {
        const test = trips !== undefined ? Number(round < trips) : node.test ? foldConstant(node.test) ??
          (useCounter ? countedLoopTest(node, round) : undefined) : 1
        if (node.test) this.processInstruction(scope, node.test, state)
        if (test === 0) break
        if (round === 0 && test !== undefined) entered = true
      }
      const resume = postTest && round === 0 && this.flow.dead
      const reasons = this.runLoopBody(scope, node.body, state, resume)
      if (reasons && !reasons.has('continue')) {
        exitReasons = reasons
        break
      }
      if (node.update) this.processInstruction(scope, node.update, state)
    }
    const leaves = !!exitReasons && [...exitReasons].every((r) => r === 'return' || r === 'goto')
    this.flow.dead = entered && leaves
    this.flow.reasons = this.flow.dead ? exitReasons! : new Set()
  }

  protected override allowRecursiveCall(definition: any, call: any, depth: number): boolean {
    const tail = this.flow.tail
    return this.languageId === 'c' && !!tail && depth <= maxTailSteps &&
      tail.definition === definition && tail.call === call
  }

  /**
   * @param scope - 当前 scope
   * @param node - WhileStatement（isPostTest 为 do-while）
   * @param state - 状态
   * @returns UndefinedValue
   */
  override processWhileStatement(scope: any, node: any, state: any): any {
    StateUtil.pushLoopInfo(state, node)
    // Entry through a nested case skips one condition check. Following
    // rounds still use the normal guard, break and continue handling.
    const resume = node._meta?.clangContainsCase && this.flow.dead
    this.withBreakTarget(() => this.runLoop(scope, node, state, !!node?.isPostTest || !!resume))
    StateUtil.popLoopInfo(state)
    return new UndefinedValue()
  }

  /**
   * @param scope - 当前 scope
   * @param node - ForStatement
   * @param state - 状态
   * @returns UndefinedValue
   */
  override processForStatement(scope: any, node: any, state: any): any {
    StateUtil.pushLoopInfo(state, node)
    if (node.init) this.processInstruction(scope, node.init, state)
    const resume = this.flow.dead && !node.init && containsLabel(node.body, this.flow.pending)
    this.withBreakTarget(() => this.runLoop(scope, node, state, resume))
    StateUtil.popLoopInfo(state)
    return new UndefinedValue()
  }

  /**
   * `*p` 读取 p 当前指向的变量（而不是取地址时的旧值）：`p = &x; x = v; use(*p)`。
   * @param scope - 当前 scope
   * @param node - DereferenceExpression
   * @param state - 状态
   * @returns 被指向变量的当前值
   */
  override processDereferenceExpression(scope: any, node: any, state: any): any {
    const value = super.processDereferenceExpression(scope, node, state)
    return this.readPointee(value, node.argument, state, node)
  }

  private readPointee(value: any, argument: any, state: any, dereference?: any): any {
    const pointee = this.pointees.get(value) ?? this.arrayPointee(value, argument, state)
    if (dereference) this.rememberLocation(dereference, pointee)
    // A stored location such as (*anchor)->next can refer back to itself after
    // anchor is reassigned. Keep the known value at that edge of the cycle.
    if (!pointee || this.resolvingPointees.has(pointee)) return value
    if (!state.brs) state = this.flow.argumentArms?.get(pointee) ?? state
    this.resolvingPointees.add(pointee)
    try {
      return (pointee.member
        ? this.getMemberValue(pointee.scope, pointee.node, state)
        : this.processInstruction(pointee.scope, pointee.node, state)) ?? value
    } finally {
      this.resolvingPointees.delete(pointee)
    }
  }

  /**
   * #include 不需要按模块导入：函数通过 topScope 全局可见，宏在解析阶段已保留在元数据中。
   * @returns UndefinedValue
   */
  override processImportExpression(): any {
    return new UndefinedValue()
  }

  /**
   * 库函数调用后，按 C 标准库语义把污点写回输出参数（strcpy/sprintf/memcpy 等）。
   * @param node - CallExpression
   * @param fclos - 被调函数
   * @param state - 状态
   * @param scope - 当前 scope
   * @param callInfo - 调用信息
   * @returns 调用返回值
   */
  override executeCall(node: any, fclos: any, state: any, scope: any, callInfo: any): any {
    if (node._meta?.clangStoragePath && node.callee?._meta?.clangDirectMethod && !config.makeAllCG)
      return this.storageCell(node, callInfo.callArgs, state)
    // Aggregate initialization may leave operator[] without a runtime closure.
    // For a proven nonvirtual field[index] accessor, read the same slot used
    // by saveVarInScope. Never evaluate the receiver or index twice.
    const field = node._meta?.clangIndexedReference
    if (field && node.callee?._meta?.clangDirectMethod && fclos?.vtype === 'symbol' && !config.makeAllCG) {
      const receiver = callInfo.callArgs?.receiver
      const index = callInfo.callArgs?.args?.[0]?.value
      if (receiver?.vtype === 'object' && index?.type === 'Literal' && Number.isSafeInteger(index.value)) {
        const storage = this.indexedStorage(receiver, node, state, false)
        if (storage?.vtype === 'object' || storage?.vtype === 'array')
          return this.getMemberValue(this.indexedElements(storage), index, state)
      }
    }
    // 被调函数的 return 只结束被调函数
    const callerFlow = this.flow
    const calleeFlow = liveFlow()
    if (!config.makeAllCG && (callerFlow.argumentArms || (state.expressionArm && state.brs))) {
      for (const arg of callInfo?.callArgs?.args || []) {
        const location = this.pointees.get(arg?.value)
        if (!location) continue
        const arm = callerFlow.argumentArms?.get(location) ?? state
        if (arm.expressionArm && arm.brs) (calleeFlow.argumentArms ??= new Map()).set(location, arm)
      }
    }
    const tail = callerFlow.tail
    if (tail && tail.call === node && tail.definition === fclos?.ast?.fdef && tail.remaining > 0)
      calleeFlow.tail = { ...tail, remaining: tail.remaining - 1 }
    let ret
    this.flow = calleeFlow
    try {
      const watch = node._meta?.clangLvalueCall && !config.makeAllCG &&
        (this.watchingLocation(node) || this.indexedWrite?.call === node)
      const definition = fclos?.ast?.fdef
      if (watch && definition?._meta?.clangReceiverReference && definition.returnType?._meta?.clangReference === 'lvalue')
        calleeFlow.receiverReturn = { observed: false }
      const target = watch && !calleeFlow.receiverReturn && this.returnedLocation(definition)
      ret = target ? this.forwardLocation(node, target, state, () => super.executeCall(node, fclos, state, scope, callInfo))
        : super.executeCall(node, fclos, state, scope, callInfo)
      if (calleeFlow.receiverReturn) this.rememberLocation(node, calleeFlow.receiverReturn.target)
    } finally {
      this.flow = callerFlow
    }
    if (node?.type === 'CallExpression' && !fclos?.ast?.fdef) {
      const previous = this.outputArguments
      this.outputArguments = callInfo?.callArgs?.args
      try {
        applyCLibraryModel(this, node, scope, state, callInfo)
      } finally {
        this.outputArguments = previous
      }
    }
    return ret
  }

  private outputArguments?: Array<{node: any; value: any}>

  // Consult the actual definition, including when the caller saw only a
  // declaration. Never retain the callee's local variable or a temporary.
  private returnedLocation(definition: any): any {
    if (definition?.returnType?._meta?.clangReference !== 'lvalue') return
    if (definition._meta?.clangReturnedPointee) {
      const last = definition.body?.body?.at(-1)
      if (last?.type === 'ReturnStatement' && last.argument?.type === 'DereferenceExpression') return last.argument
      return
    }
    if (definition.body?.body?.length !== 1) return
    const statement = definition.body.body[0]
    const element = statement.type === 'ReturnStatement' && statement.argument
    if (definition._meta?.clangReferenceResult) return element
    if (element?._meta?.clang?.kind !== 'ArraySubscriptExpr' || element.object?.type !== 'Identifier') return
    const base = element.object._meta?.clangDeclarationId
    if (base && definition.parameters?.some((p: any) => p.id?._meta?.clangDeclarationId === base &&
        p.varType?.type === 'PointerType' && !p.varType._meta?.clangReference)) return element
  }

  /**
   * 分析开始：checker 收集 entrypoint（main 与调用图根函数）
   */
  override startAnalyze() {
    if (this.checkerManager && this.checkerManager.checkAtStartOfAnalyze) {
      this.checkerManager.checkAtStartOfAnalyze(this, null, null, null, null)
    }
    if (Array.isArray(this.mainEntryPoints) && this.mainEntryPoints.length > 0) {
      this.entryPoints = [...this.mainEntryPoints, ...this.entryPoints]
    }
  }

  /**
   * 符号解释：逐个执行函数级 entrypoint
   * @returns 是否完成
   */
  async symbolInterpret(): Promise<boolean> {
    const { entryPoints } = this
    const state = this.initState(this.topScope)
    if (!entryPoints || entryPoints.length === 0) {
      logger.info('[symbolInterpret]：EntryPoints are not found')
      return true
    }
    const hasAnalysised = new Set<string>()
    let epIdx = 0
    for (const entryPoint of entryPoints) {
      epIdx++
      const metricStartTime = Date.now()
      const findingsBefore = this.countFindings()
      let skipped = false
      let skipReason: string | undefined
      try {
        this.symbolTable.clear()
        if (entryPoint.type !== constValue.ENGIN_START_FUNCALL) {
          skipped = true
          skipReason = 'unsupported'
          continue
        }
        const entryPointMark = this.markEntryPointForAnalysis(entryPoint, hasAnalysised)
        if (entryPointMark.skipped) {
          skipped = true
          skipReason = entryPointMark.skipReason
          continue
        }
        EntryPointConfig.setCurrentEntryPoint(entryPoint)

        const fdef = entryPoint.entryPointSymVal?.ast?.node
        const budget = Number(config.entryPointTimeoutQuickMs)
        this.entryPointDeadline = budget > 0 ? Date.now() + budget : undefined
        const argValues: any[] = []
        for (const param of fdef?.parameters || []) {
          argValues.push(this.processInstruction(entryPoint.entryPointSymVal, param, state))
        }

        executeViaEntryPointExecutor(
          {
            analyzer: this,
            entryPoint,
            metricStartTime,
            findingsBefore,
            executionState: state,
            overloadCount: 1,
            epIndex: epIdx,
            epTotal: entryPoints.length,
          },
          {
            language: this.languageId,
            classify: () => 'function',
            execute: () => {
              // 参数值创建后再触发 Before hook，避免 argv 的 taint 被覆盖
              this.checkerManager.checkAtSymbolInterpretOfEntryPointBefore(this, null, null, null, null)
              try {
                this.executeCall(fdef, entryPoint.entryPointSymVal, state, entryPoint.scopeVal, {
                  callArgs: this.buildCallArgs(fdef, argValues, entryPoint.entryPointSymVal),
                })
              } catch (e) {
                handleException(
                  e,
                  `[${fdef?.id?.name} symbolInterpret 失败`,
                  `[${fdef?.id?.name} symbolInterpret failed`
                )
              }
              this.checkerManager.checkAtSymbolInterpretOfEntryPointAfter(this, null, null, null, null)
            },
          },
          this.checkerManager?.resultManagerProxy
        )
      } finally {
        if (this.entryPointDeadline !== undefined && Date.now() >= this.entryPointDeadline) {
          this.timedOutEntryPoints++
          logger.info(`[symbolInterpret] entrypoint ${entryPoint.functionName} stopped after its time budget`)
        }
        this.entryPointDeadline = undefined
        this.recordEntryPointLoopMetric(entryPoint, metricStartTime, findingsBefore, skipped, skipReason, 1)
      }
    }
    if (this.timedOutEntryPoints > 0) {
      logger.info(`[symbolInterpret] ${this.timedOutEntryPoints} entrypoint(s) reached the time budget`)
    }
    return true
  }

  /**
   * entrypoint 时间预算：超过 `entryPointTimeoutQuickMs` 后在函数调用边界停止执行，已产生的告警保留。
   * @returns 是否应停止
   */
  protected override shouldAbortExecutionForTimeout(): boolean {
    return this.entryPointDeadline !== undefined && Date.now() >= this.entryPointDeadline
  }
}

export = CAnalyzer
