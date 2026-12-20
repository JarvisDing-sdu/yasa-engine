import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { devNull } from 'node:os'
import { promisify } from 'node:util'
import { compilerArguments, type CompilerPreparedUnit } from './compiler-preprocess'
import { safeArguments } from './compiler-export-options'
import { executableKey } from './compiler-version'

/** Values are in target bytes, never the host runtime's pointer or word size. */
export type ScalarLayout = { bits: number; unsignedChar: boolean; bytes: ReadonlyMap<string, number> }
const execute = promisify(execFile)
const queries = new Map<string, Promise<ScalarLayout | undefined>>()

export function parseScalarLayout(text: string): ScalarLayout | undefined {
  const macros = new Map<string, number>()
  for (const [, name, value] of text.matchAll(/^#define (__\w+__) (\d+)$/gm)) {
    if (macros.has(name)) return
    macros.set(name, Number(value))
  }
  const bits = macros.get('__CHAR_BIT__')
  if (macros.get('__clang__') !== 1 || (bits !== 8 && bits !== 16)) return
  const bytes = new Map<string, number>([['char',1], ['unsigned char',1], ['signed char',1]])
  for (const [type, macro, width] of [
    ['short','SHORT','SHRT'], ['int','INT','INT'], ['long','LONG','LONG'], ['long long','LONG_LONG','LLONG'],
    ['float','FLOAT'], ['double','DOUBLE'], ['long double','LONG_DOUBLE'],
  ]) {
    const size = macros.get('__SIZEOF_' + macro + '__')
    if (!size || size > 16) return
    if (width) {
      if (size * bits !== macros.get('__' + width + '_WIDTH__')) return
      bytes.set('unsigned ' + type, size)
    }
    bytes.set(type, size)
  }
  return { bits, bytes, unsignedChar: macros.get('__CHAR_UNSIGNED__') === 1 }
}

/** Probe an empty input once per driver and target. Never replay includes,
 * source files or user definitions, which can redefine the builtin macros.
 * Unknown flags, wrappers, missing metadata or a failed probe mean no proof. */
export async function scalarLayoutFor(unit: CompilerPreparedUnit): Promise<ScalarLayout | undefined> {
  const { context } = unit
  const [driver] = context.argv
  const env = { ...process.env, ...context.environment }
  try {
    if (env.CCC_OVERRIDE_OPTIONS || !/clang version/i.test(unit.compilerId)) return
    const binary = executableKey(driver, context.directory, env)
    if (!binary) return
    const flags = safeArguments(compilerArguments(context, true))
    const target: string[] = []
    for (let i = 0; i < flags.length; ++i) {
      const arg = flags[i]
      if (['-target', '--target', '-arch'].includes(arg)) target.push(arg, flags[++i])
      else if (/^(?:--target=.+|-m(?:32|64)|-march=native|-f(?:un)?signed-char)$/.test(arg)) target.push(arg)
    }
    const args = [...target, '-x', context.language === 'cpp' ? 'c++' : 'c', '-E', '-dM', devNull]
    const cwd = context.directory
    const timeout = Math.min(context.timeoutMs || 120000, 5000)
    const key = createHash('sha256').update(JSON.stringify([driver, binary, cwd, unit.compilerId,
      args, timeout, Object.entries(env).sort(([a],[b]) => a.localeCompare(b))])).digest('hex')
    const previous = queries.get(key)
    if (previous) return previous
    if (queries.size >= 32) queries.delete(queries.keys().next().value!)
    const probe = execute(driver, args, { env, cwd, timeout, maxBuffer: 1024 * 1024 })
      .then(({ stdout }) => parseScalarLayout(stdout)).catch(() => undefined)
    queries.set(key, probe)
    const layout = await probe
    if (!layout && queries.get(key) === probe) queries.delete(key)
    return layout
  } catch {
    return undefined
  }
}
