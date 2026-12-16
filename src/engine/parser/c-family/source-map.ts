import * as path from 'path'

export interface SourceOrigin {
  file: string
  line: number
  system: boolean
  physicalFile?: string
}

export interface SourceSegment {
  generatedStartLine: number
  generatedEndLine: number
  origin: SourceOrigin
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

export function decodeLineMarkers(raw: string, cwd: string): { text: string; sourceMap: SourceSegment[] } {
  const lines = raw.split('\n')
  const sourceMap: SourceSegment[] = []
  let physicalFile: string | undefined
  const includeStack: Array<string | undefined> = []
  let current: SourceSegment | undefined
  for (let index = 0; index < lines.length; index++) {
    const marker = /^#\s+(\d+)\s+"((?:\\.|[^"\\])*)"(.*)$/.exec(lines[index])
    if (!marker) continue
    if (current) current.generatedEndLine = index
    const filename: string = decodeMarkerFilename(marker[2])
    const flags = marker[3].trim().split(/\s+/)
    const virtual = filename.startsWith('<')
    const file = virtual ? filename : path.resolve(cwd, filename)
    // Enter/return markers describe the physical include stack even when the
    // return name is virtual (<command-line>) or changed by #line.
    if (flags.includes('1')) {
      includeStack.push(physicalFile)
      if (!virtual) physicalFile = file
    } else if (flags.includes('2')) {
      if (includeStack.length) physicalFile = includeStack.pop()
      else if (!virtual) physicalFile = file
    } else if (!virtual && !physicalFile) physicalFile = file
    current = {
      generatedStartLine: index + 2,
      generatedEndLine: lines.length,
      origin: { file, line: Number(marker[1]), system: virtual || flags.includes('3'), physicalFile },
    }
    sourceMap.push(current)
    lines[index] = lines[index].replace(/[^\r]/g, ' ')
  }
  return { text: lines.join('\n'), sourceMap }
}

/**
 * Compiler line markers do not establish original token columns.
 * @param map
 * @param line
 * @returns {SourceOrigin | null} Original line without an unproven token column.
 */
export function mapOrigin(map: SourceSegment[], line: number): SourceOrigin | null {
  let lo = 0
  let hi = map.length - 1
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2)
    const segment = map[mid]
    if (line < segment.generatedStartLine) hi = mid - 1
    else if (line > segment.generatedEndLine) lo = mid + 1
    else return { ...segment.origin, line: segment.origin.line + line - segment.generatedStartLine }
  }
  return null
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
