import * as fs from 'node:fs'
import type { Command, OptionValues } from 'commander'
import { compilerWorkers } from './c-family-compiler'
import { backendWorkerCount, CFamilyProjectAnalyzer, type CFamilyRequest } from './c-family-runner'

/**
 * Add build-specific options to the Engine command. Each domain worker receives
 * the common options through initAnalyzer with its own isolated configuration.
 * @param program Shared Engine CLI.
 * @param compilerDump Permit exporting a single translation unit without a link profile.
 */
export function addCfamilyOptions(program: Command, compilerDump: boolean): void {
  program
    .optionsGroup('C/C++ 构建配置')
    .option('--compileCommands <file>', '编译数据库 compile_commands.json')
    .option('--buildProfile <file>', '选择编译单元及链接域的构建配置')
    .option('--astBackend <backend>', 'UAST 前端 tree-sitter 或 clang（默认）')
    .option('--nativeExtractor <mode>', '原生 Clang 提取模式 off、auto 或 required')
    .option('--nativeExtractorPath <file>', '与 Clang 版本匹配的原生提取程序')
  if (compilerDump) {
    program
      .option('--cAstBackend <backend>', '旧版 AST 导出前端')
      .option('--cCompileCommands <file>', '旧版 AST 导出编译数据库')
      .option('--cCompileEntry <id>', '待导出的编译单元 ID')
    return
  }
  program
    .option('--backendWorkers <number>', '后端并行度', '1')
    .option('--leanGraph', '精简原生 Clang 建图的中间文件')
    .option('--functionSummaries', '兼容旧命令，等价于 --cgAlgo SUMMARY')
    .option('--cacheDir <path>', '缓存 Clang 调用图及各编译单元的 UAST')
    .option('--callgraphOnly', '仅构建完整调用图')
    .option('--graphFormat <format>', '调用图格式 standard 或 domains')
}

/**
 * Validate the explicitly selected checkers before inferring a default scan.
 * @param options Values from the common CLI parser.
 * @returns {object} Whether the user requested the graph and/or additional checks.
 */
function checkerSelection(options: OptionValues) {
  if (options.checkerPackIds && options.checkerPackIds !== 'taint-flow-c-family-default')
    throw new Error('Use the C-family checker pack')
  const ids: string[] = options.checkerIds?.split(',') ?? []
  if (ids.some((id) => id !== 'callgraph' && id !== 'taint_flow_c_cpp_input'))
    throw new Error('Mixed scanning supports taint_flow_c_cpp_input with optional callgraph')
  const hasOtherCheckers = Boolean(options.checkerPackIds || ids.includes('taint_flow_c_cpp_input'))
  if (hasOtherCheckers && (options.functionSummaries || options.cgAlgo === 'SUMMARY' || options.callgraphOnly))
    throw new Error('--cgAlgo SUMMARY, --functionSummaries and --callgraphOnly support only the callgraph checker')
  return { explicitGraph: ids.includes('callgraph'), hasOtherCheckers }
}

/**
 * Preserve the mixed CLI's combined scan unless graph-only analysis was requested.
 * @param options Values from the common CLI parser.
 * @returns {Partial<CFamilyRequest>} The graph and entry point selections for a domain worker.
 */
function graphOptions(options: OptionValues): Partial<CFamilyRequest> {
  const { explicitGraph, hasOtherCheckers } = checkerSelection(options)
  const fullGraph = !options.dumpCG && (explicitGraph || options.dumpAllCG)
  const callgraphOnly = Boolean(
    options.callgraphOnly ||
    (!hasOtherCheckers && fullGraph && (explicitGraph || options.language !== 'c-cpp' || options.cgAlgo !== undefined))
  )
  return {
    callgraphOnly,
    dumpCG: options.dumpCG,
    entryGraphOnly: Boolean(options.dumpCG && !hasOtherCheckers),
    dumpAllCG: Boolean(options.dumpAllCG || fullGraph || callgraphOnly),
  }
}

/**
 * Resolve a build request without touching the report directory or Engine globals.
 * @param directory Default project path supplied by the SDK.
 * @param options Parsed Engine options, before modifying global Engine state.
 * @returns {CFamilyProjectAnalyzer} A build coordinator for the selected project.
 */
export function initCfamilyProject(directory: string | null, options: OptionValues): CFamilyProjectAnalyzer {
  if (!['c', 'cpp', 'c-cpp'].includes(options.language))
    throw new Error('Build inputs require --language c, cpp or c-cpp')
  const sourcePath = options.sourcePath || directory
  if (!sourcePath || !fs.statSync(sourcePath).isDirectory())
    throw new Error('Mixed scanning requires a source directory')
  if (!options.compileCommands || !options.buildProfile)
    throw new Error('Expected --compileCommands <file> and --buildProfile <file>')
  if (!options.report) throw new Error('Missing required --report <directory>')
  if (options.analyzer && options.analyzer !== 'CFamilyAnalyzer')
    throw new Error('C/C++ build profiles require --analyzer CFamilyAnalyzer')
  const astBackend = options.astBackend ?? 'clang'
  if (!['tree-sitter', 'clang'].includes(astBackend)) throw new Error('Unknown --astBackend')
  if (options.entrypointMode && !['BOTH', 'SELF_COLLECT', 'ONLY_CUSTOM'].includes(options.entrypointMode))
    throw new Error('Unknown --entrypointMode')
  return new CFamilyProjectAnalyzer({
    language: options.language,
    sourcePath,
    compileCommands: options.compileCommands,
    buildProfile: options.buildProfile,
    workers: compilerWorkers(options.workerCount === '0' ? undefined : options.workerCount),
    backendWorkers: backendWorkerCount(Number(options.backendWorkers)),
    cacheDir: options.cacheDir,
    leanGraph: options.leanGraph,
    cgAlgo: options.cgAlgo,
    graphFormat: options.graphFormat,
    functionSummaries: options.functionSummaries,
    reportDir: options.report,
    ruleConfigFile: options.ruleConfigFile,
    astBackend,
    nativeExtractor: options.nativeExtractor,
    nativeExtractorPath: options.nativeExtractorPath,
    entrypointMode: options.entrypointMode,
    enablePerformanceLogging: options.enablePerformanceLogging,
    ...graphOptions(options),
  })
}
