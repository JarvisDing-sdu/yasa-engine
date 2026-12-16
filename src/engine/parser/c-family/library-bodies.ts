import * as fs from 'fs'
import * as path from 'path'
import type { CompilerPreparedUnit } from './compiler-preprocess'
import type { CompilerDeclaration } from './compiler-declarations'
import { RawCoordinates, mapOrigin } from './source-map'

/**
 * Required unmodeled wrappers are code, even when the build marks their header as system.
 * @param unit
 * @param modeledNames
 */
export default function retainLibraryBodies(
  unit: CompilerPreparedUnit,
  modeledNames: Set<string>,
  raw = fs.readFileSync(path.join(unit.directory, unit.context.language === 'cpp' ? 'unit.ii' : 'unit.i'), 'utf8')
): void {
  const coordinates = new RawCoordinates(raw)
  const metadata = unit.metadata!
  const byId = new Map(metadata.declarations.map((d) => [d.id, d]))
  // A C symbol and an unrelated unmangled C++ template can have the same
  // spelling. Match templates by their Clang redeclaration chain, never by name.
  const link = (d: CompilerDeclaration) => {
    if (d.mangledName || d.languageLinkage === 'C') return d.mangledName || d.name
    let first = d
    let remaining = byId.size
    while (first.previousDecl && remaining-- > 0) {
      const previous = byId.get(first.previousDecl)
      if (previous?.kind !== 'FunctionDecl') break
      first = previous
    }
    return 'decl:' + (first.previousDecl || first.id)
  }
  const bodyByLink = new Map<string, CompilerDeclaration>()
  for (const d of metadata.declarations) if (d.kind === 'FunctionDecl' && d.hasBody) bodyByLink.set(link(d), d)
  const queue: CompilerDeclaration[] = []
  const selected = new Set<string>()
  const projectReference = (offset: number) => {
    const origin = mapOrigin(unit.sourceMap, coordinates.lineAt(offset))
    return !!origin && (!origin.system || origin.physicalFile === unit.context.sourceFile)
  }
  const add = (id: string) => {
    const declaration = byId.get(id)
    if (!declaration || declaration.kind !== 'FunctionDecl') return
    const body = bodyByLink.get(link(declaration))
    if (!body || selected.has(body.id) || projectReference(body.offset)) return
    const name = [...body.scopeNames.filter(Boolean), body.name].join('::')
    if (modeledNames.has(name) || (body.languageLinkage === 'C' && modeledNames.has(body.name))) return
    selected.add(body.id)
    if (body.template) {
      unit.diagnostics.push({
        code: 'unmodeled_system_template',
        stage: 'parse',
        message: name,
        unitId: unit.context.unitId,
      })
      return
    }
    queue.push(body)
  }
  for (const reference of metadata.references) if (projectReference(reference.offset)) add(reference.declarationId)
  const bodies: { begin: number; end: number }[] = []
  // Keep discovery order (it determines the order of diagnostics), but inspect
  // only references in the wrapper's byte range instead of scanning the whole
  // translation unit once for every reachable system function.
  const refs = queue.length ? metadata.references.slice().sort((a, b) => a.offset - b.offset) : []
  for (let index = 0; index < queue.length; index++) {
    const { range } = queue[index]
    bodies.push(range)
    let low = 0
    let high = refs.length
    while (low < high) {
      const mid = Math.floor((low + high) / 2)
      if (refs[mid].offset < range.begin) low = mid + 1
      else high = mid
    }
    for (let j = low; j < refs.length && refs[j].offset < range.end; j++) add(refs[j].declarationId)
  }
  unit.libraryBodies = bodies
}
