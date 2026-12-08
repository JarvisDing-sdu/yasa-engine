import { constants } from 'node:buffer'
import { Readable } from 'node:stream'

type Select = (header: any, owner: string | undefined) => boolean
type Visit = (node: any, owner: string | undefined) => void

/** Match the file-elision rules used by Clang's JSON source locations. */
class Locations {
  private file?: string

  private location(value: any): string | undefined {
    if (!value) return undefined
    if (value.spellingLoc) this.location(value.spellingLoc)
    if (value.expansionLoc) return this.location(value.expansionLoc)
    if (value.file) this.file = value.file
    return Number.isInteger(value.offset) ? this.file : undefined
  }

  header(node: any) {
    const owner = this.location(node.loc)
    const begin = this.location(node.range?.begin)
    this.location(node.range?.end)
    return owner || begin
  }

  descendants(node: any): void {
    for (const children of [node.array_filler, node.inner]) {
      if (!children) continue
      for (const child of children) {
        this.header(child)
        this.descendants(child)
      }
    }
  }
}

async function parseStream(source: AsyncIterable<string>, translationUnit: boolean, visit: (node: any) => void) {
  const JsonParser = require('jsonparse')
  const parser = new JsonParser()
  let complete = false
  let previous: number | undefined
  const onToken = parser.onToken
  parser.onToken = function(token: number, value: unknown) {
    const { LEFT_BRACE, RIGHT_BRACE, RIGHT_BRACKET, COMMA, COLON } = JsonParser.C
    if (complete || (previous === undefined && token !== LEFT_BRACE) ||
      ((token === RIGHT_BRACE || token === RIGHT_BRACKET) && (previous === COMMA || previous === COLON))) {
      throw new Error('Invalid Clang AST JSON')
    }
    previous = token
    onToken.call(this, token, value)
  }
  parser.onValue = function(value: any) {
    if (this.stack.length === 0) {
      if (translationUnit) {
        if (value.kind !== 'TranslationUnitDecl' || !Array.isArray(value.inner)) throw new Error('Unexpected Clang AST root')
      } else visit(value)
      complete = true
    } else if (translationUnit && this.stack.length === 2 && this.stack[1].key === 'inner' && typeof this.key === 'number') {
      visit(value)
      delete this.value[this.key]
    }
  }
  for await (const chunk of source) parser.write(chunk)
  if (!complete) throw new Error('Truncated Clang AST')
}

async function* withPrefix(prefix: string, iterator: AsyncIterator<string>) {
  yield prefix
  for (;;) {
    const next = await iterator.next()
    if (next.done) return
    yield next.value
  }
}

const rootInner = '\n  "inner": ['
const endDecl = '\n    }'
const childProperty = /,\n      "(?:array_filler|inner)": \[/
const fileProperties = /"includedFrom":\s*\{\s*"file":|"file":/g

/** An includedFrom file describes the includer, not a change of physical location. */
function mayChangeFile(declaration: string, from: number) {
  fileProperties.lastIndex = from
  let match: RegExpExecArray | null
  while ((match = fileProperties.exec(declaration))) {
    if (match[0] === '"file":') return true
  }
  return false
}

/** Drop formatting from large declarations, preserving literal strings and UTF-8 characters. */
function trimDeepIndent(text: string): string {
  return text.replace(/\n {8,}/g, '\n')
}

/**
 * Visit Clang declarations in compiler order. Normal Clang output has one object per
 * four-space-indented closing brace; literal strings contain no unescaped line breaks.
 * Compact or differently formatted input uses a regular streaming JSON parser.
 */
export async function readClangDeclarations(input: Readable, select: Select, visit: Visit): Promise<void> {
  input.setEncoding('utf8')
  const iterator = input[Symbol.asyncIterator]() as AsyncIterator<string>
  const locations = new Locations()
  const full = (node: any) => {
    const owner = locations.header(node)
    locations.descendants(node)
    if (select(node, owner)) visit(node, owner)
  }

  let prefix = ''
  while (prefix.length < 8192 && !prefix.includes(rootInner + '\n    {')) {
    const next = await iterator.next()
    if (next.done) break
    prefix += next.value
  }
  const root = prefix.indexOf(rootInner + '\n    {')
  if (root < 0) {
    await parseStream(withPrefix(prefix, iterator), true, full)
    return
  }
  const envelope = JSON.parse(prefix.slice(0, root) + '"inner":[]}')
  if (envelope.kind !== 'TranslationUnitDecl') throw new Error('Unexpected Clang AST root')

  function consume(declaration: string) {
    const children = childProperty.exec(declaration)
    if (!children) { full(JSON.parse(declaration)); return }
    const header = JSON.parse(declaration.slice(0, children.index) + '}')
    const owner = locations.header(header)
    const selected = select(header, owner)
    const changesFile = mayChangeFile(declaration, children.index)
    if (!selected && !changesFile) return
    const node = JSON.parse(declaration)
    if (changesFile) locations.descendants(node)
    if (selected) visit(node, owner)
  }

  let parts: string[] = []
  let size = 0
  let compact = false
  let first = true
  function append(part: string) {
    if (!part) return
    if (!compact && size + part.length > 8 * 1024 * 1024) {
      parts = parts.map(trimDeepIndent)
      size = parts.reduce((total, value) => total + value.length, 0)
      compact = true
    }
    const value = compact ? trimDeepIndent(part) : part
    parts.push(value)
    size += value.length
  }

  let overlap = ''
  for await (const chunk of withPrefix(prefix.slice(root + rootInner.length), iterator)) {
    const text = overlap + chunk
    let begin = 0
    let close: number
    while ((close = text.indexOf(endDecl, begin)) >= 0) {
      close += endDecl.length
      append(text.slice(begin, close))
      const separator = first ? /^\s*\{/ : /^\s*,\s*\{/
      // At most one delimiter fragment can precede the beginning of a declaration.
      let opening = ''
      let head = 0
      while (head < parts.length && !opening.includes('{')) opening += parts[head++]
      if (!separator.test(opening)) throw new Error('Invalid Clang declaration separator')
      parts = [opening.slice(opening.indexOf('{')), ...parts.slice(head)]
      if (size < constants.MAX_STRING_LENGTH) consume(parts.join(''))
      else await parseStream(Readable.from(parts), false, full)
      parts = []
      size = 0
      compact = false
      first = false
      begin = close
    }
    // Keep a suffix only if it could be a split delimiter.
    const keep = Math.max(begin, text.length - endDecl.length + 1)
    append(text.slice(begin, keep))
    overlap = text.slice(keep)
  }
  append(overlap)
  if (size > 128 || !/^\s*\]\s*\}\s*$/.test(parts.join(''))) throw new Error('Truncated Clang AST')
}
