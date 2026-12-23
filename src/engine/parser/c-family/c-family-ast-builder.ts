import { serialize, deserialize, getHeapStatistics } from 'v8'
import retainLibraryBodies from './library-bodies'
import { ClangUastConverter } from './clang-uast'
import { scalarLayoutFor } from './scalar-layout'
export { scalarLayoutFor }
import * as fs from 'fs'
import * as path from 'path'
import { compilerConstantResolver, nativeConstantResolver } from './compiler-constants'
import type { CompilerPreparedUnit } from './compiler-preprocess'
import { reuseSymbolInput, type FamilySymbol } from './symbol-index'
import { projectText, mapOrigin, RawCoordinates } from './source-map'
import { compactSummaryLayout, summaryMetadata, type PublishedLayouts } from './c-graph-layout'

export interface UastConversionTimings {
  inputPreparationMs: number
  clangUastMs: number
  bindSymbolsMs: number
  repeatedLayouts?: number
  processAstMs: number
  mapLocationsMs: number
  writeUastMs: number
  totalMs: number
}

export interface FamilyParsedUnit {
  prepared: CompilerPreparedUnit
  ast: any
  status: 'parsed' | 'partial' | 'failed'
  diagnostics: { code: string; message: string }[]
  moduleFile: string
  timings?: UastConversionTimings
}

export function modulePath(unit: CompilerPreparedUnit): string {
  return path.join(unit.directory, unit.context.unitId + (unit.context.language === 'cpp' ? '.cpp' : '.c'))
}

export function constantsFor(unit: CompilerPreparedUnit) {
  return unit.nativeConstants
    ? nativeConstantResolver(unit.context, unit.nativeConstants, unit.nativeUnsupportedConstants || {})
    : compilerConstantResolver(unit.context, unit.directory)
}

// Native and CLI trees enter the same converter, including compiler-evaluated
// constants and C++ specialization indexing. The graph adds domain binding later.
export async function convertCompilerTree(
  unit: CompilerPreparedUnit,
  raw: string,
  root: { inner?: Iterable<Parameters<ClangUastConverter['add']>[0]> },
  sourcefile: string,
  leanGraph = false,
  modeledNames?: Set<string>
): Promise<any> {
  const context = unit.context
  // Wrapper selection and UAST conversion address the same expanded bytes.
  const bytes = Buffer.from(raw)
  const coordinates = new RawCoordinates(bytes)
  if (modeledNames) retainLibraryBodies(unit, modeledNames, coordinates)
  const converter = new ClangUastConverter({
    raw,
    leanGraph,
    resolveScalarLayout: () => scalarLayoutFor(unit),
    sourceMap: unit.sourceMap,
    sourcefile,
    originalSourcefile: context.sourceFile, language: context.language, languageVersion: context.standard || undefined,
    retainedRanges: unit.libraryBodies }, bytes, coordinates)
  for (const node of root.inner || []) {
    converter.indexLibraryDeclarations(node)
    converter.add(node)
  }
  const ast = await converter.finishWithCompilerValues(constantsFor(unit))
  if (leanGraph && unit.nativeGraphStream) reuseSymbolInput(unit, bytes, coordinates)
  return ast
}

/** Select wrappers with complete TU metadata, leaving cross-unit binding to the domain index. */
export async function prepareGraphUast(
  unit: CompilerPreparedUnit,
  raw: string,
  root: { inner?: Iterable<Parameters<ClangUastConverter['add']>[0]> },
  modeledNames: Set<string>,
  handoffBudgetBytes = 256 * 1024 * 1024,
  graphTransfer = false,
  functionSummaries = false
): Promise<void> {
  const leanC = graphTransfer && unit.nativeGraphStream === true && unit.context.language === 'c'
  const ast = await convertCompilerTree(unit, raw, root, modulePath(unit), leanC, modeledNames)
  if (graphTransfer && unit.context.language === 'c') projectCGraphUnit(ast, functionSummaries)
  // Charge the entire current V8 heap (including earlier TUs) and external memory,
  // a conservative upper bound on the subset owned by pending converters. Check
  // *after* conversion, synchronously with the transfer. No sampling delta or
  // per-TU size guess, and no need to serialize an AST merely to weigh it.
  const heap = getHeapStatistics()
  if (heap.used_heap_size + heap.external_memory <= Math.min(handoffBudgetBytes, heap.heap_size_limit / 4)) {
    // Each converter and its finished node graph are private to this TU.
    unit.unboundUast = ast
    if (graphTransfer && unit.timings) unit.timings.inMemoryUastUnits = 1
    return
  }
  const file = path.join(unit.directory, 'unbound-uast.v8')
  if (leanC) compactGraphSpill(ast)
  const bytes = serialize(ast)
  fs.writeFileSync(file, bytes)
  if (graphTransfer && unit.timings) {
    unit.timings.spilledUastUnits = 1
    unit.timings.spilledUastBytes = bytes.length
  }
  unit.unboundUastFile = file
}

// V8 repeats the full module path at each location. Symbol binding only needs
// line and column. processParsedAst restores the generated path before hashing
// and drops non-function origins on these same nodes in graph mode. Follow
// typed children only, leaving embedded metadata and entrypoint origins intact.
function compactGraphSpill(root: any): void {
  const seen = new Set([root])
  for (const node of seen) {
    if (node !== root && node.type !== 'FunctionDefinition') {
      if (node.loc?.sourcefile) node.loc.sourcefile = undefined
      if (node._meta?.originalLocation) node._meta.originalLocation = undefined
      if (node._meta?.originalColumnKnown === false) node._meta.originalColumnKnown = undefined
      // processAst drops these records after hashing. Only function and
      // class hashes inspect them. Keep every identifier here because its
      // MemberAccess parent is not installed until the graph is bound.
      if (
        node._meta?.clang &&
        node.type !== 'ClassDefinition' &&
        node.type !== 'VariableDeclaration' &&
        node.type !== 'MemberAccess' &&
        node.type !== 'AssignmentExpression' &&
        node.type !== 'Identifier'
      ) node._meta.clang = undefined
    }
    for (const key in node) {
      if (key === 'loc' || key === '_meta' || key === 'parent' || !Object.prototype.hasOwnProperty.call(node, key)) continue
      const child = node[key]
      if (child?.type) seen.add(child)
      else if (Array.isArray(child)) for (const element of child) if (element?.type) seen.add(element)
    }
  }
}

// At this point Clang has bound the declarations and the converter has replaced
// every use of a known enumerator by its exact literal. C prototypes have no
// runtime operation. Keep typedefs, record layouts and any unresolved expression
// for the type and callback indices. This is only the private graph handoff.
function projectCGraphUnit(ast: any, functionSummaries: boolean): void {
  if (ast.type !== 'CompileUnit' || !Array.isArray(ast.body)) return
  ast.body = ast.body.filter((node: any) => {
    const kind = node?._meta?.clang?.kind
    if (node?.type === 'Noop' && (kind === 'FunctionDecl' || kind === 'RecordDecl')) return false
    if (node?.type !== 'ClassDefinition' || !Array.isArray(node.body)) return true
    // The graph reader consumes only the ordered field names and types of a
    // plain C layout. Keep them at the same declaration position without
    // hashing and serializing a second AST for every field in every TU.
    if (functionSummaries && kind === 'RecordDecl' && node.body.length) {
      compactSummaryLayout(node)
    } else if (
      kind === 'RecordDecl' &&
      node.body.length &&
      node.id?.name &&
      node.body.every(
        (field: any) => field?.type === 'VariableDeclaration' && !field.init && field.id?.name && field.varType
      )
    ) {
      node._meta.cGraphFields = node.body.map((field: any) => [field.id.name, field.varType])
      node.body = []
    }
    if (kind !== 'EnumDecl') return true
    return !node.body.every(
      (field: any) =>
        field?.type === 'VariableDeclaration' && field.init?.type === 'Literal' && !field.init._meta?.dependentEnumValue
    )
  })
}

const position = (loc: { line: number; column: number }) => `${loc.line}:${loc.column}`

/**
 * Include diagnostics from every retained body, including required system wrappers.
 * @param prepared
 * @param coordinates
 * @param offset
 * @returns {boolean} Whether the offset participates in symbolic interpretation.
 */
function isAnalyzedOffset(prepared: CompilerPreparedUnit, coordinates: RawCoordinates, offset: number): boolean {
  const location = mapOrigin(prepared.sourceMap, coordinates.lineAt(offset))
  if (!location) return false
  if (!location.system || location.physicalFile === prepared.context.sourceFile) return true
  return !!prepared.libraryBodies?.some((range) => offset >= range.begin && offset < range.end)
}

/**
 * Bind only identifiers whose declarations or references the compiler resolved.
 * @param ast
 * @param prepared
 * @param symbols
 * @param coordinates
 */
function bindCompilerSymbols(
  ast: any,
  prepared: CompilerPreparedUnit,
  symbols: Map<string, FamilySymbol>,
  coordinates: () => RawCoordinates
): void {
  // Compiler IDs normally resolve both kinds of identifier. Construct each
  // fallback map only when a token actually needs a position-based lookup.
  let definitions: Map<string, FamilySymbol> | undefined
  let references: Map<string, FamilySymbol> | undefined
  const byPosition = (isDeclaration: boolean, key: string): FamilySymbol | undefined => {
    if (isDeclaration) {
      if (!definitions) {
        definitions = new Map()
        for (const declaration of prepared.metadata!.declarations) {
          const symbol = symbols.get(declaration.id)
          if (symbol) definitions.set(position(coordinates().location(declaration.offset)), symbol)
        }
      }
      return definitions.get(key)
    }
    if (!references) {
      references = new Map()
      for (const reference of prepared.metadata!.references) {
        const symbol = symbols.get(reference.declarationId)
        if (!symbol) continue
        const source = coordinates()
        references.set(position(source.location(reference.offset)), symbol)
        // A qualified UAST identifier may retain just the terminal token's range.
        const terminal = reference.end - Buffer.byteLength(reference.name)
        references.set(position(source.location(terminal)), symbol)
      }
    }
    return references.get(key)
  }
  const visit = (node: any, parent?: any): void => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const item of node) visit(item, parent)
      return
    }
    const { loc } = node
    if (node.type === 'Identifier' && loc?.start) {
      const isDeclaration =
        (parent?.type === 'FunctionDefinition' || parent?.type === 'VariableDeclaration') && parent.id === node
      // Native AST IDs distinguish template instantiations sharing one source
      // range. Tree-sitter identifiers continue to use compiler token positions.
      // A synthesized initializer key shares the value's source span. Binding
      // that key by offset would turn { .read = first } into { first = first }.
      // Non-computed member names likewise are not variable references.
      const fieldName =
        (parent?.type === 'ObjectProperty' && parent.key === node) ||
        (parent?.type === 'MemberAccess' && parent.property === node && !parent.computed)
      // Multiple specializations reuse the pattern's token offset and can
      // select different overloads. A dependent read has no unique target
      // until Clang resolves it. Do not guess one from the traversal order.
      const declarationId = node._meta?.clangDeclarationId
      const byLocation = !fieldName && !declarationId && !node._meta?.clangDependent && !node._meta?.clangSynthetic
      let symbol = declarationId ? symbols.get(declarationId) : undefined
      if (byLocation) symbol = byPosition(isDeclaration, position(loc.start))
      const candidates = node._meta?.clangCandidates
      if (!symbol && Array.isArray(candidates) && candidates.length) {
        const resolved = candidates.map((candidate: any) => symbols.get(candidate.id))
        if (resolved.every(Boolean) && new Set(resolved.map(candidate => candidate?.key)).size === 1) symbol = resolved[0]
      }
      if (symbol) {
        node.name = symbol.key
        node._meta = {
          ...node._meta,
          qualifier: undefined,
          globalQualified: undefined,
          namespaceContext: undefined,
          cFamilySymbol: symbol,
        }
        if (isDeclaration) {
          parent._meta = {
            ...parent._meta,
            namespace: undefined,
            qualifiedName: undefined,
            cFamilySymbol: symbol,
            languageLinkage: symbol.languageLinkage,
            storageLinkage: symbol.internal ? 'internal' : 'external',
          }
        }
      }
    }
    // Snapshot expressions run in the enclosing scope. They are stored
    // outside the function body, so bind their compiler-resolved calls here
    // without traversing arbitrary metadata or evaluating a capture twice.
    if (node.type === 'FunctionDefinition' && node._meta?.cppLambda?.captures) {
      for (const capture of node._meta.cppLambda.captures) visit(capture.value, node)
    }
    for (const key in node) {
      if (key === 'parent' || key === 'loc' || key === '_meta' || !Object.prototype.hasOwnProperty.call(node, key))
        continue
      const value = node[key]
      if (value && typeof value === 'object') visit(value, node)
    }
  }
  visit(ast)
}

/**
 * Preserve parser and unsupported-semantics diagnostics for project code.
 * @param prepared
 * @param coordinates
 * @param ast
 * @returns {{code: string, message: string}[]} Coverage diagnostics.
 */
function collectDiagnostics(
  prepared: CompilerPreparedUnit,
  coordinates: RawCoordinates,
  ast: any
): { code: string; message: string }[] {
  const { context } = prepared
  const diagnostics: { code: string; message: string }[] = []
  for (const error of ast._meta.parseErrors || [])
    diagnostics.push({ code: 'parse_error', message: JSON.stringify(error) })
  for (const unsupported of prepared.metadata!.unsupported) {
    if (unsupported.globalInitializer || isAnalyzedOffset(prepared, coordinates, unsupported.offset)) {
      diagnostics.push({ code: 'unsupported_cpp_semantics', message: unsupported.kind })
    }
  }
  for (const declaration of prepared.metadata!.declarations) {
    if (context.language !== 'cpp' || !declaration.type.includes('&')) continue
    if (isAnalyzedOffset(prepared, coordinates, declaration.offset))
      diagnostics.push({ code: 'unsupported_cpp_reference', message: declaration.type })
  }
  return diagnostics
}

/**
 * Both parser implementations share generated coordinates; source display is mapped afterwards.
 * @param prepared
 * @param symbols
 * @returns {Promise<FamilyParsedUnit>} Parsed UAST and explicit coverage status.
 */
export async function parsePreparedUnit(
  prepared: CompilerPreparedUnit,
  symbols: Map<string, FamilySymbol>,
  backend: 'tree-sitter' | 'clang' = 'tree-sitter',
  graphOnly = false,
  stableGraphHashes = false,
  functionSummaries = false,
  published?: PublishedLayouts
): Promise<FamilyParsedUnit> {
  const { context } = prepared
  const moduleFile = modulePath(prepared)
  const result: FamilyParsedUnit = { prepared, ast: null, status: 'failed', diagnostics: [], moduleFile }
  const startedAt = Date.now()
  const timings: UastConversionTimings = {
    inputPreparationMs: 0,
    clangUastMs: 0,
    bindSymbolsMs: 0,
    processAstMs: 0,
    mapLocationsMs: 0,
    writeUastMs: 0,
    totalMs: 0,
  }
  result.timings = timings
  if (prepared.status !== 'prepared') return result
  try {
    const inputStarted = Date.now()
    const graphTransfer = graphOnly && backend === 'clang'
    const rawFile = path.join(prepared.directory, context.language === 'cpp' ? 'unit.ii' : 'unit.i')
    let raw: string | undefined
    let positions: RawCoordinates | undefined
    const readRaw = () => (raw ??= fs.readFileSync(rawFile, 'utf8'))
    const coordinates = () => (positions ??= new RawCoordinates(readRaw()))
    // A streamed UAST already has generated locations. Keep the input
    // availability check, but defer reading and scanning the expanded file.
    if (graphTransfer && prepared.nativeGraphStream && (prepared.unboundUast || prepared.unboundUastFile))
      fs.accessSync(rawFile, fs.constants.R_OK)
    else coordinates()
    let text = projectText(prepared.text, prepared.sourceMap, context.sourceFile)
    if (prepared.libraryBodies?.length) {
      const expanded = readRaw()
      const source = coordinates()
      const parts: string[] = []
      let cursor = 0
      for (const range of [...prepared.libraryBodies].sort((a, b) => a.begin - b.begin)) {
        const end = source.stringOffset(range.end)
        if (end <= cursor) continue
        const begin = Math.max(cursor, source.stringOffset(range.begin))
        parts.push(text.slice(cursor, begin), expanded.slice(begin, end))
        cursor = end
      }
      parts.push(text.slice(cursor))
      text = parts.join('')
    }
    timings.inputPreparationMs = Date.now() - inputStarted
    result.diagnostics.push(...prepared.diagnostics)
    let ast: any
    if (backend === 'clang') {
      const conversionStarted = Date.now()
      if (prepared.unboundUast) {
        ast = prepared.unboundUast
        delete prepared.unboundUast
      } else if (prepared.unboundUastFile) {
        ast = deserialize(fs.readFileSync(prepared.unboundUastFile))
        fs.unlinkSync(prepared.unboundUastFile)
        delete prepared.unboundUastFile
      } else ast = await require('./clang-uast').convertClangAstFile(path.join(prepared.directory, 'compiler-ast.json'), {
        raw: readRaw(), sourceMap: prepared.sourceMap, sourcefile: moduleFile, originalSourcefile: context.sourceFile,
        language: context.language, languageVersion: context.standard || undefined, retainedRanges: prepared.libraryBodies,
        validated: true, resolveConstants: constantsFor(prepared),
        resolveScalarLayout: () => scalarLayoutFor(prepared),
      })
      timings.clangUastMs = Date.now() - conversionStarted
    } else {
      const { Parser } = require('@ant-yasa/uast-parser-cpp')
      const parser = new Parser({ language: context.language })
      await parser.init()
      ast = parser.parsePreprocessed(text, { sourcefile: moduleFile, languageVersion: context.standard || undefined })
    }
    const bindStarted = Date.now()
    if (graphTransfer && context.language === 'c') projectCGraphUnit(ast, functionSummaries)
    bindCompilerSymbols(ast, prepared, symbols, coordinates)
    if (published) timings.repeatedLayouts = published.project(ast)
    timings.bindSymbolsMs = Date.now() - bindStarted
    const processStarted = Date.now()
    const { processParsedAst } = require('../parser-core')
    result.ast = processParsedAst(
      ast,
      text,
      { sourcefile: moduleFile, language: context.language,
        graphMetadata: functionSummaries && context.language === 'c' ? summaryMetadata : undefined,
        graphIdentity: stableGraphHashes ? 'units/' + context.unitId + '/' + path.basename(moduleFile) : undefined },
      { unit: 'file', needsSourcefile: true },
      false,
      graphTransfer ? 'graph' : undefined
    )
    timings.processAstMs = Date.now() - processStarted
    const mapStarted = Date.now()
    const mapped = new Set<any>()
    const map = (node: any): void => {
      if (!node || typeof node !== 'object' || mapped.has(node)) return
      mapped.add(node)
      if (Array.isArray(node)) {
        for (const item of node) map(item)
        return
      }
      const { loc } = node
      if (node.type && loc?.start) {
        const start = mapOrigin(prepared.sourceMap, loc.start.line, loc.start.column)
        const end = mapOrigin(prepared.sourceMap, loc.end?.line ?? loc.start.line, loc.end?.column ?? loc.start.column)
        node._meta = {
          ...node._meta,
          generatedRange: { ...loc, start: { ...loc.start }, ...(loc.end && { end: { ...loc.end } }) },
          originalColumnKnown: false,
          cFamily: {
            unitId: context.unitId,
            profileId: context.profileId,
            domainId: context.domainId,
            sourceFile: context.sourceFile,
          },
        }
        if (start && !start.file.startsWith('<')) {
          node._meta.originalLocation = {
            sourcefile: start.file,
            start: { line: start.line },
            end: { line: end?.file === start.file ? end.line : start.line },
            physicalFile: start.physicalFile,
          }
        }
      }
      for (const [key, value] of Object.entries(node)) if (!['parent', 'loc', '_meta'].includes(key)) map(value)
    }
    // A graph-only worker reads compiler locations and the report mapper
    // consults the TU source map. Avoid duplicating the full context and
    // generated range on every node. Keep full metadata for scan/dump users.
    if (!graphTransfer) map(result.ast)
    timings.mapLocationsMs = Date.now() - mapStarted
    if (backend === 'clang') {
      for (const [kind, count] of Object.entries(ast._meta.clangBackend.unsupported))
        result.diagnostics.push({ code: 'clang_conversion_partial', message: `${kind}: ${count}` })
      // Filtered system declarations produce no converter diagnostics. A dynamic
      // initializer there can still execute before the project's entry point.
      for (const item of prepared.metadata!.unsupported) {
        if (item.globalInitializer && !isAnalyzedOffset(prepared, coordinates(), item.offset)) {
          result.diagnostics.push({ code: 'unsupported_cpp_semantics', message: item.kind })
        }
      }
    } else result.diagnostics.push(...collectDiagnostics(prepared, coordinates(), ast))
    result.status = result.diagnostics.length ? 'partial' : 'parsed'
    const writeStarted = Date.now()
    fs.writeFileSync(path.join(prepared.directory, 'project.txt'), text)
    fs.writeFileSync(path.join(prepared.directory, 'uast.json'),
      require('../../../util/deep-json').stringifyJsonWithFallback(
        ast,
        graphTransfer ? undefined : (key: string, value: any) => (key === 'parent' ? undefined : value)
      )
    )
    timings.writeUastMs = Date.now() - writeStarted
  } catch (error: any) {
    result.diagnostics.push({ code: 'parse_failed', message: String(error.message) })
  } finally {
    delete prepared.unboundUast
    timings.totalMs = Date.now() - startedAt
    fs.writeFileSync(path.join(prepared.directory, 'parse-timing.json'), JSON.stringify(timings, null, 2))
  }
  return result
}
