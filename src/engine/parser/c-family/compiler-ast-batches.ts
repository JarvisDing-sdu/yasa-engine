import * as fs from 'fs'
import type { AstNode } from './compiler-declarations'

// Only use this fast path for the compact Clang layout we recognize. Other
// root fields may contain declarations of their own and need the general reader.
export const nativeCompilerAstBudget = 96 * 1024 * 1024

const rootHeader = /^\s*\{\s*"id"\s*:\s*"0x[0-9a-fA-F]+"\s*,\s*"kind"\s*:\s*"TranslationUnitDecl"\s*,\s*"loc"\s*:\s*\{\s*\}\s*,\s*"range"\s*:\s*\{\s*"begin"\s*:\s*\{\s*\}\s*,\s*"end"\s*:\s*\{\s*\}\s*\}\s*,\s*"inner"\s*:\s*\[/

export function preservesNativeIntegers(text: string): boolean {
  for (const [, digits] of text.matchAll(/[:,\[]\s*(\d{16,})(?=\s*[,}\]])/g)) {
    if (String(Number(digits)) !== digits) return false
  }
  return true
}

/** Plan bounded reads at commas between complete top-level declarations. */
export function compilerAstBatches(file: string, maxBytes = nativeCompilerAstBudget): Iterable<AstNode[]> | undefined {
  const fd = fs.openSync(file, 'r')
  const ranges: Array<[number, number]> = []
  const chunk = Buffer.allocUnsafe(256 * 1024)
  try {
    const first = fs.readSync(fd, chunk, 0, chunk.length, 0)
    const header = rootHeader.exec(chunk.toString('latin1', 0, Math.min(first, 4096)))
    if (!header || /[^\x09\x0a\x0d\x20-\x7e]/.test(header[0])) return undefined
    let start = header[0].length
    let lastComma = -1
    let depth = 0
    let quoted = false
    let escaped = false
    let ended = false
    let rootClosed = false
    for (let pos = start, size; (size = fs.readSync(fd, chunk, 0, chunk.length, pos)) > 0; pos += size) {
      for (let i = 0; i < size; i++) {
        const b = chunk[i]
        if (ended) {
          if (b === 32 || b === 10 || b === 9 || b === 13) continue
          if (b !== 125 || rootClosed) return undefined
          rootClosed = true
          continue
        }
        if (quoted) {
          if (escaped) escaped = false
          else if (b === 92) escaped = true
          else if (b === 34) quoted = false
        } else if (b === 34) quoted = true
        else if (b === 123 || b === 91) depth++
        else if (depth === 0 && (b === 93 || b === 44)) {
          const end = pos + i
          if (end - start > maxBytes) {
            if (lastComma < start || end - lastComma - 1 > maxBytes) return undefined
            ranges.push([start, lastComma])
            start = lastComma + 1
          }
          if (b === 93) {
            ranges.push([start, end])
            ended = true
          } else lastComma = end
        } else if (b === 93 || b === 125) {
          if (--depth < 0) return undefined
        }
      }
    }
    if (!rootClosed) return undefined
  } finally { fs.closeSync(fd) }
  return {
    *[Symbol.iterator]() {
      const input = fs.openSync(file, 'r')
      try {
        const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
        for (const [begin, end] of ranges) {
          const bytes = Buffer.allocUnsafe(end - begin)
          let offset = 0
          while (offset < bytes.length) {
            const n = fs.readSync(input, bytes, offset, bytes.length - offset, begin + offset)
            if (!n) throw new Error('Truncated compiler AST batch')
            offset += n
          }
          const text = '[' + decoder.decode(bytes) + ']'
          if (!preservesNativeIntegers(text)) throw new RangeError('Compiler integer needs streaming decoding')
          const nodes = JSON.parse(text)
          if (!nodes.length && ranges.length !== 1) throw new SyntaxError('Empty compiler AST batch')
          yield nodes
        }
      } finally { fs.closeSync(input) }
    },
  }
}
