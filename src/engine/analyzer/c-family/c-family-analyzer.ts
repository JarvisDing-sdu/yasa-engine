import * as fs from 'fs'
import CppAnalyzer = require('../cpp/common/cpp-analyzer')
import type { CallInfo } from '../common/call-args'

const AstUtil = require('../../../util/ast-util')
const { lodashCloneWithTag } = require('../../../util/clone-util')

/** One instance contains exactly one selected link domain. */
class CFamilyAnalyzer extends CppAnalyzer {
  protected override languageId: string = 'cpp'

  private staticKeys = new Set<string>()

  private unitLanguage = new Map<string, string>()

  private compilerFunctions = new Map<string, any>()

  get hasCUnits(): boolean {
    return this.options.cFamilyUnits.some((unit: any) => unit.language === 'c')
  }

  // Out-of-line bodies retain their defining module as their lexical scope.
  private readonly externalDefinitions = new Map<string, { closure: any; definition: any } | null>()

  // Inline definitions from a project header are instantiated in multiple modules.
  private readonly moduleMethods = new Map<string, Map<string, { closure: any; definition: any } | null>>()

  // Internal names and inline definitions can recur in other translation units.
  private readonly graphMethods = new Map<string, Map<string, { closure: any; definition: any } | null>>()

  resolveCallgraphMethod(call: any): { closure: any; definition: any } | undefined {
    const symbol = call?._meta?.clangSameUnitMethod
    if (!symbol) return undefined
    return this.graphMethods.get(call.loc?.sourcefile)?.get(symbol) || undefined
  }

  override processFunctionDefinition(scope: any, node: any, state: any): any {
    const closure = super.processFunctionDefinition(scope, node, state)
    const graphSymbol = node._meta?.clangSameUnitMethodDefinition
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

  /** Select the exact out-of-line body without changing the class overload set. */
  private directMethod(symbol: string | undefined, file?: string, receiver?: any): any {
    if (!symbol) return undefined
    const match = (file ? this.moduleMethods.get(file)?.get(symbol) : undefined) ?? this.externalDefinitions.get(symbol)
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
    const symbol = node._meta?.clangDirectMethod
    if (symbol) {
      const bound = this.directMethod(symbol, node.loc?.sourcefile, receiver)
      if (bound) return bound
    }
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
    const owner = symbol && this.externalDefinitions.get(symbol)?.closure.parent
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
      const ast = JSON.parse(fs.readFileSync(unit.astFile, 'utf8'))
      AstUtil.annotateAST(ast, { skipSourcefile: true })
      this.recordProgress('unit-start', { file: unit.moduleFile })
      this.processModule(ast, unit.moduleFile)
      this.recordProgress('unit-complete', { file: unit.moduleFile })
    }
    for (const closure of Object.values<any>(this.topScope.context.funcs)) {
      const def = closure.ast?.fdef
      if (def?.type === 'FunctionDefinition') this.compilerFunctions.set(def.id.name, closure)
    }
  }

  override executeCall(node: any, closure: any, state: any, scope: any, callInfo: any): any {
    const previous = this.languageId
    this.languageId = this.unitLanguage.get(closure?.ast?.fdef?.loc?.sourcefile) || previous
    try {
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
