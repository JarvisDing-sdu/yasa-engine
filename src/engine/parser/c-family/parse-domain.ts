import * as fs from 'node:fs'
import * as path from 'node:path'
import { PassThrough, type Readable } from 'node:stream'
import type { BuildSession } from './build-project'
import { modulePath, parsePreparedUnit, type FamilyParsedUnit } from './c-family-ast-builder'
import { parallelMap } from './compiler'
import type { CompilerPreparedUnit } from './compiler-preprocess'
import retainLibraryBodies from './library-bodies'
import { collectRuleEntrypoints, type RuleEntrypoint } from './rule-config'
import { buildSymbolIndex } from './symbol-index'
import { parseTranslationProject, type TranslationProject } from './translation-project'
import { orderedPublisher } from './unit-stream'

export type ParsedUnitRecord = Omit<FamilyParsedUnit, 'ast'>
export type DomainSymbolIndex = ReturnType<typeof buildSymbolIndex>

/** A backend receives paths and readiness flags, never another copy of the trees. */
export interface BuildDomain {
  domainId: string
  units: ModuleFile[]
  index: DomainSymbolIndex
  entrypoints: RuleEntrypoint[]
  stream?: Readable
  ready: Promise<ParsedUnitRecord[]>
}

export interface ParsedDomain extends TranslationProject {
  domainId: string
}

type Publish = (index: number, ready: boolean) => void

/**
 * Aggregate numeric timings without copying per-unit metadata into the report.
 * @param target Phase totals.
 * @param timings Optional counters for one translation unit.
 */
function addTimingTotals(target: Record<string, number>, timings: object | undefined): void {
  for (const [name, value] of Object.entries(timings || {})) {
    if (typeof value === 'number' && Number.isFinite(value)) target[name] = (target[name] || 0) + value
  }
}

/**
 * The compiler slot that owns a unit also binds its unbound UAST.
 * @param session Current build.
 * @param unit Prepared translation unit.
 * @param index Symbols for this link domain.
 * @returns {Promise<object>} Bound unit, entry points and availability.
 */
async function bindUnit(session: BuildSession, unit: CompilerPreparedUnit, index: DomainSymbolIndex) {
  const { cache, pool, collectEntries } = session
  const { unitId } = unit.context
  const symbols = index.get(unitId)!
  if (pool) {
    const cached = cache?.parsed(unit)
    const result = cached ?? (await pool.parse(unitId, symbols, collectEntries))
    if (!cached) cache?.storeParsed(unit, result)
    return { record: { ...result.parsed, prepared: unit }, ready: result.ready, entrypoints: result.entrypoints }
  }
  const { ast, ...record } = await parsePreparedUnit(
    unit,
    symbols,
    session.backend,
    session.graphOnly,
    false,
    session.summaries
  )
  const entrypoints: RuleEntrypoint[] = []
  if (ast && collectEntries) collectRuleEntrypoints(ast, entrypoints)
  return { record, ready: !!ast, entrypoints }
}

/**
 * Completion can be out of order. Publish the contiguous prefix and retain profile order.
 * @param session Current build.
 * @param valid Prepared units in profile order.
 * @param index Symbols for this link domain.
 * @param entrypoints Receives configured entry points in profile order.
 * @param publish Notifies a live reader after a unit has been written or skipped.
 * @returns {Promise<ParsedUnitRecord[]>} Successfully bound records.
 */
async function bindDomain(
  session: BuildSession,
  valid: CompilerPreparedUnit[],
  index: DomainSymbolIndex,
  entrypoints: RuleEntrypoint[],
  publish?: Publish
): Promise<ParsedUnitRecord[]> {
  const started = Date.now()
  const { pool, hooks, timings } = session
  const rows = await parallelMap(valid, pool ? valid.length : 1, async (unit, position) => {
    const result = await bindUnit(session, unit, index)
    const { record, ready } = result
    const { unitId } = unit.context
    const row = session.progress.get(unitId)!
    row.status = record.status === 'failed' ? 'parse_failed' : record.status
    row.diagnostics = record.diagnostics
    row.functionDeclarations =
      pool?.indexes.get(unitId)?.functionDeclarations ??
      unit.metadata!.declarations.filter((d) => d.kind === 'FunctionDecl').length
    pool?.indexes.delete(unitId)
    hooks.checkpoint?.(record.status !== 'failed')
    publish?.(position, ready)
    return result
  })
  hooks.checkpoint?.()
  const ready = rows.filter((row) => row.ready).map((row) => row.record)
  timings.uastConversionMs += Date.now() - started
  for (const row of rows) entrypoints.push(...row.entrypoints)
  for (const unit of ready) addTimingTotals(timings.uastConversionUnitTotals, unit.timings)
  if (!ready.length) throw new Error('No parsed translation units in this domain')
  return ready
}

/**
 * Wait for both ends before releasing the compiler state, even if the worker fails first.
 * @param session Current build with a streaming consumer.
 * @param domainId Selected link domain.
 * @param units Prepared translation units.
 * @param files Ordered descriptors including pending units.
 * @param index Symbols for this link domain.
 * @returns {Promise<ModuleFile[]>} Files that actually became available.
 */
async function streamDomain(
  session: BuildSession,
  domainId: string,
  units: CompilerPreparedUnit[],
  files: ModuleFile[],
  index: DomainSymbolIndex
): Promise<ModuleFile[]> {
  const stream = new PassThrough()
  const ready = bindDomain(session, units, index, [], orderedPublisher(units.length, stream)).finally(() =>
    stream.end()
  )
  const consume = async () =>
    session.hooks.consume!({
      domainId,
      units: files,
      index,
      entrypoints: [],
      stream,
      ready,
    })
  const [parsed, consumed] = await Promise.allSettled([ready, consume()])
  stream.destroy()
  if (parsed.status === 'rejected') throw parsed.reason
  if (consumed.status === 'rejected') throw consumed.reason
  if (parsed.value.length === units.length) return files
  const included = new Set(parsed.value.map((row) => row.prepared))
  return files.filter((_, i) => included.has(units[i]))
}

type ModuleFile = ReturnType<typeof describeUnit>

/**
 * A file descriptor is shared by the direct reader and the worker protocol.
 * @param unit Prepared translation unit.
 * @param graphTransfer Whether the file uses the compact graph representation.
 * @returns {object} Input to an ordered UAST reader.
 */
function describeUnit(unit: CompilerPreparedUnit, graphTransfer: boolean) {
  return {
    astFile: path.join(unit.directory, 'uast.json'),
    projectTextFile: path.join(unit.directory, 'project.txt'),
    moduleFile: modulePath(unit),
    language: unit.context.language,
    graphTransfer,
    dependencies: unit.dependencies,
  }
}

/**
 * Share the local parser queue across domains. Compiler slots already serialize
 * their own work, so those domains can stream directly into the backend.
 * @param session Current build.
 * @param limit Concurrent backend workers.
 * @returns {Function} Delivers one domain and retains only bound descriptors.
 */
function createDomainDelivery(session: BuildSession, limit: number) {
  let localParser = Promise.resolve()
  const { pool, hooks } = session
  const stream = hooks.consume && limit > 1 && pool && session.graphOnly && !session.collectEntries
  return async (domainId: string, valid: CompilerPreparedUnit[], index: DomainSymbolIndex) => {
    if (stream && valid.length > 1) {
      const files = valid.map((unit) => describeUnit(unit, true))
      return streamDomain(session, domainId, valid, files, index)
    }
    const entrypoints: RuleEntrypoint[] = []
    const bind = () => bindDomain(session, valid, index, entrypoints)
    const result = pool ? bind() : localParser.then(bind)
    if (!pool) {
      localParser = result.then(
        () => undefined,
        () => undefined
      )
    }
    const ready = await result
    const graphTransfer = session.graphOnly && session.backend === 'clang'
    const files = ready.map((row) => describeUnit(row.prepared, graphTransfer))
    await hooks.consume?.({ domainId, units: files, index, entrypoints, ready: result })
    return files
  }
}

/**
 * Remove transient trees on success and on failed or cancelled delivery.
 * @param unit Compiler product whose bound file stays available for lazy reads.
 */
function releaseUnbound(unit: CompilerPreparedUnit): void {
  delete unit.unboundUast
  if (!unit.unboundUastFile) return
  fs.rmSync(unit.unboundUastFile, { force: true })
  delete unit.unboundUastFile
}

/**
 * Scope symbols to a link domain. In-process parser globals require a serial fallback.
 * @param prepared Compiler products in build order.
 * @param session Current build.
 * @param limit Concurrent domains.
 * @param sourceCodeCache Source lines for direct readers.
 * @returns {Promise<ParsedDomain[]>} Successful domains in profile order.
 */
export async function parseBuildDomains(
  prepared: CompilerPreparedUnit[],
  session: BuildSession,
  limit: number,
  sourceCodeCache: Map<string, string[]>
): Promise<ParsedDomain[]> {
  const groups = new Map<string, CompilerPreparedUnit[]>()
  for (const unit of prepared) {
    const { domainId } = unit.context
    if (!groups.has(domainId)) groups.set(domainId, [])
    groups.get(domainId)!.push(unit)
  }
  const { pool, hooks } = session
  const deliver = createDomainDelivery(session, limit)
  const domains = await parallelMap([...groups], limit, async ([domainId, selected]) => {
    const valid = selected.filter((unit) => unit.status === 'prepared')
    try {
      if (!valid.length) throw new Error('No prepared translation units in this domain')
      for (const unit of valid) {
        if (!unit.libraryBodies) retainLibraryBodies(unit, session.models)
        addTimingTotals(session.timings.precompileUnitTotals, unit.timings)
      }
      const index = buildSymbolIndex(valid, pool?.indexes)
      const files = await deliver(domainId, valid, index)
      return { domainId, ...parseTranslationProject({ cFamilyUnits: files }, sourceCodeCache) }
    } catch (error) {
      if (!hooks.failed) throw error
      hooks.failed(domainId, valid, error)
      return undefined
    } finally {
      selected.forEach(releaseUnbound)
      hooks.checkpoint?.()
    }
  })
  return domains.filter((domain): domain is ParsedDomain => domain !== undefined)
}
