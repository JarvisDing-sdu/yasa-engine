import * as assert from 'node:assert'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'mocha'
import { readCompilationDatabase } from '../../../src/engine/parser/c-family/compilation-database'
import { selectBuildContexts } from '../../../src/engine/parser/c-family/build-selection'
import { benchmarkPack, benchmarkRules, benchmarkSuite, collectScenarios } from '../prepare-benchmark'
import { prepareRun, verifyCompletion } from '../run-benchmark'
import { loadCatalog, reportedCases, score, validateCatalog } from '../benchmarks/score'

describe('c-cpp benchmark entry', function () {
  this.timeout(15000)

  it('uses the same checker ID in the selected pack and the benchmark rules', () => {
    const packs = require('../../../resource/checker/checker-pack-config.json')
    const pack = packs.find((p: { checkerPackId: string }) => p.checkerPackId === benchmarkPack)
    const rules = JSON.parse(fs.readFileSync(benchmarkRules, 'utf8'))
    assert.strictEqual(rules.length, 1)
    const [rule] = rules
    assert.deepStrictEqual(
      Object.values(rule.sources)
        .flat()
        .map((r: any) => r.fsig),
      ['taint_src']
    )
    assert.deepStrictEqual(
      Object.values(rule.sinks)
        .flat()
        .map((r: any) => r.fsig),
      ['taint_sink']
    )
    assert.deepStrictEqual(rule.checkerIds, ['taint_flow_c_cpp_input'])
    assert.ok(pack.checkerIds.includes(rule.checkerIds[0]))
  })

  it('keeps the C API fixtures out of the C and C++ marker catalogs', async function () {
    const output = fs.mkdtempSync(path.join(os.tmpdir(), 'c-cpp catalog-'))
    try {
      const cpp = await prepareRun('sast-cpp', path.join(output, 'cpp'))
      loadCatalog('sast-cpp', cpp.scenarios.keys())
      assert.strictEqual(cpp.language, 'cpp')
      assert.strictEqual(cpp.rules, benchmarkRules)
      if (!fs.existsSync(path.join(benchmarkSuite, 'case'))) return
      const c = await prepareRun('sast-c', path.join(output, 'c'))
      const api = await prepareRun('sast-c', path.join(output, 'api'), true)
      loadCatalog('sast-c', c.scenarios.keys())
      assert.strictEqual(c.rules, cpp.rules)
      assert.notStrictEqual(api.rules, c.rules)
      assert.ok(fs.existsSync(api.rules))
      assert.strictEqual(c.scenarios.size + api.scenarios.size, collectScenarios(c.root).size)
      for (const id of api.scenarios.keys()) assert.ok(!c.scenarios.has(id))
    } finally {
      fs.rmSync(output, { recursive: true, force: true })
    }
  })

  for (const suite of ['sast-c', 'sast-cpp'] as const) {
    it(`checks full pair coverage and matching compiler options in ${suite}`, async function () {
      if (suite === 'sast-c' && !fs.existsSync(path.join(benchmarkSuite, 'case'))) this.skip()
      const output = fs.mkdtempSync(path.join(os.tmpdir(), 'c-cpp pairs-'))
      try {
        const plan = await prepareRun(suite, output)
        const groups = loadCatalog(suite, plan.scenarios.keys())
        const commands: { file: string; arguments: string[] }[] = JSON.parse(fs.readFileSync(plan.database, 'utf8'))
        const flags = new Map(commands.map((cmd) => [cmd.file, JSON.stringify(cmd.arguments.slice(0, -1))]))
        function options(id: string) {
          return plan.scenarios
            .get(id)!
            .files.map((file) => {
              assert.ok(flags.has(file), file)
              return flags.get(file)!
            })
            .sort()
        }
        for (const group of groups) {
          assert.deepStrictEqual(group.unpaired, [], group.category)
          assert.ok(group.pairs.length, group.category)
          for (const { id, positive, negative } of group.pairs) {
            assert.deepStrictEqual(options(positive), options(negative), id)
            if (suite !== 'sast-c') continue
            for (const key of [positive, negative]) {
              const scenario = plan.scenarios.get(key)!
              const file = scenario.directory ? path.join(plan.root, key, 'main.c') : scenario.files[0]
              const source = fs.readFileSync(file, 'utf8')
              assert.strictEqual(source.match(/\breal case = (true|false)/)?.[1], String(key === positive), key)
              assert.strictEqual(source.match(/\bbind_url = (\S+)/)?.[1], key, key)
            }
          }
        }
      } finally {
        fs.rmSync(output, { recursive: true, force: true })
      }
    })
  }

  const pair = { id: 'read', positive: 'read_T', negative: 'read_F', contrast: '所读变量不同' }
  const group = { category: '读取', pairs: [pair], unpaired: ['other_F'] }
  it('rejects missing, duplicated, reversed and unexplained entries', () => {
    const ids = ['read_T', 'read_F', 'other_F']
    validateCatalog([group], ids)
    assert.throws(() => validateCatalog([group], [...ids, 'missing_T']), /Unclassified/)
    assert.throws(() => validateCatalog([{ ...group, unpaired: ['read_T'] }], ids), /reused/)
    for (const bad of [
      { ...pair, positive: 'read_F', negative: 'read_T' },
      { ...pair, contrast: ' ' },
    ]) {
      assert.throws(() => validateCatalog([{ ...group, pairs: [bad] }], ids), /Invalid pair/)
    }
  })

  it('requires both sides to pass and counts unpaired cases only once', () => {
    for (const [expected, hits] of [
      ['passed', ['read_T']],
      ['missed', []],
      ['extra', ['read_T', 'read_F']],
      ['both', ['read_F']],
    ] as const) {
      const report = score([group], new Set(hits), new Set())
      assert.strictEqual(report.pairTotal[expected], 1)
      assert.strictEqual(report.cases.length, 3)
      assert.strictEqual(report.pairs.length, 1)
    }
    const partial = score([group], new Set(['read_T']), new Set(['read_F']))
    assert.strictEqual(partial.pairTotal.incomplete, 1)
    assert.strictEqual(partial.pairTotal.passed, 0)
    assert.strictEqual(partial.total.TN, 1)
    assert.strictEqual(partial.total.incomplete, 1)
    assert.strictEqual(partial.cases.find((row) => row.case === 'read_F')!.detected, null)
  })

  it('counts only the designated marker once and rejects observations from another case', () => {
    const ids = new Set(['read_T', 'read_F'])
    const finding = (domainId: string, sinkRule: string) => ({
      properties: { cFamily: { domainId } },
      sinkInfo: { sinkRule },
    })
    const hit = finding('read_T', 'taint_sink')
    const other = finding('read_F', 'other')
    assert.deepStrictEqual(reportedCases([hit, hit, other], ids, false), new Set(['read_T']))
    assert.deepStrictEqual(reportedCases([other], ids, true), new Set(['read_F']))
    assert.throws(() => reportedCases([finding('outside', 'taint_sink')], ids, false), /outside/)
  })

  it('counts a labelled directory once and keeps headers out of the compilation database', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'c-cpp cases-'))
    try {
      fs.mkdirSync(path.join(root, 'pair_T'))
      for (const name of ['single_F.c', 'pair_T/a.c', 'pair_T/b_F.c', 'pair_T/a.h']) {
        fs.writeFileSync(path.join(root, name), '')
      }
      const cases = collectScenarios(root)
      assert.strictEqual(cases.size, 2)
      assert.strictEqual(cases.get('pair_T')!.files.length, 2)
      assert.strictEqual(cases.get('single_F')!.files.length, 1)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('assigns one domain per case and rejects partial or reused output', async () => {
    const output = fs.mkdtempSync(path.join(os.tmpdir(), 'c-cpp plan-'))
    try {
      const suite = fs.existsSync(benchmarkSuite) ? 'sast-c' : 'semantics-cases'
      const plan = await prepareRun(suite, output)
      const entries = await readCompilationDatabase(plan.database)
      const contexts = selectBuildContexts(entries, JSON.parse(fs.readFileSync(plan.profile, 'utf8')))
      assert.strictEqual(contexts.length, plan.domains.size)
      assert.deepStrictEqual(new Set(contexts.map((c) => c.domainId)), new Set(plan.scenarios.keys()))
      for (const context of contexts) {
        assert.strictEqual(context.language, 'c')
        assert.strictEqual(context.domainId, plan.domains.get(context.sourceFile))
      }
      await assert.rejects(prepareRun(suite, output), /empty output directory/)
      fs.mkdirSync(plan.report)
      fs.writeFileSync(
        path.join(plan.report, 'analysis-manifest.json'),
        JSON.stringify({
          domains: [{ domainId: contexts[0].domainId, status: 'partial' }],
        })
      )
      fs.writeFileSync(path.join(plan.report, 'scan_summary.json'), '{}')
      assert.throws(() => verifyCompletion(plan), /Incomplete or unknown scenario/)
    } finally {
      fs.rmSync(output, { recursive: true, force: true })
    }
  })
})
