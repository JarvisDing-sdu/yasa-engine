import * as fs from 'node:fs'
import * as path from 'node:path'
import type { score } from './score'

type Table = { name: string; summary: ReturnType<typeof score> }

const labels: Record<string, string> = {
  'sast-c': 'C 语义',
  'sast-cpp': 'C++ 语义',
  'c-api': 'C API',
  passed: '通过',
  missed: '正例漏报',
  extra: '反例误报',
  both: '正反均错',
  incomplete: '未完成',
  FN: '正例漏报',
  FP: '反例误报',
}

export function writeReport(output: string, tables: Table[]) {
  const totals = tables.map(({ name, summary }) => ({
    name,
    scenarios: summary.cases.length,
    total: summary.total,
    pairs: summary.pairs.length,
    pairTotal: summary.pairTotal,
  }))
  fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify(totals, null, 2))
  const lines = [
    '# C 和 C++ 靶场结果',
    '',
    '每道题只计一次。正例应命中，反例应不命中。两题都完成且都符合预期才算通过一组。',
    '配对题已经包含在单题成绩里。未完成题不计作答对或答错。API 题使用默认规则，独立统计。',
    '',
    '| 题库 | 题数 | 答对 | 正例漏报 | 反例误报 | 未完成 | 配对通过 / 总组数 |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
  ]
  for (const { name, scenarios, total, pairs, pairTotal } of totals) {
    const { TP, FN, TN, FP, incomplete } = total
    const passed = pairs ? `${pairTotal.passed} / ${pairs}` : '—'
    lines.push(
      `| [${labels[name]}](${name}/summary.json) | ${scenarios} | ${TP + TN} | ${FN} | ${FP} | ${incomplete} | ${passed} |`
    )
  }
  for (const { name, summary } of tables) {
    lines.push(
      '',
      `## ${labels[name]}`,
      '',
      `[分析记录](${name}/report/analysis-manifest.json) · [逐题结果](${name}/summary.json)`,
      ''
    )
    for (const row of summary.cases) {
      if (row.outcome !== 'TN' && row.outcome !== 'TP') {
        lines.push(`- ${labels[row.outcome]} · ${row.category} · \`${row.case}\``)
      }
    }
    if (!summary.pairs.length) continue
    lines.push(
      '',
      '| 分类 | 题数 | 未配对题数 | 通过组数 / 总组数 | 未完成组数 |',
      '| --- | ---: | ---: | ---: | ---: |'
    )
    for (const c of summary.categories) {
      lines.push(`| ${c.category} | ${c.scenarios} | ${c.unpaired} | ${c.passed} / ${c.pairs} | ${c.incomplete} |`)
    }
    lines.push(
      '',
      '<details>',
      `<summary>展开 ${summary.pairs.length} 组正负例与关键差异</summary>`,
      '',
      '| 比较内容 | 正例 | 反例 | 结果 |',
      '| --- | --- | --- | --- |'
    )
    for (const p of summary.pairs) {
      lines.push(`| ${p.contrast} | \`${p.positive}\` | \`${p.negative}\` | ${labels[p.outcome]} |`)
    }
    lines.push('', '</details>')
  }
  fs.writeFileSync(path.join(output, 'summary.md'), lines.join('\n') + '\n')
}
