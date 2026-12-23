import * as fs from 'node:fs'

export type CFamilyGraphFormat = 'standard' | 'domains'
type LinkGraph = { profileId: string; domainId: string; graph: any }

/**
 * Write a disjoint union of the domain dictionaries one section at a time.
 * @param fd Open output descriptor.
 * @param domains Mapped worker results in build profile order.
 * @param prefixes Unique namespace of each program.
 * @param section Engine graph dictionary being written.
 */
function writeSection(fd: number, domains: LinkGraph[], prefixes: string[], section: 'nodes' | 'edges'): void {
  let buffer = section === 'nodes' ? '{"nodes":{' : '},"edges":{'
  let separator = ''
  for (const [index, { profileId, domainId, graph }] of domains.entries()) {
    const prefix = prefixes[index]
    const entries = graph[section]
    for (const key of Object.keys(entries)) {
      const id = prefix + key
      const item = { ...entries[key], id, profileId, domainId }
      if (section === 'edges') {
        item.sourceNodeId = prefix + item.sourceNodeId
        item.targetNodeId = prefix + item.targetNodeId
      }
      buffer += `${separator}${JSON.stringify(id)}:${JSON.stringify(item)}`
      separator = ','
      if (buffer.length >= 1024 * 1024) {
        fs.writeFileSync(fd, buffer)
        buffer = ''
      }
    }
  }
  if (buffer) fs.writeFileSync(fd, buffer)
}

/**
 * Write an Engine callgraph, or the original per-domain envelope for legacy clients.
 * @param filename Destination callgraph.json.
 * @param domains Mapped worker results in build profile order.
 * @param format Output contract selected by the caller.
 */
export function writeCfamilyGraph(filename: string, domains: LinkGraph[], format: CFamilyGraphFormat): void {
  if (format === 'domains' || domains.length <= 1) {
    const report = format === 'domains' ? { domains } : (domains[0]?.graph ?? { nodes: {}, edges: {} })
    fs.writeFileSync(filename, JSON.stringify(report))
    return
  }

  // The same translation unit can belong to several programs. Qualify both
  // dictionaries with a collision-free prefix, even when IDs contain delimiters.
  const prefixes = domains.map(({ profileId, domainId }) => `${JSON.stringify([profileId, domainId])}:`)
  if (new Set(prefixes).size !== domains.length) throw new Error('Duplicate call graph link domain')

  // Keep the serialized buffer bounded without mutating IDs in the cache.
  const fd = fs.openSync(filename, 'w')
  try {
    writeSection(fd, domains, prefixes, 'nodes')
    writeSection(fd, domains, prefixes, 'edges')
    fs.writeFileSync(fd, '}}')
  } finally {
    fs.closeSync(fd)
  }
}
