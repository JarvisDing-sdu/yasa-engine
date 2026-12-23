import * as fs from 'node:fs'
import * as path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import globby from 'fast-glob'
import type { BuildContext } from '../engine/parser/c-family/build-context'
import { compilerArguments, dependencyFiles, type CompilerPreparedUnit } from '../engine/parser/c-family/compiler-preprocess'
import type { NativeExtractorSession } from '../engine/parser/c-family/native-extractor'
import { executableKey } from '../engine/parser/c-family/compiler-version'
import { normalizeMarkerPaths } from '../engine/parser/c-family/source-map'
import { alignHeaderOffsets } from '../engine/parser/c-family/expanded-preamble'
import { modulePath } from '../engine/parser/c-family/c-family-ast-builder'
import type { UnitSymbolIndex } from '../engine/parser/c-family/symbol-index'
import type { CompilerPool, CompilerResults } from '../engine/parser/c-family/compiler-pool'
import { parallelMap } from '../engine/parser/c-family/compiler'

const execute = promisify(execFile)
const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
const read = (file: string) => fs.readFileSync(file, 'utf8')
const quoted = (s: string) => JSON.stringify(s).slice(1, -1)
type UnitRecord = {
  deps: CompilerPreparedUnit['dependencies']
  preprocessed: string
  definitions: string
  info: string
  ast: string
  text: string
  parsed: CompilerResults['parse']
}
type Snapshot = {
  report: string
  graph: string
  rows: any[]
  domains: any[]
  records: Record<string, UnitRecord>
}

// Every lookup during a validation pass compares against the same bytes. Never
// carry this map across compiler execution or into the final input check.
export function checkDependencies() {
  const hashes = new Map<string, string | undefined>()
  return (d: { file: string; sha256: string }) => {
    if (!hashes.has(d.file)) {
      try {
        hashes.set(d.file, digest(fs.readFileSync(d.file)))
      } catch {
        hashes.set(d.file, undefined)
      }
    }
    return hashes.get(d.file) === d.sha256
  }
}

function engineId(): string {
  const dir = path.resolve(__dirname, '..')
  const hash = createHash('sha256')
  for (const name of globby.sync(['**/*.js', '**/*.ts'], { cwd: dir }).sort()) {
    hash.update(name).update(digest(fs.readFileSync(path.join(dir, name))))
  }
  const lock = path.join(dir, '../package-lock.json')
  if (fs.existsSync(lock)) hash.update(fs.readFileSync(lock))
  return hash.digest('hex')
}

function definitionId(index: UnitSymbolIndex) {
  return digest(JSON.stringify([...index.definitions.keys()].sort()))
}

// Graph identifiers can contain the report path both as dictionary keys and
// as values. Only generated module paths are relocatable. The node hashes use
// stable TU identities in cache mode.
function relocate(graph: string, source: string, from: string, to: string) {
  const relative = (dir: string) => {
    const rel = path.relative(source, dir)
    return rel && !rel.startsWith('..') ? rel : dir
  }
  const prefix = (dir: string) => quoted(path.join(dir, 'units') + path.sep)
  const oldSite = '@loc:' + prefix(relative(from))
  const newSite = '@loc:' + prefix(relative(to))
  const field = '"sourcefile":"'
  return graph.split(oldSite).join(newSite).split(field + prefix(from)).join(field + prefix(to))
}

/** An opt-in, local graph cache. Immutable blobs are published before the
 * snapshot pointer. Interrupted scans cannot publish half-written results. */
export class GraphCache {
  readonly stats = { graphHit: false, unitHits: 0, unitMisses: 0, validationMs: 0, stored: false }
  private previous?: Snapshot
  private hits = new Map<string, UnitRecord>()
  private records: Record<string, UnitRecord> = {}
  private reusable = true

  constructor(
    private readonly root: string, private readonly report: string, private readonly source: string,
    private readonly contexts: BuildContext[], inputs: object, helper: string, nativeMode: string
  ) {
    const tools = new Map<string, unknown[]>()
    for (const context of contexts) {
      const env = { ...process.env, ...context.environment }
      const key = JSON.stringify([context.argv[0], context.directory, env.PATH])
      if (tools.has(key)) continue
      const identity = executableKey(context.argv[0], context.directory, env)
      if (!identity) throw new Error('Cache requires an identifiable compiler binary')
      tools.set(key, identity)
    }
    // BuildContext includes explicit environment overrides. Ignore unrelated
    // shell state (session IDs, terminal, etc.) when reusing across invocations.
    const inherited = new Set(['PATH', 'CPATH', 'C_INCLUDE_PATH', 'CPLUS_INCLUDE_PATH', 'OBJC_INCLUDE_PATH',
      'SDKROOT', 'MACOSX_DEPLOYMENT_TARGET', 'DEVELOPER_DIR', 'SYSROOT', 'LIBRARY_PATH', 'COMPILER_PATH',
      'GCC_EXEC_PREFIX', 'SOURCE_DATE_EPOCH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'NODE_OPTIONS', 'LD_LIBRARY_PATH'])
    const environment = Object.keys(process.env).sort()
      .filter(k => inherited.has(k) || /^(YASA_|DYLD_|CLANG_|CCC_)/.test(k)).map(k => [k, process.env[k]])
    const helperId = executableKey(helper, process.cwd(), process.env)
    const driverFile = path.join(path.dirname(helper), 'yasa-clang-driver')
    const driverId = executableKey(driverFile, process.cwd(), process.env)
    if (!helperId || (fs.existsSync(driverFile) && !driverId))
      throw new Error('Cache requires identifiable native Clang binaries')
    const key = digest(JSON.stringify([1, engineId(), process.version, process.arch, process.platform, environment,
      source, inputs, contexts, [...tools], nativeMode, helperId, driverId]))
    this.root = path.join(path.resolve(root), 'yasa-graph-v1', key)
    fs.mkdirSync(this.root, { recursive: true })
    this.stats.unitMisses = contexts.length
    try {
      const snapshot: Snapshot = JSON.parse(this.blob(read(path.join(this.root, 'current'))))
      if (snapshot.rows.length === contexts.length && contexts.every((c, i) =>
        snapshot.rows[i]?.unitId === c.unitId && snapshot.records[c.unitId])) this.previous = snapshot
    } catch {
      // Absent, corrupted and incomplete snapshots are cold starts.
    }
  }

  private blob(id: string): string {
    if (!/^[0-9a-f]{64}$/.test(id)) throw new Error('Invalid graph cache object')
    const content = read(path.join(this.root, id))
    if (digest(content) !== id) throw new Error('Graph cache checksum mismatch')
    return content
  }

  private atomic(name: string, content: string) {
    const tmp = path.join(this.root, '.' + randomUUID())
    try {
      fs.writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 })
      fs.renameSync(tmp, path.join(this.root, name))
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  }

  private put(content: string): string {
    const id = digest(content)
    this.atomic(id, content)
    return id
  }

  // Rerun Clang preprocessing to catch new shadowing headers, __has_include,
  // language switches and time-dependent macro expansion. The previous file
  // list alone cannot detect these changes.
  async validate(workers: number, native: NativeExtractorSession): Promise<void> {
    const old = this.previous
    if (!old) return
    const started = Date.now()
    const unchanged = checkDependencies()
    const staging = fs.mkdtempSync(path.join(this.report, '.verify-'))
    try {
      await parallelMap(this.contexts, workers, async c => {
        const entry = old.records[c.unitId]
        const depfile = path.join(staging, c.unitId + '.d')
        try {
          if (!entry.deps.every(unchanged)) return
          const output = path.join(staging, c.unitId + (c.language === 'cpp' ? '.ii' : '.i'))
          const args = [...compilerArguments(c), '-x', c.language === 'cpp' ? 'c++' : 'c',
            '-E', '-MD', '-MF', depfile, '-MT', 'yasa', c.sourceFile, '-o', output]
          const env = { ...process.env, ...c.environment }
          const driver = executableKey(c.argv[0], c.directory, env)?.[0]
          if (typeof driver !== 'string') return
          // Use the same driver as preprocessUnit, including its resource-directory spelling.
          if (await native.preprocess(driver, args, c, env) === undefined) {
            await execute(c.argv[0], args, { cwd: c.directory, env,
              timeout: c.timeoutMs || 120_000, maxBuffer: 256 * 1024 * 1024 })
          }
          const stdout = read(output)
          const files = dependencyFiles(read(depfile), c.directory)
          if (files.length === entry.deps.length && files.every((f, i) => f === entry.deps[i].file) &&
              digest(alignHeaderOffsets(normalizeMarkerPaths(stdout))) === entry.preprocessed) {
            this.hits.set(c.unitId, entry)
          }
        } catch {
          // A failed probe must go through the normal diagnostic path.
        }
      })
    } finally {
      fs.rmSync(staging, { recursive: true, force: true })
      this.stats.validationMs = Date.now() - started
    }
  }

  restoreGraph(manifest: any): any[] | undefined {
    const previous = this.previous
    if (!previous || this.hits.size !== this.contexts.length) return
    try {
      const graph = JSON.parse(relocate(this.blob(previous.graph), this.source, previous.report, this.report))
      const unchanged = checkDependencies()
      if (![...this.hits.values()].every(u => u.deps.every(unchanged))) {
        this.hits.clear()
        return
      }
      manifest.units = previous.rows
      manifest.domains = previous.domains
      this.stats.graphHit = true
      this.stats.unitHits = this.contexts.length
      this.stats.unitMisses = 0
      return graph.domains
    } catch {
      return
    }
  }

  restoreUnit(c: BuildContext, products: string, pool: CompilerPool): CompilerPreparedUnit | undefined {
    const rec = this.hits.get(c.unitId)
    if (!rec) return
    try {
      const data = JSON.parse(this.blob(rec.info))
      const ast = this.blob(rec.ast)
      const text = this.blob(rec.text)
      const unit: CompilerPreparedUnit = { ...data.unit, context: c, directory: path.join(products, c.unitId) }
      const oldPath = quoted(modulePath(data.unit))
      const newPath = quoted(modulePath(unit))
      fs.mkdirSync(unit.directory, { recursive: true })
      fs.writeFileSync(path.join(unit.directory, 'project.txt'), text)
      const relocated = ['"sourcefile":"', '"uri":"'].reduce((json, field) =>
        json.split(field + oldPath + '"').join(field + newPath + '"'), ast)
      fs.writeFileSync(path.join(unit.directory, 'uast.json'), relocated)
      fs.writeFileSync(path.join(unit.directory, 'source-map.json'), JSON.stringify(unit.sourceMap))
      pool.indexes.set(c.unitId, {
        symbols: new Map(data.symbols), definitions: new Map(data.definitions),
        functionDeclarations: data.functionDeclarations,
      })
      this.records[c.unitId] = rec
      return unit
    } catch {
      this.hits.delete(c.unitId)
      return
    }
  }

  // Capture the local index before buildSymbolIndex changes library bindings.
  stage(unit: CompilerPreparedUnit, index?: UnitSymbolIndex) {
    if (!index || unit.status !== 'prepared' || unit.frontend?.actual !== 'native') {
      this.reusable = false
      return
    }
    const { context: c, directory } = unit
    try {
      const info = this.put(JSON.stringify({
        unit: { ...unit, timings: undefined,
          frontend: { requested: unit.frontend.requested, actual: unit.frontend.actual } },
        symbols: [...index.symbols], definitions: [...index.definitions],
        functionDeclarations: index.functionDeclarations,
      }))
      this.records[c.unitId] = {
        deps: unit.dependencies,
        preprocessed: digest(read(path.join(directory, c.language === 'cpp' ? 'unit.ii' : 'unit.i'))),
        info, definitions: definitionId(index), ast: '', text: '', parsed: undefined!,
      }
    } catch {
      this.reusable = false
    }
  }

  // A new or removed definition can change even an untouched unit's library
  // binding. Rebuild all reused units in that link domain before the merge.
  invalidateBindings(): BuildContext[] {
    const affected = new Set<string>()
    for (const c of this.contexts) {
      if (this.previous?.records[c.unitId]?.definitions !== this.records[c.unitId]?.definitions) affected.add(c.domainId)
    }
    const redo = this.contexts.filter(c => affected.has(c.domainId) && this.hits.delete(c.unitId))
    this.stats.unitHits = this.hits.size
    this.stats.unitMisses = this.contexts.length - this.hits.size
    return redo
  }

  parsed(unit: CompilerPreparedUnit): CompilerResults['parse'] | undefined {
    const rec = this.hits.get(unit.context.unitId)
    if (!rec) return
    return { ...rec.parsed, parsed: { ...rec.parsed.parsed, moduleFile: modulePath(unit) } }
  }

  storeParsed(unit: CompilerPreparedUnit, result: CompilerResults['parse']) {
    const record = this.records[unit.context.unitId]
    if (!record || !result.ready || !this.reusable) return
    try {
      record.ast = this.put(read(path.join(unit.directory, 'uast.json')))
      record.text = this.put(read(path.join(unit.directory, 'project.txt')))
      record.parsed = { ...result, parsed: { ...result.parsed, timings: undefined } }
    } catch {
      this.reusable = false
    }
  }

  publish(manifest: any, graphs: any[]): void {
    if (this.stats.graphHit || !this.reusable || !graphs.length ||
        !manifest.domains.every((d: any) => ['complete', 'partial'].includes(d.status)) ||
        !manifest.units.every((u: any) => this.records[u.unitId]?.ast &&
          (u.status === 'analyzed' || (u.status === 'partial' && u.diagnostics.length &&
          u.diagnostics.every((x: any) => x.code === 'clang_conversion_partial'))))) return
    try {
      const rows = manifest.units.map((row: any) => ({
        ...row, frontend: { requested: row.frontend?.requested, actual: row.frontend?.actual },
      }))
      const snapshot: Snapshot = {
        report: this.report, rows, domains: manifest.domains, records: this.records,
        graph: this.put(JSON.stringify({ domains: graphs })),
      }
      this.atomic('current', this.put(JSON.stringify(snapshot)))
      this.stats.stored = true
    } catch {
      // A full or read-only cache must not invalidate a completed analysis.
    }
  }
}
