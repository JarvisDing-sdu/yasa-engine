import * as fs from 'fs'
import * as path from 'path'
import { createHash } from 'crypto'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { ExpandedPreambleCache } from './expanded-preamble'
import { openClangChannel } from '../c/clang-project-stream'
import { parsePosixCommand } from './compilation-database'
import { nativeCompilerAstBudget, preservesNativeIntegers } from './compiler-ast-batches'
import { signedIndexWidth } from './indexed-reference'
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
  streamGraph?: boolean
  compactGraph?: boolean
  dumpMetadata?: boolean
  persistentC?: boolean
  persistentCpp?: boolean
  expandedCppPch?: boolean
  expandedPch?: boolean
  schemaVersion: number
  clangVersion: string
  llvmVersion: string
  target: string
  resourceDir: string
  driverPath: string
}

interface NativeOutput {
  streamedBytes?: number
  usedExpandedPch?: boolean
  dumpTransfer?: boolean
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

type Descriptor = { size: number; sha256: string }

// The file and resident-driver paths must agree on the byte contract, UTF-8
// decoding and integer precision before validating any Clang record.
function decodeArtifact(name: string, bytes: Buffer, digest?: Descriptor): any {
  if (digest && (bytes.length !== digest.size || createHash('sha256').update(bytes).digest('hex') !== digest.sha256))
    throw new Error('Native artifact hash or size mismatch: ' + name)
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  if (name === 'tree.json') return parseNativeAstText(text)
  if (!preservesNativeIntegers(text)) throw new Error('Native artifact requires exact integer fallback: ' + name)
  return JSON.parse(text)
}

function readJson(file: string, digest?: Descriptor): any {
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
    if (fs.fstatSync(fd).size !== bytes.length) throw new Error('Native artifact size changed: ' + path.basename(file))
    return decodeArtifact(path.basename(file), bytes, digest)
  } finally { fs.closeSync(fd) }
}

function validLocation(value: unknown, bytes: number): boolean {
  // Most nodes are plain points. Allocate a worklist only for macro and
  // include origins, still validating nested locations without recursion.
  let todo: unknown[] | undefined
  let loc = value
  for (;;) {
    if (!record(loc)) return false
    const { offset, tokLen, line, col } = loc
    if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) return false
    if (tokLen !== undefined && (!Number.isSafeInteger(tokLen) || tokLen < 0)) return false
    if (line !== undefined && (!Number.isSafeInteger(line) || line < 0)) return false
    if (col !== undefined && (!Number.isSafeInteger(col) || col < 0)) return false
    if (offset !== undefined && offset + (tokLen ?? 0) > bytes) return false
    if (loc.file !== undefined && typeof loc.file !== 'string') return false
    if (loc.spellingLoc !== undefined) (todo ??= []).push(loc.spellingLoc)
    if (loc.expansionLoc !== undefined) (todo ??= []).push(loc.expansionLoc)
    if (loc.includedFrom !== undefined) (todo ??= []).push(loc.includedFrom)
    if (!todo?.length) return true
    loc = todo.pop()
  }
}

// PR #15 encodes a statement start as a byte offset and its end as
// [offset, token length, optional macro flag]. Only a negotiated graph or
// dump transfer may use that representation. Declaration locations stay full.
function validRange(range: any, bytes: number, compact: boolean): boolean {
  if (!record(range)) return false
  const { begin, end } = range
  if (compact && typeof begin === 'number') {
    if (!Number.isSafeInteger(begin) || begin < 0 || begin > bytes) return false
  } else if (!validLocation(begin, bytes)) return false
  if (!compact || !Array.isArray(end)) return validLocation(end, bytes)
  return (
    (end.length === 2 || (end.length === 3 && end[2] === 1)) &&
    Number.isSafeInteger(end[0]) &&
    end[0] >= 0 &&
    Number.isSafeInteger(end[1]) &&
    end[1] >= 0 &&
    end[0] + end[1] <= bytes
  )
}

const foldOperators = new Set('+ - * / % ^ & | = < > << >> += -= *= /= %= ^= &= |= <<= >>= == != <= >= && || , .* ->*'.split(' '))

function validTree(root: unknown, bytes: number, compact: boolean): root is NativeOutput['tree'] {
  if (!record(root) || root.kind !== 'TranslationUnitDecl' || !Array.isArray(root.inner)) return false
  const stack: Array<{ node: unknown; parent?: string }> = [{ node: root }]
  while (stack.length) {
    const { node, parent } = stack.pop()!
    if (!record(node)) return false
    if (node.kind === undefined) {
      if (!Object.keys(node).length) continue // An omitted child, e.g. an empty for-loop clause.
      // Clang represents each _Generic association as a wrapper without a node kind.
      if (
        parent !== 'GenericSelectionExpr' ||
        !['case', 'default'].includes(node.associationKind) ||
        !Array.isArray(node.inner) ||
        !node.inner.length ||
        (node.selected !== undefined && typeof node.selected !== 'boolean') ||
        Object.keys(node).some((k) => !['associationKind', 'selected', 'inner'].includes(k))
      )
        return false
    } else if (typeof node.kind !== 'string' || !node.kind) return false
    if (node.kind === 'YasaVariableArrayBound' && (parent !== 'DeclStmt' ||
        !Number.isSafeInteger(node.dimension) || node.dimension < 0 ||
        !Array.isArray(node.inner) || node.inner.length !== 1 || typeof node.inner[0]?.kind !== 'string' ||
        node.inner[0].kind.endsWith('Decl'))) return false
    if (node.kind === 'DeclStmt' && Array.isArray(node.inner)) {
      // Every extent must precede its own declaration. Validate the group
      // in one pass, including multidimensional arrays and multiple declarators.
      let declaration: string | undefined
      let last = -1
      for (const child of node.inner) {
        if (child?.kind === 'YasaVariableArrayBound') {
          if (typeof child.declarationId !== 'string' || !/^0x[1-9a-f][0-9a-f]*$/.test(child.declarationId) ||
              (declaration && declaration !== child.declarationId) || child.dimension <= last) return false
          declaration = child.declarationId
          last = child.dimension
        } else if (declaration) {
          if (child?.id !== declaration || !['VarDecl','TypedefDecl','TypeAliasDecl'].includes(child.kind)) return false
          declaration = undefined
          last = -1
        }
      }
      if (declaration) return false
    }
    if (node.yasaPackLength !== undefined && (node.kind !== 'SizeOfPackExpr' ||
        !Number.isSafeInteger(node.yasaPackLength) || node.yasaPackLength < 0 || node.yasaPackLength > 0xffffffff))
      return false
    if (node.yasaAnonymousField !== undefined && (node.kind !== 'FieldDecl' || node.yasaAnonymousField !== true ||
        !node.isImplicit || node.name || node.isBitfield || typeof node.id !== 'string' ||
        !/^0x[1-9a-f][0-9a-f]*$/.test(node.id))) return false
    if (node.yasaInitRecord !== undefined && (node.kind !== 'InitListExpr' ||
        typeof node.yasaInitRecord !== 'string' || !/^0x[1-9a-f][0-9a-f]*$/.test(node.yasaInitRecord) ||
        node.yasaInitRecord === node.id)) return false
    if (node.yasaExternalField !== undefined) {
      const f = node.yasaExternalField
      if (node.kind !== 'MemberExpr' || !record(f) || typeof node.referencedMemberDecl !== 'string' ||
          !/^0x[1-9a-f][0-9a-f]*$/.test(node.referencedMemberDecl) ||
          !Number.isSafeInteger(f.begin) || !Number.isSafeInteger(f.nameOffset) ||
          f.begin < 0 || f.begin > f.nameOffset || f.nameOffset >= bytes ||
          (f.slot !== undefined && (node.name || !Number.isSafeInteger(f.slot) || f.slot < 0 || f.slot > 0xffffffff)))
        return false
    }
    if (node.yasaExternalLayout !== undefined) {
      const labels = node.yasaExternalLayout
      if (node.kind !== 'InitListExpr' || !node.yasaInitRecord || !Array.isArray(labels) ||
          !labels.length || !Array.isArray(node.inner) || node.inner.length !== labels.length ||
          labels.some((key, i) => key !== null && !(typeof key === 'string' && key && !/[<>\s\0]/.test(key)) &&
            !(Number.isSafeInteger(key) && key >= 0 && key <= 0xffffffff && (key === i || node.field && labels.length === 1))))
        return false
    }
    if (node.yasaOverrides !== undefined) {
      const ids = node.yasaOverrides
      if (!Array.isArray(ids) || node.kind !== 'CXXMethodDecl' || node.yasaVirtual !== true ||
          typeof node.id !== 'string' || !/^0x[1-9a-f][0-9a-f]*$/.test(node.id) ||
          ids.some(id => typeof id !== 'string' || !/^0x[1-9a-f][0-9a-f]*$/.test(id) || id === node.id) ||
          new Set(ids).size !== ids.length) return false
    }
    if (node.yasaMapKey !== undefined) {
      const key = node.yasaMapKey, ref = node.inner?.[0]?.inner?.[0]?.referencedDecl
      if (!key || typeof key.value !== 'string' || key.value.includes('\0') ||
          node.kind !== 'CXXOperatorCallExpr' || node.valueCategory !== 'lvalue' ||
          typeof key.method !== 'string' || !/^0x[1-9a-f][0-9a-f]*$/.test(key.method) ||
          !Array.isArray(node.inner) || node.inner.length !== 3 ||
          node.inner[0]?.kind !== 'ImplicitCastExpr' || ref?.id !== key.method ||
          ref.kind !== 'CXXMethodDecl' || ref.name !== 'operator[]') return false
    }
    if (node.yasaReturnsLValue !== undefined && (node.kind !== 'CXXMethodDecl' || node.yasaReturnsLValue !== true ||
        node.yasaVirtual !== false || node.isImplicit || node.storageClass === 'static' ||
        typeof node.id !== 'string' || !/^0x[1-9a-f][0-9a-f]*$/.test(node.id) ||
        typeof node.type?.qualType !== 'string')) return false
    if (node.yasaSequenceElement !== undefined && (node.kind !== 'CXXMethodDecl' ||
        !['operator[]', 'at'].includes(node.name) || !['vector', 'array', 'basic_string'].includes(node.yasaSequenceElement) ||
        typeof node.id !== 'string' || !/^0x[1-9a-f][0-9a-f]*$/.test(node.id) || node.yasaVirtual !== false ||
        typeof node.type?.qualType !== 'string')) return false
    if (node.yasaTemplateInstance !== undefined && (!node.id ||
        !['implicit','explicit','undeclared'].includes(node.yasaTemplateInstance) ||
        (node.yasaTemplateInstance === 'undeclared' &&
          (node.kind !== 'ClassTemplateSpecializationDecl' || node.completeDefinition)) ||
        !['ClassTemplateSpecializationDecl','FunctionDecl','CXXMethodDecl','CXXConstructorDecl',
          'CXXConversionDecl','CXXDeductionGuideDecl'].includes(node.kind))) return false
    if (node.yasaUnsignedWidening !== undefined && (node.yasaUnsignedWidening !== true ||
        !node.kind?.endsWith('CastExpr') || node.castKind !== 'IntegralCast' ||
        !Array.isArray(node.inner) || node.inner.length !== 1)) return false
    if (node.yasaFold !== undefined) {
      const fold = node.yasaFold
      if (node.kind !== 'CXXFoldExpr' || !fold || !foldOperators.has(fold.operator) ||
          (fold.direction !== 'left' && fold.direction !== 'right') || !Array.isArray(node.inner) ||
          node.inner.length !== 3 || !node.inner[fold.direction === 'left' ? 2 : 1]?.kind) return false
    }
    if (node.yasaSourceLocation !== undefined) {
      const source = node.yasaSourceLocation
      if (!source || node.kind !== 'SourceLocExpr' || node.valueCategory !== 'prvalue' ||
          node.inner?.length || node.isValueDependent || node.isTypeDependent) return false
      if (source.kind === 'line') {
        if (node.type?.qualType !== 'unsigned int' || !Number.isInteger(source.value) ||
            source.value < 0 || source.value > 0xffffffff) return false
      } else if (!['function','file','basename'].includes(source.kind) || node.type?.qualType !== 'const char *' ||
                 typeof source.value !== 'string') return false
    }
    if (node.yasaTraitResult !== undefined &&
        (node.kind !== 'TypeTraitExpr' || node.type?.qualType !== 'bool' || node.valueCategory !== 'prvalue' ||
          typeof node.yasaTraitResult !== 'boolean' || node.isValueDependent || node.isTypeDependent)) return false
    if (node.yasaSignedCastBits !== undefined && !signedIndexWidth(node)) return false
    if (node.yasaVlaSize !== undefined) {
      if (node.kind !== 'UnaryExprOrTypeTraitExpr' || node.name !== 'sizeof' ||
          !Array.isArray(node.inner) || !node.inner.length ||
          node.inner.some(child => typeof child?.kind !== 'string' || child.kind.endsWith('Decl'))) return false
      if (node.yasaVlaSize === 'type') {
        if (!record(node.argType) || typeof node.argType.qualType !== 'string') return false
      } else if (node.yasaVlaSize !== 'expression' || node.argType !== undefined || node.inner.length !== 1) return false
    }
    if (node.yasaVlaBounds !== undefined && (node.kind !== 'UnaryExprOrTypeTraitExpr' || node.name !== 'sizeof' ||
        !Array.isArray(node.yasaVlaBounds) ||
        node.yasaVlaBounds.some(id => typeof id !== 'string' || !/^0x[1-9a-f][0-9a-f]*$/.test(id)))) return false
    const captures = node.yasaInitCaptures
    if (captures !== undefined) {
      if (node.kind !== 'LambdaExpr' || !Array.isArray(captures) || !Array.isArray(node.inner) ||
          captures.length !== node.inner.filter(child =>
            !['CXXRecordDecl', 'CompoundStmt', 'CoroutineBodyStmt'].includes(child?.kind)).length) return false
      const names = new Set<string>()
      for (const name of captures) {
        if (name === null) continue
        if (typeof name !== 'string' || !name || /[\s\[\],=]/.test(name) || names.has(name)) return false
        names.add(name)
      }
      if (!names.size) return false
    }
    const target = node.yasaDefaultTemplate
    if (target !== undefined && (node.kind !== 'TemplateTemplateParmDecl' || !record(node.defaultArg) ||
        !record(target) || typeof target.declarationId !== 'string' || !/^0x[1-9a-f][0-9a-f]*$/.test(target.declarationId) ||
        !['CXXRecordDecl', 'TypeAliasDecl'].includes(target.kind) ||
        typeof target.qualifiedName !== 'string' || !target.qualifiedName)) return false
    if (node.loc !== undefined && !validLocation(node.loc, bytes)) return false
    if (node.range !== undefined && !validRange(node.range, bytes, compact && !node.kind?.endsWith('Decl'))) return false
    for (const key of ['inner', 'array_filler']) {
      if (node[key] === undefined) continue
      if (!Array.isArray(node[key])) return false
      for (let i = 0; i < node[key].length; ++i) {
        const child = node[key][i]
        // Clang serializes the absent exception declaration of catch (...) as
        // a null Decl, not the empty object emitted for a missing statement.
        if (
          node.kind === 'CXXCatchStmt' &&
          key === 'inner' &&
          i === 0 &&
          node.inner.length === 2 &&
          node.inner[1]?.kind === 'CompoundStmt' &&
          record(child) &&
          child.id === '0x0' &&
          Object.keys(child).length === 1
        )
          continue
        stack.push({ node: child, parent: node.kind })
      }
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

  private idle = new Map<string, Array<ReturnType<typeof openClangChannel>>>()

  private channels = new Set<ReturnType<typeof openClangChannel>>()

  async close(): Promise<void> {
    await Promise.all([...this.channels].map((channel) => channel.close(true)))
    this.channels.clear()
    this.idle.clear()
    this.preambles.close()
  }

  // Keep frontend libraries resident. Never share a CompilerInstance, AST or
  // preprocessor state between requests. argv[0] must preserve clang++ mode.
  private async runInProcess(
    executable: string,
    command: string,
    flags: string[],
    args: string[],
    context: BuildContext,
    env: NodeJS.ProcessEnv,
    payload?: Buffer[],
    snapshot?: boolean,
    dispatched?: () => void
  ) {
    const key = JSON.stringify([
      executable,
      command,
      flags,
      Object.keys(env)
        .sort()
        .map((k) => [k, env[k]]),
    ])
    let idle = this.idle.get(key)
    if (!idle) this.idle.set(key, (idle = []))
    const channel = idle.pop() ?? openClangChannel(executable, command, env, flags)
    this.channels.add(channel)
    const timer = setTimeout(() => {
      void channel.close(true)
    }, context.timeoutMs || 120_000)
    try {
      const receive = channel.send(args, context.directory, snapshot)
      dispatched?.()
      const result = await receive(async (stream) => {
        let length = 0
        for await (const data of stream) {
          if (!payload) throw new Error('Unexpected native helper stdout')
          length += data.length
          if (length > nativeCompilerAstBudget) throw new Error('Native stream exceeds the bounded JSON input budget')
          payload.push(data)
        }
      })
      idle.push(channel)
      return result.diagnostics
    } catch (error) {
      await channel.close(true)
      this.channels.delete(channel)
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  constructor(
    readonly mode: Exclude<NativeMode, 'off'>,
    helper: string | undefined,
    readonly modeled: string[],
    private readonly persistent = false,
    private readonly preambles: Pick<ExpandedPreambleCache, 'arguments' | 'close'> = new ExpandedPreambleCache(),
    readonly graphOnly = false,
    readonly leanGraph = false
  ) {
    this.helper = path.resolve(helper || process.env.YASA_NATIVE_CLANG_EXTRACTOR ||
      path.join(__dirname, '../../../../native/clang-extractor/build/yasa-clang-extractor'))
  }

  private drivers = new Map<string, Promise<boolean>>()
  private snapshotProbe?: Promise<boolean>

  /** Older paired drivers ignore unknown request fields. Probe before spending a preprocessing pass. */
  private supportsSnapshots(env: NodeJS.ProcessEnv): Promise<boolean> {
    const executable = path.join(path.dirname(this.helper), 'yasa-clang-driver')
    return this.snapshotProbe ??= execute(executable, ['--snapshot-version'], { env, timeout: 3000 })
      .then(({ stdout }) => stdout.trim() === '1')
      .catch(() => false)
  }

  /** The same executable as the raw C fast path, only for Clang's -M and -E jobs. */
  async preprocess(
    driver: string,
    args: string[],
    context: BuildContext,
    env: NodeJS.ProcessEnv,
    snapshot?: Buffer[]
  ): Promise<string | undefined> {
    if (!this.persistent || process.platform === 'win32') return
    const executable = path.join(path.dirname(this.helper), 'yasa-clang-driver')
    if (!fs.existsSync(executable)) return
    const key = JSON.stringify([executableStamp(executable).key, executableStamp(driver).key])
    let supported = this.drivers.get(key)
    if (!supported) {
      supported = execute(executable, ['--compiler-path'], { env, timeout: 3000 })
        .then(({ stdout }) => fs.realpathSync.native(stdout.trim()) === fs.realpathSync.native(driver))
        .catch(() => false)
      this.drivers.set(key, supported)
    }
    if (!(await supported)) return
    return this.runInProcess(executable, driver, [], args, context, env, snapshot, snapshot ? true : undefined)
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
    const result = await probe
    const { capabilities } = result
    const persistent = context.language === 'cpp' ? capabilities.persistentCpp : capabilities.persistentC
    const resident = this.persistent && persistent === true && !flags.some(flag => /^-mllvm(?:=|$)/.test(flag))
    const streamGraph = this.leanGraph && this.graphOnly && resident &&
      capabilities.compactGraph === true && capabilities.streamGraph === true
    const singlePass = streamGraph && context.language === 'c' && process.platform !== 'win32' &&
      await this.supportsSnapshots(env)
    return { driver, flags, ...result, resident, streamGraph, singlePass }
  }

  async extract(context: BuildContext, job: Awaited<ReturnType<NativeExtractorSession['preflight']>>, env: NodeJS.ProcessEnv,
    directory: string,
    rawFile: string,
    inputBytes: number,
    inputSha256: string,
    input?: Buffer,
    purpose: 'analysis' | 'dump' = 'analysis',
    dispatched?: () => void
  ): Promise<NativeOutput> {
    const { driver, flags, capabilities, effectiveTarget, resident, streamGraph } = job
    const staging = fs.mkdtempSync(path.join(directory, '.native-'))
    try {
      const models = path.join(directory, 'native-models.txt')
      fs.writeFileSync(models, this.modeled.join('\n') + '\n')
      const supportsPch = context.language === 'cpp' ? capabilities.expandedCppPch : capabilities.expandedPch
      const preamble =
        this.persistent && supportsPch === true && input
          ? await this.preambles.arguments(input, context, driver, flags, env)
          : []
      const compact = this.graphOnly && capabilities.compactGraph === true
      // The dump consumer needs the full tree, but never binds a link domain.
      // An older paired helper simply supplies its complete metadata as before.
      const dump = !this.graphOnly && purpose === 'dump' && capabilities.dumpMetadata === true
      const payload: Buffer[] | undefined = streamGraph ? [] : undefined
      const args = [
        ...(compact ? ['--compact-graph'] : []),
        ...(streamGraph ? ['--stream-graph'] : []),
        ...(dump ? ['--uast-dump'] : []),
        ...preamble,
        '--input',
        rawFile,
        '--output',
        staging,
        '--context',
        path.join(directory, 'context.json'),
        '--source-map', path.join(directory, streamGraph ? 'selection-map.json' : 'source-map.json'), '--driver', driver, '--modeled', models, '--', ...flags]
      fs.writeFileSync(path.join(directory, 'native.argv.json'), JSON.stringify([this.helper, ...args], null, 2))
      try {
        const stderr =
          resident
            ? await this.runInProcess(
                this.helper,
                this.helper,
                [capabilities.persistentCpp ? '--serve' : '--serve-c'],
                args,
                context,
                env,
                payload,
                undefined,
                dispatched
              )
            : (
                await execute(this.helper, args, {
                  cwd: context.directory,
                  env,
                  timeout: context.timeoutMs || 120_000,
                  killSignal: 'SIGKILL',
                  maxBuffer: 4 * 1024 * 1024,
                })
              ).stderr
        fs.writeFileSync(path.join(directory, 'native.stderr'), stderr)
      } catch (error: any) {
        fs.writeFileSync(path.join(directory, 'native.stderr'), nativeFailure(error))
        throw new Error(`Native helper failed (${error.signal || error.code || 'error'}): ${nativeFailure(error)}`)
      }
      const manifest = readJson(path.join(staging, 'manifest.json'))
      const producer = identity(manifest)
      if (streamGraph !== (manifest.streamGraph === true)) throw new Error('Unexpected native stream mode')
      if (compact !== (manifest.graphTransfer === true)) throw new Error('Unexpected native graph transfer format')
      if (dump !== (manifest.dumpTransfer === true)) throw new Error('Unexpected native dump transfer format')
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
      // The existing NUL-framed channel carries one TU at a time. Split the
      // three adjacent JSON payloads by verified byte count, never by newline.
      const frame = payload && (payload.length === 1 ? payload[0] : Buffer.concat(payload))
      if (payload) payload.length = 0
      if (frame && frame.length !== totalBytes) throw new Error('Native stream length mismatch')
      let cursor = 0
      const [tree, metadata, constants] = artifactNames.map((name, i) => {
        const info = descriptors[i]
        if (!frame) return readJson(path.join(staging, name), info)
        const bytes = frame.subarray(cursor, cursor + info.size)
        cursor += info.size
        return decodeArtifact(name, bytes, info)
      })
      if (!validTree(tree, inputBytes, compact || dump) || !metadataIsValid(metadata, inputBytes))
        throw new Error('Invalid native AST or declaration metadata')
      if (!record(constants) || !Object.values(constants).every(v => typeof v === 'boolean' || typeof v === 'string' && /^-?\d+$/.test(v)) ||
          !record(manifest.unsupportedConstants) || !Object.values(manifest.unsupportedConstants).every(v => typeof v === 'string' && v.length))
        throw new Error('Invalid native constexpr map')
      fs.renameSync(staging, path.join(directory, 'native'))
      return {
        tree,
        metadata,
        constants,
        unsupportedConstants: manifest.unsupportedConstants,
        streamedBytes: frame?.length,
        usedExpandedPch: manifest.usedExpandedPch === true,
        dumpTransfer: dump,
      }
    } finally { fs.rmSync(staging, { recursive: true, force: true }) }
  }
}
