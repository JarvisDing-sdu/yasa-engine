import * as fs from 'fs'
import * as path from 'path'
import CppAnalyzer = require('./cpp/cpp-analyzer')
import type { CallInfo } from '../common/call-args'
import { FunctionValue } from '../common/value/function'
import { methodKey } from './c/c-callbacks'

const AstUtil = require('../../../util/ast-util')
const { lodashCloneWithTag } = require('../../../util/clone-util')

// An inline getter can occur in hundreds of compilation units. Retain its
// identity in each module, but avoid creating a symbolic stack frame solely
// to discard a pure read. Unknown kinds, writes, default arguments, nested
// definitions, construction, direct calls and all indirect calls stay live.
function readOnlyExpression(node: any): boolean {
  if (!node) return true
  switch (node.type) {
    case 'Literal':
    case 'ThisExpression':
    case 'Noop':
    case 'Identifier':
      return true
    case 'ScopedStatement':
      return Array.isArray(node.body) && node.body.every(readOnlyExpression)
    case 'Sequence':
      return Array.isArray(node.expressions) && node.expressions.every(readOnlyExpression)
    case 'ReturnStatement':
    case 'ReferenceExpression':
    case 'DereferenceExpression':
      return readOnlyExpression(node.argument)
    case 'ExpressionStatement':
    case 'CastExpression':
      return readOnlyExpression(node.expression)
    case 'MemberAccess':
      return readOnlyExpression(node.object) && readOnlyExpression(node.property)
    case 'UnaryExpression':
      return ['~', '-', '+', '!'].includes(node.operator) && readOnlyExpression(node.argument)
    case 'BinaryExpression':
      return readOnlyExpression(node.left) && readOnlyExpression(node.right)
    case 'IfStatement':
    case 'ConditionalExpression':
      return (
        readOnlyExpression(node.test) && readOnlyExpression(node.consequent) && readOnlyExpression(node.alternative)
      )
    default:
      return false
  }
}

/** One instance contains exactly one selected link domain. */
class CFamilyAnalyzer extends CppAnalyzer {
  protected override languageId: string = 'cpp'

  private staticKeys = new Set<string>()

  private unitLanguage = new Map<string, string>()

  private compilerFunctions = new Map<string, any>()
  private localCallbackRoots = new Map<string, FunctionValue>()

  protected override callbackDefinitions(candidate: { name: string; file: string }): any[] {
    const address = this.callbacks.staticAddresses.get(candidate.name)
    if (!address) return super.callbackDefinitions(candidate)
    const local = this.localCallbackRoots.get(candidate.name)
    if (local) return [local]
    const method =
      this.graphMethods.get(candidate.file)?.get(address.symbol) ||
      (!address.local && this.externalDefinitions.get(address.symbol))
    return method ? [this.bindGraphRoot(method.closure, method.definition)] : []
  }

  // Class scope has a single lookup slot per method name. The full-graph
  // checker also needs a root for each distinct body behind that slot.
  private readonly methodBodies = new Map<any, any>()

  // Both languages create C module scopes. The common watcher checks
  // observable bindings and falls back to dense joins for unsupported values.
  readonly supportsCNamespaceJoins = true

  // Out-of-line bodies retain their defining module as their lexical scope.
  private readonly externalDefinitions = new Map<string, { closure: any; definition: any } | null>()

  // Inline definitions from a project header are instantiated in multiple modules.
  private readonly moduleMethods = new Map<string, Map<string, { closure: any; definition: any } | null>>()

  // Internal names and inline definitions can recur in other translation units.
  private readonly graphMethods = new Map<string, Map<string, { closure: any; definition: any } | null>>()

  resolveCallgraphMethod(call: any): { closure: any; definition: any } | undefined {
    const symbol = call?._meta?.clangSameUnitMethod
    const direct = call?.callee?._meta?.clangDirectMethod
    const file = call?.loc?.sourcefile
    const local = symbol && this.graphMethods.get(file)?.get(symbol)
    if (local) return local
    if (!direct) return undefined
    return this.moduleMethods.get(file)?.get(direct) || this.externalDefinitions.get(direct) || undefined
  }

  override processFunctionDefinition(scope: any, node: any, state: any): any {
    const closure = super.processFunctionDefinition(scope, node, state)
    if (this.graphTransfer && scope.vtype === 'class' && node.body && closure?.ast?.fdef && node._meta?.nodehash) {
      this.methodBodies.set(node, closure)
    }
    const graphSymbol = node._meta?.clangSameUnitMethodDefinition ||
      (node._meta?.isConstructor && node.body && node._meta.clang?.mangledName)
    const file = node.loc?.sourcefile
    if (graphSymbol && file && scope.vtype === 'class') {
      let methods = this.graphMethods.get(file)
      if (!methods) {
        methods = new Map()
        this.graphMethods.set(file, methods)
      }
      const prior = methods.get(graphSymbol)
      methods.set(graphSymbol, prior === undefined || prior?.definition === node ? { closure, definition: node } : null)
    }
    const symbol = node._meta?.clangDirectMethodDefinition || (node._meta?.clangExternalConstructor && node._meta.clang?.mangledName)
    if (symbol && scope.vtype === 'class') {
      const match = { closure, definition: node }
      const previous = this.externalDefinitions.get(symbol)
      this.externalDefinitions.set(symbol, previous === undefined || previous?.definition === node ? match : null)
      const file = node.loc?.sourcefile
      if (node._meta?.clangDirectMethodDefinition && file) {
        let methods = this.moduleMethods.get(file)
        if (!methods) {
          methods = new Map()
          this.moduleMethods.set(file, methods)
        }
        const local = methods.get(symbol)
        methods.set(symbol, local === undefined || local?.definition === node ? match : null)
      }
    }
    return closure
  }

  /** Bind a compiler-selected method without changing the class overload set. */
  private directMethod(symbol: string | undefined, file?: string, receiver?: any, includeInline = false): any {
    if (!symbol) return undefined
    const local = includeInline && file ? this.graphMethods.get(file)?.get(symbol) : undefined
    if (local === null) return undefined
    const match = local ?? (file ? this.moduleMethods.get(file)?.get(symbol) : undefined) ?? this.externalDefinitions.get(symbol)
    if (!match) return undefined
    const bound = lodashCloneWithTag(match.closure)
    bound.ast = match.definition
    bound.ast.fdef = match.definition
    bound.overloaded = undefined
    bound._this = receiver
    return bound
  }

  protected override bindMemberReceiver(member: any, receiver: any, node: any): any {
    // The receiver may be a union after a branch or loop. A statically selected
    // nonvirtual method still has one body, and its this value is that same union.
    // super points to the immediate base of the *object*. A nested base
    // initializer must call the constructor selected for the enclosing
    // constructor, still writing fields into that same object.
    const base = node._meta?.clangBaseConstructor
    const symbol = base ? node._meta.clangConstructorSymbol : node._meta?.clangDirectMethod
    if (symbol) {
      const resolved = member?.ast?.fdef?._meta?.clang?.mangledName
      // An aggregate created by an initializer list can have fields but no
      // method table. Clang still selected one concrete, same-unit body
      // (for example a generated copy assignment). Never guess by name.
      const local = resolved ? resolved !== symbol : !base && member?.vtype !== 'fclos' && receiver?.vtype === 'object'
      const bound = this.directMethod(symbol, node.loc?.sourcefile, base ? this.thisFClos : receiver, local)
      if (bound) return bound
    }
    // Reading a data member that points at an object must not rebind
    // that object's this pointer to the container (box.ptr->increment()).
    // Keep binding the actual method when it is looked up on the object.
    if (member?.vtype === 'object' && node._meta?.clang?.kind === 'MemberExpr') return member
    return super.bindMemberReceiver(member, receiver, node)
  }

  protected override heapConstructorBySymbol(closure: any, symbol: string): any {
    return super.heapConstructorBySymbol(closure, symbol) ??
      super.heapConstructorBySymbol(this.externalDefinitions.get(symbol)?.closure, symbol)
  }

  override buildNewObject(fdef: any, fclos: any, state: any, node: any, scope: any, callInfo: CallInfo): any {
    // A qualified class name can be unavailable in the caller's runtime scope.
    // Keep the caller's class if its qualified name identifies the same owner.
    const symbol = node._meta?.clangConstructorSymbol
    // Inline constructors can belong to a qualified name or alias that
    // is unavailable by name here. Reject an ambiguous same-unit binding.
    const local = symbol && this.graphMethods.get(node.loc?.sourcefile)?.get(symbol)
    const match = local === undefined && symbol ? this.externalDefinitions.get(symbol) : local
    const owner = match?.definition?._meta?.isConstructor && match.closure.parent
    if (owner?.ast?.cdef && owner.ast.cdef._meta.qualifiedName !== fdef?._meta?.qualifiedName) {
      return super.buildNewObject(owner.ast.cdef, owner, state, node, scope, callInfo)
    }
    return super.buildNewObject(fdef, fclos, state, node, scope, callInfo)
  }

  /**
   * Persist phase boundaries so timeout reports identify unfinished work.
   * @param stage
   * @param fields
   */
  private recordProgress(stage: string, fields: Record<string, unknown>): void {
    if (this.options.cFamilyProgressFile) {
      fs.appendFileSync(
        this.options.cFamilyProgressFile,
        `${JSON.stringify({ stage, ...fields, time: new Date().toISOString() })}\n`
      )
    }
  }

  /**
   * Cover main and recursive components that have no zero-indegree function.
   * @param entries
   * @returns {any[]} Additional closures needed to cover the compiler call graph.
   */
  extraCompilerRoots(entries: any[]): any[] {
    const graph = this.ainfo.callgraph
    const calls = new Map<string, Set<string>>()
    const byUuid = new Map(Array.from(this.compilerFunctions, ([name, closure]) => [closure.uuid, name] as const))
    for (const edge of graph.edges.values()) {
      const caller = byUuid.get(graph.nodes.get(edge.sourceNodeId)?.opts?.funcSymbolUuid)
      const target = byUuid.get(graph.nodes.get(edge.targetNodeId)?.opts?.funcSymbolUuid)
      if (!caller || !target) continue
      if (!calls.has(caller)) calls.set(caller, new Set())
      calls.get(caller)!.add(target)
    }
    const visited = new Set<string>()
    const selected: any[] = []
    const reach = (name: string): void => {
      const work = [name]
      while (work.length) {
        const current = work.pop()!
        if (visited.has(current)) continue
        visited.add(current)
        work.push(...(calls.get(current) || []))
      }
    }
    for (const entry of entries) reach(entry.functionName)
    const names = [...this.compilerFunctions.keys()].sort()
    if (this.compilerFunctions.has('main') && !entries.some((entry) => entry.functionName === 'main')) {
      selected.push(this.compilerFunctions.get('main'))
      reach('main')
    }
    for (const name of names) {
      if (visited.has(name)) continue
      selected.push(this.compilerFunctions.get(name))
      reach(name)
    }
    return selected
  }

  /**
   * Register each already-prepared translation unit in its own module.
   * @param directory
   */
  override async scanModules(directory: string): Promise<void> {
    this.recordProgress('scan-start', { directory })
    const units = this.options.cFamilyUnits
    if (!Array.isArray(units) || !units.length) throw new Error('Missing prepared C-family units')
    for (const unit of units) {
      for (const dependency of unit.dependencies) {
        if (!this.sourceCodeCache.has(dependency.file)) {
          this.sourceCodeCache.set(dependency.file, fs.readFileSync(dependency.file, 'utf8').split('\n'))
        }
      }
      this.sourceCodeCache.set(unit.moduleFile, fs.readFileSync(unit.projectTextFile, 'utf8').split('\n'))
      this.unitLanguage.set(unit.moduleFile, unit.language)
      this.languageId = unit.language
      this.graphTransfer = !!unit.graphTransfer
      const json = fs.readFileSync(unit.astFile, 'utf8')
      const ast = unit.graphTransfer ? AstUtil.readGraphAst(json, unit.moduleFile) : JSON.parse(json)
      if (!unit.graphTransfer) AstUtil.annotateAST(ast, { skipSourcefile: true })
      this.recordProgress('unit-start', { file: unit.moduleFile })
      this.processModule(ast, unit.moduleFile)
      this.recordProgress('unit-complete', { file: unit.moduleFile })
    }
    for (const closure of Object.values<any>(this.topScope.context.funcs)) {
      const def = closure.ast?.fdef
      if (def?.type === 'FunctionDefinition') {
        this.compilerFunctions.set(def.id.name, closure)
        this.methodBodies.delete(def)
      }
    }
    for (const [definition, closure] of this.methodBodies) {
      this.topScope.context.funcs['method:' + definition._meta.nodehash] = this.bindGraphRoot(closure, definition)
    }
    this.methodBodies.clear()
    // Local-class static callbacks have no receiver and cannot capture an
    // enclosing automatic variable. Register their real bodies as graph roots
    // before the first dispatch, independent of the module traversal order.
    if (this.graphTransfer)
      for (const [key, definition] of this.callbacks.localStaticMethods) {
        if (!this.callbacks.staticAddresses.has(key)) continue
        const parent = this.moduleScopes.get(definition.loc?.sourcefile)
        if (!parent) continue
        const closure = new FunctionValue('', {
          sid: definition.id.name,
          qid: parent.qid + '.' + definition._meta.clangLocalStaticMethod,
          decls: {},
          parent,
          ast: definition,
        })
        closure.ast.fdef = definition
        this.localCallbackRoots.set(key, closure)
        this.topScope.context.funcs['method:' + definition._meta.nodehash] = closure
      }
  }

  private bindGraphRoot(closure: any, definition: any): any {
    const root = lodashCloneWithTag(closure)
    root.ast = definition
    root.ast.fdef = definition
    root.overloaded = undefined
    return root
  }

  // A prepared module lives in the report directory, outside the source
  // tree. Subtracting the source path length can truncate an unrelated path
  // and change names when the report directory changes. Unit IDs already
  // distinguish different build configurations and same-basename files.
  protected override moduleScopeId(file: string): string {
    const stem = path.basename(file, path.extname(file))
    return /^[0-9a-f]{64}$/.test(stem) ? 'units/' + stem : super.moduleScopeId(file)
  }

  override processCompileUnit(scope: any, node: any, state: any): any {
    // CTypeIndex and CCallbackIndex have already read the complete tree. A
    // field-only C tag describes a layout, not an object: declaring it runs
    // neither a field initializer nor a method. Never project C++ classes.
    if (this.languageId === 'c' && this.graphTransfer && Array.isArray(node.body)) {
      const body = node.body.filter(
        (item: any) =>
          item?.type !== 'Noop' &&
          !(
            item?.type === 'ClassDefinition' &&
            item._meta?.clang?.kind === 'RecordDecl' &&
            Array.isArray(item.body) &&
            item.body.every((field: any) => field?.type === 'VariableDeclaration' && !field.init)
          )
      )
      if (body.length !== node.body.length) return super.processCompileUnit(scope, { ...node, body }, state)
    }
    return super.processCompileUnit(scope, node, state)
  }

  private graphTransfer = false

  protected override isReadOnlyGraphLeaf(definition: any): boolean {
    return (
      this.graphTransfer &&
      !definition._meta?.isConstructor &&
      !definition._meta?.cppLambda &&
      Array.isArray(definition.parameters) &&
      !definition.parameters.some((p: any) => p.init) &&
      readOnlyExpression(definition.body)
    )
  }

  override executeCall(node: any, closure: any, state: any, scope: any, callInfo: any): any {
    const previous = this.languageId
    this.languageId = this.unitLanguage.get(closure?.ast?.fdef?.loc?.sourcefile) || previous
    try {
      // An independent graph root has no actual arguments. Matching its
      // empty argument vector against the overload set would pick foo()
      // even for the root representing foo(int). Ordinary calls still bind
      // via the receiver and compiler-selected declaration.
      if (
        this.graphTransfer &&
        node?.type === 'FunctionDefinition' &&
        node === closure?.ast?.fdef &&
        !state.callstack?.length &&
        closure.overloaded?.length > 1
      ) {
        closure = this.bindGraphRoot(closure, node)
      }
      return super.executeCall(node, closure, state, scope, callInfo)
    } finally {
      this.languageId = previous
    }
  }

  /**
   * Resolve compiler-bound globals in the link-domain scope.
   * @param scope
   * @param node
   * @param state
   * @returns {any} The existing symbolic value.
   */
  override processIdentifier(scope: any, node: any, state: any): any {
    const address = this.graphTransfer && node._meta?.clangStaticMethodAddress
    if (address) {
      const key = methodKey(address.symbol, node.loc?.sourcefile, address.local)
      const local = this.localCallbackRoots.get(key)
      if (local) return local
    }
    const method = this.directMethod(node._meta?.clangDirectMethod, node.loc?.sourcefile)
    if (method) return method
    const symbol = node?._meta?.cFamilySymbol
    if (symbol?.kind === 'function') {
      const definition = this.compilerFunctions.get(symbol.key)
      if (definition) return definition
    }
    return super.processIdentifier(symbol?.kind === 'variable' && symbol.global ? this.topScope : scope, node, state)
  }

  /**
   * Store compiler-bound globals in the link-domain scope.
   * @param scope
   * @param node
   * @param value
   * @param state
   * @param oldValue
   * @returns {any} The saved symbolic value.
   */
  override saveVarInScope(scope: any, node: any, value: any, state: any, oldValue: any = null): any {
    const symbol = node?._meta?.cFamilySymbol
    return super.saveVarInScope(
      symbol?.kind === 'variable' && symbol.global ? this.topScope : scope,
      node,
      value,
      state,
      oldValue
    )
  }

  /**
   * Initialize static local storage once within an entrypoint.
   * @param scope
   * @param node
   * @param state
   * @returns {any} The local static value.
   */
  override processVariableDeclaration(scope: any, node: any, state: any): any {
    const symbol = node?._meta?.cFamilySymbol
    // In-class constant initializers are evaluated in class scope, whereas
    // a qualified reference uses the compiler's link-domain key, even after
    // template substitution. Expose the same immutable value at both sites.
    if (scope?.vtype === 'class' && symbol?.kind === 'variable' && symbol.global && !symbol.staticLocal &&
        node._meta.storage?.includes('static') && node.id?.name === symbol.key &&
        /^const (?:bool|int|long|long long|unsigned int)$/.test(node._meta.clang?.type) && node.init) {
      const value = super.processVariableDeclaration(scope, node, state)
      this.saveVarInCurrentScope(this.topScope, node.id, value, state)
      return value
    }
    if (!symbol?.staticLocal) return super.processVariableDeclaration(scope, node, state)
    const { name } = node.id
    if (Object.prototype.hasOwnProperty.call(this.topScope.value, name)) return this.topScope.value[name]
    this.staticKeys.add(name)
    const init = node.init ? this.processInstruction(scope, node.init, state) : node.init
    return super.processVariableDeclaration(this.topScope, { ...node, init }, state)
  }

  /**
   * Analyze entrypoints sequentially, isolating their static storage snapshots.
   * @returns {Promise<boolean>} Whether interpretation completed.
   */
  override async symbolInterpret(): Promise<boolean> {
    const entries = this.entryPoints
    try {
      for (const entry of entries || []) {
        for (const key of this.staticKeys) delete this.topScope.value[key]
        this.staticKeys.clear()
        this.entryPoints = [entry]
        this.recordProgress('entry-start', { name: entry.functionName })
        // One shared analyzer state requires sequential entrypoint interpretation.
        // eslint-disable-next-line no-await-in-loop
        await super.symbolInterpret()
        this.recordProgress('entry-complete', { name: entry.functionName })
      }
      this.options.cFamilyCompletion = { timedOutEntryPoints: this.getTimedOutCEntryPointCount() }
      return true
    } finally {
      this.entryPoints = entries
    }
  }
}

export = CFamilyAnalyzer
