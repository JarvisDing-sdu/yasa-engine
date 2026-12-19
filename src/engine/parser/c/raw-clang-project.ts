import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import type { Readable } from 'node:stream'
import { performance } from 'node:perf_hooks'
import { ClangUastConverter, type ClangUastOptions } from '../c-family/clang-uast'
import type { BuildContext, CompileEntry } from '../c-family/build-context'
import { resolveLanguage } from '../c-family/compilation-database'
import { compilerArguments, dependencyFiles } from '../c-family/compiler-preprocess'
import { RawCoordinates } from '../c-family/source-map'
import { readClangDeclarations } from './clang-dump-stream'
import { openClangProjectDriver, readClangProjectStream, runClangStream } from './clang-project-stream'
import { orderedClangUnits } from './raw-clang-workers'
import { prepareSharedPreambles } from './raw-clang-preamble'

type ProjectOptions = {
  entries: CompileEntry[]
  files: string[]
  writeAst: (file: string, ast: any, raw: string) => void
  compiler?: string
  plugin?: string
  workers?: number
}

function physicalSource(file: string) {
  const bytes = fs.readFileSync(file)
  const raw = bytes.toString('utf8')
  const coordinates = new RawCoordinates(bytes)
  const options: ClangUastOptions = {
    sourcefile: file, originalSourcefile: file, language: 'c', raw,
    sourceMap: [{ generatedStartLine: 1, generatedEndLine: coordinates.location(bytes.length).line,
      origin: { file, line: 1, physicalFile: file, system: false } }],
  }
  return { file, realFile: fs.realpathSync(file), bytes, coordinates, options, body: [] as any[],
    seen: new Set<string>(), includes: new Set<string>(), unsupported: new Map<string, number>() }
}

function offset(loc: any): number | undefined {
  return loc?.expansionLoc?.offset ?? loc?.offset
}

function identity(node: any) {
  return [node.kind, node.name, offset(node.loc), offset(node.range?.begin), offset(node.range?.end)]
}

/**
 * Compile each selected TU once. Expose one raw CompileUnit per input file, including headers
 * with no active declarations. For a header declaration seen in multiple TUs the first expansion
 * at that physical site is retained, matching the raw analyzer's one-module-per-file model.
 */
export async function prepareRawClangProject({ entries, files, writeAst, compiler = 'clang', plugin, workers = 1 }: ProjectOptions) {
  const sources = new Map(files.map(file => [path.resolve(file), physicalSource(path.resolve(file))]))
  const aliases = new Map<string, string>()
  for (const source of sources.values()) aliases.set(source.realFile, source.file)
  const physicalNames = new Map<string, string | undefined>()
  const stats = {
    units: 0, files: sources.size, filesWithDeclarations: 0, headersWithDeclarations: 0,
    emptyFiles: [] as string[], uniqueDeclarations: 0, repeatedHeaderDeclarations: 0,
    compilerOutputBytes: 0, compilerAndReadSeconds: 0, convertSeconds: 0,
    nativeSkipped: 0, nativeCompactLayouts: 0,
    precompiledHeaderUnits: 0, precompiledHeaderPreparationSeconds: 0,
    unsupported: {} as Record<string, number>,
    transport: plugin ? 'project-jsonl' : 'clang-ast-json',
    headerExpansionPolicy: 'first-per-physical-site',
  }
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-raw-clang-deps-'))
  const seenFile = path.join(temporary, 'seen')
  // Revision 2 keeps each nested tag's TU-local ID. Older plugins recognize
  // only "1" and will safely send full declarations for nested records.
  const env = plugin ? { ...process.env, YASA_CLANG_LAYOUT_STATE: '1', YASA_CLANG_NESTED_LAYOUTS: '2',
    YASA_CLANG_COMPACT_RANGES: '1' } : process.env
  let driver: ReturnType<typeof openClangProjectDriver>
  let completed = false
  try {
    const allowlist = path.join(temporary, 'source-files')
    if (plugin) {
      fs.writeFileSync(allowlist, [...aliases.keys(), ''].join('\0'))
      fs.writeFileSync(seenFile, '')
      driver = openClangProjectDriver(compiler, plugin, env)
      if (driver) stats.transport = 'project-jsonl-driver'
    }
    if (workers > 1 && entries.length > 1) stats.transport = driver ? 'project-jsonl-driver-pool' :
      plugin ? 'project-jsonl-prefetch' : 'clang-ast-json-prefetch'
    const sourceFor = (entry: CompileEntry) => {
      const source = sources.get(entry.sourceFile) || sources.get(aliases.get(fs.realpathSync(entry.sourceFile)) || '')
      if (!source) throw new Error('Compilation entry outside the input file set: ' + entry.sourceFile)
      return source
    }
    const argsByEntry = new Map<CompileEntry, string[]>()
    for (const entry of entries) {
      if (resolveLanguage(entry) !== 'c') throw new Error('Raw Clang adapter requires a C translation unit: ' + entry.sourceFile)
      sourceFor(entry)
      const context: BuildContext = { ...entry, unitId: entry.entryId, profileId: 'raw', domainId: 'raw',
        language: 'c', standard: null, environment: {} }
      argsByEntry.set(entry, compilerArguments(context))
    }
    const beforePch = performance.now()
    const preambles = driver && plugin ? await prepareSharedPreambles({
      entries, compiler, plugin, temporary,
      sourceText: entry => sourceFor(entry).options.raw, semanticArgs: entry => argsByEntry.get(entry)!,
    }) : undefined
    stats.precompiledHeaderUnits = preambles?.size || 0
    stats.precompiledHeaderPreparationSeconds = (performance.now() - beforePch) / 1000
    const argumentsFor = (entry: CompileEntry, depFile: string, snapshot?: string) => {
      const dumpArgs = plugin
        ? ['-Xclang', '-load', '-Xclang', path.resolve(plugin), '-Xclang', '-add-plugin',
          '-Xclang', 'yasa-project-ast', '-Xclang', '-plugin-arg-yasa-project-ast', '-Xclang', allowlist,
          '-Xclang', '-plugin-arg-yasa-project-ast', '-Xclang', snapshot!]
        : ['-Xclang', '-ast-dump=json']
      return [...argsByEntry.get(entry)!, ...(preambles?.get(entry) || []), '-x', 'c', '-MD', '-MF', depFile, '-MT', 'unit',
        '-fsyntax-only', ...dumpArgs, entry.sourceFile]
    }
    const plans = orderedClangUnits({ entries, compiler, workers, temporary, seenFile: plugin ? seenFile : undefined, driver, env, argumentsFor })
    for await (const plan of plans) {
      const { entry, args, depFile } = plan
      const source = sourceFor(entry)
      const projectFile = (file: string): string | undefined => {
        if (sources.has(file)) return file
        const absolute = path.resolve(entry.directory, file)
        if (physicalNames.has(absolute)) return physicalNames.get(absolute)
        let resolved = sources.has(absolute) ? absolute : aliases.get(absolute)
        if (!resolved && !file.startsWith('<') && fs.existsSync(absolute)) resolved = aliases.get(fs.realpathSync(absolute))
        physicalNames.set(absolute, resolved)
        return resolved
      }
      const converter = new ClangUastConverter(source.options, source.bytes, source.coordinates)
      const newlySeen: string[] = []
      // Both transports use the same physical-site identity as the one-module-per-file analyzer.
      const needsLayout = (node: any) => node.kind === 'RecordDecl' || node.kind === 'EnumDecl'
      const select = (node: any, physical?: string) => {
        const file = physical && projectFile(physical)
        if (!file || node.isImplicit) return false
        if (needsLayout(node)) return true
        if (!sources.get(file)!.seen.has(JSON.stringify(identity(node)))) return true
        stats.repeatedHeaderDeclarations++
        return false
      }
      let visitMs = 0
      const visit = (node: any, physical?: string) => {
        const before = performance.now()
        const file = physical && projectFile(physical)
        const target = file && sources.get(file)
        if (!target) throw new Error('Clang returned a declaration without a selected project file')
        const site = identity(node)
        const key = JSON.stringify(site)
        const repeated = target.seen.has(key)
        if (repeated) {
          stats.repeatedHeaderDeclarations++
          if (!needsLayout(node)) return
        }
        converter.useSource(target.options, target.coordinates, target.bytes, target.unsupported)
        if (node.cRecordFields !== undefined || node.cEnumValues !== undefined) {
          if (!repeated || !plugin) throw new Error('Clang sent layout state before its full declaration')
          converter.restoreCLayout(node)
        } else {
          const declarations = converter.add(node)
          if (!repeated) target.body.push(...declarations)
        }
        if (!repeated) {
          target.seen.add(key)
          if (plugin && target !== source) newlySeen.push(JSON.stringify([target.realFile, ...site]))
          stats.uniqueDeclarations++
        }
        visitMs += performance.now() - before
      }
      const start = performance.now()
      // Native records already belong to a selected physical file. Perform the
      // site lookup once; the generic dump reader needs a separate early filter.
      const nativeVisit = (node: any, file: string) => { if (!node.isImplicit) visit(node, file) }
      const consume = async (stream: Readable) => {
        if (plugin) return readClangProjectStream(stream, nativeVisit)
        await readClangDeclarations(stream, select, visit)
        return { skipped: 0, compactLayouts: 0 }
      }
      const { bytes, result } = plan.runNative ? await plan.runNative(nativeVisit) : plan.output
        ? { bytes: fs.statSync(plan.output).size, result: await consume(fs.createReadStream(plan.output)) }
        : driver ? await driver.compile(args, entry.directory, nativeVisit)
          : await runClangStream(compiler, args, entry.directory, consume, env)
      stats.compilerOutputBytes += bytes
      stats.nativeSkipped += result.skipped
      stats.nativeCompactLayouts += result.compactLayouts
      stats.repeatedHeaderDeclarations += result.skipped
      // The driver writes while this process decodes. Exclude only non-overlapping visitor time.
      stats.compilerAndReadSeconds += (plan.waitMs + performance.now() - start - visitMs) / 1000
      if (newlySeen.length) fs.appendFileSync(seenFile, newlySeen.join('\n') + '\n')
      const finishStart = performance.now()
      for (const dependency of dependencyFiles(fs.readFileSync(depFile, 'utf8'), entry.directory)) {
        const file = projectFile(dependency)
        if (file && file !== source.file) source.includes.add(file)
      }
      converter.finish()
      stats.convertSeconds += (performance.now() - finishStart + visitMs) / 1000
      stats.units++
    }
    for (const source of sources.values()) {
      const converter = new ClangUastConverter(source.options, source.bytes, source.coordinates)
      converter.useSource(source.options, source.coordinates, source.bytes, source.unsupported)
      const ast = converter.finish()
      for (const [kind, count] of source.unsupported) stats.unsupported[kind] = (stats.unsupported[kind] || 0) + count
      ast.body = source.body
      ast._meta.includes = [...source.includes]
      ast._meta.clangBackend.input = 'original_source'
      ast._meta.clangBackend.locationSpace = 'physical_file'
      if (source.body.length) {
        stats.filesWithDeclarations++
        if (/\.h$/i.test(source.file)) stats.headersWithDeclarations++
      } else {
        stats.emptyFiles.push(source.file)
      }
      writeAst(source.file, ast, source.options.raw)
    }
    completed = true
    return stats
  } finally {
    try { await driver?.close(!completed) } finally { fs.rmSync(temporary, { recursive: true, force: true }) }
  }
}
