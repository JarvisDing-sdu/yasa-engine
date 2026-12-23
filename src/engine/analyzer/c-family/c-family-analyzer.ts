import * as fs from 'fs'
import * as path from 'path'
import CppAnalyzer = require('./cpp/cpp-analyzer')
import type { CallInfo } from '../common/call-args'
import { FunctionValue } from '../common/value/function'
import { methodKey } from './c/c-callbacks'
import { summaryFieldIdentity } from './c/c-summary-memory'
import TaggedDispatch from './c/c-summary-dispatch'
import { SummaryTables } from './c/c-summary-tables'
import { CSummaryPool } from './c/c-summary-pool'
import { solveSummaries, type FunctionSummary, type SummaryCall } from './c/c-function-summary'
import replayAmbiguous from './c/c-summary-demand'
import { isCLayout } from '../../parser/c-family/c-graph-layout'
import { parseTranslationProject, type TranslationProject } from '../../parser/c-family/translation-project'
import type { BuildOptions, BuildProject } from '../../parser/c-family/build-project'

const Parser = require('../../parser/parser')
const EntryPoint = require('../common/entrypoint/entrypoint')
const { ENGIN_START_FUNCALL } = require('../../../util/constant')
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

/** The project parses once. Each worker owns the semantics of one link domain. */
class CFamilyAnalyzer extends CppAnalyzer {
  protected override languageId: string = 'cpp'

  get graphTypes() {
    return this.types
  }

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

  private dispatch?: TaggedDispatch

  private summaryTables?: SummaryTables
  private summarySites?: Map<string, any>
  private summaryRows?: FunctionSummary[]

  /** Use the standard callgraph checker for all graph nodes, edges and source locations. */
  makeSummaryGraph(emit: (site: any, caller: any, target: any) => void): void {
    const sites = this.summarySites
    const rows = this.summaryRows
    if (!sites || !rows) throw new Error('Missing prepared C function summaries')
    const stats = this.options.cFamilySummaryStats
    const start = Date.now()
    const names = (node: any): string[] =>
      this.callbacks.candidatesFor(node).map((candidate: { name: string }) => candidate.name)
    const exactRead = (node: any) =>
      this.summaryTables?.read(node, this.types) ||
      this.dispatch?.read(
        node,
        (n) => this.callbacks.fieldKey(n),
        names,
        (t, member) => this.summaryTables?.member(t, member, this.types)
      )
    const solve = (limits?: Map<SummaryCall, Set<string>>) =>
      solveSummaries(
        rows,
        (hash) => {
          const field = sites.get(hash)
          const exact = exactRead(field)
          const name = field?.property?.name
          if (exact) return { candidates: exact, exact: true, name }
          const key = this.callbacks.fieldKey(field) || summaryFieldIdentity(field)
          const pointerValue = /\*\s*(?:const\s*)?$/.test(field?._meta?.clang?.type || '')
          const overwritten = pointerValue && this.summaryTables?.invariants.mayOverwrite(field, key)
          return { name, key: key && 'field:' + key, pointerValue, overwritten, candidates: names(field) }
        },
        (hash) => {
          let node = sites.get(hash)?.callee
          while (node?.type === 'DereferenceExpression' || node?.type === 'CastExpression')
            node = node.argument || node.expression
          return exactRead(node) || names(node)
        },
        limits
      )
    const initial = solve()
    const solveMs = Date.now() - start
    let direct = 0
    let indirect = 0
    let unresolved = 0
    let internalTargets = 0
    let externalTargets = 0
    // A shared inline definition may have one link key but several UAST
    // bodies. Attribute each site's caller to its own declaration instance.
    const byHash = new Map<string, any>()
    for (const f of Object.values<any>(this.topScope.context.funcs)) {
      const hash = f.ast?.fdef?._meta?.nodehash
      if (hash) byHash.set(hash, f)
    }
    const proof = replayAmbiguous(
      rows,
      initial.resolved,
      sites,
      (hash) => byHash.get(hash)?.ast?.fdef,
      this.dispatch!,
      (field) => this.callbacks.fieldKey(field)
    )
    // Filter at bind time, before a discarded callee can pass its arguments
    // or return facts to downstream sites. Most domains need no second solve.
    const { resolved, facts, constraints } = proof.limits.size ? solve(proof.limits) : initial
    const refinedAt = Date.now()
    const seen = new Set<string>()
    for (const row of rows) {
      if (row.key.startsWith('global:')) continue
      const caller = byHash.get(row.hash)
      if (!caller || caller.ast?.fdef?._meta?.nodehash !== row.hash)
        throw new Error('Missing C summary definition for ' + row.key)
      const def = caller.ast.fdef
      seen.add(row.hash)
      emit(def, undefined, caller)
      for (const call of row.calls) {
        const node = sites.get(call.site)
        if (!node?.loc) throw new Error('Missing C summary call site ' + call.site)
        this.astManager.register(node)
        if (call.callee.startsWith('@')) direct++
        else indirect++
        const targets = resolved.get(call)!
        if (!targets.size) {
          // Keep the call site visible without inventing a project definition.
          ++unresolved
          emit(node, caller, { qid: caller.qid + '.<indirect:' + call.site + '>' })
        }
        for (const key of targets) {
          const target = this.compilerFunctions.get(key)
          if (target) internalTargets++
          else externalTargets++
          emit(node, caller, target || { qid: caller.qid + '.' + key })
        }
      }
    }
    Object.assign(stats, {
      functions: seen.size,
      direct,
      indirect,
      unresolved,
      internalTargets,
      externalTargets,
      constraints,
      facts,
      solveMs: refinedAt - start,
      emitMs: Date.now() - refinedAt,
      replay: { ...proof.stats, initialSolveMs: solveMs, rerun: !!proof.limits.size },
    })
    this.summaryRows = undefined
    this.summarySites = undefined
    this.dispatch = undefined
    this.summaryTables = undefined
  }

  /**
   * Register the worker's bound units before interpretation.
   * @param directory Source root for progress reporting.
   * @returns {Promise<void>} Completes after the last module has been registered.
   */
  override async preProcess(directory: string): Promise<void>
  /**
   * Parse a build with domain consumers installed so binding can overlap analysis.
   * @param directory Project source root.
   * @param build Build options, including the report and streaming hooks.
   * @returns {Promise<BuildProject>} Compiler products for the project report.
   */
  override async preProcess(directory: string, build: BuildOptions): Promise<BuildProject>
  /**
   * Bound units take precedence even if a worker inherits compilation flags.
   * @param directory Project source root.
   * @param build Build options supplied by the host.
   * @returns {Promise<BuildProject | void>} Project products or completed worker registration.
   */
  override async preProcess(directory: string, build?: BuildOptions): Promise<BuildProject | void> {
    const options = build ?? this.options
    // Never fall back to the standalone C++ directory parser for an unconfigured worker.
    if (this.options.cFamilyUnits !== undefined || (!options.compileCommands && !options.buildProfile)) {
      return this.scanModules(directory)
    }
    return Parser.parseProject(directory, options, this.sourceCodeCache)
  }

  /**
   * Register each already-prepared translation unit in its own module.
   * @param directory Source directory for progress reporting.
   */
  override async scanModules(directory: string): Promise<void> {
    this.recordProgress('scan-start', { directory })
    const parsed: TranslationProject = parseTranslationProject(this.options, this.sourceCodeCache)
    // CTypeIndex keeps the first typedef and record per name. Drop only
    // subsequent inert declarations from this private reader before parent
    // links retain their entire layout. Preserve executable declarations.
    const typedefs = new Set<string>()
    const records = new Set<string>()
    const project = (tree: any, file: string) => {
      if (tree.type !== 'CompileUnit' || !Array.isArray(tree.body)) return
      tree.body = tree.body.filter((node: any) => {
        const alias = node?.type === 'Noop' && node._meta?.typedef?.name
        if (alias && !node._meta.goto) {
          if (typedefs.has(alias)) return false
          typedefs.add(alias)
        } else if (node?.type === 'ClassDefinition' && node.id?.name) {
          if (records.has(node.id.name) && isCLayout(node, true)) return false
          records.add(node.id.name)
        }
        return true
      })
      this.options.cFamilyRootExecutor?.project?.(tree, file)
    }
    const leanC = this.options.cFamilyLeanGraph && parsed.cOnly
    const pool = this.options.cgAlgo === 'SUMMARY'
      ? new CSummaryPool(this.options.cFamilySummaryWorkers, parsed.unitCount)
      : undefined
    if (pool) {
      this.summarySites = new Map()
      this.summaryTables = new SummaryTables()
      this.dispatch = new TaggedDispatch()
    }
    const record = (node: any) => {
      this.dispatch!.record(node)
      this.summaryTables!.record(node)
      if (node.type === 'CallExpression' || node.type === 'MemberAccess')
        this.summarySites!.set(node._meta.nodehash, node)
    }
    try {
      // One analyzer per domain. Even when the compiler finishes out of order,
      // module registration and all subsequent interpretation stay ordered.
      const prepare = (tree: any, file: string, json: string) => {
        project(tree, file)
        pool?.project(tree, json)
      }
      const modules = parsed.modules({
        project: pool || leanC ? prepare : undefined,
        visit: pool ? record : undefined,
      })
      for await (const { ast, moduleFile, language, graphTransfer } of modules) {
        this.unitLanguage.set(moduleFile, language)
        this.languageId = language
        this.graphTransfer = graphTransfer
        this.recordProgress('unit-start', { file: moduleFile })
        this.processModule(ast, moduleFile)
        this.recordProgress('unit-complete', { file: moduleFile })
      }
      if (pool) {
        const { summaries, workers, peak } = await pool.finish()
        this.summaryRows = summaries
        this.options.cFamilySummaryStats = { workers, peak }
      }
    } finally {
      if (pool) await pool.close()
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

  // The compile-unit prepass already created and registered this closure.
  // Reusing it for the same C definition avoids overload matching and cloning
  // a pending __preprocess flag, which would dispatch the definition again.
  createFuncScope(node: any, scope: any): any {
    if (this.options?.cgAlgo === 'SUMMARY' && this.languageId === 'c' && this.graphTransfer &&
        !this.preprocessState && scope?.isCModule && node.parent?.type === 'CompileUnit' &&
        node.body && node.id?.name && !node._meta?.conditional && !node._meta?.decorators) {
      const name = node.id.name
      const existing = Object.prototype.hasOwnProperty.call(scope.value, name) && scope.value[name]
      if (existing?.vtype === 'fclos' && existing.parent === scope && existing.ast?.fdef === node &&
          existing.overloaded?.length === 1 && existing.overloaded.get(0) === node) {
        existing.__preprocess = false
        return existing
      }
    }
    return super.createFuncScope(node, scope)
  }

  override processCompileUnit(scope: any, node: any, state: any): any {
    // CTypeIndex and CCallbackIndex have already read the complete tree. A
    // field-only C tag describes a layout, not an object: declaring it runs
    // neither a field initializer nor a method. Never project C++ classes.
    if (this.languageId === 'c' && this.graphTransfer && Array.isArray(node.body)) {
      const nested = this.options.cFamilyLeanGraph === true
      const body = node.body.filter((item: any) => item?.type !== 'Noop' && !isCLayout(item, nested))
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

  // A target found in the shard's symbol table can be shadowed by a
  // different definition when all translation units have been linked.
  matchesGraphCallee(key: string, uuid: string, hash: string): boolean {
    const selected = this.compilerFunctions.get(key)
    return !!selected && selected.uuid === uuid && selected.ast?.fdef?._meta?.nodehash === hash &&
      !selected.runtime?.execute && !(selected.overloaded?.length > 1) && !this.hasGraphOutputs(selected.ast.fdef)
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
      const definition = this.compilerFunctions.get(symbol.key) ?? this.options.cFamilyRootExecutor?.imports?.get(symbol.key)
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

  /** A partial graph starts only at main and explicitly selected definitions. */
  override startAnalyze(): void {
    super.startAnalyze()
    if (!this.options.cFamilyGraphEntryNames) return
    for (const name of new Set<string>(this.options.cFamilyGraphEntryNames)) {
      const closure = this.compilerFunctions.get(name)
      if (!closure) continue
      const entry = new EntryPoint(ENGIN_START_FUNCALL)
      entry.scopeVal = closure.parent
      entry.argValues = []
      entry.functionName = name
      entry.filePath = closure.ast.fdef.loc.sourcefile
      entry.attribute = name === 'main' ? 'CMain' : 'CRuleConfig'
      entry.entryPointSymVal = closure
      this.entryPoints.push(entry)
    }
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
