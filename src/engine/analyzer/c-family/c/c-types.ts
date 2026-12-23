/**
 * C 声明类型索引
 *
 * 引擎的值模型不区分“变量存储”与“值”：结构体对象按引用共享，`&x` 与 x 是同一个值。
 * 结构体按值复制、指针多级写回都需要知道表达式的声明类型，这里在解析后的 UAST 上
 * 做一次按词法作用域的类型标注：每个引用变量的 Identifier 记录其声明类型（`_meta.cType`）。
 */

/** struct/union 字段类型 */
type FieldTypes = Map<string, any>

const SKIP_KEYS = new Set(['loc', '_meta', 'parent', 'varType', 'returnType', 'as'])

/**
 *
 */
/** 编译单元中 struct/union、typedef 与变量的声明类型 */
export class CTypeIndex {
  constructor(private readonly scopedAliases = false) {}

  /** Does the source consequent contain a return or throw? Indexed before runtime annotations. */
  readonly branchExits = new WeakMap<object, boolean>()
  // A by-value parameter used exclusively as an operand of built-in
  // comparisons cannot change between those tests in this invocation.
  readonly stableComparisons = new WeakSet<object>()

  /** struct/union 名 → 字段类型（同名定义取第一个） */
  private structs = new Map<string, FieldTypes>()

  /** typedef 名 → 类型 */
  private typedefs = new Map<string, any>()

  // A function shard has only some of the original modules. Preserve
  // first-definition order from the complete domain, including typedefs
  // declared inside a sequence or a body that stayed on the coordinator.
  graphDeclarations() {
    return {
      structs: Array.from(this.structs, ([name, fields]) => [name, Array.from(fields)] as const),
      typedefs: Array.from(this.typedefs),
    }
  }

  useGraphDeclarations(declarations: ReturnType<CTypeIndex['graphDeclarations']>): void {
    this.structs = new Map(declarations.structs.map(([name, fields]) => [name, new Map(fields)]))
    this.typedefs = new Map(declarations.typedefs)
  }

  /**
   * 标注一个编译单元
   * @param unit - CompileUnit
   */
  annotate(unit: any): void {
    let exits = 0
    const compared = new Map<string, object[]>()
    const scopes: Array<Map<string, any>> = [new Map()]
    const define = (name: string | undefined, type: any) => {
      if (name && type) scopes[scopes.length - 1].set(name, type)
    }
    const lookup = (name: string) => {
      for (let i = scopes.length - 1; i >= 0; i--) {
        const t = scopes[i].get(name)
        if (t) return t
      }
      return undefined
    }
    const walk = (node: any, parent?: any): void => {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) {
        node.forEach(walk)
        return
      }
      if (node.type === 'ReturnStatement' || node.type === 'ThrowStatement') exits++
      switch (node.type) {
        case 'IfStatement': {
          walk(node.test)
          const before = exits
          walk(node.consequent)
          if (node.consequent) this.branchExits.set(node.consequent, exits > before)
          walk(node.alternative)
          return
        }
        case 'ClassDefinition':
          this.registerStruct(node)
          // A method defined in the class body still has a lexical parameter
          // scope. Do not treat data members as variables of the outer scope.
          if (Array.isArray(node.body)) {
            for (const member of node.body) if (member?.type === 'FunctionDefinition') walk(member)
          }
          return
        case 'Noop':
          if (node._meta?.typedef?.name && !this.typedefs.has(node._meta.typedef.name)) {
            this.typedefs.set(node._meta.typedef.name, node._meta.typedef.type)
          }
          return
        case 'FunctionDefinition':
          scopes.push(new Map())
          for (const p of node.parameters || []) {
            define(p?.id?.name, p?.varType)
            const param = p?._meta?.clang
            if (param?.kind === 'ParmVarDecl' && param.id && /^(?:const )?int$/.test(param.type))
              compared.set(param.id, [])
          }
          walk(node.body)
          scopes.pop()
          return
        case 'ScopedStatement':
        case 'ForStatement':
          scopes.push(new Map())
          for (const key in node) {
            if (!SKIP_KEYS.has(key) && Object.prototype.hasOwnProperty.call(node, key)) walk(node[key])
          }
          scopes.pop()
          return
        case 'VariableDeclaration':
          walk(node.init)
          define(node.id?.name, node.varType)
          return
        case 'Identifier': {
          const id = node._meta?.clangDeclarationId
          const tests = id && compared.get(id)
          if (tests) {
            if (parent?.type === 'BinaryExpression' && parent._meta?.clang?.kind === 'BinaryOperator' &&
                ['<', '<=', '==', '!=', '>=', '>'].includes(parent.operator) && parent.left === node)
              tests.push(parent)
            else compared.delete(id) // includes address-taking, references and writes
          }
          const t = lookup(node.name)
          if (t) {
            node._meta = node._meta || {}
            node._meta.cType = t
          }
          return
        }
        case 'MemberAccess':
          walk(node.object)
          if (node.computed) walk(node.property)
          return
        default:
          for (const key in node) {
            if (!SKIP_KEYS.has(key) && Object.prototype.hasOwnProperty.call(node, key)) walk(node[key], node)
          }
      }
    }
    walk(unit?.body)
    for (const tests of compared.values()) {
      if (tests.length > 1) for (const test of tests) this.stableComparisons.add(test)
    }
  }

  /**
   * @param node - ClassDefinition（struct/union）
   */
  private registerStruct(node: any): void {
    const name = node.id?.name
    if (!name || this.structs.has(name)) return
    const fields: FieldTypes = new Map(node._meta?.cGraphFields)
    for (const f of node.body || []) {
      if (f?.type === 'VariableDeclaration' && f.id?.name) fields.set(f.id.name, f.varType)
    }
    this.structs.set(name, fields)
  }

  /**
   * 展开 typedef
   * @param type - 类型
   * @returns 底层类型
   */
  resolve(type: any): any {
    for (let i = 0; type && i < 16; i++) {
      // Native C UAST also represents unqualified typedef names as ScopedType.
      // Concrete tags take priority. Do not rewrite qualified C++ names.
      const alias = this.scopedAliases && type.type === 'ScopedType' && !type.scope &&
        !type.typeArguments?.length && !this.structs.has(type.id?.name)
      if (type.type !== 'Identifier' && !alias) return type
      const name = alias ? type.id?.name : type.name
      const target = this.typedefs.get(name)
      if (target === type) return type
      if (!target) return type
      // `typedef struct { ... } S;`：匿名 struct 以 typedef 名登记
      if (target.type === 'ScopedType' && target.id?.name === 'struct' && this.structs.has(name)) {
        return { type: 'ScopedType', id: { type: 'Identifier', name }, _meta: { kind: 'struct' } }
      }
      type = target
    }
    return type
  }

  /**
   * @param type - 类型
   * @returns struct/union 的字段表
   */
  fieldsOf(type: any): FieldTypes | undefined {
    const t = this.resolve(type)
    if (t?.type === 'ScopedType') return this.structs.get(t.id?.name)
    return undefined
  }

  /**
   * @param type - 类型
   * @returns 是否为按值存储的 struct/union
   */
  isStruct(type: any): boolean {
    const t = this.resolve(type)
    return (t?.type === 'ScopedType' && ['struct', 'union'].includes(t._meta?.kind)) || !!this.fieldsOf(t)
  }

  /**
   * @param type - 类型
   * @returns 是否为数组
   */
  isArray(type: any): boolean {
    return this.resolve(type)?.type === 'ArrayType'
  }

  /**
   * @param type - 类型
   * @returns 是否为指针（包括函数指针）
   */
  isPointer(type: any): boolean {
    const t = this.resolve(type)
    return t?.type === 'PointerType' || t?.type === 'FuncType'
  }

  /**
   * @param type - 指针或数组类型
   * @returns 元素类型
   */
  elementOf(type: any): any {
    const t = this.resolve(type)
    return t?.type === 'PointerType' || t?.type === 'ArrayType' ? t.element : undefined
  }

  /**
   * 按位置的初始化列表按声明类型换成以字段名为键：parser 只认识本文件定义的 struct，
   * 头文件中定义的 struct 的 `{ a, b }` 保留为 TupleExpression；字段顺序在此由类型索引给出。
   * 数组元素与嵌套 struct 成员递归处理。
   * @param init - 初始化表达式
   * @param type - 声明类型
   * @param depth - 递归深度
   * @returns 键化后的初始化表达式；无法确定时原样返回
   */
  keyInitializer(init: any, type: any, depth = 0): any {
    if (!init?._meta?.initializerList || depth > 16) return init
    const element = this.isArray(type) ? this.elementOf(type) : undefined
    if (init.type === 'ObjectExpression') {
      const fields = element ? undefined : this.fieldsOf(type)
      if (!element && !fields) return init
      const properties = (init.properties || []).map((p: any) => {
        const memberType = element ?? fields!.get(p?.key?.name)
        const value = this.keyInitializer(p?.value, memberType, depth + 1)
        return value === p?.value ? p : { ...p, value }
      })
      return { ...init, properties }
    }
    const fields = init.type === 'TupleExpression' && !element ? this.fieldsOf(type) : undefined
    if (!fields) return init
    const names = [...fields.keys()]
    const properties = (init.elements || []).slice(0, names.length).map((value: any, i: number) => ({
      type: 'ObjectProperty',
      key: { type: 'Identifier', name: names[i], loc: value?.loc, _meta: {} },
      value: this.keyInitializer(value, fields.get(names[i]), depth + 1),
      loc: value?.loc,
      _meta: {},
    }))
    return { ...init, type: 'ObjectExpression', properties, elements: undefined }
  }

  /**
   * 表达式的声明类型
   * @param node - 表达式
   * @returns 类型；未知时为 undefined
   */
  typeOf(node: any): any {
    if (!node) return undefined
    switch (node.type) {
      case 'Identifier':
        return node._meta?.cType
      case 'CastExpression':
        return node.as
      case 'DereferenceExpression':
        return this.elementOf(this.typeOf(node.argument))
      case 'ReferenceExpression': {
        const t = this.typeOf(node.argument)
        return t ? { type: 'PointerType', element: t, kind: 'pointer' } : undefined
      }
      case 'MemberAccess': {
        const objectType = this.typeOf(node.object)
        if (node.computed) return this.elementOf(objectType)
        const structType = this.isPointer(objectType) ? this.elementOf(objectType) : objectType
        return this.fieldsOf(structType)?.get(node.property?.name)
      }
      case 'AssignmentExpression':
        return this.typeOf(node.left)
      default:
        return undefined
    }
  }
}
