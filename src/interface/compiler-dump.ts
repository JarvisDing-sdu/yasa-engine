/** Explicit single-configuration, compiler-preprocessed AST export. */
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { Command } from 'commander'
import { readCompilationDatabase, resolveLanguage } from '../engine/parser/c-family/compilation-database'
import { selectBuildContexts } from '../engine/parser/c-family/build-selection'
import type { CompileEntry } from '../engine/parser/c-family/build-context'
import { CompilerVersionCache } from '../engine/parser/c-family/compiler-version'
import { compilerArguments, DependencyDigestCache } from '../engine/parser/c-family/compiler-preprocess'
import { decodeLineMarkers, mapOrigin, projectText } from '../engine/parser/c-family/source-map'
import { safeArguments } from '../engine/parser/c-family/compiler-export-options'
import { compilerConstantResolver } from '../engine/parser/c-family/compiler-constants'

const execute = promisify(execFile)

async function dumpEntry(entry: CompileEntry, database: string, backend: string, dependencyCache: DependencyDigestCache, versions: CompilerVersionCache, report?: string) {
  const source = fs.realpathSync(entry.sourceFile)
  const [context] = selectBuildContexts([entry], { version: 1, profileId: 'single-ast-export', units: [{ entryId: entry.entryId, domainId: 'single-ast-export' }] })
  const flags = safeArguments(compilerArguments(context))
  const language = context.language === 'cpp' ? 'c++' : 'c'
  const env = { ...process.env }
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
  if (backend === 'clang') {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-clang-ast-'))
    try {
      const { preprocessUnit } = require('../engine/parser/c-family/compiler-preprocess')
      const { ClangUastConverter } = require('../engine/parser/c-family/clang-uast')
      let converter: InstanceType<typeof ClangUastConverter>
      const prepared = await preprocessUnit(context, temporary, (raw: string, map: typeof sourceMap) => {
        converter = new ClangUastConverter({ raw, sourceMap: map, sourcefile: generatedSource, originalSourcefile: source,
          language: context.language, languageVersion: context.standard || undefined })
        return { observeLibraryMethod: converter.observeLibraryMethod.bind(converter),
          observeConstantMethod: (owner: any, method: any, body: any) => converter.observeConstantMethod(owner, method, body),
          observeConstantInitializer: (declaration: any, initializer: any) => converter.observeConstantInitializer(declaration, initializer),
          shouldRetain: (node: any) => converter.includesDeclaration(node), consume: (node: any) => converter.add(node) }
      }, dependencyCache, undefined, versions)
      if (prepared.status !== 'prepared') {
        const messages = prepared.diagnostics.map((diagnostic: any) => diagnostic.message)
        for (const file of ['preprocess.stderr', 'declarations.stderr']) {
          const stderr = path.join(prepared.directory, file)
          if (fs.existsSync(stderr)) messages.push(fs.readFileSync(stderr, 'utf8'))
        }
        throw new Error(messages.join('\n'))
      }
      sourceMap = prepared.sourceMap
      ast = await converter!.finishWithCompilerValues(compilerConstantResolver(context, prepared.directory))
      compilerStderr = ['preprocess.stderr', 'declarations.stderr'].map(file => fs.readFileSync(path.join(prepared.directory, file), 'utf8')).join('\n')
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
  const pending: any[] = [ast]
  const seen = new WeakSet<object>()
  while (pending.length) {
    const node = pending.pop()
    if (!node || typeof node !== 'object' || seen.has(node)) continue
    seen.add(node)
    if (node.type && node.loc?.start) {
      const start = mapOrigin(sourceMap, node.loc.start.line)
      node._meta = { ...node._meta, originalColumnKnown: false }
      if (start && !start.file.startsWith('<')) {
        // Line markers provide a presumed start line, not a reliable end
        // range or source column after expansion and header inclusions.
        node._meta.originalLocation = { sourcefile: start.file, physicalFile: start.physicalFile, start: { line: start.line } }
      }
    }
    // Some UAST fields (e.g. bitfield widths) are stored under _meta and
    // need the same provenance as nodes in the regular tree.
    for (const [key, child] of Object.entries(node)) if (!['parent', 'loc'].includes(key)) pending.push(child)
  }
  ast._meta.compilerDump = { compilationDatabase: database, entryId: entry.entryId, sourceFile: source,
    argv: entry.argv, directory: entry.directory, coverage: 'single_configuration', originalColumnKnown: false,
    environment: 'current_process', systemHeaders: backend === 'clang' ? 'excluded_from_uast' : 'masked', backend, compilerStderr,
    status: ast._meta.parseErrors?.length ? 'syntax_errors' : ast._meta.clangBackend?.status === 'partial' ? 'partial_conversion' : 'no_syntax_errors' }
  for (const error of ast._meta.parseErrors || []) {
    const origin = mapOrigin(sourceMap, error.line)
    if (origin && !origin.file.startsWith('<')) error.originalLocation = { sourcefile: origin.file, line: origin.line }
  }
  const { addNodeHash } = require('../util/ast-util')
  addNodeHash(ast)
  const { stringifyJsonWithFallback } = require('../util/deep-json')
  const json = stringifyJsonWithFallback(ast)
  if (typeof json !== 'string') throw new Error('Unable to serialize AST')
  if (report) fs.writeFileSync(report, json, { flag: 'wx' })
  else process.stdout.write(json + '\n')
  return { status: ast._meta.compilerDump.status, diagnostics: ast._meta.parseErrors?.length || 0,
    conversionDiagnostics: ast._meta.clangBackend?.unsupported }
}

/** Run only when --cCompileCommands was explicitly selected. */
export async function runCompilerDumpCLI(args: string[]): Promise<void> {
  const program = new Command().exitOverride()
  program.requiredOption('--sourcePath <file>').requiredOption('--language <language>').option('--dumpAST').option('--dumpAllAST').option('--cAstBackend <backend>', 'tree-sitter or clang', 'tree-sitter')
    .requiredOption('--cCompileCommands <file>').option('--cCompileEntry <id>').option('--report <file>').option('--single')
  try {
    program.parse(args, { from: 'user' })
    const opts = program.opts()
    if (!['tree-sitter', 'clang'].includes(opts.cAstBackend)) throw new Error('Unknown --cAstBackend')
    if (!['c', 'cpp'].includes(opts.language)) throw new Error('--language must be c or cpp')
    const source = fs.realpathSync(path.resolve(opts.sourcePath))
    if (!!opts.dumpAST === !!opts.dumpAllAST) throw new Error('Choose exactly one of --dumpAST or --dumpAllAST')
    if (!opts.dumpAllAST && !fs.statSync(source).isFile()) throw new Error('--sourcePath must identify one source file')
    const database = fs.realpathSync(path.resolve(opts.cCompileCommands))
    const entries = await readCompilationDatabase(database)
    const dependencyCache = new DependencyDigestCache()
    const versions = new CompilerVersionCache()
    if (opts.dumpAllAST) {
      if (!opts.report) throw new Error('--dumpAllAST requires --report <new-directory>')
      if (opts.cCompileEntry) throw new Error('--cCompileEntry is only available with --dumpAST')
      const output = path.resolve(opts.report)
      const sourceIsDirectory = fs.statSync(source).isDirectory()
      const selected = [...new Map(entries.filter(entry => {
        if (!fs.existsSync(entry.sourceFile)) return false
        const file = fs.realpathSync(entry.sourceFile)
        const relative = path.relative(source, file)
        const inScope = sourceIsDirectory ? relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative) : file === source
        return inScope && resolveLanguage(entry) === opts.language
      }).map(entry => [entry.entryId, entry])).values()]
      if (!selected.length) throw new Error('No matching compilation entries')
      fs.mkdirSync(output)
      const results: any[] = []
      const writeManifest = () => {
        const temporary = path.join(output, 'manifest.json.tmp')
        fs.writeFileSync(temporary, JSON.stringify({
          compilationDatabase: database, sourcePath: source, language: opts.language, astBackend: opts.cAstBackend,
          coverage: 'compilation_database_entries', total: selected.length, completed: results.length, results,
        }, null, 2))
        fs.renameSync(temporary, path.join(output, 'manifest.json'))
      }
      writeManifest()
      for (const entry of selected) {
        const filename = entry.entryId + '.json'
        const started = Date.now()
        let result
        try {
          const summary = await dumpEntry(entry, database, opts.cAstBackend, dependencyCache, versions, path.join(output, filename))
          result = { output: filename, exitCode: 0, ...summary }
        } catch (error: any) {
          console.error(`Compiler AST export failed: ${error.message}`)
          result = { output: null, exitCode: 2, status: 'failed' }
        }
        results.push({ entryId: entry.entryId, sourceFile: entry.sourceFile, ...result, milliseconds: Date.now() - started })
        writeManifest()
      }
      process.exitCode = results.some(result => result.exitCode !== 0) ? 2 : 0
      return
    }
    const matches = entries.filter((entry) => fs.existsSync(entry.sourceFile) && fs.realpathSync(entry.sourceFile) === source)
    const distinct = [...new Map(matches.map((entry) => [entry.entryId, entry])).values()]
    const chosen = opts.cCompileEntry ? distinct.filter((entry) => entry.entryId === opts.cCompileEntry) : distinct
    if (chosen.length !== 1) throw new Error(`Expected exactly one matching compile command; found ${chosen.length}. Use --cCompileEntry with an entry ID. Available IDs: ${distinct.map((e) => e.entryId).join(', ') || '(none)'}`)
    const entry = chosen[0]
    if (resolveLanguage(entry) !== opts.language) throw new Error(`Compile command language does not match --language ${opts.language}`)
    await dumpEntry(entry, database, opts.cAstBackend, dependencyCache, versions, opts.report && path.resolve(opts.report))
    process.exitCode = 0
  } catch (error: any) {
    if (error.code === 'commander.helpDisplayed') { process.exitCode = 0; return }
    console.error(`Compiler AST export failed: ${error.message}`)
    process.exitCode = 2
  }
}
