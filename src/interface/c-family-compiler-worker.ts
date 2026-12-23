import { PublishedLayouts } from '../engine/parser/c-family/c-graph-layout'
import { parentPort, workerData } from 'node:worker_threads'
import * as fs from 'node:fs'
import { indexUnitSymbols, resolveLibraryBinding, type FamilySymbol } from '../engine/parser/c-family/symbol-index'
import type { CompilerMessage, CompilerResults, CompilerSettings } from './c-family-compiler-pool'
import { dumpEntry } from './compiler-dump'
import { NativeExtractorSession } from '../engine/parser/c-family/native-extractor'
import { CompilerVersionCache } from '../engine/parser/c-family/compiler-version'
import {
  DependencyDigestCache,
  preprocessUnit,
  type CompilerPreparedUnit,
} from '../engine/parser/c-family/compiler-preprocess'
import { prepareGraphUast, parsePreparedUnit } from '../engine/parser/c-family/c-family-ast-builder'
import retainLibraryBodies from '../engine/parser/c-family/library-bodies'
import { collectRuleEntrypoints, type RuleEntrypoint } from '../engine/parser/c-family/rule-config'

const layouts = new Map<string, PublishedLayouts>()
const settings: CompilerSettings = workerData
const port = parentPort!
const versions = new CompilerVersionCache()
const dependencyCache = new DependencyDigestCache()
const models = new Set(settings.models)
const pending = new Map<string, { unit: CompilerPreparedUnit; symbols: Map<string, FamilySymbol> }>()

// One task at a time per slot. Only a preamble request may interrupt that task.
// The parent owns the files so another slot can reuse a completed prefix.
const native = new NativeExtractorSession(
  settings.mode,
  settings.helper,
  settings.models,
  true,
  {
    async arguments(...args) {
      return new Promise<string[]>((resolve, reject) => {
        port.once('message', (reply) => (reply.error ? reject(new Error(reply.error)) : resolve(reply.args)))
        port.postMessage({ preamble: args })
      })
    },
    close() {},
  },
  settings.graphOnly,
  settings.leanGraph
)

async function run(job: CompilerMessage): Promise<CompilerResults[keyof CompilerResults]> {
  switch (job.action) {
    case 'dump': {
      const [context, database, output] = job.args
      return dumpEntry(context, { database, backend: 'clang', dependencyCache, versions, native }, output)
    }
    case 'prepare': {
      const [context, directory] = job.args
      const unit = await preprocessUnit(
        context,
        directory,
        undefined,
        dependencyCache,
        (prepared, raw, root) => prepareGraphUast(prepared, raw, root, models, settings.budget, true, settings.functionSummaries),
        versions,
        native
      )
      let index
      if (unit.status === 'prepared') {
        if (!unit.libraryBodies) retainLibraryBodies(unit, models)
        const started = Date.now()
        index = indexUnitSymbols(unit)
        if (unit.timings) unit.timings.symbolIndexMs = Date.now() - started
        // After wrapper selection and indexing, only bound positions and
        // global-init diagnostics are used
        // by the private Clang graph handoff. Do not pin per-TU locals or the
        // compiler's constant table while waiting for the other units.
        const metadata = unit.metadata!
        const { symbols } = index
        metadata.declarations = metadata.declarations.filter((d) => symbols.has(d.id))
        metadata.references = metadata.references.filter((r) => symbols.has(r.declarationId))
        metadata.unsupported = metadata.unsupported.filter((u) => u.globalInitializer)
        if (unit.unboundUast || unit.unboundUastFile) {
          unit.nativeConstants = undefined
          unit.nativeUnsupportedConstants = undefined
        }
        pending.set(context.unitId, { unit, symbols })
      }
      // The coordinator only needs link identities and definition checks.
      // Declarations, expression references and the unbound tree stay here.
      return {
        index,
        unit: {
          ...unit,
          text: '',
          metadata: undefined,
          unboundUast: undefined,
          unboundUastFile: undefined,
          nativeConstants: undefined,
          nativeUnsupportedConstants: undefined,
        },
      }
    }
    case 'parse': {
      const [unitId, external, collectEntries] = job.args
      const input = pending.get(unitId)
      if (!input || input.symbols.size !== external.length) throw new Error('Missing compiler bindings for ' + unitId)
      const { unit, symbols } = input
      let i = 0
      for (const symbol of symbols.values()) resolveLibraryBinding(symbol, !!external[i++])
      // Parse requests for a given slot retain profile order. Each domain
      // owns an independent first-definition index, even if jobs interleave.
      const domain = unit.context.domainId
      let published = layouts.get(domain)
      if (!published && settings.functionSummaries) layouts.set(domain, published = new PublishedLayouts())
      const { ast, prepared, ...parsed } = await parsePreparedUnit(
        unit, symbols, 'clang', true, settings.graphCache, settings.functionSummaries, published
      )
      if (ast && parsed.status !== 'failed') published?.publish(ast)
      pending.delete(unitId)
      const entrypoints: RuleEntrypoint[] = []
      if (collectEntries && ast) collectRuleEntrypoints(ast, entrypoints)
      return { parsed, entrypoints, ready: !!ast }
    }
    case 'close':
      await native.close()
      for (const { unit } of pending.values())
        if (unit.unboundUastFile) fs.rmSync(unit.unboundUastFile, { force: true })
      pending.clear()
      return
    default:
      throw new Error('Unsupported compiler worker request')
  }
}

function listen() {
  port.once('message', async (message: CompilerMessage) => {
    try {
      port.postMessage({ result: await run(message) })
    } catch (error) {
      port.postMessage({ error: (error as Error).message || String(error) })
    }
    if (message.action !== 'close') listen()
  })
}
listen()
