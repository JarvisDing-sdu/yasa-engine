import * as fs from 'node:fs'
import * as path from 'node:path'
import { loadCatalog } from './benchmarks/score'

const localSuite = path.resolve(__dirname, '../../../workstreams/c-family/yasa-c-extension/benchmark/sast-c')
const linkedSuite = path.join(__dirname, 'benchmarks', 'sast-c')
export const benchmarkSuite = fs.existsSync(path.join(linkedSuite, 'case')) ? linkedSuite : localSuite
export const cppSuite = path.join(__dirname, 'benchmarks', 'sast-cpp')
export const benchmarkRules = path.join(__dirname, 'config/rule_config_xast_c.json')
export const benchmarkPack = 'taint-flow-c-family-default'
export type Suite = 'sast-c' | 'sast-cpp' | 'semantics-cases'

export function isApiCase(suite: Suite, id: string) {
  if (suite === 'semantics-cases') return id.startsWith('real/')
  return suite === 'sast-c' && (id.startsWith('c_semantics/real/') || id.startsWith('real_api/'))
}

/** Expose the local C cases in the same layout as the other language benchmarks. */
export function prepareCBenchmark(source = localSuite): string {
  const origin = path.resolve(source, 'case')
  const target = path.join(linkedSuite, 'case')
  if (!fs.statSync(origin, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Expected a local sast-c directory containing case/: ${origin}`)
  }

  if (fs.lstatSync(target, { throwIfNoEntry: false })) {
    if (fs.realpathSync(target) === fs.realpathSync(origin)) return target
    throw new Error(`Refusing to replace an existing benchmark at ${target}`)
  }
  fs.mkdirSync(path.dirname(target), { recursive: true })
  if (process.platform === 'win32') {
    fs.symlinkSync(origin, target, 'junction')
  } else {
    fs.symlinkSync(path.relative(path.dirname(target), origin), target, 'dir')
  }
  return target
}

/** A labelled directory owns every translation unit below it. */
export function collectScenarios(root: string) {
  const cases = new Map<string, { directory: boolean; files: string[] }>()
  function visit(directory: string, parent?: string): void {
    for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
      const isDir = item.isDirectory()
      if (!isDir && !(item.isFile() && /\.(?:c|cpp)$/.test(item.name))) continue
      const stem = isDir ? item.name : path.parse(item.name).name
      let id = parent
      if (!id && /_[TF]$/.test(stem)) {
        id = path.relative(root, path.join(directory, stem)).split(path.sep).join('/')
        if (cases.has(id)) throw new Error(`Duplicate case: ${id}`)
        cases.set(id, { directory: isDir, files: [] })
      }
      const file = path.join(directory, item.name)
      if (isDir) visit(file, id)
      else if (id) cases.get(id)!.files.push(file)
      else throw new Error(`Source without a case: ${file}`)
    }
  }
  visit(root)
  if (!cases.size) throw new Error(`No cases in ${root}`)
  for (const [id, scenario] of cases) {
    if (!scenario.files.length) throw new Error(`Empty case: ${id}`)
  }
  return cases
}

/** Read only the labelled case tree and its rule metadata. No setup, analysis or scoring. */
export function benchmarkSummary(source = benchmarkSuite): string {
  const rules: { checkerIds: string[] }[] = JSON.parse(fs.readFileSync(benchmarkRules, 'utf8'))
  const ids = new Set(rules.flatMap((rule) => rule.checkerIds))
  function describe(cases: string[]) {
    const positives = cases.filter((id) => id.endsWith('_T')).length
    return `${cases.length} 题（T ${positives}，F ${cases.length - positives}）`
  }
  function overview(suite: 'sast-c' | 'sast-cpp', dir: string) {
    const root = fs.realpathSync(path.join(dir, 'case'))
    const scenarios = collectScenarios(root)
    const markers = [...scenarios.keys()].filter((id) => !isApiCase(suite, id))
    const api = [...scenarios.keys()].filter((id) => isApiCase(suite, id))
    const files = [...scenarios.values()].reduce((n, s) => n + s.files.length, 0)
    const lines = [`${suite} 共 ${scenarios.size} 题，${files} 个源文件  ${root}`]
    if (suite === 'sast-c' && path.resolve(dir) !== path.resolve(benchmarkSuite)) {
      lines.push(`  外部题库  ${describe([...scenarios.keys()])}，未核对仓库配对表`)
      return lines
    }
    const groups = loadCatalog(suite, markers)
    const pairs = groups.reduce((n, g) => n + g.pairs.length, 0)
    lines.push(`  语义  ${describe(markers)}，${groups.length} 类，${pairs} 对，${markers.length - 2 * pairs} 道单题`)
    if (api.length) lines.push(`  API   ${describe(api)}，单独统计，使用默认规则`)
    return lines
  }
  return [
    ...overview('sast-c', source),
    ...overview('sast-cpp', cppSuite),
    `入口  --language c-cpp --astBackend clang --checkerPackIds ${benchmarkPack}`,
    `语义题规则  ${benchmarkRules}`,
    `规则声明的 checkerIds  ${[...ids].join(', ')}`,
    '这里只统计材料和预期标签，未运行 Checker。',
  ].join('\n')
}

if (require.main === module) {
  const [arg, source] = process.argv.slice(2)
  console.log(arg === '--summary' ? benchmarkSummary(source) : prepareCBenchmark(arg))
}
