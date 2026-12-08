import { spawn } from 'child_process'
import * as path from 'path'
import { createInterface } from 'readline'
import type { BuildContext } from './build-context'
import { compilerArguments } from './compiler-preprocess'
import { safeArguments } from './compiler-export-options'

type Value = number | boolean
export type ConstantResolver = (targets: ReadonlyMap<string, string>) => Promise<Map<string, Value>>

// LLVM integer constants are bit patterns. Use the instantiated C++ type
// to interpret signedness and keep values outside UAST's exact number range unresolved.
function integerValue(type: string, width: number, token: string): Value | undefined {
  if (!Number.isInteger(width) || width < 1 || width > 128 || token.length > 41) return
  const bits = BigInt(token === 'true' ? 1 : token === 'false' ? 0 : token)
  if (type === 'bool') return bits === 0n ? false : bits === 1n ? true : undefined
  const signed = BigInt.asIntN(width, bits)
  const unsigned = BigInt.asUintN(width, bits)
  if (type === 'char' && signed !== unsigned) return
  const value = Number(type.startsWith('unsigned') ? unsigned : signed)
  return Number.isSafeInteger(value) ? value : undefined
}

/** Consume compiler-evaluated values from the same TU as the slim tree. Only a
 * requested specialization can invalidate this TU. The manifest records the
 * native producer; the converter keeps its existing compiler-value schema. */
export function nativeConstantResolver(context: BuildContext, constants: Readonly<Record<string, string | boolean>>,
  unsupported: Readonly<Record<string, string>>): ConstantResolver {
  return async targets => {
    const values = new Map<string, Value>()
    if (!targets.size) return values
    const flags = safeArguments(compilerArguments(context, true).filter(arg => !/^-Werror(?:=.*)?$/.test(arg)))
    if (flags.includes('-coverage')) throw new Error('Native constant lookup requires fallback with coverage')
    for (const [symbol, type] of targets) {
      if (Object.prototype.hasOwnProperty.call(unsupported, symbol)) throw new Error(`Unsupported native constant ${symbol}: ${unsupported[symbol]}`)
      if (!Object.prototype.hasOwnProperty.call(constants, symbol)) throw new Error(`Missing native constant ${symbol}`)
      const token = constants[symbol]
      if (type === 'bool' && typeof token === 'boolean') {
        values.set(symbol, token)
        continue
      }
      if (type === 'bool' || typeof token !== 'string' || !/^-?(?:0|[1-9]\d*)$/.test(token) ||
          token.length > 40 || (token.startsWith('-') && (type.startsWith('unsigned') || type === 'char'))) {
        throw new Error(`Invalid native constant ${symbol} for ${type}`)
      }
      const exact = BigInt(token)
      const value = Number(exact)
      if (!Number.isSafeInteger(value) || BigInt(value) !== exact) throw new Error(`Inexact native constant ${symbol}`)
      values.set(symbol, value)
    }
    return values
  }
}

// The compiler's AST JSON can contain the initializer expression but omit
// its evaluated value. Request storage for unused constants in one IR stream
// per affected unit. Never link, run the program or retain the module.
export function compilerConstantResolver(context: BuildContext, directory: string): ConstantResolver {
  return async targets => {
    const values = new Map<string, Value>()
    if (context.language !== 'cpp' || !targets.size) return values
    let flags: string[]
    try {
      flags = safeArguments(compilerArguments(context, true)).filter(arg => !/^-Werror(?:=.*)?$/.test(arg))
    } catch {
      return values
    }
    // Coverage code generation can create auxiliary files in the project.
    if (flags.includes('-coverage')) return values
    const env = { ...process.env, ...context.environment }
    delete env.DEPENDENCIES_OUTPUT
    delete env.SUNPRO_DEPENDENCIES
    const args = [...flags, '-x', 'c++-cpp-output', '-S', '-emit-llvm', '-Xclang', '-disable-llvm-passes',
      '-femit-all-decls', '-o', '-', path.join(directory, 'unit.ii')]
    const child = spawn(context.argv[0], args, { cwd: context.directory, env,
      stdio: ['ignore', 'pipe', 'ignore'], timeout: Math.min(context.timeoutMs || 20000, 20000), killSignal: 'SIGKILL' })
    return new Promise<Map<string, Value>>(resolve => {
      // Bound total output (and therefore readline's largest possible line).
      let bytes = 0
      let streamFailed = false
      let machOExactNames: Set<string> | undefined
      child.stdout.on('data', (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > 64 * 1024 * 1024) child.kill('SIGKILL')
      })
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
      lines.once('error', () => {
        streamFailed = true
        child.kill('SIGKILL')
      })
      lines.on('line', line => {
        if (line.startsWith('target datalayout = ') && line.includes('-m:o-')) machOExactNames = new Set()
        if (!line.startsWith('@') || line.length > 16384) return
        const separator = line.indexOf(' = ')
        if (separator < 2) return
        const symbol = line.slice(1, separator).replace(/^"([^"\\]+)"$/, '$1')
        // The IR name omits the Mach-O assembler prefix present in Clang's AST.
        // Select the ABI from this module, including when cross-compiling.
        let key = symbol
        if (machOExactNames && symbol.startsWith('__Z') && targets.has(symbol)) {
          machOExactNames.add(symbol)
          values.delete(symbol) // Discard any earlier alias even if this exact value is not representable.
        } else if (machOExactNames && symbol.startsWith('_Z') && !targets.has(symbol)) {
          key = '_' + symbol
          if (machOExactNames.has(key)) return
        }
        const type = targets.get(key)
        if (!type) return
        const match = /^(?:[a-zA-Z_][\w.]* )*constant i(\d+) (-?\d+|true|false)(?:,|$)/.exec(line.slice(separator + 3))
        if (!match) return
        const value = integerValue(type, Number(match[1]), match[2])
        if (value !== undefined) values.set(key, value)
      })
      child.once('error', () => resolve(new Map()))
      child.once('close', code => resolve(code === 0 && !streamFailed && bytes <= 64 * 1024 * 1024 ? values : new Map()))
    })
  }
}
