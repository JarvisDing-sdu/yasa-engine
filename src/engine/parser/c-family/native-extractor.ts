import * as fs from 'fs'
import * as path from 'path'
import { createHash } from 'crypto'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { parsePosixCommand } from './compilation-database'
import { nativeCompilerAstBudget, preservesNativeIntegers } from './compiler-ast-batches'
import type { AstNode, CompilerMetadata } from './compiler-declarations'
import type { BuildContext } from './build-context'

const execute = promisify(execFile)
const artifactNames = ['tree.json', 'metadata.json', 'constants.json'] as const
export type NativeMode = 'off' | 'auto' | 'required'
export interface FrontendRoute {
  requested: NativeMode
  actual: 'cli' | 'native' | 'cli-fallback' | 'failed'
  reason?: string
  nativeAttemptMs: number
  fallbackMs: number
  totalMs: number
  constantProducer?: 'clang-ast-apvalue'
}

interface Identity {
  schemaVersion: number
  clangVersion: string
  llvmVersion: string
  target: string
  resourceDir: string
  driverPath: string
}

interface NativeOutput {
  tree: { kind: 'TranslationUnitDecl'; inner: AstNode[] }
  metadata: CompilerMetadata
  constants: Record<string, string | boolean>
  unsupportedConstants: Record<string, string>
}

// Declarations are data from the native boundary. Check coordinates against the actual byte
// buffer, before using them for symbol identity, system-body selection, or source mapping.
function record(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function metadataIsValid(value: unknown, bytes: number): value is CompilerMetadata {
  const offset = (x: unknown) => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 && x <= bytes
  const range = (x: unknown) => record(x) && offset(x.begin) && offset(x.end) && x.begin <= x.end
  return record(value) && Array.isArray(value.declarations) && value.declarations.every((d: unknown) =>
    record(d) && ['FunctionDecl', 'VarDecl', 'ParmVarDecl'].includes(d.kind) && typeof d.id === 'string' && !!d.id &&
    typeof d.name === 'string' && typeof d.type === 'string' && offset(d.offset) && range(d.range) &&
    (d.bodyRange === undefined || range(d.bodyRange)) && Array.isArray(d.scopeNames) && d.scopeNames.every((s: unknown) => typeof s === 'string') &&
    ['mangledName', 'previousDecl', 'functionId', 'storage'].every(k => d[k] === undefined || typeof d[k] === 'string') &&
    ['inline', 'template'].every(k => d[k] === undefined || typeof d[k] === 'boolean') &&
    ['C', 'C++'].includes(d.languageLinkage) && typeof d.hasBody === 'boolean') &&
    Array.isArray(value.references) && value.references.every((r: unknown) => record(r) && offset(r.offset) && offset(r.end) &&
      r.offset <= r.end && typeof r.declarationId === 'string' && !!r.declarationId && typeof r.name === 'string') &&
    Array.isArray(value.unsupported) && value.unsupported.every((u: unknown) => record(u) && typeof u.kind === 'string' && offset(u.offset) &&
      (u.type === undefined || typeof u.type === 'string') && (u.globalInitializer === undefined || typeof u.globalInitializer === 'boolean'))
}

/** Keep the legacy numeric representation only when the *actual* JSON integer is exactly representable.
 * Clang can print TemplateArgument.value = -2^63 as an unquoted JSON number. Its binary64 value is exact,
 * although Number.toString() uses a different shortest decimal. Ignore digits embedded in quoted strings.
 */
export function parseNativeAstText(text: string): unknown {
  const tree: unknown = JSON.parse(text)
  if (!/(?:^|[:,\[])\s*-?(?:\d{16}|\d+(?:\.\d+)?[eE][+-]?\d)/.test(text)) return tree
  let wide = false
  for (const match of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    const token = match[0]
    if (token[0] === '"') continue
    const value = Number(token)
    if (!Number.isFinite(value)) throw new Error('Non-finite native AST value')
    if (!Number.isInteger(value) || Number.isSafeInteger(value)) continue
    if (token.length > 311 || !/^-?\d+$/.test(token) || BigInt(value) !== BigInt(token)) {
      throw new Error('Native AST integer cannot be represented exactly')
    }
    wide = true
  }
  if (wide) {
    const pending: unknown[] = [tree]
    while (pending.length) {
      const object = pending.pop()
      if (object === null || typeof object !== 'object') continue
      for (const [key, value] of Object.entries(object)) {
        if (value !== null && typeof value === 'object') pending.push(value)
        else if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value) &&
          !(record(object) && object.kind === 'TemplateArgument' && key === 'value')) {
          throw new Error('Wide integer outside TemplateArgument.value')
        }
      }
    }
  }
  return tree
}

function readJson(file: string, digest?: {size: number; sha256: string}): any {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0))
  try {
    const stat = fs.fstatSync(fd)
    const budget = digest ? nativeCompilerAstBudget : 4 * 1024 * 1024
    if (!stat.isFile() || stat.size < 1 || stat.size > budget) throw new Error('Invalid or oversized native artifact: ' + path.basename(file))
    if (digest && stat.size !== digest.size) throw new Error('Native artifact size mismatch: ' + path.basename(file))
    const bytes = Buffer.allocUnsafe(stat.size)
    let offset = 0
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null)
      if (!count) throw new Error('Truncated native artifact: ' + path.basename(file))
      offset += count
    }
    if (fs.fstatSync(fd).size !== bytes.length || (digest && createHash('sha256').update(bytes).digest('hex') !== digest.sha256))
      throw new Error('Native artifact hash or size mismatch: ' + path.basename(file))
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    if (path.basename(file) === 'tree.json') return parseNativeAstText(text)
    if (!preservesNativeIntegers(text)) throw new Error('Native artifact requires exact integer fallback: ' + path.basename(file))
    return JSON.parse(text)
  } finally { fs.closeSync(fd) }
}

function validLocation(value: unknown, bytes: number): boolean {
  const todo: unknown[] = [value]
  while (todo.length) {
    const loc = todo.pop()
    if (!record(loc)) return false
    for (const key of ['offset', 'tokLen', 'line', 'col']) {
      if (loc[key] !== undefined && (!Number.isSafeInteger(loc[key]) || loc[key] < 0)) return false
    }
    if (loc.offset !== undefined && loc.offset + (loc.tokLen ?? 0) > bytes) return false
    if (loc.file !== undefined && typeof loc.file !== 'string') return false
    for (const key of ['spellingLoc', 'expansionLoc', 'includedFrom']) if (loc[key] !== undefined) todo.push(loc[key])
  }
  return true
}

function validTree(root: unknown, bytes: number): root is NativeOutput['tree'] {
  if (!record(root) || root.kind !== 'TranslationUnitDecl' || !Array.isArray(root.inner)) return false
  const stack: unknown[] = [root]
  while (stack.length) {
    const node = stack.pop()
    if (!record(node)) return false
    if (node.kind === undefined) {
      if (Object.keys(node).length) return false
      continue // Clang uses {} for an omitted child, e.g. an empty for-loop clause.
    }
    if (typeof node.kind !== 'string' || !node.kind) return false
    if (node.loc !== undefined && !validLocation(node.loc, bytes)) return false
    if (node.range !== undefined && (!record(node.range) || !validLocation(node.range.begin, bytes) ||
        !validLocation(node.range.end, bytes))) return false
    for (const key of ['inner', 'array_filler']) {
      if (node[key] === undefined) continue
      if (!Array.isArray(node[key])) return false
      for (const child of node[key]) stack.push(child)
    }
  }
  return true
}

// A native executable may be shared across identical driver contexts. Wrapper scripts
// can consult external state on each call, so they always repeat the handshake.
function executableStamp(file: string): {key: string[]; native: boolean} {
  const fd = fs.openSync(file, 'r')
  try {
    const stat = fs.fstatSync(fd, {bigint: true})
    const magic = Buffer.alloc(4)
    fs.readSync(fd, magic, 0, 4, 0)
    const native = ['7f454c46','feedface','cefaedfe','feedfacf','cffaedfe','cafebabe','bebafeca','cafebabf','bfbafeca'].includes(magic.toString('hex'))
    return {key: [fs.realpathSync.native(file), String(stat.dev), String(stat.ino), String(stat.ctimeNs), String(stat.size)], native}
  } finally { fs.closeSync(fd) }
}

function identity(value: any): Identity {
  if (!record(value) || value.schemaVersion !== 1 ||
      ![value.clangVersion, value.llvmVersion, value.target, value.resourceDir, value.driverPath].every(x => typeof x === 'string' && x.length) ||
      !path.isAbsolute(value.resourceDir) || !path.isAbsolute(value.driverPath) || !/^23\.\d+\.\d+/.test(value.llvmVersion) ||
      /\bclang version (\d+\.\d+\.\d+)/i.exec(value.clangVersion)?.[1] !== /^(\d+\.\d+\.\d+)/.exec(value.llvmVersion)?.[1]) throw new Error('Unsupported native helper capabilities or schema')
  return value as Identity
}

function driverPath(driver: string, cwd: string, env: NodeJS.ProcessEnv): string {
  const dirs = driver.includes('/') ? [''] : (env.PATH ?? '/usr/bin:/bin').split(path.delimiter)
  for (const dir of dirs) {
    const name = dir ? dir + '/' + driver : driver
    const file = path.isAbsolute(name) ? name : cwd + '/' + name
    try {
      fs.accessSync(file, fs.constants.X_OK)
      if (fs.statSync(file).isFile()) return file
    } catch { /* execFile continues the PATH search for an unavailable candidate. */ }
  }
  throw new Error('Compiler driver unavailable: ' + driver)
}

function nativeFailure(error: any): string {
  return String(error?.stderr || error?.message || error).slice(-2000)
}

/** Never publish partially written payloads or hand them to other translation units. */
export class NativeExtractorSession {
  readonly helper: string
  private probes = new Map<string, Promise<{ capabilities: Identity; effectiveTarget: string }>>()

  constructor(readonly mode: Exclude<NativeMode, 'off'>, helper: string | undefined, readonly modeled: string[]) {
    this.helper = path.resolve(helper || process.env.YASA_NATIVE_CLANG_EXTRACTOR ||
      path.join(__dirname, '../../../../native/clang-extractor/build/yasa-clang-extractor'))
  }

  private async compatible(driver: string, compilerId: string, flags: string[], context: BuildContext, env: NodeJS.ProcessEnv) {
    const options = { cwd: context.directory, env, timeout: Math.min(context.timeoutMs || 120_000, 10_000), maxBuffer: 4 * 1024 * 1024 }
    // Check the actual driver job. Darwin's "-dumpmachine" and effective cc1 deployment triples differ.
    const [caps, job] = await Promise.all([
      execute(this.helper, ['--capabilities'], options),
      execute(driver, [...flags, '-fsyntax-only', '-###', '-'], options),
    ])
    const capabilities = identity(JSON.parse(caps.stdout))
    const selected = fs.realpathSync.native(driver)
    if (fs.realpathSync.native(capabilities.driverPath) !== selected) throw new Error('Native helper was built for a different compiler executable')
    const defaultTarget = /^Target:\s*(\S+)\s*$/m.exec(compilerId)?.[1]
    if (compilerId.split(/\r?\n/)[0].trim() !== capabilities.clangVersion || defaultTarget !== capabilities.target)
      throw new Error('Native Clang version or default target mismatch')
    const jobs = job.stderr.split(/\r?\n/).filter(line => /(?:^|\s)"-cc1"(?:\s|$)/.test(line))
    if (jobs.length !== 1) throw new Error('Cannot verify a single compiler frontend job')
    const argv = parsePosixCommand(jobs[0].trim())
    if (!argv[0] || fs.realpathSync.native(argv[0]) !== selected) throw new Error('Compiler wrapper delegates to a different cc1 executable')
    const get = (option: string) => { const i = argv.lastIndexOf(option); return i >= 0 ? argv[i + 1] : undefined }
    const resource = get('-resource-dir')
    const effectiveTarget = get('-triple')
    if (!resource || !effectiveTarget || fs.realpathSync(path.resolve(context.directory, resource)) !== fs.realpathSync(capabilities.resourceDir))
      throw new Error('Native Clang resource directory or target mismatch')
    return { capabilities, effectiveTarget }
  }

  async preflight(context: BuildContext, compilerId: string, semanticArgs: string[], env: NodeJS.ProcessEnv) {
    if (context.argv.some(arg => /^-(?:include-pch|include-pth|fpch-preprocess|fmodule-file|fmodule-map-file)(?:=|$)/.test(arg))) {
      throw new Error('Native extraction does not yet support external PCH/module AST input')
    }
    const driver = driverPath(context.argv[0], context.directory, env)
    const flags = [...semanticArgs.filter(arg => !/^-Werror(?:=.*)?$/.test(arg)), '-x', context.language === 'cpp' ? 'c++-cpp-output' : 'cpp-output']
    const binary = executableStamp(this.helper)
    const compiler = executableStamp(driver)
    if (!compiler.native) throw new Error('Native extraction requires the paired compiler binary, not a driver script')
    const cacheable = binary.native
    const key = JSON.stringify([binary.key, driver, compiler.key, compilerId, context.timeoutMs, context.directory, flags,
      Object.keys(env).sort().map(name => [name, env[name]])])
    let probe = cacheable ? this.probes.get(key) : undefined
    if (!probe) {
      probe = this.compatible(driver, compilerId, flags, context, env)
      if (cacheable) {
        this.probes.set(key, probe)
        void probe.catch(() => this.probes.delete(key))
      }
    }
    return { driver, flags, ...await probe }
  }

  async extract(context: BuildContext, job: Awaited<ReturnType<NativeExtractorSession['preflight']>>, env: NodeJS.ProcessEnv,
    directory: string, rawFile: string, inputBytes: number, inputSha256: string): Promise<NativeOutput> {
    const { driver, flags, capabilities, effectiveTarget } = job
    const staging = fs.mkdtempSync(path.join(directory, '.native-'))
    try {
      const models = path.join(directory, 'native-models.txt')
      fs.writeFileSync(models, this.modeled.join('\n') + '\n')
      const args = ['--input', rawFile, '--output', staging, '--context', path.join(directory, 'context.json'),
        '--source-map', path.join(directory, 'source-map.json'), '--driver', driver, '--modeled', models, '--', ...flags]
      fs.writeFileSync(path.join(directory, 'native.argv.json'), JSON.stringify([this.helper, ...args], null, 2))
      try {
        const output = await execute(this.helper, args, { cwd: context.directory, env, timeout: context.timeoutMs || 120_000, killSignal: 'SIGKILL', maxBuffer: 4*1024*1024 })
        fs.writeFileSync(path.join(directory, 'native.stderr'), output.stderr)
      } catch (error: any) {
        fs.writeFileSync(path.join(directory, 'native.stderr'), nativeFailure(error))
        throw new Error(`Native helper failed (${error.signal || error.code || 'error'}): ${nativeFailure(error)}`)
      }
      const manifest = readJson(path.join(staging, 'manifest.json'))
      const producer = identity(manifest)
      if (producer.clangVersion !== capabilities.clangVersion || producer.llvmVersion !== capabilities.llvmVersion ||
          producer.target !== capabilities.target || producer.driverPath !== capabilities.driverPath || fs.realpathSync(producer.resourceDir) !== fs.realpathSync(capabilities.resourceDir) ||
          manifest.effectiveTarget !== effectiveTarget || manifest.inputBytes !== inputBytes || manifest.inputSha256 !== inputSha256 ||
          manifest.source !== context.sourceFile || manifest.unitId !== context.unitId || manifest.language !== context.language)
        throw new Error('Native manifest compiler, target or translation unit mismatch')
      if (manifest.complete !== true || manifest.status !== 'complete' || !Array.isArray(manifest.unsupportedReasons) ||
          manifest.unsupportedReasons.length || !record(manifest.files)) throw new Error('Native helper reported an incomplete contract')
      let totalBytes = 0
      const descriptors = artifactNames.map(file => {
        const info = manifest.files[file]
        if (!record(info) || !Number.isSafeInteger(info.size) || info.size < 1 || !/^[a-f0-9]{64}$/.test(info.sha256))
          throw new Error('Invalid native file manifest: ' + file)
        totalBytes += info.size
        return {size: info.size as number, sha256: info.sha256 as string}
      })
      if (totalBytes > nativeCompilerAstBudget) throw new Error('Native contract exceeds the bounded JSON input budget')
      const [tree, metadata, constants] = artifactNames.map((name, i) => readJson(path.join(staging, name), descriptors[i]))
      if (!validTree(tree, inputBytes) || !metadataIsValid(metadata, inputBytes))
        throw new Error('Invalid native AST or declaration metadata')
      if (!record(constants) || !Object.values(constants).every(v => typeof v === 'boolean' || typeof v === 'string' && /^-?\d+$/.test(v)) ||
          !record(manifest.unsupportedConstants) || !Object.values(manifest.unsupportedConstants).every(v => typeof v === 'string' && v.length))
        throw new Error('Invalid native constexpr map')
      fs.renameSync(staging, path.join(directory, 'native'))
      return { tree, metadata, constants, unsupportedConstants: manifest.unsupportedConstants }
    } finally { fs.rmSync(staging, { recursive: true, force: true }) }
  }
}
