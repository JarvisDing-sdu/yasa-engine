/**
 * C 函数指针字段的回调汇总（供调用图使用）
 *
 * --dumpAllCG 逐个函数单独分析：`p->cb(...)` 中的 p 来自参数，或回调由另一个函数写入字段时，
 * 调用处的值未知。这里按“struct 名.字段名”汇总全项目写入该字段的函数：
 * - 赋值 `x->f = fn` / `x.f = &fn`（含宏展开出的赋值）；
 * - 初始化列表（全局/局部、按位置或按字段名、struct 数组与嵌套 struct）。
 * 调用处按接收者的声明类型取候选，字段同名但 struct 不同的不会混在一起；
 * 直接访问只读 C 对象的已绑定字段时按对象匹配。其余同类型对象按类型合并。
 */
import type { CTypeIndex } from './c-types'
import { foldConstant } from './c-const-eval'

/** 写入回调字段的函数：名字及所在文件（static 函数按文件解析） */
export interface CallbackCandidate {
  name: string
  file: string
}

interface Registration {
  destinations: Set<string>
  arguments: Map<string, CallbackCandidate>
  forwards?: Set<Registration>
}

const SKIP_KEYS = new Set(['loc', '_meta', 'parent', 'varType', 'returnType', 'as'])

/**
 * 去掉不改变被调函数的包装：类型转换、取地址
 * @param node - 表达式
 * @returns 内层表达式
 */
function unwrap(node: any): any {
  let current = node
  while (current?.type === 'CastExpression' || current?.type === 'ReferenceExpression') {
    current = current.type === 'CastExpression' ? current.expression : current.argument
  }
  return current
}

// The compiler key includes the link domain and, for internal linkage, the translation unit.
function variableKey(node: any): string | undefined {
  const symbol = node?.type === 'Identifier' && node._meta?.cFamilySymbol
  return symbol?.kind === 'variable' && symbol.global ? 'variable:' + symbol.key : undefined
}

function callTarget(callee: any): any {
  let current = unwrap(callee)
  while (current?.type === 'DereferenceExpression') current = unwrap(current.argument)
  return current
}

// Free functions already have a domain key. Clang gives non-virtual C++
// methods distinct ABI names per overload. A unit-local method may share its
// ABI spelling with an unrelated method in a different translation unit.
export function methodKey(symbol: string, file: string, local: boolean): string {
  return local ? '@local:' + file + ':' + symbol : '@method:' + symbol
}

function virtualKey(family: string, file: string): string {
  return '@virtual:' + methodKey(family, file, family.includes('GLOBAL__N_'))
}

function ownerKey(owner: any): string | undefined {
  if (owner?._meta?.clangVirtualCallback) return virtualKey(owner._meta.clangVirtualCallback, owner.loc?.sourcefile)
  const symbol = owner?.id?._meta?.cFamilySymbol
  if (symbol?.kind === 'function') return symbol.key
  const method = owner?._meta?.clangSameUnitMethodDefinition
  if (method) return methodKey(method, owner.loc?.sourcefile, owner._meta.clangMethodLocal)
  const ctor = owner?._meta?.isConstructor && owner._meta.clang?.mangledName
  if (ctor) return methodKey(ctor, owner.loc?.sourcefile, ctor.includes('GLOBAL__N_'))
  return undefined
}

/** Per-domain callback targets indexed by struct field or compiler-bound storage. */
export class CCallbackIndex {
  private targets = new Map<string, CallbackCandidate[]>()

  // A registration function can store a formal parameter in a field while
  // callers in other translation units supply the concrete function address.
  private registrations = new Map<string, Registration>()
  // Clang declaration IDs are local to one compiler invocation.
  private variableFormals = new Map<string, Registration>()
  private queueAliases = new Map<string, Registration>()

  private reassigned = new WeakSet<object>()

  readonly localStaticMethods = new Map<string, any>()

  readonly staticAddresses = new Map<string, { symbol: string; local: boolean }>()

  private registration(symbol: string, index: number) {
    const slot = symbol + ':' + index
    let entry = this.registrations.get(slot)
    if (!entry) {
      entry = { destinations: new Set(), arguments: new Map() }
      this.registrations.set(slot, entry)
    }
    return entry
  }

  /**
   * @param types - 已标注各编译单元的类型索引
   */
  constructor(private readonly types: CTypeIndex) {}

  /**
   * 汇总一个编译单元（须先由 CTypeIndex.annotate 标注）
   * @param unit - CompileUnit
   * @param file - 文件名
   */
  collect(unit: any, file: string): void {
    const walk = (node: any, owner?: any): void => {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) {
        for (const item of node) walk(item, owner)
        return
      }
      // Use the same constant-branch rules as symbolic execution. Visiting
      // a disabled registration would introduce its callback at every use.
      if (node.type === 'IfStatement' || node.type === 'ConditionalExpression') {
        const test = foldConstant(node.test)
        if (test !== undefined) {
          walk(node.test, owner)
          walk(test ? node.consequent : node.alternative, owner)
          return
        }
      }
      if (node.type === 'BinaryExpression' && (node.operator === '&&' || node.operator === '||')) {
        const test = foldConstant(node.left)
        if (test !== undefined && (node.operator === '&&') === (test === 0)) {
          walk(node.left, owner)
          return
        }
      }
      if (node.type === 'FunctionDefinition') {
        owner = node
        const symbol = node._meta?.clangLocalStaticMethod
        if (symbol) this.localStaticMethods.set(methodKey(symbol, file, true), node)
      }
      if (node.type === 'CallExpression' || (node.type === 'NewExpression' && node._meta?.clangCallbackConstructor))
        this.recordFunctionArguments(node, file, owner)
      if (node.type === 'AssignmentExpression' && node.operator === '=') {
        const key = this.fieldKey(node.left) || variableKey(node.left)
        if (!key && node.left?.type === 'Identifier') {
          const parameter = this.callbackParameter(owner, node.left)
          if (parameter) this.reassigned.add(parameter)
          if (this.queueAliases.size && node.left._meta?.clangDeclarationId)
            this.queueAliases.delete(file + ':' + node.left._meta.clangDeclarationId)
        }
        const name = this.functionName(node.right)
        if (key && name) this.add(key, name, file)
        if (key)
          this.recordParameterStore(key, owner, node.right, file, !!node.left?.property?._meta?.clangCallbackField)
      } else if (node.type === 'VariableDeclaration' && node.init) {
        if (node.id?._meta?.clangDeclarationId && node.init.type === 'MemberAccess') {
          const stored = this.queueSlot(node.init, file)
          if (stored) this.queueAliases.set(file + ':' + node.id._meta.clangDeclarationId, stored)
        }
        // C's immutable aggregate can be selected by its link identity even
        // across translation units. A const pointer can still point at mutable
        // storage. Do not apply this proof to indirection or C++ mutable fields.
        const type = node._meta?.clang?.type
        const object =
          unit.language === 'c' && typeof type === 'string' && /^const (?:struct )?[A-Za-z_]\w*$/.test(type)
            ? variableKey(node.id)
            : undefined
        this.fromInitializer(this.types.keyInitializer(node.init, node.varType), node.varType, file, 0, object)
      }
      for (const key in node) {
        if (SKIP_KEYS.has(key) || !Object.prototype.hasOwnProperty.call(node, key)) continue
        const child = node[key]
        if (child && typeof child === 'object') walk(child, owner)
      }
    }
    walk(unit?.body)
  }

  private callbackParameter(owner: any, node: any): any {
    const id = node?._meta?.clangDeclarationId
    if (!id || node?.type !== 'Identifier') return
    return owner?.parameters?.find(
      (p: any) =>
        p.id?._meta?.clangDeclarationId === id &&
        (p.varType?.type === 'FuncType' || p.varType?.element?.type === 'FuncType')
    )
  }

  /** Propagate concrete function addresses through wrapper parameters.
   * Registrations may arrive in any unit order and wrappers can be recursive. */
  private registerCandidate(entry: Registration, candidate: CallbackCandidate): void {
    const queue = [entry]
    for (let i = 0; i < queue.length; ++i) {
      const slot = queue[i]
      if (slot.arguments.has(candidate.name)) continue
      slot.arguments.set(candidate.name, candidate)
      for (const destination of slot.destinations) this.add(destination, candidate.name, candidate.file)
      if (slot.forwards) for (const next of slot.forwards) queue.push(next)
    }
  }

  // A member queue has a declaration ID within its compilation unit. Match
  // emplace(args) with front()/back() only for std::queue, and only when
  // the element has an unambiguous, direct parameter-to-field initializer.
  // These are possible queued callbacks, not a simulation of the FIFO order.
  private queueKey(call: any, file: string, arity: number): string | undefined {
    const receiver = call?.callee?.object
    const field = receiver?.property?._meta?.clangDeclarationId
    const type = receiver?._meta?.clang?.type
    if (!field || receiver.object?.type !== 'ThisExpression' || !type || !/^std::(?:__\w+::)?queue</.test(type)) return
    return '@queue:' + file + ':' + field + ':' + arity
  }

  private queueSlot(read: any, file: string): Registration | undefined {
    const init = read?.property?._meta?.clangCallbackInitializer
    if (!init) return
    const call = read.object
    const name = call?.callee?.property?.name
    if (name !== 'front' && name !== 'back') return
    const key = this.queueKey(call, file, init.arity)
    if (key) return this.registration(key, init.index)
  }

  /** Prefer a shared virtual slot or a typed queue before resolving a concrete function. */
  private registrationKey(call: any, file: string): string | undefined {
    const family = call._meta?.clangVirtualCallback
    if (family) return virtualKey(family, file)
    if (call.callee?.property?.name === 'emplace') {
      const queue = this.queueKey(call, file, call.arguments.length)
      if (queue) return queue
    }
    const symbol = call.callee?._meta?.cFamilySymbol
    if (symbol?.kind === 'function') return symbol.key
    const direct = call.callee?._meta?.clangDirectMethod
    const ctor = call._meta?.clangCallbackConstructor
    const method = direct || call._meta?.clangSameUnitMethod || ctor
    return method && methodKey(method, file, ctor ? ctor.includes('GLOBAL__N_') : !direct)
  }

  private recordFunctionArguments(call: any, file: string, owner: any): void {
    const symbol = call.callee?._meta?.cFamilySymbol
    const key = this.registrationKey(call, file)
    if (!key) return
    for (const [index, argument] of call.arguments.entries()) {
      const value = unwrap(argument)
      if (value?.type !== 'Identifier') continue
      const target = value._meta?.cFamilySymbol
      const address = value._meta?.clangStaticMethodAddress
      if (target?.kind === 'function' || address) {
        const name = address ? methodKey(address.symbol, file, address.local) : target.key
        if (address) this.staticAddresses.set(name, address)
        this.registerCandidate(this.registration(key, index), { name, file })
        continue
      }
      if (target || symbol?.library) continue
      const source = ownerKey(owner)
      if (!source) continue
      const parameter = this.callbackParameter(owner, value)
      if (!parameter || this.reassigned.has(parameter)) continue
      const from = this.registration(source, owner.parameters.indexOf(parameter))
      const to = this.registration(key, index)
      if (from === to || from.forwards?.has(to)) continue
      ;(from.forwards ??= new Set()).add(to)
      for (const candidate of from.arguments.values()) this.registerCandidate(to, candidate)
    }
  }

  /** Only supply alternatives when the engine still holds this exact formal.
   * A resolved assignment to the parameter takes precedence. */
  invokedParameter(callee: any, formal: any, owner: any): Iterable<CallbackCandidate> {
    const symbol = ownerKey(owner)
    const target = callTarget(callee)
    const id = formal?._meta?.clangDeclarationId
    if (
      !id ||
      !symbol ||
      target?._meta?.clangDeclarationId !== id ||
      target.loc?.sourcefile !== formal.loc?.sourcefile ||
      owner.loc?.sourcefile !== formal.loc?.sourcefile
    )
      return []
    const parameter = this.callbackParameter(owner, target)
    if (!parameter) return []
    const key = symbol + ':' + owner.parameters.indexOf(parameter)
    return this.registrations.get(key)?.arguments.values() || []
  }

  private recordParameterStore(destination: string, owner: any, rhs: any, file: string, typedField: boolean): void {
    const id = rhs?._meta?.clangDeclarationId
    if (rhs?.type !== 'Identifier' || !id) return
    const key = ownerKey(owner)
    if (!key) return
    if (!typedField && owner.id?._meta?.cFamilySymbol?.languageLinkage !== 'C' && !destination.startsWith('variable:'))
      return
    const index = owner.parameters.findIndex((p: any) => p.id?._meta?.clangDeclarationId === id)
    if (index < 0 || this.reassigned.has(owner.parameters[index])) return
    const slot = this.registration(key, index)
    slot.destinations.add(destination)
    if (typedField || destination.startsWith('variable:')) this.variableFormals.set(file + ':' + id, slot)
    for (const candidate of slot.arguments.values()) this.add(destination, candidate.name, candidate.file)
  }

  /** Only replace a placeholder for this slot's actual registered parameter. */
  candidatesForFormal(callee: any, formal: any): Iterable<CallbackCandidate> {
    const target = callTarget(callee)
    const key = variableKey(target) || this.typedFieldKey(target)
    const id = formal?._meta?.clangDeclarationId
    if (!key || !id) return []
    const slot = this.variableFormals.get(formal.loc?.sourcefile + ':' + id)
    return slot?.destinations.has(key) ? slot.arguments.values() : []
  }

  private typedFieldKey(node: any): string | undefined {
    const field = node?.property?._meta?.clangCallbackField
    if (field && field.includes('anonymous_namespace::')) {
      const file = node.loc?.sourcefile
      return file ? file + ':' + field : undefined
    }
    return field
  }

  candidatesFor(callee: any): CallbackCandidate[] {
    const target = callTarget(callee)
    if (
      target?.type === 'Identifier' &&
      this.queueAliases.size &&
      target._meta?.clangDeclarationId &&
      target.loc?.sourcefile
    ) {
      const alias = this.queueAliases.get(target.loc.sourcefile + ':' + target._meta.clangDeclarationId)
      if (alias) return [...alias.arguments.values()]
    }
    if (target?.type === 'MemberAccess' && !target.computed && target.property?.name) {
      const stored = this.queueSlot(target, target.loc?.sourcefile)
      if (stored) return [...stored.arguments.values()]
      const object = variableKey(target.object)
      const exact = object && this.targets.get(object + '.' + target.property.name)
      if (exact) return exact
    }
    const key = this.fieldKey(target) || variableKey(target)
    return key ? this.targets.get(key) || [] : []
  }

  /**
   * @param node - 表达式
   * @returns `struct名.字段名`；不是已知 struct 的字段访问时为 undefined
   */
  fieldKey(node: any): string | undefined {
    if (node?.type !== 'MemberAccess' || node.computed || !node.property?.name) return undefined
    const field = this.typedFieldKey(node)
    if (field) return field
    const objectType = this.types.typeOf(node.object)
    const structType = this.types.isPointer(objectType) ? this.types.elementOf(objectType) : objectType
    const name = this.structName(structType)
    return name ? `${name}.${node.property.name}` : undefined
  }

  /**
   * @param type - 类型
   * @returns struct/union 名（typedef 展开后）
   */
  private structName(type: any): string | undefined {
    const t = this.types.resolve(type)
    return t?.type === 'ScopedType' && this.types.fieldsOf(t) ? t.id?.name : undefined
  }

  /**
   * @param node - 赋值右侧或初始化值
   * @returns 函数名；变量（带声明类型的标识符）不算
   */
  private functionName(node: any): string | undefined {
    const inner = unwrap(node)
    return inner?.type === 'Identifier' && !inner._meta?.cType ? inner.name : undefined
  }

  /**
   * @param init - 已按字段名键化的初始化列表
   * @param type - 声明类型
   * @param file - 文件名
   * @param depth - 递归深度
   * @param object - 已确认的只读 C 聚合对象，只用于该对象的直接字段
   */
  private fromInitializer(init: any, type: any, file: string, depth: number, object?: string): void {
    if (init?.type !== 'ObjectExpression' || depth > 16) return
    const element = this.types.isArray(type) ? this.types.elementOf(type) : undefined
    const fields = element ? undefined : this.types.fieldsOf(type)
    const struct = element ? undefined : this.structName(type)
    for (const property of init.properties || []) {
      if (element) {
        this.fromInitializer(property?.value, element, file, depth + 1)
        continue
      }
      const field = property?.key?.name
      if (!fields || !struct || !field || !fields.has(field)) continue
      const name = this.functionName(property.value)
      if (name) {
        this.add(`${struct}.${field}`, name, file)
        if (object && unwrap(property.value)?._meta?.cFamilySymbol?.kind === 'function')
          this.add(object + '.' + field, name, file)
      } else this.fromInitializer(property.value, fields.get(field), file, depth + 1)
    }
  }

  /**
   * @param key - `struct名.字段名`
   * @param name - 函数名
   * @param file - 文件名
   */
  private add(key: string, name: string, file: string): void {
    const list = this.targets.get(key) || []
    if (!list.some((c) => c.name === name && c.file === file)) list.push({ name, file })
    this.targets.set(key, list)
  }
}
