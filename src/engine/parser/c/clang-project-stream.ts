import { spawn, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { constants } from 'node:buffer'

/** Consume and count stdout with backpressure; report compiler diagnostics and always reap the child. */
export async function runClangStream<T>(
  compiler: string, args: string[], cwd: string, consume: (stream: Readable) => Promise<T>,
  env?: NodeJS.ProcessEnv,
) {
  const child = spawn(compiler, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let errorText = ''
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    errorText = (errorText + chunk).slice(-16384)
  })
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  let bytes = 0
  const counted = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length
      done(null, chunk)
    },
  })
  try {
    const [code, result] = await Promise.all([closed, consume(counted), pipeline(child.stdout, counted)])
    if (code !== 0) throw new Error(`Clang exited with status ${code}`)
    return { result, bytes }
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    throw new Error(`Clang failed for ${args[args.length - 1]}: ${message}
${errorText.trim()}`.trim())
  } finally {
    counted.destroy()
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await closed.catch(() => {})
  }
}

/** Each line is one complete project declaration. The final record checks even an empty TU. */
export async function readClangProjectStream(input: AsyncIterable<Buffer | string>, visit: (node: any, file: string) => void) {
  let began = false
  let ended = false
  let skipped = 0
  let count = 0
  let compactLayouts = 0
  function record(row: any) {
    if (!began && row?.format === 'yasa-project-ast' && [1, 2, 3, 4].includes(row.version)) {
      began = true
    } else if (began && !ended && Array.isArray(row) && row.length === 2 &&
        typeof row[0] === 'string' && typeof row[1]?.kind === 'string') {
      visit(row[1], row[0])
      count++
    } else if (began && !ended && row?.end === count) {
      if (row.skipped !== undefined && (!Number.isSafeInteger(row.skipped) || row.skipped < 0)) throw new Error('Invalid skipped declaration count')
      if (row.compactLayouts !== undefined && (!Number.isSafeInteger(row.compactLayouts) || row.compactLayouts < 0 || row.compactLayouts > count)) throw new Error('Invalid compact layout count')
      skipped = row.skipped ?? 0
      compactLayouts = row.compactLayouts ?? 0
      ended = true
    } else {
      throw new Error('Invalid Clang project AST record')
    }
  }
  let partial: Buffer[] = []
  let length = 0
  function endLine(tail: Buffer) {
    if (partial.length === 0) {
      record(JSON.parse(tail.toString('utf8')))
      return
    }
    partial.push(tail)
    length += tail.length
    if (length < constants.MAX_STRING_LENGTH) {
      record(JSON.parse(Buffer.concat(partial, length).toString('utf8')))
    } else {
      // Very large generated functions can exceed V8's limit for a single string.
      const JsonParser = require('jsonparse')
      const parser = new JsonParser()
      let complete = false
      parser.onValue = function (value: any) {
        if (this.stack.length === 0) {
          if (complete) throw new Error('Multiple Clang project AST records on one line')
          complete = true
          record(value)
        }
      }
      for (const part of partial) parser.write(part)
      if (!complete) throw new Error('Truncated Clang project AST record')
    }
    partial = []
    length = 0
  }
  for await (const chunk of input) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    let start = 0
    for (let end = buf.indexOf(10); end >= 0; end = buf.indexOf(10, start)) {
      endLine(buf.subarray(start, end))
      start = end + 1
    }
    if (start < buf.length) {
      partial.push(buf.subarray(start))
      length += buf.length - start
    }
  }
  if (partial.length) endLine(Buffer.alloc(0))
  if (!ended) throw new Error('Clang project AST stream was incomplete')
  return { skipped, compactLayouts }
}

type ProjectVisit = (node: any, file: string) => void
type NativeResult = { bytes: number; result: Awaited<ReturnType<typeof readClangProjectStream>> }
export type NativeClangRead = (visit: ProjectVisit) => Promise<NativeResult>

export interface ClangProjectDriver {
  request(args: string[], directory: string): NativeClangRead
  compile(args: string[], directory: string, visit: ProjectVisit): Promise<NativeResult>
  fork(): ClangProjectDriver
  close(abort: boolean): Promise<void>
}

/** A sibling driver can reuse its loaded Clang libraries. Match the actual executable first:
 * a wrapper script, different LLVM installation or alternate driver name must retain its own behavior. */
export function openClangProjectDriver(compiler: string, plugin: string, env: NodeJS.ProcessEnv) {
  const executable = path.join(path.dirname(path.resolve(plugin)), 'yasa-clang-driver')
  if (!fs.existsSync(executable)) return undefined
  let command = compiler
  if (!path.isAbsolute(command)) {
    const directories = (env.PATH || '').split(path.delimiter)
    if (command.includes(path.sep) || directories.some(dir => !path.isAbsolute(dir))) return undefined
    command = directories.map(dir => path.join(dir, compiler)).find(file => {
      try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile() } catch { return false }
    }) || ''
  }
  if (!command || path.basename(command) !== 'clang' || !fs.existsSync(command)) return undefined
  const check = spawnSync(executable, ['--compiler-path'], { encoding: 'utf8', timeout: 3000 })
  const builtFor = check.stdout?.trim()
  if (check.status !== 0 || !builtFor || !fs.existsSync(builtFor) ||
      fs.realpathSync(command) !== fs.realpathSync(builtFor)) return undefined

  return spawnClangProjectDriver(executable, command, env)
}

function spawnClangProjectDriver(executable: string, command: string, env: NodeJS.ProcessEnv): ClangProjectDriver {
  const channel = openClangChannel(executable, command, env)
  function request(args: string[], directory: string): NativeClangRead {
    const receive = channel.send(args, directory)
    return (visit) => receive((stream) => readClangProjectStream(stream, visit))
  }
  return {
    request,
    compile: (args, directory, visit) => request(args, directory)(visit),
    fork: () => spawnClangProjectDriver(executable, command, env),
    close: channel.close,
  }
}

/** One in-flight translation unit per process. A NUL terminates its stdout response. */
export function openClangChannel(executable: string, command: string, env: NodeJS.ProcessEnv, flags: string[] = []) {
  // The native driver can delegate an unusual command to the original compiler. Keep
  // both in one process group so cancellation also reaps a blocked compiler.
  const grouped = process.platform !== 'win32'
  const child = spawn(executable, flags, { env, detached: grouped, stdio: ['pipe', 'pipe', 'pipe'] })
  let diagnostics = ''
  child.stderr.setEncoding('utf8').on('data', (part: string) => { diagnostics = (diagnostics + part).slice(-16384) })
  // The exit promise always settles, including an error before the first request.
  const closed = new Promise<string | undefined>(resolve => {
    child.once('error', error => resolve(error.message))
    child.once('close', (code, signal) => resolve(code === 0 ? undefined : String(signal || code)))
  })
  child.stdin.on('error', () => { /* write callback and child exit report the failure */ })
  const output = child.stdout[Symbol.asyncIterator]()
  function stop() {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return
    if (grouped) {
      try { process.kill(-child.pid, 'SIGKILL') } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'EPERM') child.kill('SIGKILL')
        else if (code !== 'ESRCH') throw error
      }
    } else child.kill()
  }
  let active = false
  function send(args: string[], directory: string, snapshot?: boolean) {
    if (active) throw new Error('Clang driver already has an active translation unit')
    active = true
    diagnostics = ''
    const message = JSON.stringify({ directory, argv: [command, ...args], snapshot }) + '\n'
    // Sending now lets Clang parse while the parent consumes an earlier TU. The OS
    // pipe bounds the amount of unread output; consume each driver in request order.
    const sent = new Promise<Error | null | undefined>(resolve => child.stdin.write(message, resolve))
    return async <T>(consume: (stream: AsyncIterable<Buffer>) => Promise<T>) => {
      let bytes = 0
      async function* unitOutput() {
        for (;;) {
          const chunk = await output.next()
          if (chunk.done) throw new Error('Driver stopped before completing the translation unit')
          const data: Buffer = chunk.value
          const end = data.indexOf(0)
          if (end >= 0 && end !== data.length - 1) throw new Error('Unexpected data after a Clang translation unit')
          const payload = end === -1 ? data : data.subarray(0, end)
          bytes += payload.length
          if (payload.length) yield payload
          if (end >= 0) return
        }
      }
      try {
        const writeError = await sent
        if (writeError) throw writeError
        const result = await consume(unitOutput())
        return { bytes, result, diagnostics }
      } catch (error) {
        stop()
        await closed
        throw new Error(`Clang failed for ${args[args.length - 1]}: ${error}\n${diagnostics}`.trim())
      } finally {
        active = false
      }
    }
  }
  return {
    send,
    async close(abort: boolean) {
      if (abort) stop()
      else child.stdin.end()
      const error = await closed
      if (!abort && error) throw new Error(`Clang driver exited with ${error}\n${diagnostics}`.trim())
    },
  }
}
