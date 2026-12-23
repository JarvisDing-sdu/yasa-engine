import type { OptionValues } from 'commander'
import type { CompilerExportResult } from '../engine/parser/c-family/compiler-export'

const Parser = require('../engine/parser/parser')

/**
 * Adapt the shared project parser to the CLI's stdout, diagnostics and exit status.
 * @param opts Engine CLI options, including the legacy C export aliases.
 * @returns {Promise<void>} Resolves after the parser releases its compiler workers.
 */
export async function exportCompilerAst(opts: OptionValues): Promise<void> {
  try {
    const result: CompilerExportResult = await Parser.parseProject(opts.sourcePath, {
      ...opts,
      cFamilyExport: true,
      output: process.stdout,
    })
    for (const message of result.errors) console.error(`Compiler AST export failed: ${message}`)
    process.exitCode = result.errors.length ? 2 : 0
  } catch (error: any) {
    console.error(`Compiler AST export failed: ${error.message}`)
    process.exitCode = 2
  }
}
