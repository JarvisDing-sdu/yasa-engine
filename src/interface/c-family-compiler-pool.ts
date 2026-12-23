import { Worker } from 'node:worker_threads'
import * as path from 'node:path'
import type { BuildContext } from '../engine/parser/c-family/build-context'
import type { CompilerPreparedUnit } from '../engine/parser/c-family/compiler-preprocess'
import type { FamilyParsedUnit } from '../engine/parser/c-family/c-family-ast-builder'
import type { NativeExtractorSession } from '../engine/parser/c-family/native-extractor'
import type { FamilySymbol, UnitSymbolIndex } from '../engine/parser/c-family/symbol-index'
import type { RuleEntrypoint } from '../engine/parser/c-family/rule-config'
import { ExpandedPreambleCache } from '../engine/parser/c-family/expanded-preamble'
import type { dumpEntry } from './compiler-dump'

export interface CompilerSettings {
  mode: NativeExtractorSession['mode']
  helper: string
  models: string[]
  budget: number
  graphOnly: boolean
  graphCache: boolean
  leanGraph: boolean
  functionSummaries: boolean
}

export interface CompilerActions {
  prepare: [BuildContext, string]
  parse: [string, Uint8Array, boolean]
  dump: [BuildContext, string, string]
  close: []
}
export interface CompilerResults {
  prepare: { unit: CompilerPreparedUnit; index?: UnitSymbolIndex }
  parse: { parsed: Omit<FamilyParsedUnit, 'prepared' | 'ast'>; ready: boolean; entrypoints: RuleEntrypoint[] }
  dump: Awaited<ReturnType<typeof dumpEntry>>
  close: void
}
export type CompilerMessage = {
  [K in keyof CompilerActions]: { action: K; args: CompilerActions[K] }
}[keyof CompilerActions]

/** Each compiler worker owns its Clang processes and unbound UASTs. A TU
 * returns to that worker for binding, after the domain index has been built. */
class CompilerSlot {
  private worker: Worker

  private failed?: Error

  private active?: { resolve: (result: any) => void; reject: (error: Error) => void }

  private tail = Promise.resolve()

  constructor(settings: CompilerSettings, cache: ExpandedPreambleCache) {
    const extension = path.extname(__filename)
    this.worker = new Worker(path.join(__dirname, 'c-family-compiler-worker' + extension), {
      workerData: settings,
      ...(extension === '.ts' ? { execArgv: ['--require', 'tsx/cjs'] } : {}),
    })
    const fail = (error: Error) => {
      this.failed = error
      this.active?.reject(error)
      this.active = undefined
    }
    this.worker.on('error', fail)
    this.worker.on('exit', (code) => fail(new Error('Compiler worker exited (' + code + ')')))
    this.worker.on('message', (message) => {
      if (message.preamble) {
        // The expanded bytes and environment, not the source filename, decide
        // whether concurrent requests may share a PCH.
        const [bytes, context, driver, flags, env] = message.preamble
        void cache
          .arguments(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), context, driver, flags, env)
          .then(
            (args) => this.worker.postMessage({ args }),
            (error) => this.worker.postMessage({ error: String(error) })
          )
        return
      }
      if (message.error) this.active?.reject(new Error(message.error))
      else this.active?.resolve(message.result)
      this.active = undefined
    })
  }

  request<K extends keyof CompilerActions>(action: K, ...args: CompilerActions[K]): Promise<CompilerResults[K]> {
    const pending = this.tail.then(
      () =>
        new Promise<CompilerResults[K]>((resolve, reject) => {
          if (this.failed) {
            reject(this.failed)
            return
          }
          this.active = { resolve, reject }
          this.worker.postMessage({ action, args })
        })
    )
    this.tail = pending.then(
      () => {},
      () => {}
    )
    return pending
  }

  async close(): Promise<void> {
    try {
      if (!this.failed) await this.request('close')
    } finally {
      await this.worker.terminate()
    }
  }
}

/** Use threads for sufficiently large native jobs. Small or CLI-only runs
 * use the same compiler functions locally without thread startup overhead. */
export class CompilerPool {
  readonly indexes = new Map<string, UnitSymbolIndex>()

  private cache = new ExpandedPreambleCache()

  private closing?: Promise<void>

  private slots: CompilerSlot[] = []

  private owners = new Map<string, CompilerSlot>()

  private load = new Map<CompilerSlot, number>()

  static create(native: NativeExtractorSession | undefined, workers: number, units: number, graphCache = false, functionSummaries = false): CompilerPool | undefined {
    if (!native || (!graphCache && (workers < 2 || units < 4))) return
    const count = Math.min(workers, units)
    const pool = new CompilerPool()
    // Bound *all* pending translation units together. Reserve most free RAM
    // for Clang, other processes and the analysis worker. Older Node versions
    // retain the original 768 MiB upper bound.
    const mib = 1024 * 1024
    const available = process.availableMemory?.() ?? 4 * 768 * mib
    const budget = Math.floor(Math.min(2560 * mib, available / 4) / count)
    for (let i = 0; i < count; ++i) {
      const slot = new CompilerSlot(
        {
          mode: native.mode,
          helper: native.helper,
          models: native.modeled,
          budget,
          graphOnly: native.graphOnly,
          leanGraph: native.leanGraph,
          graphCache,
          functionSummaries,
        },
        pool.cache
      )
      pool.slots.push(slot)
      pool.load.set(slot, 0)
    }
    return pool
  }

  private acquire() {
    const slot = this.slots.reduce((best, next) => (this.load.get(next)! < this.load.get(best)! ? next : best))
    this.load.set(slot, this.load.get(slot)! + 1)
    return slot
  }

  async prepare(context: BuildContext, directory: string) {
    const slot = this.acquire()
    try {
      const { unit, index } = await slot.request('prepare', context, directory)
      if (index) {
        this.owners.set(context.unitId, slot)
        this.indexes.set(context.unitId, index)
      }
      return unit
    } finally {
      this.load.set(slot, this.load.get(slot)! - 1)
    }
  }

  async parse(unitId: string, symbols: Map<string, FamilySymbol>, collectEntries: boolean) {
    try {
      // Structured clone preserves Map order. The only late binding decision
      // is whether a library candidate has a project definition in this domain.
      const external = new Uint8Array(symbols.size)
      let i = 0
      for (const symbol of symbols.values()) external[i++] = Number(symbol.library)
      return await this.owners.get(unitId)!.request('parse', unitId, external, collectEntries)
    } finally {
      // All prepare requests finish before the first parse. Once the last
      // owner is done the graph worker no longer competes with Clang for RAM.
      this.owners.delete(unitId)
      if (!this.owners.size) await this.close()
    }
  }

  async dump(context: BuildContext, database: string, output: string) {
    const slot = this.acquire()
    try {
      return await slot.request('dump', context, database, output)
    } finally {
      this.load.set(slot, this.load.get(slot)! - 1)
    }
  }

  close(): Promise<void> {
    this.closing ??= Promise.allSettled(this.slots.map((slot) => slot.close())).then(() => this.cache.close())
    return this.closing
  }
}
