import * as path from 'path'

export interface SourceOrigin {
  file: string
  line: number
  /** System include for project selection, distinct from warning suppression. */
  system: boolean
  systemDiagnostics?: true
  physicalFile?: string
}

export interface SourceSegment {
  generatedStartLine: number
  generatedEndLine: number
  origin: SourceOrigin
  /** An expanded line can contain tokens from several physical lines. */
  continuations?: Record<number, [column: number, line: number][]>
}

/**
 * Keep the compiler's presumed locations distinct from physical dependencies.
 * @param raw
 * @param cwd
 * @returns {{text: string, sourceMap: SourceSegment[]}} Decoded text and provenance segments.
 */
function decodeMarkerFilename(encoded: string): string {
  if (!encoded.includes('\\')) return encoded
  const chunks: Buffer[] = []
  for (const match of encoded.matchAll(/\\(?:[0-7]{1,3}|.)|[^\\]+/g)) {
    const token = match[0]
    if (/^\\[0-7]/.test(token)) chunks.push(Buffer.from([parseInt(token.slice(1), 8)]))
    else if (token === '\\\\' || token === '\\"') chunks.push(Buffer.from(token.slice(1)))
    else chunks.push(Buffer.from(token))
  }
  return Buffer.concat(chunks).toString('utf8')
}

// Clang -E quotes UTF-8 filename bytes as octal escapes. Recent Clang
// frontends reject those escapes when rereading the filename in a linemarker.
export function normalizeMarkerPaths(raw: string): string {
  if (!/\\[23][0-7]{2}/.test(raw)) return raw
  // Skip literals and comments: a multiline raw string may itself contain a
  // line that looks exactly like a compiler directive.
  const tokens =
    /^#[ \t]+\d+[ \t]+"((?:\\.|[^"\\\n])*)"|R"([^\s()\\"]{0,16})\([\s\S]*?\)\2"|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|\/\*[\s\S]*?\*\/|\/\/[^\n]*/gm
  return raw.replace(tokens, (marker, filename?: string) => {
    if (filename === undefined) return marker
    const decoded = filename.replace(/\\\\|(?:\\[23][0-7]{2})+/g, (encoded) => {
      if (encoded === '\\\\') return encoded
      const bytes = Buffer.from(
        encoded
          .split('\\')
          .slice(1)
          .map((octal) => parseInt(octal, 8))
      )
      const utf8 = bytes.toString('utf8')
      return Buffer.from(utf8).equals(bytes) ? utf8 : encoded
    })
    return marker.slice(0, marker.length - filename.length - 1) + decoded + '"'
  })
}

// Clang can print the statement following a multiline macro on the same line
// as the expansion. Only relocate a verbatim suffix after the matching ')'
// when all intervening output rows are empty within this marker segment.
function invocationSuffix(input: string[], first: number, end: number, lines: string[], output: number): [number, number] | undefined {
  const start = /^[ \t]*[A-Za-z_]\w*[ \t]*\(/.exec(input[first - 1])
  if (!start) return
  let depth = 1
  for (let i = first; i <= end; ++i) {
    if (i > first && lines[output - 1 + i - first].trim()) return
    const text = input[i - 1]
    let quote = ''
    for (let j = i === first ? start[0].length : 0; j < text.length; ++j) {
      const ch = text[j]
      if (quote) {
        if (ch === '\\') ++j
        else if (ch === quote) quote = ''
      } else if (ch === '"' || ch === "'") {
        if (ch === '"' && text[j - 1] === 'R') return
        quote = ch
      } else if (ch === '#' || ch === '\\' || (ch === '/' && (text[j + 1] === '*' || text[j + 1] === '/'))) {
        return
      } else if (ch === '(') ++depth
      else if (ch === ')' && --depth === 0) {
        if (i === first) return
        const suffix = text.slice(j + 1).trim()
        if (!/^[;{][ \t]*\S/.test(suffix) || /[#"'\\]|\/[/*]|\*\//.test(suffix)) return
        const expanded = lines[output - 1].trimEnd()
        if (expanded.endsWith(suffix)) return [expanded.length - suffix.length + 1, i]
        return
      }
    }
    if (quote) return
  }
}

// Only consider primary source fragments that survived preprocessing
// unchanged. Never read paths supplied by line markers or guess virtual rows.
function indexContinuations(lines: string[], map: SourceSegment[], primary: { file: string; bytes: Buffer }): void {
  if (!primary.bytes.includes(92) && !primary.bytes.includes(40)) return
  const original = primary.bytes.toString('utf8')
  if (/^[\t ]*#[\t ]*(?:line\b|\d)/m.test(original)) return
  const input = original.split(/\r?\n/)
  for (const segment of map) {
    const { file, physicalFile, line, system } = segment.origin
    if (system || file !== primary.file || file !== physicalFile) continue
    const end = Math.min(input.length, line + segment.generatedEndLine - segment.generatedStartLine)
    for (let i = Math.max(line, 1); i <= end; ++i) {
      const output = i - line + segment.generatedStartLine
      if (!input[i - 1].endsWith('\\')) {
        if (i < end && lines[output - 1].trim() && !lines[output].trim()) {
          const cut = invocationSuffix(input, i, end, lines, output)
          if (cut) {
            segment.continuations ??= {}
            segment.continuations[output] = [cut]
          }
        }
        continue
      }
      if (i === input.length) break
      // A new marker can immediately follow the joined line. Only the first
      // physical fragment needs a corresponding line in this output segment.
      const first = i
      while (i < input.length && input[i - 1].endsWith('\\')) ++i
      const parts = input.slice(first - 1, i)
      const expanded = lines[output - 1]
      const cuts: [number, number][] = []
      let cursor = 0
      for (const [j, text] of parts.entries()) {
        const part = j === parts.length - 1 ? text : text.slice(0, -1)
        const literal = part.trim()
        if (!literal || /[#"'\\]|\/[/*]|\*\//.test(literal)) break
        if (j && !/[ \t]\\$/.test(parts[j - 1]) && !/^[ \t]/.test(text)) break
        const prev = cursor
        while (expanded[cursor] === ' ' || expanded[cursor] === '\t') ++cursor
        if ((j && cursor === prev) || !expanded.startsWith(literal, cursor)) break
        if (j) cuts.push([cursor + 1, first + j])
        cursor += literal.length
      }
      if (cuts.length === parts.length - 1 && !expanded.slice(cursor).trim()) {
        segment.continuations ??= {}
        segment.continuations[output] = cuts
      }
    }
  }
}

export function decodeLineMarkers(
  raw: string,
  cwd: string,
  primary?: { file: string; bytes: Buffer },
  dependencies?: {
    has(file: string): boolean
    read(file: string): Buffer | undefined
    userAngleInclude?(parent: string, spelling: string, resolved: string): boolean
  },
): { text: string; sourceMap: SourceSegment[] } {
  const lines = raw.split('\n')
  const sourceMap: SourceSegment[] = []
  let physicalFile: string | undefined
  let userInclude = false
  const includeStack: Array<{ physicalFile?: string; userInclude: boolean }> = []
  let current: SourceSegment | undefined
  const headerLines = new Map<string, string[]>()
  // Clang propagates a wrapper's system_header diagnostic flag even to
  // siblings included by name. Verify the physical directive and resolved
  // path against the dependency snapshot before retaining a nested header.
  function projectChild(child: string, generated: number): boolean {
    if (!dependencies || !current?.origin.systemDiagnostics || !physicalFile ||
        current.origin.file !== physicalFile || !userInclude || !dependencies.has(child)) return false
    let source = headerLines.get(physicalFile)
    if (!source) {
      const bytes = dependencies.read(physicalFile)
      if (!bytes) return false
      const text = bytes.toString('utf8')
      source = /^[\t ]*#[\t ]*(?:line\b|\d)/m.test(text) ? [] : text.split('\n')
      headerLines.set(physicalFile, source)
    }
    const line = current.origin.line + generated - current.generatedStartLine
    const directive = /^[\t ]*#[\t ]*include[\t ]*(?:"([^"\\]+)"|<([^<>\\]+)>)[\t \r]*(?:\/\/.*)?$/.exec(source[line - 1] || '')
    if (!directive) return false
    if (directive[2]) return dependencies.userAngleInclude?.(physicalFile, directive[2], child) === true
    const relative = path.relative(path.dirname(physicalFile), child)
    return !!relative && !relative.startsWith('..') && !path.isAbsolute(relative) && directive[1] === relative
  }
  for (let index = 0; index < lines.length; index++) {
    const marker = /^#\s+(\d+)\s+"((?:\\.|[^"\\])*)"(.*)$/.exec(lines[index])
    if (!marker) continue
    if (current) current.generatedEndLine = index
    const filename: string = decodeMarkerFilename(marker[2])
    const flags = marker[3].trim().split(/\s+/)
    const virtual = filename.startsWith('<')
    const file = virtual ? filename : path.resolve(cwd, filename)
    const markedSystem = flags.includes('3')
    // Enter/return markers describe the physical include stack even when the
    // return name is virtual (<command-line>) or changed by #line.
    if (flags.includes('1')) {
      includeStack.push({ physicalFile, userInclude })
      userInclude = !virtual && (!markedSystem || projectChild(file, index + 1))
      if (!virtual) physicalFile = file
    } else if (flags.includes('2')) {
      const parent = includeStack.pop()
      if (parent) {
        physicalFile = parent.physicalFile
        userInclude = parent.userInclude
      } else {
        if (!virtual) physicalFile = file
        userInclude = false
      }
    } else if (!virtual && !physicalFile) physicalFile = file
    // #pragma GCC system_header changes diagnostics part way through a user
    // header. It does not turn that header into an external dependency. Prove
    // ownership per inclusion, not by a global filename list or #line alias.
    const warningOnly = markedSystem && userInclude && physicalFile === file && !virtual
    current = {
      generatedStartLine: index + 2,
      generatedEndLine: lines.length,
      origin: { file, line: Number(marker[1]), system: virtual || (markedSystem && !warningOnly), physicalFile },
    }
    if (warningOnly) current.origin.systemDiagnostics = true
    sourceMap.push(current)
    const line = lines[index]
    lines[index] = line.includes('\r') ? line.replace(/[^\r]/g, ' ') : ' '.repeat(line.length)
  }
  if (primary) indexContinuations(lines, sourceMap, primary)
  return { text: lines.join('\n'), sourceMap }
}

function segmentAt(map: SourceSegment[], line: number): SourceSegment | undefined {
  let lo = 0
  let hi = map.length - 1
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2)
    const segment = map[mid]
    if (line < segment.generatedStartLine) hi = mid - 1
    else if (line > segment.generatedEndLine) lo = mid + 1
    else return segment
  }
}

/** Map a generated line and optional 1-based UTF-16 column to a source
 * line. Compiler line markers do not establish original token columns. */
export function mapOrigin(map: SourceSegment[], line: number, column?: number): SourceOrigin | null {
  const segment = segmentAt(map, line)
  if (!segment) return null
  let original = segment.origin.line + line - segment.generatedStartLine
  const cuts = segment.continuations?.[line]
  if (cuts && column !== undefined) for (const [start, physical] of cuts) {
    if (column < start) break
    original = physical
  }
  return { ...segment.origin, line: original }
}

/** Use byte offsets from Clang against the original, unmodified UTF-8 text. */
export class RawCoordinates {
  private readonly bytes: Buffer
  private readonly starts = [0]
  private readonly utf16Starts = [0]
  private readonly nonAsciiLines = new Set<number>()
  private previousLine = 0

  constructor(raw: string | Buffer) {
    this.bytes = typeof raw === 'string' ? Buffer.from(raw) : raw
    let extraBytes = 0
    for (let i = 0; i < this.bytes.length; i++) {
      const byte = this.bytes[i]
      if (byte >= 128) this.nonAsciiLines.add(this.starts.length)
      if (byte !== 10) continue
      const start = this.starts[this.starts.length - 1]
      if (this.nonAsciiLines.has(this.starts.length)) {
        extraBytes += i - start - this.bytes.toString('utf8', start, i).length
      }
      this.starts.push(i + 1)
      this.utf16Starts.push(i + 1 - extraBytes)
    }
  }

  lineAt(offset: number): number {
    // AST visitors usually request multiple token positions on consecutive lines.
    const current = this.previousLine
    if (offset >= this.starts[current] && (current + 1 === this.starts.length || offset < this.starts[current + 1])) return current + 1
    if (offset >= this.starts[current + 1] && (current + 2 === this.starts.length || offset < this.starts[current + 2])) {
      this.previousLine++
      return this.previousLine + 1
    }
    let lo = 0
    let hi = this.starts.length - 1
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (this.starts[mid] <= offset) lo = mid + 1
      else hi = mid - 1
    }
    this.previousLine = Math.max(hi, 0)
    return hi + 1
  }

  /** Clang rereads the literal marker spelling in .i/.ii. A normalized
   * path or the physical line of a continued macro can differ from it. */
  presumedSite(map: SourceSegment[], offset: number): { file: string; line: number } | undefined {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= this.bytes.length) return
    const generated = this.lineAt(offset)
    const segment = segmentAt(map, generated)
    if (!segment || segment.origin.system || segment.generatedStartLine < 2) return
    const index = segment.generatedStartLine - 2
    const raw = this.bytes.toString('utf8', this.starts[index], this.starts[index + 1])
    const marker = /^#[ \t]+(\d+)[ \t]+"((?:\\[\\"]|[^"\\\r\n])*)"(?:[ \t]+[1-4])*[ \t]*\r?\n$/.exec(raw)
    if (!marker || Number(marker[1]) !== segment.origin.line) return
    const line = segment.origin.line + generated - segment.generatedStartLine
    const file = decodeMarkerFilename(marker[2])
    if (line > 0 && line <= 2147483647 && file && !file.startsWith('<') && !file.includes('\ufffd')) return { file, line }
  }

  private columnOffset(line: number, offset: number): number {
    const start = this.starts[Math.max(0, line - 1)]
    if (!this.nonAsciiLines.has(line) && offset >= 0) return Math.min(offset, this.bytes.length) - start
    return this.bytes.subarray(start, offset).toString('utf8').length
  }

  location(offset: number): { line: number; column: number } {
    const line = this.lineAt(offset)
    return { line, column: this.columnOffset(line, offset) + 1 }
  }

  /** Convert a Clang byte position to an index in the JavaScript source string. */
  stringOffset(offset: number): number {
    const line = this.lineAt(offset)
    return this.utf16Starts[line - 1] + this.columnOffset(line, offset)
  }
}

/**
 * Keep project code while retaining generated line and column widths.
 * @param text
 * @param map
 * @param sourceFile
 * @returns {string} Project parser input with system declarations masked.
 */
export function projectText(text: string, map: SourceSegment[], sourceFile: string): string {
  const lines = text.split('\n')
  for (const segment of map) {
    if (!segment.origin.system || segment.origin.physicalFile === sourceFile) continue
    for (let i = segment.generatedStartLine - 1; i < segment.generatedEndLine; i++) {
      const line = lines[i]
      lines[i] = line.includes('\r') ? line.replace(/[^\r]/g, ' ') : ' '.repeat(line.length)
    }
  }
  return lines.join('\n')
}
