import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { BuildContext } from './build-context'

const execute = promisify(execFile)

// Align the first token without moving any program token to a different source
// line or column. This lets imported declarations use the current TU's offsets.
export function alignHeaderOffsets(raw: string): string {
  const first = /^(?!#)[^\S\r\n]*[^\s#]/m.exec(raw)
  const newline = raw.indexOf('\n')
  if (!first || newline < 0 || !raw.startsWith('# ') || first.index <= newline || first.index > 65536) return raw
  const padding = (4096 - (Buffer.byteLength(raw.slice(0, first.index)) % 4096)) % 4096
  return raw.slice(0, newline) + ' '.repeat(padding) + raw.slice(newline)
}

type HeaderRange = { start: number; body: number; end: number }

// A standalone PCH is imported before the TU's declarations. An inner header
// can start the PCH only when its ancestors contributed no tokens or pragmas.
function expandedHeaderRanges(raw: Buffer): HeaderRange[] {
  const stack: { start: number; body: number; eligible: boolean }[] = []
  const ranges: HeaderRange[] = []
  let clean = true
  let pos = 0
  let diagnostics = 0
  let visibility = 0
  const rawLiteral = raw.indexOf('R"')
  const limit = Math.min(raw.length, 8 * 1024 * 1024, rawLiteral < 0 ? raw.length : rawLiteral)
  while (pos < limit) {
    const end = raw.indexOf(10, pos)
    if (end < 0 || end >= limit) break
    const line = raw.toString('utf8', pos, end).trimEnd()
    const marker = /^# \d+ "([^"\\]*)"(?: ([1234](?: [1234])*))?$/.exec(line)
    if (marker) {
      const flags = (marker[2] || '').split(' ')
      if (flags.includes('1')) stack.push({ start: pos, body: end + 1, eligible: clean && path.isAbsolute(marker[1]) })
      if (flags.includes('2')) {
        const closed = stack.pop()
        if (closed?.eligible && !diagnostics && !visibility && pos - closed.body >= 32768)
          ranges.push({ start: closed.start, body: closed.body, end: pos })
      }
    } else if (line.trim()) {
      clean = false
      if (line.startsWith('#')) {
        if (/^#pragma (?:GCC|clang) diagnostic push$/.test(line)) diagnostics++
        else if (/^#pragma (?:GCC|clang) diagnostic pop$/.test(line) && diagnostics) diagnostics--
        else if (/^#pragma GCC visibility push\((hidden|default|protected|internal)\)$/.test(line)) visibility++
        else if (line === '#pragma GCC visibility pop' && visibility) visibility--
        else if (
          !/^#pragma (?:GCC|clang) diagnostic (ignored|warning|error) "/.test(line) &&
          !/^#pragma GCC unroll [0-9]+$/.test(line)
        )
          break
      }
    }
    if (!clean && !stack.some((h) => h.eligible)) break
    if (clean) pos = end + 1
    else {
      const nextMarker = raw.indexOf('\n#', end)
      if (nextMarker < 0) break
      pos = nextMarker + 1
    }
  }
  return ranges.reverse()
}

/** Store a PCH only on a repeated, byte-identical expanded header with the same compile context. */
export class ExpandedPreambleCache {
  private directory?: string

  private entries = new Map<string, Promise<string | undefined> | undefined>()

  private allocated = 0

  async arguments(raw: Buffer, context: BuildContext, driver: string, flags: string[], env: NodeJS.ProcessEnv) {
    // Comments retained by -C/-CC can contain lines resembling a marker.
    // External modules, include overlays and driver response files own their state.
    if (context.argv.some((arg) => /^(?:-C{1,2}$|-Wp,|-Xpreprocessor$|-ivfsoverlay|-fmodule|@)/.test(arg))) return []
    const ranges = expandedHeaderRanges(raw)
    if (!ranges.length) return []
    const config = JSON.stringify([context.language, driver, flags, context.directory, env])
    let selected: { range: HeaderRange; digest: string } | undefined
    for (const range of ranges) {
      // Only source positions and identical expanded header bytes enter the
      // cache key. Empty outer include scaffolding has no declarations to import.
      const digest = createHash('sha256')
        .update(config)
        .update(String(range.start))
        .update(raw.subarray(range.start, range.end))
        .digest('hex')
      if (this.entries.has(digest)) {
        selected ??= { range, digest }
      } else if (this.entries.size < 4096) this.entries.set(digest, undefined)
    }
    if (!selected) return []
    const { range: h, digest } = selected
    let job = this.entries.get(digest)
    if (!job) {
      if (this.allocated >= 32) return []
      this.allocated++
      this.directory ??= fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-expanded-pch-'))
      const file = path.join(this.directory, digest + (context.language === 'cpp' ? '.ii' : '.i'))
      const prefix = Buffer.from(raw.subarray(0, h.end))
      prefix.fill(32, 0, h.start)
      fs.writeFileSync(file, prefix)
      job = execute(driver, [...flags, '-Xclang', '-emit-pch', '-c', file, '-o', file + '.pch'], {
        cwd: context.directory,
        env,
        timeout: context.timeoutMs || 120000,
        maxBuffer: 4 * 1024 * 1024,
      }).then(
        () => file,
        () => undefined
      )
      this.entries.set(digest, job)
    }
    const file = await job
    return file ? ['--pch-prefix', file, '--pch-body', String(h.body), '--pch-end', String(h.end)] : []
  }

  close() {
    if (this.directory) fs.rmSync(this.directory, { recursive: true, force: true })
  }
}
