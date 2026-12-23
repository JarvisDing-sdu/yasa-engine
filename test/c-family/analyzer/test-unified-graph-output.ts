import * as assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { writeCfamilyGraph } from '../../../src/interface/c-family-graph-output'

function domain(profileId: string, domainId: string) {
  const source = 'caller'
  const target = 'local "target"\n[helper.c : 1_3]'
  const edge = source + '->' + target + '@loc:main.c:2:4'
  return {
    profileId,
    domainId,
    graph: {
      nodes: {
        [source]: { id: source, fullName: source },
        [target]: { id: target, fullName: 'helper.local', funcDef: { name: 'local' } },
      },
      edges: {
        [edge]: {
          id: edge,
          sourceNodeId: source,
          targetNodeId: target,
          callSite: { loc: { sourcefile: 'main.c', start: { line: 2, column: 4 } } },
          callSiteNodehash: 'same-call-site',
        },
      },
    },
  }
}

describe('C-family Engine call graph output', () => {
  let root: string
  let filename: string
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-graph-output-'))
    filename = path.join(root, 'callgraph.json')
  })
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

  const read = () => JSON.parse(fs.readFileSync(filename, 'utf8'))

  it('preserves the Engine node and edge identities for a single domain', () => {
    const app = domain('debug', 'app')
    writeCfamilyGraph(filename, [app], 'standard')
    assert.deepEqual(read(), app.graph)
  })

  it('keeps the same source compiled in separate programs disconnected', () => {
    const domains = [domain('a:b', 'c'), domain('a', 'b:c'), domain('a', 'b:c"\n程序')]
    const before = JSON.stringify(domains)
    writeCfamilyGraph(filename, domains, 'standard')
    const { nodes, edges } = read()
    assert.equal(Object.keys(nodes).length, 6)
    assert.equal(Object.keys(edges).length, 3)
    assert.deepEqual(Object.keys(edges).map(key => edges[key].domainId), domains.map(d => d.domainId))
    for (const [key, node] of Object.entries<any>(nodes)) assert.equal(node.id, key)
    for (const [key, edge] of Object.entries<any>(edges)) {
      assert.equal(edge.id, key)
      assert.equal(edge.callSiteNodehash, 'same-call-site')
      assert.equal(edge.callSite.loc.start.line, 2)
      assert.equal(nodes[edge.sourceNodeId].fullName, 'caller')
      assert.equal(nodes[edge.targetNodeId].funcDef.name, 'local')
      for (const endpoint of [edge.sourceNodeId, edge.targetNodeId]) {
        assert.equal(nodes[endpoint].domainId, edge.domainId)
        assert.equal(nodes[endpoint].profileId, edge.profileId)
      }
    }
    assert.equal(JSON.stringify(domains), before)
  })

  it('supports empty reports and empty sections between domains', () => {
    writeCfamilyGraph(filename, [], 'standard')
    assert.deepEqual(read(), { nodes: {}, edges: {} })
    const empty = { profileId: 'app', domainId: 'other', graph: { nodes: {}, edges: {} } }
    writeCfamilyGraph(filename, [empty, domain('app', 'main')], 'standard')
    assert.equal(Object.keys(read().edges).length, 1)
  })

  it('keeps dictionary separators after flushing a large record', () => {
    const large = domain('debug', 'large')
    const name = '示'.repeat(1024 * 1024)
    large.graph.nodes.caller.fullName = name
    writeCfamilyGraph(filename, [large, domain('debug', 'other')], 'standard')
    const { nodes, edges } = read()
    assert.equal(Object.keys(nodes).length, 4)
    assert.equal(Object.keys(edges).length, 2)
    assert.equal(nodes[Object.values<any>(edges)[0].sourceNodeId].fullName, name)
  })

  it('preserves legacy output byte for byte', () => {
    const domains = [domain('debug', 'app'), domain('debug', 'test')]
    writeCfamilyGraph(filename, domains, 'domains')
    assert.equal(fs.readFileSync(filename, 'utf8'), JSON.stringify({ domains }))
  })

  it('rejects a duplicated profile/domain pair instead of overwriting entries', () => {
    const app = domain('debug', 'app')
    assert.throws(() => writeCfamilyGraph(filename, [app, app], 'standard'), /Duplicate/)
  })
})
