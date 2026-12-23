import * as fs from 'fs'
import * as path from 'path'
import { createHash } from 'crypto'
import { execFile } from 'child_process'
import { promisify } from 'util'
import globby from 'fast-glob'
import { YASA_VERSION } from '../util/constant'
import { writeCfamilyGraph, type CFamilyGraphFormat } from './c-family-graph-output'
import type { CompilerPreparedUnit } from '../engine/parser/c-family/compiler-preprocess'
import type { CompileEntry } from '../engine/parser/c-family/build-context'
import type { BuildHooks, BuildOptions, BuildProject } from '../engine/parser/c-family/build-project'
import type { BuildDomain, DomainSymbolIndex, ParsedUnitRecord } from '../engine/parser/c-family/parse-domain'
import type { NativeMode } from '../engine/parser/c-family/native-extractor'
import { mapOrigin } from '../engine/parser/c-family/source-map'
import { resolveRuleConfig, modeledAPIs, hasConfiguredEntrypoint } from '../engine/parser/c-family/rule-config'
import { GraphCache, checkDependencies } from './c-family-graph-cache'

/** The analyzer owns preprocessing. This module only supplies report and domain hooks. */
type PreprocessBuild = (options: BuildOptions) => Promise<BuildProject>

/**
 * Check the backend concurrency limit before creating a report.
 * @param n Requested worker count.
 * @returns {number} Valid positive integer.
 */
export function backendWorkerCount(n: number): number {
  if (!Number.isSafeInteger(n) || n < 1) throw new Error('backendWorkers must be a positive integer')
  return n
}

const execute = promisify(execFile)
const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'))
const sha = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex')

export interface CFamilyRequest {
  language?: 'c' | 'cpp' | 'c-cpp'
  cgAlgo?: 'DEFAULT' | 'SUMMARY'
  graphFormat?: CFamilyGraphFormat
  dumpCG?: boolean
  entryGraphOnly?: boolean
  entrypointMode?: 'BOTH' | 'SELF_COLLECT' | 'ONLY_CUSTOM'
  enablePerformanceLogging?: boolean
  sourcePath: string
  compileCommands: string
  buildProfile: string
  reportDir: string
  workers: number
  backendWorkers?: number
  cacheDir?: string
  leanGraph?: boolean
  /** @deprecated Use cgAlgo: 'SUMMARY'. */
  functionSummaries?: boolean
  ruleConfigFile?: string
  astBackend?: 'tree-sitter' | 'clang'
  nativeExtractor?: NativeMode
  nativeExtractorPath?: string
  dumpAllCG?: boolean
  callgraphOnly?: boolean
}

interface CFamilyRunState {
  report: string
  manifest: any
  save: (progress?: boolean) => void
  results: any[]
  graphs: any[]
  entryPointCount: number
  backend: { active: number }
  functionWorkers?: number
  cache?: GraphCache
  phaseTimings: {
    domainWallMs: number
    preprocessMs: number
    uastConversionMs: number
    callgraphBuildMs: number
    workerWallMs: number
    totalMs: number
    precompileUnitTotals: Record<string, number>
    uastConversionUnitTotals: Record<string, number>
  }
}

/**
 * Map generated node locations before recursively visiting their properties.
 * @param value Report object containing a generated location.
 * @param units Parsed units with compiler provenance.
 */
function mapGeneratedLocation(value: any, units: Map<string, ParsedUnitRecord>): void {
  if (!value.loc?.sourcefile || !value.loc.start?.line) return
  const unit = units.get(value.loc.sourcefile)
  if (!unit) return
  const start = mapOrigin(unit.prepared.sourceMap, value.loc.start.line, value.loc.start.column)
  const end = mapOrigin(unit.prepared.sourceMap, value.loc.end?.line || value.loc.start.line, value.loc.end?.column ?? value.loc.start.column)
  if (start && !start.file.startsWith('<')) {
    value.generatedLoc = value.loc
    value.loc = {
      sourcefile: start.file,
      start: { line: start.line },
      end: { line: end?.file === start.file ? end.line : start.line },
    }
  }
}

/**
 * Map SARIF coordinates and remove columns in the generated source.
 * @param physical SARIF physical location, when present.
 * @param units Parsed units with compiler provenance.
 */
function mapPhysicalLocation(physical: any, units: Map<string, ParsedUnitRecord>): void {
  if (!physical?.artifactLocation?.uri || !physical.region?.startLine) return
  const { uri } = physical.artifactLocation
  const unit = units.get(uri) ?? [...units.values()].find((u) => uri.includes(path.basename(u.moduleFile)))
  if (unit) {
    const start = mapOrigin(unit.prepared.sourceMap, physical.region.startLine, physical.region.startColumn)
    const end = mapOrigin(unit.prepared.sourceMap, physical.region.endLine || physical.region.startLine, physical.region.endColumn ?? physical.region.startColumn)
    if (start && !start.file.startsWith('<')) {
      physical.artifactLocation.uri = start.file
      physical.region.startLine = start.line
      physical.region.endLine = end?.file === start.file ? end.line : start.line
      if (fs.existsSync(start.file))
        physical.region.snippet = { text: fs.readFileSync(start.file, 'utf8').split('\n')[start.line - 1] || '' }
    }
  }
  delete physical.region.startColumn
  delete physical.region.endColumn
}

/**
 * All new-mode presentation coordinates come from compiler provenance.
 * @param value Report value to map in place.
 * @param units Parsed units with compiler provenance.
 * @param names Runtime symbol keys and their display names.
 * @returns {any} Mapped report value.
 */
function mapReport(value: any, units: Map<string, ParsedUnitRecord>, names: Map<string, string>): any {
  if (!value || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    for (const item of value) mapReport(item, units, names)
    return value
  }
  mapGeneratedLocation(value, units)
  mapPhysicalLocation(value.physicalLocation, units)
  for (const key in value) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue
    const item = value[key]
    if (typeof item === 'string') {
      if (item.includes('__cf_') && !['id', 'sourceNodeId', 'targetNodeId', 'nodeHash', 'nodehash'].includes(key))
        value[key] = item.replace(/__cf_[a-f0-9]{24}/g, (match) => names.get(match) || match)
    } else if (item && typeof item === 'object') mapReport(item, units, names)
  }
  return value
}

/**
 * Disclose source files missing compilation commands without selecting them.
 * @param sourcePath Project source directory.
 * @param report Absolute report directory to exclude.
 * @param entries All compilation database entries, including unselected entries.
 * @returns {object[]} Unselected translation-unit sources absent from the database.
 */
function findUncoveredSources(sourcePath: string, report: string, entries: CompileEntry[]): object[] {
  const known = new Set(entries.map((entry) => entry.sourceFile))
  return globby
    .sync('**/*.{c,C,cc,cp,cpp,CPP,cxx,c++,i,ii}', {
      cwd: path.resolve(sourcePath),
      absolute: true,
      onlyFiles: true,
      dot: true,
      followSymbolicLinks: false,
      suppressErrors: true,
      ignore: ['**/.git/**', '**/build/**', '**/build-*/**', '**/cmake-build-*/**', '**/report/**', '**/reports/**'],
    })
    .filter((file) => !known.has(file) && file !== report && !file.startsWith(report + path.sep))
    .sort()
    .map((sourceFile) => ({ sourceFile, status: 'unselected', reason: 'missing compile commands' }))
}

/**
 * Collect the compiler-resolved entry names without loading another checker.
 * @param request Project options.
 * @param rules Rule records after binding symbols for this domain.
 * @returns {string[] | undefined} Entry names for an entry-only graph.
 */
function selectGraphEntries(request: CFamilyRequest, rules: any): string[] | undefined {
  if (!request.dumpCG || request.entryGraphOnly === false) return undefined
  const names = request.entrypointMode === 'ONLY_CUSTOM' ? [] : ['main']
  if (request.entrypointMode !== 'SELF_COLLECT') {
    for (const rule of Array.isArray(rules) ? rules : [rules]) {
      for (const entry of rule.entrypoints ?? []) names.push(entry.functionName)
    }
  }
  return names
}

/**
 * Run an isolated domain worker and retain its original job, logs, and raw reports.
 * @param request Scan options.
 * @param directory Domain artifact directory.
 * @param originalRules Unresolved rule configuration.
 * @param jobInput Parser-owned domain and ordered ready stream.
 * @param functionWorkers Worker limit for a single C link domain.
 * @returns {Promise<string>} Directory containing the worker's raw reports.
 */
async function executeDomainWorker(
  request: CFamilyRequest,
  directory: string,
  originalRules: any,
  jobInput: BuildDomain,
  functionWorkers: number
): Promise<string> {
  const { units, index, entrypoints, stream, ready } = jobInput
  const workerReport = path.join(directory, 'report')
  const job = path.join(directory, 'request.json')
  const resolvedRules = path.join(directory, 'resolved-rules.json')
  const rules = resolveRuleConfig(originalRules, index, entrypoints, path.resolve(request.sourcePath))
  fs.writeFileSync(resolvedRules, JSON.stringify(rules, null, 2))
  const graphEntryNames = selectGraphEntries(request, rules)
  const writeJob = (selected: BuildDomain['units']) => {
    // Keep dependency membership per TU, including when a conversion fails.
    // The analyzer only needs filenames. Content checks use the original units.
    const paths = new Map<string, number>()
    const fileIndex = ({ file }: { file: string }) => {
      const known = paths.get(file)
      if (known !== undefined) return known
      const id = paths.size
      paths.set(file, id)
      return id
    }
    const payload = {
      sourcePath: path.resolve(request.sourcePath),
      ruleConfigFile: resolvedRules,
      reportDir: workerReport,
      dumpCG: request.dumpCG,
      graphEntryNames,
      entrypointMode: request.entrypointMode,
      enablePerformanceLogging: request.enablePerformanceLogging,
      dumpAllCG: request.callgraphOnly || request.dumpAllCG,
      callgraphOnly: request.callgraphOnly,
      leanGraph: request.leanGraph || undefined,
      cgAlgo: request.cgAlgo,
      functionWorkers: functionWorkers > 1 && selected.every(u => u.language === 'c')
        ? functionWorkers : undefined,
      units: request.leanGraph
        ? selected.map(unit => ({ ...unit, dependencies: unit.dependencies.map(fileIndex) }))
        : selected,
      dependencyFiles: request.leanGraph ? [...paths.keys()] : undefined,
    }
    fs.writeFileSync(job, JSON.stringify(payload))
  }
  writeJob(units)
  const javascriptWorker = path.join(__dirname, 'c-family-analysis-worker.js')
  const worker = __filename.endsWith('.js') || fs.existsSync(javascriptWorker)
    ? javascriptWorker
    : path.join(__dirname, 'c-family-analysis-worker.ts')
  const args = worker.endsWith('.ts') ? ['--import', 'tsx', worker, job] : [worker, job]
  fs.writeFileSync(path.join(directory, 'argv.json'), JSON.stringify([process.execPath, ...args], null, 2))
  try {
    const running = execute(process.execPath, stream ? [...args, '--stream-units'] : args, {
      cwd: path.resolve(__dirname, '../..'),
      timeout: 600_000,
      maxBuffer: 128 * 1024 * 1024,
    })
    if (stream) {
      // Keep argv.json replayable without the pipe. The child reads the initial
      // manifest once. Rewrite it only after exit if a unit was skipped.
      const input = running.child.stdin
      if (!input) {
        // A failed spawn may not create a pipe. Consume its original error.
        await running
        throw new Error('Missing backend input pipe')
      }
      let streamError: Error | undefined
      input.on('error', (error) => { streamError = error })
      stream.pipe(input)
      const [child, parsed] = await Promise.allSettled([running, ready])
      if (parsed.status === 'rejected') throw parsed.reason
      if (parsed.value.length !== units.length) {
        const selected = new Set(parsed.value.map(unit => unit.moduleFile))
        writeJob(units.filter(unit => selected.has(unit.moduleFile)))
      }
      if (child.status === 'rejected') throw child.reason
      if (streamError) throw streamError
    }
    const output = await running
    fs.writeFileSync(path.join(directory, 'engine.log'), output.stdout + output.stderr)
  } catch (error: any) {
    fs.writeFileSync(
      path.join(directory, 'engine.log'),
      String(error.stdout || '') + String(error.stderr || error.message)
    )
    throw error
  }
  return workerReport
}

/**
 * Validate worker completion before mapping findings into the aggregate reports.
 * @param state Scan artifacts and counters, including counts retained after later failures.
 * @param profileId Selected build profile identity.
 * @param domain Domain manifest row.
 * @param ready Parsed units belonging to this domain.
 * @param index Symbol identities scoped to this domain.
 * @param workerReport Directory containing untouched worker output.
 */
function collectDomainResults(
  state: CFamilyRunState,
  profileId: string,
  domain: any,
  ready: ParsedUnitRecord[],
  index: DomainSymbolIndex,
  workerReport: string,
  callgraphOnly: boolean
): void {
  const { domainId } = domain
  const summary = read(path.join(workerReport, 'scan_summary.json'))
  const completion = read(path.join(workerReport, 'worker-state.json'))
  if (completion.exceptionCount || completion.timedOutEntryPoints)
    throw new Error(`Incomplete engine execution: ${JSON.stringify(completion)}`)
  if (!callgraphOnly && (!Number.isInteger(summary.entryPointCount) || summary.entryPointCount < 1))
    throw new Error('No analyzed entrypoints in selected link domain')
  if (state.manifest.cgAlgo === 'SUMMARY') {
    const stats = completion.functionSummaries
    if (!Array.isArray(stats?.workers) || !stats.workers.length ||
        stats.workers.some((w: any) => !Number.isSafeInteger(w?.functions) || w.functions < 0))
      throw new Error('Missing or invalid --cgAlgo SUMMARY worker statistics')
    domain.functionSummaries = stats
    if (!Number.isSafeInteger(stats.peak) || stats.peak < 0 || stats.peak > stats.workers.length)
      throw new Error('Invalid C summary concurrency')
    state.manifest.backend.peakWorkers = Math.max(state.manifest.backend.peakWorkers, stats.peak)
  }
  if (completion.functionWorkers) {
    domain.functionWorkers = completion.functionWorkers
    const active = domain.functionWorkers.filter((w: any) => w.committed > 0)
    for (const { startedMs } of active) {
      const concurrent = active.filter((w: any) => w.startedMs <= startedMs && startedMs < w.finishedMs).length
      state.manifest.backend.peakWorkers = Math.max(state.manifest.backend.peakWorkers, concurrent)
    }
  }
  domain.entryPointCount = summary.entryPointCount || 0
  state.entryPointCount += domain.entryPointCount
  const sarif = path.join(workerReport, 'report.sarif')
  const rawResults = fs.existsSync(sarif) ? read(sarif).runs.flatMap((run: any) => run.results || []) : []
  if ((summary.findingCount || 0) !== rawResults.length) throw new Error('Worker SARIF and scan summary disagree')
  const byModule = new Map(ready.map((unit) => [unit.moduleFile, unit]))
  const names = new Map<string, string>()
  for (const symbols of index.values()) for (const symbol of symbols.values()) names.set(symbol.key, symbol.displayName)
  for (const finding of rawResults) {
    const root = ready.find((unit) =>
      String(finding.entrypoint?.filePath || '').includes(path.basename(unit.moduleFile))
    )
    finding.properties = {
      ...finding.properties,
      cFamily: {
        profileId,
        domainId,
        rootUnitId: root?.prepared.context.unitId,
        unitIds: ready.map((u) => u.prepared.context.unitId),
      },
    }
    state.results.push(mapReport(finding, byModule, names))
  }
  const cg = path.join(workerReport, 'callgraph.json')
  if (fs.existsSync(cg)) {
    const graph = read(cg)
    if (callgraphOnly && (!graph.nodes || !Object.keys(graph.nodes).length))
      throw new Error('Callgraph-only execution produced an empty call graph')
    state.graphs.push({ profileId, domainId, graph: mapReport(graph, byModule, names) })
  } else if (callgraphOnly) {
    throw new Error('Callgraph-only execution produced no call graph artifact')
  }
  if (Number.isFinite(summary.startAnalyzeMs)) state.phaseTimings.callgraphBuildMs += summary.startAnalyzeMs
}

/**
 * Record domain failure while preserving earlier preprocessing and parsing failures.
 * @param domain Domain manifest row.
 * @param valid Prepared units belonging to this domain.
 * @param state Scan manifest and artifacts.
 * @param error Worker, parser, or report failure.
 */
function recordDomainFailure(domain: any, valid: CompilerPreparedUnit[], state: CFamilyRunState, error: any): void {
  domain.status = 'failed'
  domain.diagnostic = String(error.message)
  for (const unit of valid) {
    const row = state.manifest.units.find((r: any) => r.unitId === unit.context.unitId)
    if (!['preprocess_failed', 'parse_failed'].includes(row.status)) row.status = 'analysis_failed'
    row.diagnostics.push({ code: 'analysis_failed', message: String(error.message) })
  }
}

/**
 * Consume a bound domain, streaming only readiness bytes while the parser works.
 * @param request Engine scan options.
 * @param state Per-domain results and shared progress counters.
 * @param domain Manifest record for this link domain.
 * @param input Domain descriptor from Parser.parseProject.
 * @param rules Original rule configuration.
 */
async function analyzeDomain(
  request: CFamilyRequest, state: CFamilyRunState, domain: any, input: BuildDomain, rules: any
): Promise<void> {
  const { manifest, report } = state
  const directory = path.join(report, 'domains', createHash('sha256').update(input.domainId).digest('hex'))
  fs.mkdirSync(directory, { recursive: true })
  const started = Date.now()
  const metrics = manifest.backend
  if (input.stream) metrics.pipelinedDomains++
  metrics.peakWorkers = Math.max(metrics.peakWorkers, ++state.backend.active)
  let workerReport: string
  try {
    workerReport = await executeDomainWorker(request, directory, rules, input, state.functionWorkers ?? 1)
  } finally {
    state.backend.active--
    state.phaseTimings.workerWallMs += Date.now() - started
  }
  const ready = await input.ready
  collectDomainResults(state, manifest.profileId, domain, ready, input.index, workerReport, !!request.callgraphOnly)
  const rows = manifest.units.filter((row: any) => row.domainId === input.domainId)
  const incomplete = rows.some((row: any) => row.status === 'preprocess_failed')
  for (const row of rows) {
    if (row.status === 'parsed') row.status = incomplete ? 'partial' : 'analyzed'
  }
  domain.status = rows.every((row: any) => row.status === 'analyzed') ? 'complete' : 'partial'
}

/**
 * Parser events update the report and launch the isolated Engine workers. Keep
 * graph-cache policy, report ordering and worker diagnostics outside the parser.
 * @param request Project request.
 * @param state Aggregated scan state.
 * @param ruleConfigFile Absolute rule configuration filename.
 * @param preProcess Preprocessing stage of the selected analyzer.
 * @returns {Promise<CompilerPreparedUnit[]>} Dependency records for final input verification.
 */
async function collectBuild(
  request: CFamilyRequest,
  state: CFamilyRunState,
  ruleConfigFile: string,
  preProcess: PreprocessBuild
) {
  const { manifest, report, save } = state
  const rules = read(ruleConfigFile)
  const collectEntries = hasConfiguredEntrypoint(rules)
  if (request.cgAlgo === 'SUMMARY' && (request.entrypointMode === 'ONLY_CUSTOM' || collectEntries))
    throw new Error('--cgAlgo SUMMARY does not support explicit entrypoints')
  const domains = new Map<string, { domainId: string; status: string; units: string[] }>()
  const outputs = new Map<string, CFamilyRunState>()
  const buildHooks: BuildHooks = {
    checkpoint: save,
    async start({ profileId, contexts, entries, units }, native) {
      manifest.profileId = profileId
      manifest.inputs = {
        compileCommands: sha(request.compileCommands),
        buildProfile: sha(request.buildProfile),
        ruleConfig: sha(ruleConfigFile),
      }
      manifest.units = units
      const selected = new Set(contexts.map(context => context.entryId))
      manifest.unselected = entries.filter(entry => !selected.has(entry.entryId))
        .map(entry => ({ entryId: entry.entryId, sourceFile: entry.sourceFile, reason: 'not selected in build profile' }))
      manifest.uncoveredSources = findUncoveredSources(request.sourcePath, report, entries)
      for (const { domainId, unitId } of contexts) {
        if (!domains.has(domainId)) domains.set(domainId, { domainId, status: 'running', units: [] })
        domains.get(domainId)!.units.push(unitId)
      }
      if (domains.size === 1 && request.leanGraph && request.callgraphOnly && !collectEntries)
        state.functionWorkers = request.backendWorkers ?? 1
      manifest.domains = [...domains.values()]
      if (request.leanGraph) manifest.leanGraph = true
      save()
      if (!request.cacheDir) return
      if (!request.callgraphOnly || request.astBackend !== 'clang' || !native || collectEntries)
        throw new Error('--cacheDir requires Clang graph-only analysis with native extraction and no explicit entrypoints')
      const cache = new GraphCache(request.cacheDir, report, manifest.sourcePath, contexts, manifest.inputs,
        native.helper, manifest.nativeExtractor)
      state.cache = cache
      manifest.cache = cache.stats
      await cache.validate(request.workers, native)
      const cached = cache.restoreGraph(manifest)
      if (!cached) return cache
      state.graphs = cached
      return 'cached'
    },
    async consume(input) {
      const local = { ...state, graphs: [], results: [], entryPointCount: 0 }
      outputs.set(input.domainId, local)
      await analyzeDomain(request, local, domains.get(input.domainId)!, input, rules)
    },
    failed(domainId, valid, error) {
      recordDomainFailure(domains.get(domainId)!, valid, state, error)
    },
  }
  const options: BuildOptions = {
    language: request.language ?? 'c-cpp',
    compileCommands: request.compileCommands,
    buildProfile: request.buildProfile,
    reportDir: report,
    workers: request.workers,
    backendWorkers: request.backendWorkers,
    astBackend: request.astBackend,
    nativeExtractor: request.nativeExtractor,
    nativeExtractorPath: request.nativeExtractorPath,
    callgraphOnly: request.callgraphOnly,
    leanGraph: request.leanGraph,
    cgAlgo: request.cgAlgo,
    models: modeledAPIs(rules),
    collectEntries,
    buildHooks,
  }
  const parsed = await preProcess(options)
  Object.assign(state.phaseTimings, parsed.timings)
  for (const id of domains.keys()) {
    const output = outputs.get(id)
    if (!output) continue
    state.graphs.push(...output.graphs)
    for (const finding of output.results) state.results.push(finding)
    state.entryPointCount += output.entryPointCount
  }
  return parsed.prepared
}

/**
 * Finalize aggregate status and reject changes to selected source or configuration inputs.
 * @param prepared Compiler products with dependency hashes.
 * @param inputPaths Configuration files hashed when the scan started.
 * @param state Scan artifacts and manifest; configuration changes retain all unit states.
 */
function finalizeManifest(
  prepared: CompilerPreparedUnit[],
  inputPaths: Record<string, string>,
  state: CFamilyRunState
): void {
  const { manifest, results } = state
  if (manifest.units.every((u: any) => u.status === 'analyzed')) manifest.status = 'complete'
  else manifest.status = results.length || state.graphs.some(domain => Object.keys(domain.graph.nodes || {}).length) ? 'partial' : 'failed'
  const unchanged = checkDependencies()
  for (const unit of prepared) {
    if (!unit.dependencies.every(unchanged)) {
      const row = manifest.units.find((u: any) => u.unitId === unit.context.unitId)
      row.status = 'partial'
      row.diagnostics.push({ code: 'input_changed', message: 'A selected input changed before scan completion' })
      manifest.status = 'partial'
    }
  }
  for (const [name, file] of Object.entries(inputPaths)) {
    if (!fs.existsSync(file) || sha(file) !== manifest.inputs[name]) {
      manifest.status = 'partial'
      manifest.diagnostics.push({
        code: 'input_changed',
        message: `The selected ${name} input changed before scan completion`,
      })
    }
  }
}

/**
 * Run one build profile, preserving a terminal record for every selected TU.
 * @param request Build profile, compiler inputs, and report options.
 * @param preProcess Analyzer-owned parser invocation.
 * @returns {Promise<object>} Terminal scan status and manifest path.
 */
export async function withBuildReport(
  request: CFamilyRequest,
  preProcess: PreprocessBuild
): Promise<{ status: string; manifestPath: string }> {
  if (request.functionSummaries && request.cgAlgo && request.cgAlgo !== 'SUMMARY')
    throw new Error(`--functionSummaries conflicts with --cgAlgo ${request.cgAlgo}`)
  const cgAlgo = request.cgAlgo ?? (request.functionSummaries ? 'SUMMARY' : 'DEFAULT')
  if (cgAlgo !== 'DEFAULT' && cgAlgo !== 'SUMMARY')
    throw new Error(`Unsupported C/C++ --cgAlgo ${cgAlgo}. Choose DEFAULT or SUMMARY.`)
  const language = request.language ?? 'c-cpp'
  const standard = language !== 'c-cpp' || request.cgAlgo !== undefined || request.dumpCG
  const graphFormat = request.graphFormat ?? (standard ? 'standard' : 'domains')
  if (graphFormat !== 'standard' && graphFormat !== 'domains')
    throw new Error('--graphFormat must be standard or domains')
  if (request.dumpCG && (request.dumpAllCG || request.callgraphOnly || cgAlgo === 'SUMMARY'))
    throw new Error('--dumpCG uses entry points. For a full call graph use --dumpAllCG instead.')
  request = { ...request, cgAlgo, astBackend: request.astBackend ?? 'clang' }
  if (cgAlgo === 'SUMMARY') {
    request.callgraphOnly = true
    request.leanGraph = true
    request.dumpAllCG = true
  }
  const report = path.resolve(request.reportDir)
  if (fs.existsSync(report) && fs.readdirSync(report).length) throw new Error('Mixed report directory must be empty')
  fs.mkdirSync(report, { recursive: true })
  const lock = path.join(report, '.analysis.lock')
  const fd = fs.openSync(lock, 'wx')
  fs.closeSync(fd)
  const manifestPath = path.join(report, 'analysis-manifest.json')
  const manifest: any = {
    version: 1,
    language,
    cgAlgo,
    graphFormat,
    astBackend: request.astBackend,
    nativeExtractor: request.nativeExtractor ?? (request.astBackend === 'tree-sitter' ? 'off' : 'auto'),
    status: 'running',
    sourcePath: path.resolve(request.sourcePath),
    units: [],
    domains: [],
    backend: { workerLimit: request.backendWorkers ?? 1, peakWorkers: 0, pipelinedDomains: 0 },
    diagnostics: [],
    started: new Date().toISOString(),
  }
  let lastCheckpoint = 0
  const save = (progress = false) => {
    // A large parallel build can complete several units in one tick. Always
    // persist phase boundaries and failures, coalesce only in-flight updates.
    const now = Date.now()
    if (progress && now - lastCheckpoint < 150) return
    lastCheckpoint = now
    const temporary = `${manifestPath}.tmp`
    fs.writeFileSync(temporary, JSON.stringify(manifest, null, 2))
    fs.renameSync(temporary, manifestPath)
  }
  const runStarted = Date.now()
  const state: CFamilyRunState = {
    report,
    manifest,
    save,
    results: [],
    graphs: [],
    entryPointCount: 0,
    backend: { active: 0 },
    phaseTimings: {
      domainWallMs: 0,
      preprocessMs: 0,
      uastConversionMs: 0,
      callgraphBuildMs: 0,
      workerWallMs: 0,
      totalMs: 0,
      precompileUnitTotals: {},
      uastConversionUnitTotals: {},
    },
  }
  try {
    if (request.astBackend && !['tree-sitter', 'clang'].includes(request.astBackend))
      throw new Error('Unknown astBackend')
    if (request.nativeExtractor && !['off', 'auto', 'required'].includes(request.nativeExtractor))
      throw new Error('Unknown nativeExtractor mode')
    if (manifest.nativeExtractor !== 'off' && manifest.astBackend !== 'clang') throw new Error('Native extraction requires --astBackend clang')
    if (!Number.isSafeInteger(request.workers) || request.workers < 1)
      throw new Error('workerCount must be a positive integer')
    const backendWorkers = backendWorkerCount(request.backendWorkers ?? 1)
    if (cgAlgo === 'SUMMARY') {
      manifest.functionSummaries = true
      if (manifest.astBackend !== 'clang') throw new Error('--cgAlgo SUMMARY requires --astBackend clang')
      if (request.cacheDir) throw new Error('--cgAlgo SUMMARY cannot be combined with --cacheDir')
    }
    if (backendWorkers > 1 && !request.callgraphOnly)
      throw new Error('--backendWorkers > 1 requires --callgraphOnly')
    const ruleConfigFile = path.resolve(
      request.ruleConfigFile || path.join(__dirname, '../../resource/example-rule-config/rule_config_c_family.json')
    )
    const prepared = await collectBuild(request, state, ruleConfigFile, preProcess)
    finalizeManifest(
      prepared,
      { compileCommands: request.compileCommands, buildProfile: request.buildProfile, ruleConfig: ruleConfigFile },
      state
    )
    if (!manifest.diagnostics.length && !state.results.length) state.cache?.publish(manifest, state.graphs)
  } catch (error: any) {
    manifest.status = 'failed'
    manifest.diagnostics.push({ code: 'configuration_failed', message: String(error.message) })
    for (const domain of manifest.domains) {
      if (domain.status === 'running') domain.status = 'failed'
    }
    for (const unit of manifest.units)
      if (['pending', 'prepared', 'parsed'].includes(unit.status)) unit.status = 'analysis_failed'
  } finally {
    const { results, graphs, entryPointCount } = state
    state.phaseTimings.totalMs = Date.now() - runStarted
    manifest.finished = new Date().toISOString()
    save()
    fs.writeFileSync(
      path.join(report, 'report.sarif'),
      JSON.stringify({ version: '2.1.0', runs: [{ tool: { driver: { name: 'yasa', version: 'c-family' } }, results }] })
    )
    writeCfamilyGraph(path.join(report, 'callgraph.json'), graphs, graphFormat)
    const phaseTimings = { ...state.phaseTimings }
    fs.writeFileSync(path.join(report, 'phase-timings.json'), JSON.stringify(phaseTimings, null, 2))
    fs.writeFileSync(
      path.join(report, 'scan_summary.json'),
      JSON.stringify(
        {
          projectName: path.basename(manifest.sourcePath),
          projectPath: manifest.sourcePath,
          yasaVersion: YASA_VERSION,
          parallelWorkers: request.workers,
          cgAlgorithm: cgAlgo,
          dumpAllCG: Boolean(request.dumpAllCG || request.callgraphOnly),
          dumpAST: false,
          scanStartTime: manifest.started,
          scanEndTime: manifest.finished,
          totalTimeMs: phaseTimings.totalMs,
          language,
          graphFormat,
          status: manifest.status,
          nativeExtractor: { requested: manifest.nativeExtractor, routes: manifest.units.reduce((counts: Record<string, number>, row: any) => {
            const route = row.frontend?.actual ?? 'not-run'
            counts[route] = (counts[route] ?? 0) + 1
            return counts
          }, {}) },
          findingCount: results.length,
          fileCount: manifest.units.length,
          entryPointCount,
          analyzedUnits: manifest.units.filter((u: any) => u.status === 'analyzed').length,
          cache: manifest.cache,
          phaseTimings,
        },
        null,
        2
      )
    )
    fs.unlinkSync(lock)
  }
  return { status: manifest.status, manifestPath }
}
