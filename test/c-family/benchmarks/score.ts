import * as fs from 'node:fs'
import * as path from 'node:path'

export interface Pair {
  id: string
  positive: string
  negative: string
  contrast: string
}

export interface Category {
  category: string
  pairs: Pair[]
  unpaired: string[]
}

export function loadCatalog(suite: string, ids: Iterable<string>): Category[] {
  const groups: Category[] = JSON.parse(fs.readFileSync(path.join(__dirname, suite, 'catalog.json'), 'utf8'))
  validateCatalog(groups, ids)
  return groups
}

/** Every case belongs to exactly one pair or to a named category's unpaired list. */
export function validateCatalog(groups: Category[], ids: Iterable<string>) {
  const remaining = new Set(ids)
  const pairs = new Set<string>()
  const categories = new Set<string>()
  function take(id: string) {
    if (!remaining.delete(id)) throw new Error(`Unknown or reused case: ${id}`)
  }
  for (const { category, pairs: entries, unpaired } of groups) {
    if (!category.trim() || categories.has(category)) throw new Error(`Invalid category: ${category}`)
    categories.add(category)
    for (const { id, positive, negative, contrast } of entries) {
      if (!id.trim() || pairs.has(id) || !contrast.trim() || !positive.endsWith('_T') || !negative.endsWith('_F')) {
        throw new Error(`Invalid pair: ${id}`)
      }
      pairs.add(id)
      take(positive)
      take(negative)
    }
    unpaired.forEach(take)
  }
  if (remaining.size) throw new Error(`Unclassified cases: ${[...remaining].join(', ')}`)
}

type Finding = { properties?: { cFamily?: { domainId?: string } }; sinkInfo?: { sinkRule?: string } }

/** Only the fixture endpoint counts in the language suite, even if more rules get loaded. */
export function reportedCases(results: Finding[], known: ReadonlySet<string>, api: boolean) {
  const hits = new Set<string>()
  for (const finding of results) {
    const id = finding.properties?.cFamily?.domainId
    if (!id || !known.has(id)) throw new Error(`Result outside selected domain: ${id}`)
    if (!api && !finding.sinkInfo?.sinkRule) throw new Error(`Missing sink identity: ${id}`)
    if (api || finding.sinkInfo?.sinkRule === 'taint_sink') hits.add(id)
  }
  return hits
}

export function score(groups: Category[], hits: Set<string>, incomplete: Set<string>) {
  const total = { TP: 0, FN: 0, TN: 0, FP: 0, incomplete: 0 }
  const pairTotal = { passed: 0, missed: 0, extra: 0, both: 0, incomplete: 0 }
  const cases = []
  const pairs = []
  const categories = []
  for (const group of groups) {
    const { category } = group
    const ids = [...group.pairs.flatMap((p) => [p.positive, p.negative]), ...group.unpaired]
    const counts = { ...pairTotal }
    for (const id of ids) {
      const expected = id.endsWith('_T')
      const detected = incomplete.has(id) ? null : hits.has(id)
      const outcome = detected === null ? 'incomplete' : expected ? (detected ? 'TP' : 'FN') : detected ? 'FP' : 'TN'
      total[outcome]++
      cases.push({ case: id, category, expected, detected, outcome })
    }
    for (const pair of group.pairs) {
      const { positive, negative } = pair
      const missed = !hits.has(positive)
      const extra = hits.has(negative)
      const outcome =
        incomplete.has(positive) || incomplete.has(negative)
          ? 'incomplete'
          : missed
            ? extra
              ? 'both'
              : 'missed'
            : extra
              ? 'extra'
              : 'passed'
      pairTotal[outcome]++
      pairs.push({ ...pair, category, outcome })
    }
    categories.push({
      category,
      scenarios: ids.length,
      unpaired: group.unpaired.length,
      pairs: group.pairs.length,
      passed: pairTotal.passed - counts.passed,
      incomplete: pairTotal.incomplete - counts.incomplete,
    })
  }
  return { total, pairTotal, categories, cases, pairs }
}
