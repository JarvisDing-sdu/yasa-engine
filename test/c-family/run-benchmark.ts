import { execFile, spawnSync } from 'node:child_process'
import { loadCatalog, reportedCases, score } from './benchmarks/score'
import { promisify } from 'node:util'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { readCompilationDatabase } from '../../src/engine/parser/c-family/compilation-database'
import {
  benchmarkPack,
  benchmarkRules,
  benchmarkSuite,
  cppSuite,
  collectScenarios,
  isApiCase,
  type Suite,
} from './prepare-benchmark'
import { writeReport } from './benchmarks/report'

const engine = path.resolve(__dirname, '../..')
const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'))

// These fixtures have no project toolchain. Prefer the compiler paired with the
// installed helper. The Engine still verifies compatibility for every unit.
async function benchmarkCompiler(): Promise<string> {
  const helper =
    process.env.YASA_NATIVE_CLANG_EXTRACTOR || path.join(engine, 'native/clang-extractor/build/yasa-clang-extractor')
  if (fs.existsSync(helper)) {
    try {
      const { stdout } = await promisify(execFile)(helper, ['--capabilities'], {
        cwd: engine,
        encoding: 'utf8',
        timeout: 5000,
      })
      const { driverPath } = JSON.parse(stdout)
      if (path.isAbsolute(driverPath) && fs.existsSync(driverPath)) return driverPath
    } catch {
      console.warn('Cannot read the native helper toolchain. Using clang from PATH.')
    }
  }
  return 'clang'
}

export function suiteRoot(suite: Suite) {
  if (suite === 'semantics-cases') return fs.realpathSync(path.join(__dirname, 'fixtures/semantics'))
  return fs.realpathSync(path.join(suite === 'sast-c' ? benchmarkSuite : cppSuite, 'case'))
}

/** One domain per scenario, one compile command per source file. */
export async function prepareRun(suite: Suite, output: string, api = false) {
  fs.mkdirSync(output, { recursive: true })
  if (fs.readdirSync(output).length) throw new Error(`Choose an empty output directory: ${output}`)
  const root = suiteRoot(suite)
  const scenarios = collectScenarios(root)
  for (const id of scenarios.keys()) {
    if (isApiCase(suite, id) !== api) scenarios.delete(id)
  }
  if (!scenarios.size) throw new Error('No matching scenarios in ' + root)
  const language = suite === 'sast-cpp' ? 'cpp' : 'c'
  const rules = api ? path.join(engine, 'resource/example-rule-config/rule_config_c_family.json') : benchmarkRules
  // Build flags are fixture inputs, independent of the expected labels and of prior reports.
  const flags: Record<string, string[]> = read(path.join(__dirname, 'config/benchmark-build.json'))
  const sqlite = path.join(engine, 'node_modules/better-sqlite3/deps/sqlite3')
  const includes = fs.existsSync(path.join(sqlite, 'sqlite3.h')) ? ['-isystem', sqlite] : []
  const compiler = await benchmarkCompiler()
  const domains = new Map<string, string>()
  const commands = []
  for (const [id, scenario] of scenarios) {
    for (const file of scenario.files) {
      domains.set(file, id)
      const relative = path.relative(root, file).split(path.sep).join('/')
      const key = suite === 'semantics-cases' ? 'c_semantics/' + relative : relative
      const defines = Object.entries(flags)
        .filter(([pattern]) => (pattern.endsWith('/') ? key.startsWith(pattern) : key === pattern))
        .flatMap(([, options]) => options)
      const args = [compiler, language === 'cpp' ? '-std=c++17' : '-std=gnu11', ...includes, ...defines, '-c', file]
      commands.push({ directory: root, file, arguments: args })
    }
  }
  const database = path.join(output, 'compile_commands.json')
  const profile = path.join(output, 'build-profile.json')
  fs.writeFileSync(database, JSON.stringify(commands, null, 2), { flag: 'wx' })
  const entries = await readCompilationDatabase(database)
  const units = entries.map(({ entryId, sourceFile }) => ({ entryId, domainId: domains.get(sourceFile)! }))
  const profileId = suite + (api ? '-api-v1' : '-markers-v1')
  fs.writeFileSync(profile, JSON.stringify({ version: 1, profileId, units }, null, 2), { flag: 'wx' })
  return {
    root,
    scenarios,
    domains,
    database,
    profile,
    profileId,
    language,
    rules,
    api,
    report: path.join(output, 'report'),
  }
}

export async function runBenchmark(suite: Suite, output: string, api = false) {
  const plan = await prepareRun(suite, output, api)
  const { root, scenarios, domains, database, profile, report } = plan
  const groups =
    api || suite === 'semantics-cases'
      ? [{ category: api ? 'API' : 'Engine 回归', pairs: [], unpaired: [...scenarios.keys()] }]
      : loadCatalog(suite, scenarios.keys())
  console.log(`c-cpp / clang | ${scenarios.size} scenarios | ${domains.size} ${plan.language} units | ${output}`)
  const child = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      'src/main.ts',
      '--language',
      'c-cpp',
      '--astBackend',
      'clang',
      '--sourcePath',
      root,
      '--compileCommands',
      database,
      '--buildProfile',
      profile,
      '--checkerPackIds',
      benchmarkPack,
      '--ruleConfigFile',
      plan.rules,
      '--report',
      report,
    ],
    { cwd: engine, stdio: 'inherit' }
  )

  if (child.error) throw child.error
  if (child.status !== 0 && child.status !== 2) throw new Error(`Engine failed: ${report}`)
  const incomplete = verifyCompletion(plan, child.status === 2)
  const results = read(path.join(report, 'report.sarif')).runs.flatMap((run: any) => run.results)
  if (read(path.join(report, 'scan_summary.json')).findingCount !== results.length) {
    throw new Error(`Unexpected number of results in ${report}`)
  }
  const hits = reportedCases(results, new Set(scenarios.keys()), api)
  const summary = score(groups, hits, incomplete)
  fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify(summary, null, 2))
  return { ...plan, summary }
}

/** Partial output cannot be treated as a set of negative observations. */
export function verifyCompletion(plan: Awaited<ReturnType<typeof prepareRun>>, partial = false) {
  const { report, domains, scenarios } = plan
  const manifest = read(path.join(report, 'analysis-manifest.json'))
  const summary = read(path.join(report, 'scan_summary.json'))
  const incomplete = new Set<string>()
  const pending = new Set(scenarios.keys())
  for (const domain of manifest.domains) {
    if ((!partial && domain.status !== 'complete') || !pending.delete(domain.domainId)) {
      throw new Error(`Incomplete or unknown scenario: ${domain.domainId}`)
    }
    if (domain.status !== 'complete') incomplete.add(domain.domainId)
  }
  let analyzed = 0
  const remaining = new Map(domains)
  for (const unit of manifest.units) {
    if (
      unit.language !== plan.language ||
      (!partial && unit.status !== 'analyzed') ||
      remaining.get(unit.sourceFile) !== unit.domainId ||
      !remaining.delete(unit.sourceFile)
    )
      throw new Error(`Unexpected unit: ${unit.sourceFile}`)
    if (unit.status === 'analyzed') analyzed++
    else incomplete.add(unit.domainId)
  }
  if (
    manifest.status !== (partial ? 'partial' : 'complete') ||
    (partial && (!incomplete.size || manifest.diagnostics?.length)) ||
    manifest.astBackend !== 'clang' ||
    manifest.profileId !== plan.profileId ||
    remaining.size ||
    pending.size ||
    manifest.language !== 'c-cpp' ||
    summary.language !== 'c-cpp' ||
    summary.status !== manifest.status ||
    summary.analyzedUnits !== analyzed
  ) {
    throw new Error(`Incomplete benchmark, refusing to score: ${report}`)
  }
  return incomplete
}

async function main() {
  const args = process.argv.slice(2)
  if (args.length > 1 || args[0]?.startsWith('-')) throw new Error('Usage: npm run test-c-cpp -- [empty-output-dir]')
  const output = args.length ? path.resolve(args[0]) : path.join(__dirname, 'report', 'c-cpp-' + Date.now())
  fs.mkdirSync(output, { recursive: true })
  if (fs.readdirSync(output).length) throw new Error(`Choose an empty output directory: ${output}`)
  const tables = []
  for (const [name, suite, api] of [
    ['sast-c', 'sast-c', false],
    ['sast-cpp', 'sast-cpp', false],
    ['c-api', 'sast-c', true],
  ] as const) {
    const { summary } = await runBenchmark(suite, path.join(output, name), api)
    const { total, pairTotal } = summary
    if (total.incomplete) process.exitCode = 2
    tables.push({ name, summary })
    console.log(
      `${name}: ${summary.cases.length} cases, ${total.incomplete} incomplete, ${summary.pairs.length} pairs, ${pairTotal.passed} passed`
    )
  }
  writeReport(output, tables)
  console.log(path.join(output, 'summary.md'))
}

if (require.main === module)
  main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
