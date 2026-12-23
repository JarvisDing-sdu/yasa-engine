import * as fs from 'fs'
import { on } from 'events'
import { workerData, isMainThread } from 'worker_threads'
import { FunctionPool, FunctionShard } from './c-family-function-workers'
import { readyUnits } from '../engine/parser/c-family/unit-stream'

const Config = require('../config')
const ExceptionHandler = require('../engine/analyzer/common/exception-handler')
const { execute } = require('./starter')

/**
 * Analyze one link domain in an isolated configuration process.
 */
async function run(): Promise<void> {
  const request = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
  // Preserve the algorithm when replaying a previously recorded worker job.
  request.cgAlgo ??= request.functionSummaries ? 'SUMMARY' : 'DEFAULT'
  if (request.dependencyFiles !== undefined) {
    const files = request.dependencyFiles.map((file: string) => ({ file }))
    for (const unit of request.units) {
      unit.dependencies = unit.dependencies.map((index: number) => {
        if (!Number.isSafeInteger(index) || !files[index]) throw new Error('Invalid graph dependency index')
        return files[index]
      })
    }
  }
  Config.cFamilyUnits = request.units
  Config.cFamilyLeanGraph = request.callgraphOnly === true && request.leanGraph === true
  if (process.argv[3] === '--stream-units') Config.cFamilyReadyUnits = readyUnits(request.units, process.stdin)
  Config.cFamilyProgressFile = require('path').join(require('path').dirname(process.argv[2]), 'analysis-progress.jsonl')
  const callgraphOnly = request.callgraphOnly === true && request.dumpAllCG
  const args = [
    '--sourcePath',
    request.sourcePath,
    '--language',
    'cpp',
    '--analyzer',
    'CFamilyAnalyzer',
    '--cgAlgo',
    request.cgAlgo,
    '--ruleConfigFile',
    request.ruleConfigFile,
    '--report',
    request.reportDir,
  ]
  if (request.entrypointMode) args.push('--entrypointMode', request.entrypointMode)
  if (request.enablePerformanceLogging) args.push('--enablePerformanceLogging')
  if (request.graphEntryNames) Config.cFamilyGraphEntryNames = request.graphEntryNames
  if (callgraphOnly || request.graphEntryNames) {
    args.push(request.dumpCG ? '--dumpCG' : '--dumpAllCG', '--checkerIds', 'callgraph')
  } else {
    args.push(
      '--checkerPackIds',
      'taint-flow-c-family-default',
      '--taintTraceOutputStrategy',
      'full',
      ...(request.dumpAllCG || request.dumpCG
        ? [request.dumpCG ? '--dumpCG' : '--dumpAllCG', '--checkerIds', 'callgraph,taint_flow_c_cpp_input']
        : [])
    )
  }
  let pool: FunctionPool | undefined
  try {
    if (request.cgAlgo === 'SUMMARY') {
      if (!callgraphOnly || !Config.cFamilyLeanGraph || !request.units.every((u: any) => u.graphTransfer && u.language === 'c'))
        throw new Error('--cgAlgo SUMMARY requires a lean C call graph job')
      Config.cFamilySummaryWorkers = request.functionWorkers ?? 1
    } else if (callgraphOnly && Config.cFamilyLeanGraph && Number.isSafeInteger(request.functionWorkers) &&
        request.functionWorkers > 1 && request.units.every((u: any) => u.graphTransfer && u.language === 'c')) {
      pool = new FunctionPool(__filename, request, args)
      Config.cFamilyRootExecutor = pool
      Config.cFamilyReadyUnits = pool.publish(Config.cFamilyReadyUnits ?? request.units)
    }
    await execute(null, args)
  } finally {
    await pool?.close()
  }
  fs.writeFileSync(
    require('path').join(request.reportDir, 'worker-state.json'),
    JSON.stringify({
      exceptionCount: Math.max(
        ExceptionHandler.getTotalErrorCount(),
        Object.values(ExceptionHandler.getErrorStats()).reduce((sum: number, count) => sum + Number(count), 0)
      ),
      ...Config.cFamilyCompletion,
      functionSummaries: Config.cFamilySummaryStats,
      functionWorkers: pool?.summary(),
    })
  )
}

async function runShard(): Promise<void> {
  const { args, slot, done, port, rank, stride } = workerData
  let status = -1
  try {
    const shard = new FunctionShard(rank, stride, workerData.gate)
    Config.cFamilyRootExecutor = shard
    Config.cFamilyLeanGraph = true
    const messages = on(port, 'message')
    Config.cFamilyUnits = workerData.units
    Config.cFamilyReadyUnits = (async function* () {
      while (true) {
        const { value: [unit] } = await messages.next()
        if (unit === null) return
        yield unit
      }
    })()
    args[args.indexOf('--report') + 1] += '-functions-' + slot
    const analyzer = await require('./starter').initAnalyzer(null, args)
    await analyzer.preProcess(Config.maindir)
    const { value: [headers] } = await messages.next()
    shard.link(headers, analyzer)
    require('../checker/common/full-callgraph-file-entrypoint').makeFullCallGraph(analyzer)
    if (ExceptionHandler.getTotalErrorCount() ||
        Object.values(ExceptionHandler.getErrorStats()).some(count => Number(count) > 0))
      throw new Error('Function shard failed')
    port.postMessage(shard.batch)
    status = 1
  } finally {
    Atomics.store(done, 0, status)
    Atomics.notify(done, 0)
    port.close()
  }
}

;(isMainThread ? run() : runShard()).catch((error) => {
  console.error(error)
  process.exitCode = 1
})
