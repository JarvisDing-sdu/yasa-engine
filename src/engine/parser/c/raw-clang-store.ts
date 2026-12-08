import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createHash } from 'node:crypto'
import { deserialize, serialize } from 'node:v8'
import type { IConfig } from '../../../config'

function astPath(directory: string, physicalFile: string): string {
  const key = createHash('sha256').update(physicalFile).digest('hex')
  return path.join(directory, key + '.uast')
}

export function readRawClangAst(directory: string, source: string): unknown {
  return deserialize(fs.readFileSync(astPath(directory, fs.realpathSync(source))))
}

type RawClangConfig = NonNullable<IConfig['rawClang']>

async function prepareAsts(
  config: RawClangConfig,
  files: string[],
  save: (requestedFile: string, physicalFile: string, ast: any, source: string) => void
): Promise<string[]> {
  const { readCompilationDatabase, resolveLanguage } = await import('../c-family/compilation-database')
  const { prepareRawClangProject } = await import('./raw-clang-project')
  const start = performance.now()
  const entries = (await readCompilationDatabase(config.database)).filter(entry => resolveLanguage(entry) === 'c')
  const requested = new Map<string, string>()
  for (const file of files) {
    const physical = fs.realpathSync(file)
    if (!requested.has(physical)) requested.set(physical, file)
  }

  // A header has a compilation context only through a translation unit that includes it.
  const headersOnly = files.length > 0 && files.every(file => path.extname(file) === '.h')
  const inScope = headersOnly ? entries : entries.filter(entry =>
    requested.has(entry.sourceFile) || (fs.existsSync(entry.sourceFile) && requested.has(fs.realpathSync(entry.sourceFile))))
  const selected = [...new Map(inScope.map(entry => [entry.entryId, entry])).values()]
  if (selected.length === 0) throw new Error('No C translation units in ' + config.database + ' match the source path')
  const compiled = new Set(selected.map(entry => fs.realpathSync(entry.sourceFile)))
  const sourceFilesWithoutCompileCommands = [...requested]
    .filter(([physical, file]) => path.extname(file) === '.c' && !compiled.has(physical))
    .map(([, file]) => file)
  const uncovered = new Set(sourceFilesWithoutCompileCommands.map(file => path.resolve(file)))
  const physicalFiles = new Map(requested)
  if (headersOnly) {
    for (const entry of selected) {
      const physical = fs.realpathSync(entry.sourceFile)
      if (!physicalFiles.has(physical)) physicalFiles.set(physical, entry.sourceFile)
    }
  }
  const pending = new Set(requested.keys())
  const workers = require('../../../config').workerCount || 1
  const stats = await prepareRawClangProject({
    workers, entries: selected, files: [...physicalFiles.values()], compiler: config.compiler, plugin: config.plugin,
    writeAst(file, ast, source) {
      // Dependency files record active includes even if preprocessing emits no declarations.
      if (uncovered.size) {
        for (const included of ast._meta.includes) uncovered.delete(included)
      }
      const physical = fs.realpathSync(file)
      if (pending.delete(physical)) save(requested.get(physical)!, physical, ast, source)
    },
  })
  if (pending.size) throw new Error('Missing Clang UAST for ' + [...pending][0])
  const selectedFiles = [...requested.values()].filter(file => !uncovered.has(path.resolve(file)))
  console.log('RAW_CLANG ' + JSON.stringify({
    seconds: (performance.now() - start) / 1000,
    stats: { ...stats, sourceFilesWithoutCompileCommands, skippedSourceFiles: [...uncovered] },
  }))
  return selectedFiles
}

/** Keep converted trees in the parent process for registration in project order. */
export async function loadRawClangAsts(config: RawClangConfig, files: string[]) {
  const asts = new Map<string, { ast: any; source: string }>()
  const selected = await prepareAsts(config, files, (file, _physical, ast, source) =>
    asts.set(file, { ast, source }))
  return selected.map(file => ({ file, ...asts.get(file)! }))
}

/** Share per-file UASTs with parser processes and release them once workers finish. */
export async function withRawClangAsts<T>(
  config: RawClangConfig,
  files: string[],
  consume: (directory: string, files: string[]) => T | Promise<T>
): Promise<T> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-raw-clang-uast-'))
  try {
    const selected = await prepareAsts(config, files, (_file, physical, ast) =>
      fs.writeFileSync(astPath(directory, physical), serialize(ast), { flag: 'wx' }))
    return await consume(directory, selected)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}
