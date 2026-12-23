import * as fs from 'node:fs'
import type { Language } from './build-context'

const AstUtil = require('../../../util/ast-util')

interface ModuleIdentity {
  moduleFile: string
  language: Language
}

/** Compiler workers bind each unit to its link domain before publication. */
export type BoundUnit = ModuleIdentity &
  (
    | {
        astFile: string
        projectTextFile: string
        dependencies?: ReadonlyArray<{ file: string }>
        graphTransfer: boolean
        projected?: undefined
      }
    | { projected: string; graphTransfer: true }
  )

// With a live stream, worker plans need only lightweight identities up front.
type TranslationInput =
  | { cFamilyUnits: readonly ModuleIdentity[]; cFamilyReadyUnits: AsyncIterable<BoundUnit> }
  | { cFamilyUnits: readonly BoundUnit[]; cFamilyReadyUnits?: undefined }

interface ModuleHooks {
  /** The tree is still acyclic here, so declarations can be sent to other workers. */
  project?: (tree: any, file: string, json: string) => void
  /** Visit annotated nodes in the same pass that restores their parent links. */
  visit?: (node: any) => void
}

export interface TranslationProject {
  unitCount: number
  cOnly: boolean
  modules(hooks?: ModuleHooks): AsyncGenerator<ModuleIdentity & { ast: any; graphTransfer: boolean }>
}

/**
 * Read one bound unit and populate source lines for file-backed modules.
 * @param unit Prepared file or in-memory function projection.
 * @param sourceCodeCache Shared source lines for this analysis.
 * @returns {string} The bound UAST JSON.
 */
function readInput(unit: BoundUnit, sourceCodeCache: Map<string, string[]>): string {
  if (unit.projected !== undefined) return unit.projected
  for (const { file } of unit.dependencies ?? []) {
    if (!sourceCodeCache.has(file)) sourceCodeCache.set(file, fs.readFileSync(file, 'utf8').split('\n'))
  }
  sourceCodeCache.set(unit.moduleFile, fs.readFileSync(unit.projectTextFile, 'utf8').split('\n'))
  return fs.readFileSync(unit.astFile, 'utf8')
}

/**
 * Read the selected link domain in build-profile order. The compiler can still
 * be producing units. Never rescan the source directory, rebind symbols, or
 * collect a second project-wide AST map in the analysis worker.
 * @param options Unit plan and optional live compiler stream.
 * @param sourceCodeCache Shared source lines for this analysis.
 * @returns {TranslationProject} Lazy reader for one link domain.
 */
export function parseTranslationProject(
  options: TranslationInput,
  sourceCodeCache = new Map<string, string[]>()
): TranslationProject {
  const units = options.cFamilyUnits
  if (!Array.isArray(units) || !units.length) throw new Error('Missing prepared C-family units')
  const ready = options.cFamilyReadyUnits ? options.cFamilyReadyUnits : options.cFamilyUnits
  return {
    unitCount: units.length,
    cOnly: units.every((unit) => unit.language === 'c'),
    async *modules({ project, visit } = {}) {
      for await (const unit of ready) {
        const { moduleFile, language, graphTransfer } = unit
        const json = readInput(unit, sourceCodeCache)
        const ast = graphTransfer
          ? AstUtil.readGraphAst(json, moduleFile, project && ((tree: any) => project(tree, moduleFile, json)), visit)
          : JSON.parse(json)
        if (!graphTransfer) AstUtil.annotateAST(ast, { skipSourcefile: true })
        yield { ast, moduleFile, language, graphTransfer }
      }
    },
  }
}
