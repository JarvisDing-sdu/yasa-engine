import * as fs from 'fs'
import * as os from 'os'
import { NativeExtractorSession, type NativeMode } from '../engine/parser/c-family/native-extractor'

/** Keep frontend concurrency bounded on large builds and honor explicit overrides. */
export function compilerWorkers(value?: string): number {
  if (value === undefined) return Math.min(6, Math.max(1, os.availableParallelism() - 1))
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n < 1) throw new Error('workerCount must be a positive integer')
  return n
}

/** Both AST export and analysis use the same optional, version-paired Clang helper. */
export function compilerSession(
  mode?: NativeMode,
  helper?: string,
  models: string[] = [],
  graphOnly = false,
  leanGraph = false
): NativeExtractorSession | undefined {
  if (mode === 'off') return
  if (mode !== undefined && mode !== 'auto' && mode !== 'required') throw new Error('Unknown nativeExtractor mode')
  const session = new NativeExtractorSession(mode || 'auto', helper, models, true, undefined, graphOnly, leanGraph)
  if (mode || fs.existsSync(session.helper)) return session
}

/**
 * Isolated compiler tasks never change the old global preprocessor configuration.
 * @param items Selected compilation contexts.
 * @param workers Maximum number of concurrent compiler tasks.
 * @param fn Isolated compiler task.
 * @returns {Promise<U[]>} Results in the original selection order.
 */
export async function parallelMap<T, U>(
  items: T[],
  workers: number,
  fn: (item: T, index: number) => Promise<U>
): Promise<U[]> {
  const results: U[] = new Array(items.length)
  let next = 0
  const completed = await Promise.allSettled(
    Array.from({ length: Math.min(workers, items.length) }, async () => {
      for (;;) {
        const index = next++
        if (index >= items.length) return
        // eslint-disable-next-line no-await-in-loop -- Each pool slot must finish its task before claiming another to enforce the worker limit.
        results[index] = await fn(items[index], index)
      }
    })
  )
  // Other slots may still own native processes or a PCH when a slot throws.
  const failed = completed.find((result) => result.status === 'rejected')
  if (failed?.status === 'rejected') throw failed.reason
  return results
}
