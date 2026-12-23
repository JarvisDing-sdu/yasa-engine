import { createHash } from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import type { CompilerDeclaration } from './compiler-declarations'
import type { CompilerPreparedUnit } from './compiler-preprocess'
import { RawCoordinates, mapOrigin } from './source-map'

export interface FamilySymbol {
  key: string
  displayName: string
  kind: 'function' | 'variable'
  global: boolean
  internal: boolean
  library: boolean
  staticLocal: boolean
  languageLinkage: string
  libraryName?: string
  librarySourceName?: string
}

const hash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 24)

interface SymbolDefinition {
  unit: string
  offset: number
  name: string
  // Only inline/template definitions may be shared across translation units.
  body?: string
}

export interface UnitSymbolIndex {
  symbols: Map<string, FamilySymbol>
  definitions: Map<string, SymbolDefinition[]>
  functionDeclarations: number
}

/** An unadorned definition can inherit internal linkage from an earlier
 * static prototype. Follow only Clang's redeclaration links within this TU,
 * never bare source names. The enclosing function also owns its local statics.
 */
function hasInternalLinkage(declaration: CompilerDeclaration, byId: Map<string, CompilerDeclaration>): boolean {
  let current: CompilerDeclaration | undefined = declaration
  let seen: Set<string> | undefined
  while (current) {
    if (
      (current.storage === 'static' && !current.functionId) ||
      current.scopeNames.includes('') ||
      /^_+ZL|GLOBAL__N_/.test(current.mangledName || '')
    )
      return true
    if (!current.previousDecl) break
    seen ??= new Set()
    if (seen.has(current.id)) break
    seen.add(current.id)
    current = byId.get(current.previousDecl)
    if (current?.kind !== declaration.kind || current.name !== declaration.name) break
  }
  return false
}

/**
 * Preserve compiler linkage and source ownership in the runtime symbol key.
 * @param unit Prepared translation unit and link domain.
 * @param declaration Compiler declaration being indexed.
 * @param owner Enclosing function, when present.
 * @param coordinates Byte coordinates of the unmodified preprocessed input.
 * @param internal Whether linkage is restricted to the translation unit.
 * @param staticLocal Whether the declaration is a function-local static variable.
 * @returns {string} Runtime key shared by declarations with the same link identity.
 */
function declarationKey(
  unit: CompilerPreparedUnit,
  declaration: CompilerDeclaration,
  owner: CompilerDeclaration | undefined,
  coordinates: RawCoordinates,
  internal: boolean,
  staticLocal: boolean
): string {
  if (declaration.name === 'main' && declaration.kind === 'FunctionDecl') return 'main'
  const needsSource =
    staticLocal ||
    (!declaration.mangledName && declaration.kind === 'FunctionDecl' && declaration.languageLinkage === 'C++')
  const point = needsSource ? coordinates.location(declaration.offset) : undefined
  const source = point && mapOrigin(unit.sourceMap, point.line)
  // Uninstantiated templates lack a link identity. Keep their source
  // declarations separate, including overloads with identical function types
  // but different template parameter lists. Concrete instantiations use mangling.
  const linkageName = declaration.mangledName ||
    (declaration.kind === 'FunctionDecl' && declaration.languageLinkage === 'C++'
      ? JSON.stringify([
          declaration.scopeNames,
          declaration.name,
          declaration.type,
          source?.physicalFile,
          source?.line,
          point!.column,
        ])
      : declaration.name)
  // Class methods are indexed by the C++ adapter, not by the free-function
  // table. A method-local static still carries its own ABI name, including
  // the enclosing overload. Clang's process-local pointer is never a key.
  const ownerName = owner?.mangledName || owner?.name || (staticLocal ? declaration.mangledName : '') || ''
  const localIdentity = staticLocal
    ? `${ownerName}:${declaration.name}:${source?.file}:${source?.line}:${point!.column}`
    : linkageName
  const unitPrefix = internal ? `${unit.context.unitId}:` : ''
  const identity = `${unit.context.domainId}:${unitPrefix}${localIdentity}`
  return `__cf_${hash(identity)}`
}

/**
 * Record function bodies that participate in link-domain conflict checks.
 * @param definitions Function definitions grouped by runtime key.
 * @param key Runtime symbol key.
 * @param unit Prepared translation unit and included library body ranges.
 * @param declaration Compiler declaration being indexed.
 * @param coordinates Byte coordinates of the unmodified preprocessed input.
 * @param raw Original preprocessed bytes used to compare function bodies.
 */
function registerDefinition(
  definitions: Map<string, SymbolDefinition[]>,
  key: string,
  unit: CompilerPreparedUnit,
  declaration: CompilerDeclaration,
  coordinates: RawCoordinates,
  raw: Buffer
): void {
  if (declaration.kind !== 'FunctionDecl' || !declaration.hasBody) return
  const origin = mapOrigin(unit.sourceMap, coordinates.lineAt(declaration.offset))
  const system = origin?.system && origin.physicalFile !== unit.context.sourceFile
  const included = unit.libraryBodies?.some(
    (range) => declaration.offset >= range.begin && declaration.offset < range.end
  )
  if (!system || included) {
    const range = declaration.bodyRange || declaration.range
    const body =
      declaration.inline || declaration.template ? raw.subarray(range.begin, range.end).toString() : undefined
    const entries = definitions.get(key) || []
    entries.push({ unit: unit.context.unitId, name: declaration.name, offset: declaration.offset, body })
    definitions.set(key, entries)
  }
}

/**
 * Derive the runtime ABI name using the compiler target option precedence.
 * @param unit Prepared translation unit and original compiler invocation.
 */
function targetsDarwin(unit: CompilerPreparedUnit): boolean {
  const targetOption = unit.context.argv.find((arg) => arg.startsWith('--target='))
  const targetIndex = unit.context.argv.indexOf('-target')
  return /apple|darwin/.test(
    targetOption || (targetIndex >= 0 ? unit.context.argv[targetIndex + 1] : unit.compilerId)
  )
}

/**
 * Recognize externally linked C ABI functions eligible for runtime library lookup.
 * @param declaration Compiler declaration being indexed.
 * @param abiName Runtime ABI name after target normalization.
 * @param internal Whether linkage is restricted to the translation unit.
 * @returns {boolean} Whether the declaration can resolve to a runtime library function.
 */
function isLibraryDeclaration(declaration: CompilerDeclaration, abiName: string, internal: boolean): boolean {
  return (
    declaration.kind === 'FunctionDecl' &&
    !declaration.template &&
    /^[A-Za-z_]\w*$/.test(abiName) &&
    !abiName.startsWith('_Z') &&
    declaration.name !== 'main' &&
    !internal
  )
}

// Streamed graph workers index the same TU immediately after conversion.
// Consume its validated UTF-8 input once, before the worker retains the TU
// for domain binding. Never forward the bytes in the prepared-unit message.
const convertedInputs = new WeakMap<CompilerPreparedUnit, { raw: Buffer; coordinates: RawCoordinates }>()

export function reuseSymbolInput(unit: CompilerPreparedUnit, raw: Buffer, coordinates: RawCoordinates): void {
  convertedInputs.set(unit, { raw, coordinates })
}

/**
 * Index one translation unit while collecting function definitions for link checks.
 * @param unit Prepared translation unit with compiler declaration metadata.
 */
export function indexUnitSymbols(unit: CompilerPreparedUnit): UnitSymbolIndex {
  const definitions = new Map<string, SymbolDefinition[]>()
  const darwin = targetsDarwin(unit)
  let functionDeclarations = 0
  const input = convertedInputs.get(unit)
  if (input) convertedInputs.delete(unit)
  const raw = input?.raw ?? fs.readFileSync(path.join(unit.directory, unit.context.language === 'cpp' ? 'unit.ii' : 'unit.i'))
  const coordinates = input?.coordinates ?? new RawCoordinates(raw)
  const symbols = new Map<string, FamilySymbol>()
  const { declarations } = unit.metadata!
  const byId = new Map(declarations.map((d) => [d.id, d]))
  for (const declaration of declarations) {
    const fn = declaration.kind === 'FunctionDecl'
    if (fn) ++functionDeclarations
    const staticLocal = !fn && !!declaration.functionId && declaration.storage === 'static'
    if (!fn && declaration.functionId && !staticLocal) continue
    const owner = declaration.functionId ? byId.get(declaration.functionId) : undefined
    const internal = hasInternalLinkage(declaration, byId) || (!!owner && hasInternalLinkage(owner, byId))
    const linkageName = declaration.mangledName || declaration.name
    const key = declarationKey(unit, declaration, owner, coordinates, internal, staticLocal)
    const displayName = [...declaration.scopeNames.filter(Boolean), declaration.name].join('::')
    registerDefinition(definitions, key, unit, declaration, coordinates, raw)
    const abiName = darwin && linkageName.startsWith('_') ? linkageName.slice(1) : linkageName
    // A system header may redirect the public C name to a versioned ISO ABI.
    // Keep the linker identity for matching definitions. Only trust a redirect
    // if both the compiler's spelling and the system origin agree.
    const librarySourceName = fn && !internal && !declaration.hasBody &&
      (abiName === '__isoc99_' + declaration.name || abiName === '__isoc23_' + declaration.name) &&
      mapOrigin(unit.sourceMap, coordinates.lineAt(declaration.offset))?.system
      ? declaration.name : undefined
    symbols.set(declaration.id, {
      key,
      displayName,
      kind: fn ? 'function' : 'variable',
      global: true,
      internal,
      staticLocal,
      library: isLibraryDeclaration(declaration, abiName, internal),
      libraryName: abiName,
      librarySourceName,
      languageLinkage: unit.context.language === 'c' ? 'C' : declaration.languageLinkage,
    })
  }
  return { symbols, definitions, functionDeclarations }
}

/** Library fallbacks are selected only after all definitions in the domain are known. */
export function resolveLibraryBinding(symbol: FamilySymbol, external: boolean): void {
  if (external) symbol.key = symbol.librarySourceName ?? symbol.libraryName!
  else symbol.library = false
}

/**
 * Compiler mangling, storage and target selection establish identities before registration.
 * @param units Prepared translation units belonging to the selected link domains.
 * @returns {Map<string, Map<string, FamilySymbol>>} Symbols grouped by translation unit and declaration ID.
 */
export function buildSymbolIndex(
  units: CompilerPreparedUnit[],
  local?: ReadonlyMap<string, UnitSymbolIndex>
): Map<string, Map<string, FamilySymbol>> {
  const result = new Map<string, Map<string, FamilySymbol>>()
  const definitions = new Map<string, SymbolDefinition[]>()
  for (const unit of units) {
    const index = local?.get(unit.context.unitId) ?? indexUnitSymbols(unit)
    result.set(unit.context.unitId, index.symbols)
    for (const [key, entries] of index.definitions) {
      const previous = definitions.get(key)
      if (previous) previous.push(...entries)
      else definitions.set(key, entries.slice())
    }
  }
  for (const [key, entries] of definitions) {
    const unique = [...new Map(entries.map((e) => [`${e.unit}:${e.offset}`, e])).values()]
    if (unique.length > 1 && !unique.every((e) => e.body !== undefined && e.body === unique[0].body)) {
      throw new Error(`Conflicting definitions in one link domain: ${unique[0].name} (${key})`)
    }
  }
  for (const symbols of result.values()) {
    for (const symbol of symbols.values()) {
      resolveLibraryBinding(symbol, symbol.library && !definitions.has(symbol.key))
    }
  }
  return result
}
