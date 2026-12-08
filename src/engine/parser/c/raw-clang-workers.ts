import { spawn, type ChildProcess } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { CompileEntry } from '../c-family/build-context'
import type { ClangProjectDriver, NativeClangRead } from './clang-project-stream'

interface CompilePlan {
  entry: CompileEntry
  args: string[]
  depFile: string
  output?: string
  runNative?: NativeClangRead
  waitMs: number
}

interface OrderedOptions {
  entries: CompileEntry[]
  workers: number
  temporary: string
  compiler: string
  env?: NodeJS.ProcessEnv
  seenFile?: string
  driver?: ClangProjectDriver
  argumentsFor: (entry: CompileEntry, depFile: string, seenFile?: string) => string[]
}

/** Spool stdout directly to disk. A later TU can finish while earlier output is being converted. */
async function compileToFile(
  plan: CompilePlan, output: string, compiler: string, env: NodeJS.ProcessEnv | undefined,
  children: Set<ChildProcess>
): Promise<void> {
  const diagnostics = output + '.stderr'
  const out = fs.openSync(output, 'wx')
  let child: ChildProcess
  try {
    const err = fs.openSync(diagnostics, 'wx')
    try {
      child = spawn(compiler, plan.args, { cwd: plan.entry.directory, env, stdio: ['ignore', out, err] })
    } finally {
      fs.closeSync(err)
    }
  } finally {
    fs.closeSync(out)
  }
  children.add(child)
  try {
    const failure = await new Promise<string | undefined>(resolve => {
      let error: Error | undefined
      child.once('error', cause => { error = cause })
      child.once('close', (code, signal) =>
        resolve(error?.message || signal || (code === 0 ? undefined : 'exit ' + code)))
    })
    if (failure) {
      throw new Error(`Clang failed for ${plan.entry.sourceFile}: ${failure}\n${fs.readFileSync(diagnostics, 'utf8')}`)
    }
  } finally {
    children.delete(child)
  }
}

/**
 * Yield the first TU directly so its header declarations are committed before any
 * speculative compiler starts. Later TUs compile with immutable header snapshots.
 * The consumer still sees database order and updates its global seen file after each TU.
 */
export async function* orderedClangUnits(options: OrderedOptions): AsyncGenerator<CompilePlan> {
  const { entries, workers, temporary, compiler, env, seenFile, argumentsFor } = options
  if (!Number.isSafeInteger(workers) || workers < 1) throw new Error('Clang worker count must be a positive integer')
  const directCount = workers === 1 ? entries.length : Math.min(entries.length, 1)
  for (let index = 0; index < directCount; index++) {
    const entry = entries[index]
    const depFile = path.join(temporary, 'unit.d')
    yield { entry, args: argumentsFor(entry, depFile, seenFile), depFile, waitMs: 0 }
  }
  if (directCount === entries.length) return

  const queue = fs.mkdtempSync(path.join(temporary, 'workers-'))
  const children = new Set<ChildProcess>()
  const drivers: ClangProjectDriver[] = []
  if (options.driver) drivers.push(options.driver)
  let completed = false
  type Outcome = { plan: CompilePlan } | { error: Error }
  const pending = new Map<number, Promise<Outcome>>()
  async function start(index: number): Promise<Outcome> {
    try {
      const entry = entries[index]
      const prefix = path.join(queue, String(index))
      const depFile = prefix + '.d'
      const snapshot = seenFile ? prefix + '.seen' : undefined
      if (seenFile && snapshot) fs.copyFileSync(seenFile, snapshot)
      const args = argumentsFor(entry, depFile, snapshot)
      const plan: CompilePlan = { entry, args, depFile, waitMs: 0 }
      if (options.driver) {
        const slot = (index - directCount) % workers
        const driver = drivers[slot] ?? (drivers[slot] = options.driver.fork())
        plan.runNative = driver.request(args, entry.directory)
        return { plan }
      }
      const output = prefix + '.json'
      plan.output = output
      await compileToFile(plan, output, compiler, env, children)
      return { plan }
    } catch (error) {
      // Hold failures until the consumer reaches them, even if a later TU finishes first.
      return { error: error as Error }
    }
  }

  try {
    let next = directCount
    for (let index = directCount; index < entries.length; index++) {
      const started = performance.now()
      while (next < entries.length && pending.size < workers) {
        pending.set(next, start(next))
        next++
      }
      const outcome = await pending.get(index)!
      if ('error' in outcome) throw outcome.error
      outcome.plan.waitMs = performance.now() - started
      yield outcome.plan
      pending.delete(index)
      // Keep temporary storage bounded by the prefetch window.
      const prefix = path.join(queue, String(index))
      for (const suffix of options.driver ? ['.d', '.seen'] : ['.d', '.json', '.json.stderr', '.seen'])
        fs.rmSync(prefix + suffix, { force: true })
    }
    completed = true
  } finally {
    for (const child of children) child.kill('SIGKILL')
    try {
      // The caller keeps the first driver for the full scan. A failed consumer
      // can leave an unread request on that driver's pipe, so cancel it as well.
      const close = (completed ? drivers.slice(1) : drivers).map(driver => driver.close(!completed))
      await Promise.all([...pending.values(), ...close])
    } finally {
      fs.rmSync(queue, { recursive: true, force: true })
    }
  }
}
