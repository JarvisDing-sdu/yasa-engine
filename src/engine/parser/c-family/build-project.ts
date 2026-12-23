import * as fs from 'node:fs'
import * as path from 'node:path'
import type { BuildContext, CompileEntry, Language } from './build-context'
import { selectBuildContexts } from './build-selection'
import { readCompilationDatabase } from './compilation-database'
import { compilerSession, compilerWorkers, parallelMap } from './compiler'
import { CompilerPool, type CompilerResults } from './compiler-pool'
import { CompilerVersionCache } from './compiler-version'
import {
  DependencyDigestCache,
  preprocessUnit,
  type CompilerPreparedUnit,
  type PrepareUast,
} from './compiler-preprocess'
import { prepareGraphUast } from './c-family-ast-builder'
import type { NativeExtractorSession, NativeMode } from './native-extractor'
import type { UnitSymbolIndex } from './symbol-index'
import { parseBuildDomains, type BuildDomain, type ParsedDomain } from './parse-domain'

/** Optional per-unit reuse. The parser has no dependency on the Engine's graph cache. */
export interface UnitCache {
  restoreUnit(context: BuildContext, products: string, pool: CompilerPool): CompilerPreparedUnit | undefined
  stage(unit: CompilerPreparedUnit, index?: UnitSymbolIndex): void
  invalidateBindings(): BuildContext[]
  parsed(unit: CompilerPreparedUnit): CompilerResults['parse'] | undefined
  storeParsed(unit: CompilerPreparedUnit, result: CompilerResults['parse']): void
}

export interface BuildPlan {
  profileId: string
  contexts: BuildContext[]
  entries: CompileEntry[]
  units: UnitProgress[]
}

interface UnitProgress extends Pick<BuildContext, 'unitId' | 'domainId' | 'sourceFile' | 'language'> {
  status: string
  diagnostics: { code: string; message: string }[]
  artifactHash?: string
  frontend?: CompilerPreparedUnit['frontend']
  functionDeclarations?: number
}

export interface BuildTimings {
  preprocessMs: number
  domainWallMs: number
  uastConversionMs: number
  precompileUnitTotals: Record<string, number>
  uastConversionUnitTotals: Record<string, number>
}

/** Optional hooks let a backend consume each domain as soon as binding starts. */
export interface BuildHooks {
  start?(plan: BuildPlan, native?: NativeExtractorSession): Promise<UnitCache | 'cached' | undefined>
  checkpoint?(progress?: boolean): void
  consume?(domain: BuildDomain): Promise<void>
  failed?(domainId: string, valid: CompilerPreparedUnit[], error: unknown): void
}

export interface BuildOptions {
  language: Language | 'c-cpp'
  compileCommands: string
  buildProfile: string
  reportDir: string
  workers?: number
  backendWorkers?: number
  astBackend?: 'clang' | 'tree-sitter'
  nativeExtractor?: NativeMode
  nativeExtractorPath?: string
  callgraphOnly?: boolean
  leanGraph?: boolean
  cgAlgo?: 'DEFAULT' | 'SUMMARY'
  models?: Set<string>
  collectEntries?: boolean
  buildHooks?: BuildHooks
}

export interface BuildProject extends BuildPlan {
  prepared: CompilerPreparedUnit[]
  domains: ParsedDomain[]
  timings: BuildTimings
}

export interface BuildSession {
  backend: 'clang' | 'tree-sitter'
  graphOnly: boolean
  summaries: boolean
  models: Set<string>
  collectEntries: boolean
  hooks: BuildHooks
  timings: BuildTimings
  progress: Map<string, UnitProgress>
  pool?: CompilerPool
  cache?: UnitCache
  native?: NativeExtractorSession
}

/**
 * Resolve the build once. Never fall back to a directory scan on invalid inputs.
 * @param options Build inputs and selected language.
 * @returns {Promise<BuildPlan>} Validated units in profile order.
 */
async function selectProject(options: BuildOptions): Promise<BuildPlan> {
  if (!options.compileCommands || !options.buildProfile || !options.reportDir)
    throw new Error('C/C++ project parsing requires compileCommands, buildProfile and reportDir')
  const entries = await readCompilationDatabase(path.resolve(options.compileCommands))
  const profile = JSON.parse(fs.readFileSync(path.resolve(options.buildProfile), 'utf8'))
  const contexts = selectBuildContexts(entries, profile)
  const { language } = options
  if (language !== 'c-cpp' && contexts.some((context) => context.language !== language))
    throw new Error(`Build profile does not match --language ${language}. Use --language c-cpp for mixed projects.`)
  if (options.cgAlgo === 'SUMMARY' && contexts.some((context) => context.language !== 'c'))
    throw new Error('--cgAlgo SUMMARY requires a build profile selecting only C translation units')
  const units = contexts.map(({ unitId, domainId, sourceFile, language: unitLanguage }) => ({
    unitId,
    domainId,
    sourceFile,
    language: unitLanguage,
    status: 'pending',
    diagnostics: [],
  }))
  return { profileId: profile.profileId, entries, contexts, units }
}

/**
 * Compile with per-worker ownership of unbound trees. Local fallback uses the
 * same converter but shares a digest cache across compiler invocations.
 * @param session Resources shared by one invocation.
 * @param products New directory reserved exclusively for this build.
 * @returns {Function} One compiler task per selected context.
 */
function makeCompiler(session: BuildSession, products: string) {
  const { pool, cache, native, models, hooks, progress } = session
  const digests = new DependencyDigestCache()
  const versions = new CompilerVersionCache()
  const convert: PrepareUast = (unit, raw, root) => prepareGraphUast(unit, raw, root, models)
  return async (context: BuildContext) => {
    const restored = pool && cache?.restoreUnit(context, products, pool)
    const unit =
      restored ??
      (pool
        ? await pool.prepare(context, products)
        : await preprocessUnit(
            context,
            products,
            undefined,
            digests,
            session.graphOnly && session.backend === 'clang' ? convert : undefined,
            versions,
            native,
            native ? convert : undefined
          ))
    if (!restored) cache?.stage(unit, pool?.indexes.get(context.unitId))
    const row = progress.get(context.unitId)!
    row.status = unit.status === 'prepared' ? 'prepared' : 'preprocess_failed'
    row.diagnostics = unit.diagnostics
    row.artifactHash = unit.artifactHash
    row.frontend = unit.frontend
    hooks.checkpoint?.(unit.status === 'prepared')
    return unit
  }
}

/**
 * Keep cached bindings only if definitions in the whole link domain still match.
 * @param plan Validated project.
 * @param session Project resources.
 * @param workers Maximum frontend concurrency.
 * @param report Output root.
 * @returns {Promise<CompilerPreparedUnit[]>} Selected compiler products in profile order.
 */
async function prepareProject(plan: BuildPlan, session: BuildSession, workers: number, report: string) {
  const products = path.join(report, 'units')
  fs.mkdirSync(report, { recursive: true })
  fs.mkdirSync(products)
  const started = Date.now()
  const { cache } = session
  const usePool = session.graphOnly && session.backend === 'clang'
  if (usePool)
    session.pool = CompilerPool.create(session.native, workers, plan.contexts.length, !!cache, session.summaries)
  const prepare = makeCompiler(session, products)
  const prepared = await parallelMap(plan.contexts, workers, prepare)
  const redo = cache?.invalidateBindings()
  if (redo?.length) {
    const replacements = await parallelMap(redo, workers, prepare)
    const positions = new Map(plan.contexts.map((context, index) => [context.unitId, index]))
    for (const unit of replacements) prepared[positions.get(unit.context.unitId)!] = unit
  }
  session.hooks.checkpoint?.()
  session.timings.preprocessMs = Date.now() - started
  return prepared
}

/**
 * Keep all mutable parser state scoped to a single project.
 * @param options Requested parser and graph representation.
 * @param plan Selected compilation contexts.
 * @returns {BuildSession} Resources and progress for one invocation.
 */
function createSession(options: BuildOptions, plan: BuildPlan): BuildSession {
  const backend = options.astBackend ?? 'clang'
  if (backend !== 'clang' && backend !== 'tree-sitter') throw new Error('Unknown astBackend')
  const summaries = options.cgAlgo === 'SUMMARY'
  const graphOnly = summaries || !!options.callgraphOnly
  const models = options.models ?? new Set<string>()
  const hooks = options.buildHooks ?? {}
  const timings: BuildTimings = {
    domainWallMs: 0,
    preprocessMs: 0,
    uastConversionMs: 0,
    precompileUnitTotals: {},
    uastConversionUnitTotals: {},
  }
  return {
    backend,
    graphOnly,
    summaries,
    models,
    collectEntries: !!options.collectEntries,
    hooks,
    timings,
    progress: new Map(plan.units.map((row) => [row.unitId, row])),
  }
}

/**
 * Validate the two independent concurrency limits for direct callers too.
 * @param options Requested concurrency.
 * @returns {object} Frontend and backend worker limits.
 */
function workerLimits(options: BuildOptions) {
  const workers = options.workers ?? compilerWorkers()
  const backendWorkers = options.backendWorkers ?? 1
  if (!Number.isSafeInteger(workers) || workers < 1) throw new Error('workerCount must be a positive integer')
  if (!Number.isSafeInteger(backendWorkers) || backendWorkers < 1)
    throw new Error('backendWorkers must be a positive integer')
  return { workers, backendWorkers }
}

/**
 * Parse a compiler-configured project without initializing an Engine. Domain
 * readers retain only bound artifact paths and can outlive the compiler pool.
 * @param rootDir Project source root.
 * @param options Build inputs, concurrency and optional streaming consumer.
 * @param sourceCodeCache Shared cache used on demand by the domain readers.
 * @returns {Promise<BuildProject>} Bound link domains and compilation diagnostics.
 */
export async function parseBuildProject(
  rootDir: string,
  options: BuildOptions,
  sourceCodeCache = new Map<string, string[]>()
): Promise<BuildProject> {
  if (!rootDir || !fs.statSync(rootDir).isDirectory()) throw new Error('Expected a C/C++ project directory')
  const plan = await selectProject(options)
  const { workers, backendWorkers } = workerLimits(options)
  const session = createSession(options, plan)
  const { backend, graphOnly, models, timings, hooks } = session
  const lean = session.summaries || !!options.leanGraph
  const mode = options.nativeExtractor ?? (backend === 'tree-sitter' ? 'off' : undefined)
  if (backend !== 'clang' && mode !== 'off') throw new Error('Native extraction requires --astBackend clang')
  try {
    session.native = compilerSession(
      mode,
      options.nativeExtractorPath,
      [...models],
      graphOnly && backend === 'clang',
      lean
    )
    if (lean && (!graphOnly || !session.native))
      throw new Error('--leanGraph requires --callgraphOnly with Clang and native extraction')
    const cache = await hooks.start?.(plan, session.native)
    if (cache === 'cached') return { ...plan, prepared: [], domains: [], timings }
    session.cache = cache
    const prepared = await prepareProject(plan, session, workers, path.resolve(options.reportDir))
    const started = Date.now()
    const domains = await parseBuildDomains(prepared, session, backendWorkers, sourceCodeCache)
    timings.domainWallMs = Date.now() - started
    return { ...plan, prepared, domains, timings }
  } finally {
    try {
      await session.pool?.close()
    } finally {
      await session.native?.close()
    }
  }
}
