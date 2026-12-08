import * as fs from 'node:fs'
import * as path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { CompileEntry } from '../c-family/build-context'

const execute = promisify(execFile)

type Options = {
  entries: CompileEntry[]
  semanticArgs: (entry: CompileEntry) => string[]
  sourceText: (entry: CompileEntry) => string
  compiler: string
  plugin: string
  temporary: string
}

/** Only comments and whitespace may precede the literal quoted include. */
function initialHeader(raw: string): string | undefined {
  const trivia = /(?:[ \t\r\n]+|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*)/gy
  let pos = 0
  let part: RegExpExecArray | null
  while ((part = trivia.exec(raw))) {
    // Line continuations can alter the token stream before comments are removed.
    // Documentation comments can attach to a declaration after the include.
    if (/(?:\\|\?\?\/)\r?\n/.test(part[0]) || /^\/\/[/!]|^\/\*[!]|^\/\*\*(?![*/])/.test(part[0]) ||
        (part[0].startsWith('//') && /(?:\\|\?\?\/)$/.test(part[0]))) return
    pos = trivia.lastIndex
  }
  const directive = /#[ \t]*include[ \t]+"([a-zA-Z0-9_.\/-]+)"[ \t]*(?:\r?\n|$)/y
  directive.lastIndex = pos
  return directive.exec(raw)?.[1]
}

/**
 * Build Clang PCHs local to this scan. A C++ plugin observes actual macro expansions,
 * including token pasting, and certifies the boundary and include guard. The first
 * TU in every group keeps the ordinary AST and source declaration order.
 */
export async function prepareSharedPreambles(options: Options): Promise<Map<CompileEntry, string[]>> {
  const { entries, semanticArgs, sourceText, compiler, plugin, temporary } = options
  const result = new Map<CompileEntry, string[]>()
  if (!path.isAbsolute(compiler)) return result
  const driver = path.join(path.dirname(path.resolve(plugin)), 'yasa-clang-driver')
  const groups = new Map<string, { members: CompileEntry[]; header: string; args: string[] }>()
  for (const entry of entries) {
    const header = initialHeader(sourceText(entry))
    if (!header) continue
    const args = semanticArgs(entry)
    // Explicit preprocessor inputs, overlays and modules own their compilation context.
    if (args.some(s => /^(-include|-imacros|-ivfsoverlay|-fmodule|-fpch|-fparse-all-comments|-Xpreprocessor|-Wp,|-working-directory|@)/.test(s))) continue
    const key = JSON.stringify([entry.directory, path.dirname(entry.sourceFile), header, args])
    const group = groups.get(key)
    if (group) group.members.push(entry)
    else groups.set(key, { members: [entry], header, args })
  }
  for (const { members, header, args } of groups.values()) {
    if (members.length < 8) continue
    const first = members[0]
    const dir = fs.mkdtempSync(path.join(temporary, 'preamble-'))
    const template = path.join(dir, 'prefix.c')
    const virtual = path.join(path.dirname(first.sourceFile), '.yasa-' + path.basename(temporary) + '-' + path.basename(dir) + '.c')
    if (fs.lstatSync(virtual, { throwIfNoEntry: false })) continue
    const overlay = path.join(dir, 'overlay.json')
    const marker = path.join(dir, 'certified')
    const pch = path.join(dir, 'prefix.pch')
    fs.writeFileSync(template, '#include "' + header + '"\n')
    fs.writeFileSync(overlay, JSON.stringify({
      version: 0, roots: [{ type: 'file', name: virtual, 'external-contents': template, 'use-external-name': false }],
    }))
    const through = ['-ivfsoverlay', overlay, '-Xclang', '-pch-through-header=' + header]
    const audit = ['-Xclang', '-load', '-Xclang', path.resolve(plugin), '-Xclang', '-add-plugin', '-Xclang', 'yasa-pch-audit',
      '-Xclang', '-plugin-arg-yasa-pch-audit', '-Xclang', header, '-Xclang', '-plugin-arg-yasa-pch-audit', '-Xclang', marker]
    try {
      await execute(driver, ['--build-pch', virtual, pch, compiler, ...args, '-x', 'c', '-fsyntax-only',
        ...through, ...audit, first.sourceFile], { cwd: first.directory })
    } catch {
      // A compiler without this capability, or an unbuildable PCH, uses the normal TU path.
      continue
    }
    if (!fs.existsSync(marker) || !fs.existsSync(pch)) continue
    for (const entry of members.slice(1)) result.set(entry, ['-include-pch', pch, ...through])
  }
  return result
}
