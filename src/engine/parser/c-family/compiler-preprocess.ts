import * as fs from 'fs'
import * as path from 'path'
import { createHash } from 'crypto'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { pipeline } from 'stream/promises'
import { alignHeaderOffsets } from './expanded-preamble'
import type { BuildContext, Diagnostic } from './build-context'
import type { SourceSegment } from './source-map'
import { decodeLineMarkers, normalizeMarkerPaths } from './source-map'
import type { AstNode, CompilerMetadata, CompilerAstConsumer } from './compiler-declarations'
import { declarationsFromTree, declarationsFromRoots, readCompilerDeclarations } from './compiler-declarations'
import { CompilerAstPlan, compilerAstBatches, nativeCompilerAstBudget, preservesNativeIntegers } from './compiler-ast-batches'
import { NativeExtractorSession, type FrontendRoute } from './native-extractor'
import { CompilerVersionCache } from './compiler-version'
import { compactCompilerJson } from './compiler-json'

const execute = promisify(execFile)
const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
const takesValue = new Set(['-o', '-MF', '-MT', '-MQ', '-MJ'])
const preprocessValues = new Set(['-I', '-isystem', '-iquote', '-idirafter', '-include', '-imacros', '-D', '-U'])
const actions = new Set(['-c', '-S', '-E', '-M', '-MM', '-MD', '-MMD', '-MP', '-MG', '--'])

/** Share dependency digests within one build. Each lookup still reads and compares the actual bytes. */
export class DependencyDigestCache {
  private readonly entries = new Map<string, { bytes: Buffer; digest: string; weight: number }>()
  private weight = 0

  constructor(private readonly budget = 16 * 1024 * 1024) {}

  digest(file: string, observe?: (bytes: Buffer) => void): string {
    const bytes = fs.readFileSync(file)
    observe?.(bytes)
    const cached = this.entries.get(file)
    if (cached?.bytes.equals(bytes)) return cached.digest
    if (cached) {
      this.entries.delete(file)
      this.weight -= cached.weight
    }
    const digest = sha(bytes)
    const weight = bytes.length + Buffer.byteLength(file) + 128
    if (weight <= this.budget) {
      for (const [path, entry] of this.entries) {
        if (this.weight + weight <= this.budget) break
        this.entries.delete(path)
        this.weight -= entry.weight
      }
      this.entries.set(file, { bytes, digest, weight })
      this.weight += weight
    }
    return digest
  }
}

export interface CompilerPreprocessTimings {
  dependencySnapshotMs: number
  clangPreprocessMs: number
  astDumpMs: number
  batchedUnits?: number
  fusedUnits?: number
  fusedConversionMs?: number
  dumpMetadataUnits?: number
  dumpLocationMs?: number
  dumpHashMs?: number
  dumpSerializeMs?: number
  dumpWriteMs?: number
  streamedGraphBytes?: number
  streamedGraphUnits?: number
  inMemoryUastUnits?: number
  spilledUastUnits?: number
  spilledUastBytes?: number
  expandedPchUnits?: number
  nativeExtractMs?: number
  residentDriverJobs?: number
  singlePassUnits?: number
  snapshotReplayUnits?: number
  nativeAttemptMs?: number
  fallbackMs?: number
  declarationReadMs: number
  symbolIndexMs?: number
  totalMs: number
}

export interface CompilerPreparedUnit {
  context: BuildContext
  text: string
  sourceMap: SourceSegment[]
  dependencies: { file: string; sha256: string; system: boolean }[]
  artifactHash: string
  compilerId: string
  diagnostics: Diagnostic[]
  status: 'prepared' | 'failed'
  metadata?: CompilerMetadata
  directory: string
  libraryBodies?: { begin: number; end: number }[]
  timings?: CompilerPreprocessTimings
  unboundUast?: object
  unboundUastFile?: string
  nativeConstants?: Record<string, string | boolean>
  nativeUnsupportedConstants?: Record<string, string>
  nativeGraphStream?: true
  frontend?: FrontendRoute
}

/**
 * Count driver arguments to remove before validating semantic options.
 * @param context Compilation directory and source file.
 * @param arg Current compiler argument.
 * @returns {number} Arguments consumed, or zero to retain the option for validation.
 */
function driverArgumentWidth(context: BuildContext, arg: string): number {
  if (takesValue.has(arg)) return 2
  if (actions.has(arg) || /^-(o|MF|MT|MQ|MJ).+/.test(arg)) return 1
  if (!arg.startsWith('-') && path.resolve(context.directory, arg) === context.sourceFile) return 1
  return 0
}

/**
 * Count language and preprocessing arguments replaced by the current compiler stage.
 * @param arg Current compiler argument.
 * @param preprocessed Whether the input has already been preprocessed.
 * @returns {number} Arguments consumed, or zero to retain the option.
 */
function preprocessingArgumentWidth(arg: string, preprocessed: boolean): number {
  if (arg === '-x') return 2
  if (/^-x.+/.test(arg)) return 1
  if (preprocessed && preprocessValues.has(arg)) return 2
  if (preprocessed && /^-[DIU].+/.test(arg)) return 1
  return 0
}

/**
 * Remove driver actions while retaining semantic flags and their order.
 * @param context Original compiler invocation and source selection.
 * @param preprocessed Whether the input has already been preprocessed.
 * @returns {string[]} Semantic compiler arguments in their original order.
 */
export function compilerArguments(context: BuildContext, preprocessed = false): string[] {
  const args: string[] = []
  const argv = context.argv.slice(1)
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const driverWidth = driverArgumentWidth(context, arg)
    if (driverWidth) {
      i += driverWidth - 1
      continue
    }
    if (/^(@|-fplugin|-fpass-plugin|-specs|-wrapper|-B|-cc1|-fmodules|-fmodule-|--cuda|--hip|--config)/.test(arg)) {
      throw new Error(`Unsupported compiler option: ${arg}`)
    }
    if (arg === '-Xclang') {
      const option = argv[++i]
      if (!option || !/^-clang-vendor-feature=|^-fno-odr-hash-protocols$|^-W/.test(option)) {
        throw new Error(`Unsupported frontend option: ${option}`)
      }
      args.push(arg, option)
      continue
    }
    const preprocessingWidth = preprocessingArgumentWidth(arg, preprocessed)
    if (preprocessingWidth) {
      i += preprocessingWidth - 1
      continue
    }
    args.push(arg)
  }
  return args
}

// A diagnostic-only system_header pragma propagates into nested <...> includes.
// Require the resolved dependency and its parent to share an explicit -I root.
// A system search directory takes precedence even if also supplied via -I.
export function userAngleInclude(args: string[], cwd: string) {
  const users = new Set<string>()
  const systems = new Set<string>()
  for (let i = 0; i < args.length; ++i) {
    const arg = args[i]
    const flag = /^(-I|-isystem|-idirafter)(.*)$/.exec(arg)
    if (!flag) {
      if (preprocessValues.has(arg) || arg === '-Xclang') ++i
      continue
    }
    const target = flag[2] || args[++i]
    if (target && !target.startsWith('=') && target !== '-')
      (flag[1] === '-I' ? users : systems).add(path.resolve(cwd, target))
  }
  const below = (root: string, file: string) => file.startsWith(root + path.sep)
  return (parent: string, spelling: string, resolved: string): boolean => {
    if (path.isAbsolute(spelling) || spelling.split('/').some(part => !part || part === '.' || part === '..')) return false
    for (const root of systems) if (below(root, resolved)) return false
    for (const root of users) {
      if (below(root, parent) && path.join(root, spelling) === resolved) return true
    }
    return false
  }
}

/**
 * Make dependency escaping is independent of shell quoting.
 * @param text Compiler dependency output in Make syntax.
 * @param directory Base directory for relative dependency paths.
 * @returns {string[]} Unique absolute paths in dependency order.
 */
export function dependencyFiles(text: string, directory: string): string[] {
  const body = text.replace(/\\\r?\n/g, '').replace(/^[^:]*:/, '')
  const names = body.match(/(?:\\.|[^\s])+/g) || []
  return [...new Set(names.map((name) => path.resolve(directory, name.replace(/\\(.)/g, '$1'))))]
}

/**
 * The driver hashes the buffers Clang consumed, including the main file.
 * Only accept a complete match for the dependency file from the same invocation.
 * Keep its original spelling and order for the source map and artifact hash.
 */
function compilerSnapshot(
  rows: unknown, directory: string, sourceFile: string, files: string[]
): Map<string, string> | undefined {
  if (rows && typeof rows === 'object' && 'inputChanged' in rows && rows.inputChanged === true)
    throw new Error('Input dependencies changed during compiler preprocessing')
  if (!Array.isArray(rows)) return
  const digests = new Map<string, string>()
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string' || !row[0] ||
        typeof row[1] !== 'string' || !/^[0-9a-f]{64}$/.test(row[1])) return
    const file = path.resolve(directory, row[0])
    const prior = digests.get(file)
    if (prior && prior !== row[1]) throw new Error('Input dependencies changed during compiler preprocessing')
    digests.set(file, row[1])
  }
  if (digests.has(sourceFile) && digests.size === files.length && files.every(file => digests.has(file)))
    return digests
}

/**
 * Stream the compiler AST to disk.
 * @param context Original compiler invocation and language selection.
 * @param directory Directory containing the preprocessed unit and compiler products.
 * @param env Compiler environment.
 * @param timeout Compiler execution timeout in milliseconds.
 * @returns Path to the compact compiler output.
 */
async function dumpCompilerAst(
  context: BuildContext,
  directory: string,
  env: NodeJS.ProcessEnv,
  timeout: number,
  timings?: CompilerPreprocessTimings,
  plan?: CompilerAstPlan
): Promise<string> {
  const compiler = context.argv[0]
  const astFile = path.join(directory, 'compiler-ast.json')
  const rawFile = path.join(directory, context.language === 'cpp' ? 'unit.ii' : 'unit.i')
  // Warnings promoted by project-wide -Werror flags are not semantic AST
  // failures. Strip only the promotion flags for the declaration dump stage;
  // the original compile command and preprocessing flags remain unchanged.
  const semanticArgs = compilerArguments(context, true).filter((arg) => !/^-Werror(?:=.*)?$/.test(arg))
  const args = [
    ...semanticArgs,
    '-x',
    context.language === 'cpp' ? 'c++-cpp-output' : 'cpp-output',
    '-fsyntax-only',
    '-Xclang',
    '-ast-dump=json',
    rawFile,
  ]
  fs.writeFileSync(path.join(directory, 'declarations.argv.json'), JSON.stringify([compiler, ...args], null, 2))
  // Stream the large compiler AST to disk instead of buffering libc++ in memory.
  const { spawn } = await import('child_process')
  const stderr = fs.openSync(path.join(directory, 'declarations.stderr'), 'w')
  let child: ReturnType<typeof spawn> | undefined
  const astStarted = Date.now()
  try {
    const compilerChild = spawn(compiler, args, { cwd: context.directory, env, timeout, stdio: ['ignore', 'pipe', stderr] })
    child = compilerChild
    const completion = new Promise<void>((resolve, reject) => {
      compilerChild.once('error', reject)
      compilerChild.once('close', (code, signal) => {
        if (code === 0) resolve()
        else reject(new Error(`Compiler declaration analysis failed (${code}, ${signal})`))
      })
    })
    await Promise.all([completion, pipeline(compilerChild.stdout!, compactCompilerJson(plan), fs.createWriteStream(astFile))])
  } catch (error) {
    child?.kill()
    throw error
  } finally { fs.closeSync(stderr) }
  plan?.seal(astFile)
  if (timings) timings.astDumpMs = Date.now() - astStarted
  return astFile
}

/** Keep full-TU metadata until wrapper selection; replay only bounded declaration groups. */
function decodeGraphAst(file: string, plan?: CompilerAstPlan): { metadata: CompilerMetadata; inner: Iterable<AstNode>; batched: boolean } | undefined {
  const stat = fs.statSync(file, { bigint: true })
  if (stat.size <= BigInt(nativeCompilerAstBudget)) {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file))
    if ((!plan || plan.mayHaveWideInteger || !plan.matches(stat)) && !preservesNativeIntegers(text)) return undefined
    const root = JSON.parse(text)
    return { metadata: declarationsFromTree(root), inner: root.inner || [], batched: false }
  }
  const batches = compilerAstBatches(file, nativeCompilerAstBudget, plan)
  if (!batches) return undefined
  function* roots(groups: Iterable<AstNode[]>) {
    for (const inner of groups) yield { kind: 'TranslationUnitDecl', inner }
  }
  function* declarations(groups: Iterable<AstNode[]>) {
    for (const inner of groups) yield* inner
  }
  return { metadata: declarationsFromRoots(roots(batches)), inner: declarations(batches), batched: true }
}

class NativeFrontendError extends Error {}

// Native selection.cpp looks up just two properties of a generated line:
// whether a declaration belongs to the project and whether its references
// can select wrappers. The full physical provenance stays in unit.sourceMap.
export function graphSelectionMap(segments: SourceSegment[], source: string) {
  const ranges: { generatedStartLine: number; generatedEndLine: number; origin: { file: string; system: boolean } }[] = []
  for (const { generatedStartLine, generatedEndLine, origin } of segments) {
    if (generatedEndLine < generatedStartLine) continue
    const main = origin.physicalFile === source
    const system = !main && origin.system
    const project = main || (!system && !!origin.file && !origin.file.startsWith('<'))
    // The selector only checks for a non-empty, non-pseudo filename.
    const file = project ? 'project' : ''
    const last = ranges[ranges.length - 1]
    if (last && last.generatedEndLine + 1 === generatedStartLine &&
        last.origin.file === file && last.origin.system === system) {
      last.generatedEndLine = generatedEndLine
    } else ranges.push({ generatedStartLine, generatedEndLine, origin: { file, system } })
  }
  return ranges
}

/** Only failures inside the optional producer/adapter are eligible for a fresh CLI retry. */
async function nativeStep<T>(work: () => T | Promise<T>): Promise<T> {
  try { return await work() } catch (error: any) { throw new NativeFrontendError(String(error.message || error)) }
}

/**
 * Preserve original compiler products even if a later stage fails.
 * @param context Original compiler invocation and build identity.
 * @param outDir Parent directory for compiler products.
 * @returns {Promise<CompilerPreparedUnit>} Prepared unit or diagnostics from a failed compiler stage.
 */
async function prepareOnce(
  context: BuildContext,
  outDir: string,
  astConsumer?: (raw: string, sourceMap: SourceSegment[]) => CompilerAstConsumer,
  dependencyCache = new DependencyDigestCache(),
  prepareUast?: (unit: CompilerPreparedUnit, raw: string, root: { inner?: Iterable<AstNode> }) => Promise<void>,
  versions?: CompilerVersionCache,
  native?: NativeExtractorSession,
  purpose: 'analysis' | 'dump' = 'analysis'
): Promise<CompilerPreparedUnit> {
  const directory = path.join(outDir, context.unitId)
  fs.mkdirSync(directory, { recursive: true })
  const startedAt = Date.now()
  const result: CompilerPreparedUnit = {
    context,
    directory,
    text: '',
    sourceMap: [],
    dependencies: [],
    artifactHash: '',
    compilerId: '',
    diagnostics: [],
    status: 'failed',
    timings: { dependencySnapshotMs: 0, clangPreprocessMs: 0, astDumpMs: 0, declarationReadMs: 0, totalMs: 0 },
  }
  fs.writeFileSync(path.join(directory, 'context.json'), JSON.stringify(context, null, 2))
  const compiler = context.argv[0]
  const timeout = context.timeoutMs || 120_000
  const env = { ...process.env, ...context.environment }
  let pairedDriver: string | undefined
  const run = async (args: string[], name: string, snapshot?: Buffer[]): Promise<string> => {
    fs.writeFileSync(path.join(directory, `${name}.argv.json`), JSON.stringify([compiler, ...args], null, 2))
    try {
      if (native && pairedDriver && (name === 'dependency-snapshot' || name === 'preprocess')) {
        const driver = pairedDriver
        const diagnostics = await nativeStep(() => native.preprocess(driver, args, context, env, snapshot))
        if (diagnostics !== undefined) {
          if (result.timings) result.timings.residentDriverJobs = (result.timings.residentDriverJobs || 0) + 1
          fs.writeFileSync(path.join(directory, `${name}.stderr`), diagnostics)
          return ''
        }
      }
      const invoke = () => execute(compiler, args, {
        cwd: context.directory,
        env,
        timeout,
        maxBuffer: 256 * 1024 * 1024,
      })
      const output = name === 'compiler-version' && versions ? await versions.query(compiler, context.directory, env, timeout, invoke) : await invoke()
      fs.writeFileSync(path.join(directory, `${name}.stderr`), output.stderr)
      return output.stdout
    } catch (error: any) {
      fs.writeFileSync(path.join(directory, `${name}.stderr`), String(error.stderr || error.message))
      throw error
    }
  }
  try {
    result.compilerId = await run(['--version'], 'compiler-version')
    if (!/clang version|Apple clang/i.test(result.compilerId))
      throw new Error('Clang is required for authoritative declaration metadata')
    const nativeJob = native && await nativeStep(() => native.preflight(context, result.compilerId, compilerArguments(context, true), env))
    pairedDriver = nativeJob?.driver
    const rawFile = path.join(directory, context.language === 'cpp' ? 'unit.ii' : 'unit.i')
    const depFile = path.join(directory, 'dependencies.d')
    const preprocessArgs = compilerArguments(context)
    const flags = [...preprocessArgs, '-x', context.language === 'cpp' ? 'c++' : 'c']
    const expand = async (snapshot?: Buffer[]) => {
      const start = Date.now()
      await run([...flags, '-E', '-MD', '-MF', depFile, '-MT', 'yasa', context.sourceFile, '-o', rawFile],
        'preprocess', snapshot)
      if (result.timings) result.timings.clangPreprocessMs += Date.now() - start
      return dependencyFiles(fs.readFileSync(depFile, 'utf8'), context.directory)
    }
    let primary: { file: string; bytes: Buffer } | undefined
    const rememberPrimary = (bytes: Buffer) => { primary = { file: context.sourceFile, bytes } }
    let snapshot: Map<string, string> | undefined
    let files: string[] = []
    if (nativeJob?.singlePass) {
      // This request owns its Clang response frame. Never reuse a digest
      // list from a previous job, even when writing to the same report.
      const frame: Buffer[] = []
      files = await expand(frame)
      if (frame.length) {
        const rows: unknown = JSON.parse(Buffer.concat(frame).toString('utf8'))
        snapshot = compilerSnapshot(rows, context.directory, context.sourceFile, files)
      }
      if (snapshot) {
        if (dependencyCache.digest(context.sourceFile, rememberPrimary) !== snapshot.get(context.sourceFile))
          throw new Error('Input dependencies changed during compiler preprocessing')
        if (result.timings) result.timings.singlePassUnits = 1
      } else if (result.timings) result.timings.snapshotReplayUnits = 1
    }
    if (!snapshot) {
      // A compiler response missing any dependency cannot stand in for -M.
      // Run both stages from scratch, including a new expansion after -M.
      const beforeFile = path.join(directory, 'dependencies-before.d')
      const start = Date.now()
      await run([...flags, '-M', '-MF', beforeFile, '-MT', 'yasa', context.sourceFile], 'dependency-snapshot')
      if (result.timings) result.timings.dependencySnapshotMs = Date.now() - start
      snapshot = new Map(dependencyFiles(fs.readFileSync(beforeFile, 'utf8'), context.directory).map(file => [
        file, dependencyCache.digest(file, file === context.sourceFile ? rememberPrimary : undefined),
      ]))
      files = await expand()
    }
    const before = snapshot
    let nativeInput = nativeJob ? fs.readFileSync(rawFile) : undefined
    let raw = nativeInput
      ? await nativeStep(() => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(nativeInput))
      : fs.readFileSync(rawFile, 'utf8')
    const normalized = normalizeMarkerPaths(raw)
    const input = alignHeaderOffsets(normalized)
    if (input !== raw) {
      raw = input
      fs.writeFileSync(rawFile, raw)
      if (nativeInput) nativeInput = Buffer.from(raw)
    }
    const decoded = decodeLineMarkers(raw, context.directory, primary, {
      has: file => before.has(file),
      userAngleInclude: userAngleInclude(preprocessArgs, context.directory),
      read(file) {
        if (!before.has(file)) return
        let buffer: Buffer | undefined
        const digest = dependencyCache.digest(file, bytes => { buffer = bytes })
        return digest === before.get(file) ? buffer : undefined
      },
    })
    result.text = decoded.text
    result.sourceMap = decoded.sourceMap
    const systemFiles = new Set(decoded.sourceMap.filter((s) => s.origin.system).map((s) => s.origin.physicalFile))
    // The native helper consumes only the frozen .i file and its selection
    // map. Check the original files while Clang parses that snapshot.
    // A failed check must take precedence over a recoverable helper failure.
    const validateInputs = () => {
      result.dependencies = files.map((file) => ({
        file,
        sha256: dependencyCache.digest(file),
        system: systemFiles.has(file),
      }))
      if (
        before.size !== result.dependencies.length ||
        result.dependencies.some((d) => before.get(d.file) !== d.sha256)
      ) {
        throw new Error('Input dependencies changed during compiler preprocessing')
      }
      const environmentNames = [
        'PATH',
        'CPATH',
        'C_INCLUDE_PATH',
        'CPLUS_INCLUDE_PATH',
        'SDKROOT',
        'MACOSX_DEPLOYMENT_TARGET',
      ]
      const actualEnvironment = Object.fromEntries(
        environmentNames.filter((name) => env[name] !== undefined).map((name) => [name, env[name]])
      )
      fs.writeFileSync(path.join(directory, 'compiler-environment.json'), JSON.stringify(actualEnvironment, null, 2))
      result.artifactHash = sha(JSON.stringify([raw, context, actualEnvironment, result.compilerId, result.dependencies]))
    }
    const overlap = result.timings?.singlePassUnits === 1
    if (!overlap) validateInputs()
    if (native && nativeJob && nativeInput) {
      if (!prepareUast || astConsumer) throw new Error('Native mode requires the mixed Clang consumer')
      if (nativeJob.streamGraph) {
        fs.writeFileSync(path.join(directory, 'selection-map.json'), JSON.stringify(graphSelectionMap(result.sourceMap, context.sourceFile)))
      } else fs.writeFileSync(path.join(directory, 'source-map.json'), JSON.stringify(result.sourceMap))
      const extractStarted = Date.now()
      let verified = false
      let validationError: unknown
      const validateOnce = () => {
        if (verified || !overlap) return
        verified = true
        try { validateInputs() } catch (error) { validationError = error }
      }
      const contract = await nativeStep(() =>
        native.extract(context, nativeJob, env, directory, rawFile, nativeInput.length, sha(nativeInput), nativeInput,
          purpose, overlap ? validateOnce : undefined)
      ).finally(() => {
        // Older helpers and failures before dispatch still verify the input.
        validateOnce()
        if (validationError) throw validationError
      })
      if (result.timings) result.timings.nativeExtractMs = Date.now() - extractStarted
      if (contract.streamedBytes) result.nativeGraphStream = true
      if (result.timings && contract.streamedBytes) {
        result.timings.streamedGraphBytes = contract.streamedBytes
        result.timings.streamedGraphUnits = 1
      }
      if (result.timings && contract.usedExpandedPch) result.timings.expandedPchUnits = 1
      if (result.timings && contract.dumpTransfer) result.timings.dumpMetadataUnits = 1
      result.metadata = contract.metadata
      result.nativeConstants = contract.constants
      result.nativeUnsupportedConstants = contract.unsupportedConstants
      const conversionStarted = Date.now()
      await nativeStep(() => prepareUast(result, raw, contract.tree))
      if (result.timings) {
        result.timings.fusedConversionMs = Date.now() - conversionStarted
        result.timings.fusedUnits = 1
      }
    } else {
      // Small expanded inputs usually fit the native JSON fast path. Avoid paying
      // for speculative batch planning on them. A larger-than-expected dump still
      // gets the ordinary file-based planner, with the same 96 MiB read limit.
      const plan = prepareUast && !astConsumer && raw.length >= 512 * 1024 ? new CompilerAstPlan() : undefined
      const astFile = await dumpCompilerAst(context, directory, env, timeout, result.timings, plan)
      const declarationStarted = Date.now()
      if (prepareUast && !astConsumer) {
        let decoded
        try {
          decoded = decodeGraphAst(astFile, plan)
        } catch (error) {
          if (!(error instanceof RangeError)) throw error
        }
        if (decoded) {
          result.metadata = decoded.metadata
          if (result.timings) result.timings.declarationReadMs = Date.now() - declarationStarted
          const conversionStarted = Date.now()
          try {
            await prepareUast(result, raw, { inner: decoded.inner })
            if (result.timings) {
              if (decoded.batched) result.timings.batchedUnits = 1
              else result.timings.fusedUnits = 1
            }
          } catch {
            // The optional handoff may fail (e.g. a deep tree or an unwritable
            // temporary file). Retry conversion in its original domain/parse stage.
            fs.rmSync(path.join(directory, 'unbound-uast.v8'), { force: true })
          }
          if (result.timings) result.timings.fusedConversionMs = Date.now() - conversionStarted
        }
      }
      if (!result.metadata) {
        result.metadata = await readCompilerDeclarations(astFile, astConsumer?.(raw, decoded.sourceMap))
        if (result.timings) result.timings.declarationReadMs = Date.now() - declarationStarted
      }
    }
    if (result.dependencies.some((d) => dependencyCache.digest(d.file) !== d.sha256))
      throw new Error('Input dependencies changed during declaration analysis')
    result.status = 'prepared'
    const declarations = path.join(directory, 'declarations.json')
    if (native && nativeJob && nativeInput && !result.nativeGraphStream) {
      // Both paths are immutable artifacts of this one translation unit.
      // The native contract has already checked the exact JSON and digest.
      // Keep the public filename without duplicating every header declaration.
      try {
        fs.linkSync(path.join(directory, 'native', 'metadata.json'), declarations)
      } catch {
        fs.writeFileSync(declarations, JSON.stringify(result.metadata))
      }
    } else if (!result.nativeGraphStream) {
      fs.writeFileSync(path.join(directory, 'source-map.json'), JSON.stringify(result.sourceMap))
      fs.writeFileSync(declarations, JSON.stringify(result.metadata))
    }
  } catch (error: any) {
    result.diagnostics.push({
      code: error instanceof NativeFrontendError ? 'native_extraction_failed' : error.killed ? 'timed_out' : 'preprocess_failed',
      stage: 'compiler',
      message: String(error.message),
      unitId: context.unitId,
    })
  }
  if (result.timings) result.timings.totalMs = Date.now() - startedAt

  return result
}

export type PrepareUast = (unit: CompilerPreparedUnit, raw: string, root: { inner?: Iterable<AstNode> }) => Promise<void>

/** Retry the original CLI from its source and clean unit directory; failed products cannot enter symbol binding. */
export async function preprocessUnit(
  context: BuildContext, outDir: string,
  astConsumer?: (raw: string, sourceMap: SourceSegment[]) => CompilerAstConsumer,
  dependencyCache = new DependencyDigestCache(), prepareUast?: PrepareUast, versions?: CompilerVersionCache,
  native?: NativeExtractorSession, nativePrepareUast: PrepareUast | undefined = prepareUast,
  purpose: 'analysis' | 'dump' = 'analysis'
): Promise<CompilerPreparedUnit> {
  const started = Date.now()
  let result = await prepareOnce(context, outDir, astConsumer, dependencyCache,
    native ? nativePrepareUast : prepareUast, versions, native, purpose)
  let actual: FrontendRoute['actual'] = native ? 'native' : 'cli'
  let reason: string | undefined
  const nativeAttemptMs = native ? Date.now() - started : 0
  let fallbackMs = 0
  if (native && result.status !== 'prepared') {
    reason = result.diagnostics.map(d => d.message).join('; ')
    actual = 'failed'
    if (native.mode === 'auto' && result.diagnostics.some(d => d.code === 'native_extraction_failed')) {
      const frozen = result.dependencies
      const failureDir = path.join(path.dirname(outDir), 'native-failures')
      fs.mkdirSync(failureDir, { recursive: true })
      fs.renameSync(result.directory, path.join(failureDir, context.unitId))
      const fallbackStarted = Date.now()
      result = await prepareOnce(context, outDir, astConsumer, dependencyCache, prepareUast, versions)
      if (result.status === 'prepared' && frozen.length) {
        const expected = new Map(frozen.map(dep => [dep.file, dep.sha256]))
        if (result.dependencies.length !== expected.size || result.dependencies.some(dep => expected.get(dep.file) !== dep.sha256)) {
          result.status = 'failed'
          result.diagnostics.push({ code: 'input_changed', stage: 'compiler', message: 'Input dependencies changed between native attempt and CLI retry' })
        }
      }
      fallbackMs = Date.now() - fallbackStarted
      actual = 'cli-fallback'
    }
  }
  if (result.status !== 'prepared') delete result.unboundUast
  const totalMs = Date.now() - started
  result.frontend = { requested: native?.mode ?? 'off', actual, reason, nativeAttemptMs, fallbackMs, totalMs,
    ...(actual === 'native' ? {constantProducer: 'clang-ast-apvalue' as const} : {}) }
  if (result.timings) {
    result.timings.totalMs = totalMs
    if (native) Object.assign(result.timings, { nativeAttemptMs, fallbackMs })
  }
  // A streamed unit already has validated in-memory metadata. Avoid a second
  // serialization of the entire location map just for the debug snapshot.
  if (!result.nativeGraphStream || result.status !== 'prepared') {
    fs.writeFileSync(path.join(result.directory, 'prepared.json'), JSON.stringify({
      ...result, text: undefined, metadata: undefined, unboundUast: undefined, unboundUastFile: undefined,
      nativeConstants: undefined, nativeUnsupportedConstants: undefined,
    }, null, 2))
  }
  return result
}
