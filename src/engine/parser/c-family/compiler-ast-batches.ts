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

type ByteRange = [number, number]

/** Greedily split only at complete top-level declarations. */
class RangePlan {
  readonly ranges: ByteRange[] = []
  valid = true
  start = 0
  private previousComma = -1

  constructor(private firstBudget: number, private restBudget: number) {}

  boundary(end: number, closing: boolean): void {
    if (!this.valid) return
    const budget = this.ranges.length ? this.restBudget : this.firstBudget
    if (end - this.start > budget) {
      if (this.previousComma < this.start || end - this.previousComma - 1 > this.restBudget) {
        this.valid = false
        return
      }
      this.ranges.push([this.start, this.previousComma])
      this.start = this.previousComma + 1
    }
    if (closing) this.ranges.push([this.start, end])
    else this.previousComma = end
  }
}

/** Offsets refer to compacted bytes, never UTF-16 indices or the pretty input. */
export class CompilerAstPlan {
  private readonly ordinary: RangePlan
  private readonly replay: RangePlan
  private readonly prefix: Buffer[] = []
  private prefixSize = 0
  private fileState?: fs.BigIntStats
  private digitsTail = ''
  mayHaveWideInteger = false
  bytes = 0
  innerStart = -1
  ended = false
  closed = false
  invalid = false

  constructor(readonly budget = nativeCompilerAstBudget) {
    const retained = Math.floor(budget / 4)
    this.ordinary = new RangePlan(budget, budget)
    // Retaining the first decoded group does not increase the byte budget for
    // simultaneously live groups. An oversized declaration uses the ordinary plan.
    this.replay = new RangePlan(retained, budget - retained)
  }

  beginInner(offset: number): void {
    this.innerStart = this.ordinary.start = this.replay.start = offset
  }

  boundary(offset: number, closing: boolean): void {
    this.ordinary.boundary(offset, closing)
    this.replay.boundary(offset, closing)
    this.ended = closing
  }

  chunk(bytes: Buffer): void {
    if (this.prefixSize < 4096 && bytes.length) {
      const head = Buffer.from(bytes.subarray(0, 4096 - this.prefixSize))
      this.prefix.push(head)
      this.prefixSize += head.length
    }
    if (!this.mayHaveWideInteger) {
      const window = this.digitsTail + bytes.toString('latin1')
      this.mayHaveWideInteger = /[0-9]{16}/.test(window)
      this.digitsTail = window.slice(-15)
    }
    this.bytes += bytes.length
  }

  seal(file: string): void {
    this.fileState = fs.statSync(file, { bigint: true })
  }

  matches(stat: fs.BigIntStats): boolean {
    const original = this.fileState
    return !!original && BigInt(this.bytes) === stat.size && original.dev === stat.dev &&
      original.ino === stat.ino && original.ctimeNs === stat.ctimeNs && original.size === stat.size
  }

  groups(): { ranges: ByteRange[]; retainFirst: boolean } | undefined {
    const header = rootHeader.exec(Buffer.concat(this.prefix).toString('latin1'))
    if (this.invalid || !this.closed || !header || header[0].length !== this.innerStart ||
        /[^\x09\x0a\x0d\x20-\x7e]/.test(header[0]) || !this.ordinary.valid) return undefined
    const retainFirst = this.replay.valid && this.replay.ranges.length > 1
    return { ranges: retainFirst ? this.replay.ranges : this.ordinary.ranges, retainFirst }
  }
}

/** Plan bounded reads at commas between complete top-level declarations. */
export function compilerAstBatches(file: string, maxBytes = nativeCompilerAstBudget, plan?: CompilerAstPlan): Iterable<AstNode[]> | undefined {
  if (plan && plan.budget === maxBytes && plan.matches(fs.statSync(file, { bigint: true }))) {
    const groups = plan.groups()
    return groups && readGroups(file, groups.ranges, groups.retainFirst, plan.mayHaveWideInteger)
  }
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
  return readGroups(file, ranges, false, true)
}

function readGroups(file: string, ranges: ByteRange[], retainFirst: boolean, checkIntegers: boolean): Iterable<AstNode[]> {
  const initial = fs.statSync(file, { bigint: true })
  const safeRanges = new Set<number>()
  let first: AstNode[] | undefined
  return {
    *[Symbol.iterator]() {
      const input = fs.openSync(file, 'r')
      try {
        const stat = fs.fstatSync(input, { bigint: true })
        if (stat.ino !== initial.ino || stat.dev !== initial.dev || stat.size !== initial.size || stat.ctimeNs !== initial.ctimeNs)
          throw new RangeError('Compiler AST changed before batch replay')
        const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
        for (const [begin, end] of ranges) {
          if (first && begin === ranges[0][0]) {
            const cached = first
            first = undefined
            yield cached
            continue
          }
          const bytes = Buffer.allocUnsafe(end - begin)
          let offset = 0
          while (offset < bytes.length) {
            const n = fs.readSync(input, bytes, offset, bytes.length - offset, begin + offset)
            if (!n) throw new Error('Truncated compiler AST batch')
            offset += n
          }
          const text = '[' + decoder.decode(bytes) + ']'
          if (checkIntegers && !safeRanges.has(begin)) {
            if (!preservesNativeIntegers(text)) throw new RangeError('Compiler integer needs streaming decoding')
            safeRanges.add(begin)
          }
          const nodes = JSON.parse(text)
          if (!nodes.length && ranges.length !== 1) throw new SyntaxError('Empty compiler AST batch')
          if (retainFirst && begin === ranges[0][0]) first = nodes
          yield nodes
        }
      } finally { fs.closeSync(input) }
    },
  }
}
