/** Explicit single-configuration, compiler-preprocessed AST export. */
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { execFile } from 'child_process'
import { once } from 'events'
import { promisify } from 'util'
import { deepJsonChunks } from '../util/deep-json'
import { Command } from 'commander'
import { readCompilationDatabase, resolveLanguage } from '../engine/parser/c-family/compilation-database'
import { selectBuildContexts } from '../engine/parser/c-family/build-selection'
import type * as CBuilder from '../engine/parser/c-family/c-family-ast-builder'
import type * as ClangUast from '../engine/parser/c-family/clang-uast'
import type { BuildContext } from '../engine/parser/c-family/build-context'
import { CompilerVersionCache } from '../engine/parser/c-family/compiler-version'
import {
  compilerArguments,
  DependencyDigestCache,
  preprocessUnit,
  type CompilerPreparedUnit,
} from '../engine/parser/c-family/compiler-preprocess'
import { decodeLineMarkers, mapOrigin, projectText } from '../engine/parser/c-family/source-map'
import { safeArguments } from '../engine/parser/c-family/compiler-export-options'
import type { NativeExtractorSession } from '../engine/parser/c-family/native-extractor'
import { CompilerPool } from './c-family-compiler-pool'
import { compilerSession, compilerWorkers, parallelMap } from './c-family-compiler'

const execute = promisify(execFile)

interface DumpSession {
  database: string
  backend: string
  dependencyCache: DependencyDigestCache
  versions: CompilerVersionCache
  native?: NativeExtractorSession
}

// Native serialization is fast for ordinary units. Avoid constructing a
// single string for very wide initializer lists. Deep trees may also hit
// the native recursion limit, even below the size threshold.
function* dumpChunks(ast: any, large: boolean): Generator<string> {
  if (!large) {
    try {
      const json = JSON.stringify(ast)
      if (json === undefined) throw new Error('Unable to serialize AST')
      yield json
      return
    } catch (error) {
      if (!(error instanceof RangeError)) throw error
    }
  }
  yield* deepJsonChunks(ast)
}

async function writeDump(ast: any, large: boolean, report?: string) {
  let writeMs = 0
  const fd = report ? fs.openSync(report, 'wx') : undefined
  try {
    for (const chunk of dumpChunks(ast, large)) {
      const start = performance.now()
      if (fd !== undefined) fs.writeFileSync(fd, chunk)
      else if (!process.stdout.write(chunk)) await once(process.stdout, 'drain')
      writeMs += performance.now() - start
    }
    if (fd === undefined) process.stdout.write('\n')
  } catch (error) {
    // Never leave a truncated file that could be mistaken for a valid dump.
    if (fd !== undefined && report) {
      const file = fs.fstatSync(fd)
      const current = fs.lstatSync(report, { throwIfNoEntry: false })
      if (file.dev === current?.dev && file.ino === current.ino) fs.unlinkSync(report)
    }
    throw error
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
  return Math.round(writeMs)
}

export async function dumpEntry(context: BuildContext, session: DumpSession, report?: string) {
  const { database, backend, dependencyCache, versions, native } = session
  const entry = context
  const source = fs.realpathSync(entry.sourceFile)
  const flags = safeArguments(compilerArguments(context))
  const language = context.language === 'cpp' ? 'c++' : 'c'
  const env = { ...process.env, ...context.environment }
  delete env.DEPENDENCIES_OUTPUT
  delete env.SUNPRO_DEPENDENCIES
  const run = async (action: string) => execute(entry.argv[0], [...flags, '-x', language, action, entry.sourceFile], {
    cwd: entry.directory, env, timeout: 120_000, maxBuffer: 256 * 1024 * 1024,
  })
  // Never replace a source, included file, database or other existing file.
  // `wx` below enforces the same guarantee atomically, even for symlinks.
  if (report && fs.existsSync(report)) throw new Error(`Report path already exists: ${report}`)
  const generatedSource = `<preprocessed:${entry.sourceFile}>`
  let ast: any
  let sourceMap: import('../engine/parser/c-family/source-map').SourceSegment[]
  let compilerStderr: string
  let frontend: CompilerPreparedUnit['frontend']
  let timings: CompilerPreparedUnit['timings']
  if (backend === 'clang') {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-clang-ast-'))
    try {
      const { convertCompilerTree, constantsFor, scalarLayoutFor } =
        require('../engine/parser/c-family/c-family-ast-builder') as typeof CBuilder
      const prepared = await preprocessUnit(
        context,
        path.join(temporary, 'units'),
        undefined,
        dependencyCache,
        async (unit, raw, root) => {
          ast = await convertCompilerTree(unit, raw, root, generatedSource)
        },
        versions,
        native,
        undefined,
        'dump'
      )
      if (prepared.status !== 'prepared') {
        const messages = prepared.diagnostics.map((diagnostic: any) => diagnostic.message)
        for (const file of [
          'dependency-snapshot.stderr',
          'preprocess.stderr',
          'native.stderr',
          'declarations.stderr',
        ]) {
          const stderr = path.join(prepared.directory, file)
          if (fs.existsSync(stderr)) messages.push(fs.readFileSync(stderr, 'utf8'))
        }
        throw new Error(messages.join('\n'))
      }
      sourceMap = prepared.sourceMap
      frontend = prepared.frontend
      timings = prepared.timings
      // Oversized or deeply nested CLI trees use the original bounded streaming reader.
      if (!ast) {
        const { convertClangAstFile } = require('../engine/parser/c-family/clang-uast') as typeof ClangUast
        const raw = fs.readFileSync(
          path.join(prepared.directory, context.language === 'cpp' ? 'unit.ii' : 'unit.i'),
          'utf8'
        )
        ast = await convertClangAstFile(path.join(prepared.directory, 'compiler-ast.json'), {
          raw,
          sourceMap,
          sourcefile: generatedSource,
          originalSourcefile: source,
          language: context.language,
          languageVersion: context.standard || undefined,
          validated: true,
          resolveConstants: constantsFor(prepared),
          resolveScalarLayout: () => scalarLayoutFor(prepared),
        })
      }
      compilerStderr = ['preprocess.stderr', frontend?.actual === 'native' ? 'native.stderr' : 'declarations.stderr']
        .map((file) => fs.readFileSync(path.join(prepared.directory, file), 'utf8'))
        .join('\n')
    } finally { fs.rmSync(temporary, { recursive: true, force: true }) }
  } else {
    const preprocessed = await run('-E')
    const decoded = decodeLineMarkers(preprocessed.stdout, entry.directory)
    sourceMap = decoded.sourceMap
    const projected = projectText(decoded.text, sourceMap, entry.sourceFile)
    const { Parser } = require('@ant-yasa/uast-parser-cpp')
    const parser = new Parser({ language: context.language })
    await parser.init()
    ast = parser.parsePreprocessed(projected, { sourcefile: generatedSource, languageVersion: context.standard || undefined })
    compilerStderr = preprocessed.stderr
  }
  const locatedAt = Date.now()
  const pending: any[] = [ast]
  // The root already keeps the whole tree alive. A traversal-local Set
  // avoids the WeakSet insertion cliff on multi-million-object initializers.
  const seen = new Set<object>()
  const hasContinuations = sourceMap.some(segment => segment.continuations)
  let locatedNodes = 0
  let previousLine: number | undefined
  let start: ReturnType<typeof mapOrigin> = null
  while (pending.length) {
    const node = pending.pop()
    if (seen.has(node)) continue
    seen.add(node)
    if (Array.isArray(node)) {
      for (const child of node) if (child && typeof child === 'object') pending.push(child)
      continue
    }
    if (node.type && node.loc?.start) {
      locatedNodes++
      const line = node.loc.start.line
      if (line !== previousLine || hasContinuations) {
        start = mapOrigin(sourceMap, line, node.loc.start.column)
        previousLine = line
      }
      node._meta = { ...node._meta, originalColumnKnown: false }
      if (start && !start.file.startsWith('<')) {
        // Line markers provide a presumed start line, not a reliable end
        // range or source column after expansion and header inclusions.
        node._meta.originalLocation = { sourcefile: start.file, physicalFile: start.physicalFile, start: { line: start.line } }
      }
    }
    // Widths and other expressions inside _meta also need provenance. Avoid
    // allocating entry pairs or traversing the coordinates we just produced.
    for (const key in node) {
      if (key === 'parent' || key === 'loc' || key === 'originalLocation' ||
          !Object.prototype.hasOwnProperty.call(node, key)) continue
      const child = node[key]
      if (child && typeof child === 'object') pending.push(child)
    }
  }
  seen.clear()
  ast._meta.compilerDump = { compilationDatabase: database, entryId: entry.entryId, sourceFile: source,
    argv: entry.argv, directory: entry.directory, coverage: 'single_configuration', originalColumnKnown: false,
    environment: Object.keys(context.environment).length ? 'build_profile' : 'current_process',
    frontend,
    systemHeaders: backend === 'clang' ? 'excluded_from_uast' : 'masked',
    backend,
    compilerStderr,
    status: ast._meta.parseErrors?.length ? 'syntax_errors' : ast._meta.clangBackend?.status === 'partial' ? 'partial_conversion' : 'no_syntax_errors' }
  for (const error of ast._meta.parseErrors || []) {
    const origin = mapOrigin(sourceMap, error.line)
    if (origin && !origin.file.startsWith('<')) error.originalLocation = { sourcefile: origin.file, line: origin.line }
  }
  const { addNodeHash } = require('../util/ast-util')
  const hashAt = Date.now()
  addNodeHash(ast, undefined, undefined, { skipPlainSourceLocations: true })
  const serializeAt = Date.now()
  const writeMs = await writeDump(ast, locatedNodes >= 131072, report)
  // These stages follow compiler preparation. Keep its totalMs comparable to
  // earlier manifests, and keep observational timings out of the tree itself.
  if (timings) Object.assign(timings, {
    dumpLocationMs: hashAt - locatedAt,
    dumpHashMs: serializeAt - hashAt,
    dumpSerializeMs: Math.max(0, Date.now() - serializeAt - writeMs),
    dumpWriteMs: writeMs,
  })
  return { status: ast._meta.compilerDump.status, diagnostics: ast._meta.parseErrors?.length || 0,
    conversionDiagnostics: ast._meta.clangBackend?.unsupported,
    frontend,
    timings,
  }
}

/** The unified entry defaults to route B. Keep the legacy export flags for older reports. */
export async function runCompilerDumpCLI(args: string[]): Promise<void> {
  const program = new Command().exitOverride()
  program
    .requiredOption('--sourcePath <file>')
    .requiredOption('--language <language>')
    .option('--dumpAST')
    .option('--dumpAllAST')
    .option('--compileCommands <file>')
    .option('--buildProfile <file>')
    .option('--workerCount <number>')
    .option('--astBackend <backend>')
    .option('--nativeExtractor <mode>')
    .option('--nativeExtractorPath <file>')
    .option('--cAstBackend <backend>')
    .option('--cCompileCommands <file>')
    .option('--cCompileEntry <id>')
    .option('--report <file>')
    .option('--single')
  let native: NativeExtractorSession | undefined
  let pool: CompilerPool | undefined
  try {
    program.parse(args, { from: 'user' })
    const opts = program.opts()
    const unified = opts.language === 'c-cpp'
    const backend = opts.astBackend ?? opts.cAstBackend ?? (unified ? 'clang' : 'tree-sitter')
    if (!['tree-sitter', 'clang'].includes(backend)) throw new Error('Unknown --cAstBackend or --astBackend')
    if (!unified && !['c', 'cpp'].includes(opts.language)) throw new Error('--language must be c-cpp, c or cpp')
    if (opts.compileCommands && opts.cCompileCommands) throw new Error('Specify only one compilation database')
    if (opts.cAstBackend && opts.astBackend) throw new Error('Specify only one AST backend')
    if (backend !== 'clang' && (opts.nativeExtractorPath || (opts.nativeExtractor && opts.nativeExtractor !== 'off')))
      throw new Error('Native extraction requires --astBackend clang')
    const workers = compilerWorkers(opts.workerCount ?? (unified ? undefined : '1'))
    const source = fs.realpathSync(path.resolve(opts.sourcePath))
    if (!!opts.dumpAST === !!opts.dumpAllAST) throw new Error('Choose exactly one of --dumpAST or --dumpAllAST')
    const sourceIsDirectory = fs.statSync(source).isDirectory()
    if (!opts.dumpAllAST && !fs.statSync(source).isFile()) throw new Error('--sourcePath must identify one source file')
    if (!opts.compileCommands && !opts.cCompileCommands) throw new Error('Expected --compileCommands <file>')
    const database = fs.realpathSync(path.resolve(opts.compileCommands || opts.cCompileCommands))
    const entries = await readCompilationDatabase(database)
    const profile = opts.buildProfile ? JSON.parse(fs.readFileSync(path.resolve(opts.buildProfile), 'utf8')) : undefined
    const contexts = profile ? selectBuildContexts(entries, profile) : entries
    const matches = contexts.filter((entry) => {
      if (!fs.existsSync(entry.sourceFile)) return false
      const file = fs.realpathSync(entry.sourceFile)
      const relative = path.relative(source, file)
      return sourceIsDirectory
        ? relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
        : file === source
    })
    const distinct = [...new Map(matches.map((entry) => [entry.entryId, entry])).values()]
    const selected = distinct.filter((entry) =>
      opts.dumpAllAST
        ? unified || resolveLanguage(entry) === opts.language
        : !opts.cCompileEntry || opts.cCompileEntry === entry.entryId
    )
    if (!opts.dumpAllAST && selected.length !== 1)
      throw new Error(
        `Expected exactly one matching compile command; found ${selected.length}. Use --cCompileEntry with an entry ID. Available IDs: ${distinct.map((e) => e.entryId).join(', ') || '(none)'}`
      )
    if (!selected.length) throw new Error('No matching compilation entries')
    if (!unified && resolveLanguage(selected[0]) !== opts.language)
      throw new Error(`Compile command language does not match --language ${opts.language}`)
    // A shared entry has identical flags and environment in all link domains.
    // Dump it once. Different macro configurations always have different IDs.
    const chosen = profile
      ? (selected as BuildContext[])
      : selectBuildContexts(selected, {
          version: 1,
          profileId: 'single-ast-export',
          units: selected.map((entry) => ({ entryId: entry.entryId, domainId: 'single-ast-export' })),
        })
    if (backend === 'clang' && (unified || opts.nativeExtractor || opts.nativeExtractorPath))
      native = compilerSession(opts.nativeExtractor, opts.nativeExtractorPath)
    const session: DumpSession = {
      database,
      backend,
      native,
      dependencyCache: new DependencyDigestCache(),
      versions: new CompilerVersionCache(),
    }
    if (!opts.dumpAllAST) {
      await dumpEntry(chosen[0], session, opts.report && path.resolve(opts.report))
      process.exitCode = 0
      return
    }
    if (!opts.report) throw new Error('--dumpAllAST requires --report <new-directory>')
    if (opts.cCompileEntry) throw new Error('--cCompileEntry is only available with --dumpAST')
    const output = path.resolve(opts.report)
    fs.mkdirSync(output)
    const results: any[] = []
    const writeManifest = () => {
      const temporary = path.join(output, 'manifest.json.tmp')
      const completed = results.filter(Boolean)
      fs.writeFileSync(
        temporary,
        JSON.stringify(
          {
            compilationDatabase: database,
            sourcePath: source,
            language: opts.language,
            astBackend: backend,
            coverage: profile ? 'build_profile_entries' : 'compilation_database_entries',
            profileId: profile?.profileId,
            total: chosen.length,
            completed: completed.length,
            results: completed,
          },
          null,
          2
        )
      )
      fs.renameSync(temporary, path.join(output, 'manifest.json'))
    }
    writeManifest()
    pool = CompilerPool.create(native, workers, chosen.length)
    await parallelMap(chosen, workers, async (entry, index) => {
      const filename = entry.entryId + '.json'
      const started = Date.now()
      let result
      try {
        const destination = path.join(output, filename)
        const summary = pool
          ? await pool.dump(entry, database, destination)
          : await dumpEntry(entry, session, destination)
        result = { output: filename, exitCode: 0, ...summary }
      } catch (error: any) {
        console.error(`Compiler AST export failed: ${error.message}`)
        result = { output: null, exitCode: 2, status: 'failed', error: error.message }
      }
      results[index] = {
        entryId: entry.entryId,
        sourceFile: entry.sourceFile,
        language: entry.language,
        ...result,
        milliseconds: Date.now() - started,
      }
      writeManifest()
    })
    process.exitCode = results.some((result) => result.exitCode !== 0) ? 2 : 0
  } catch (error: any) {
    if (error.code === 'commander.helpDisplayed') { process.exitCode = 0; return }
    console.error(`Compiler AST export failed: ${error.message}`)
    process.exitCode = 2
  } finally {
    await pool?.close()
    await native?.close()
  }
}
