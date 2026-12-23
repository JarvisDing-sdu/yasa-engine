import { MessageChannel, MessagePort, receiveMessageOnPort, threadId, Worker } from 'worker_threads'
import { performance } from 'perf_hooks'
import { availableParallelism } from 'os'
import { FunctionValue } from '../engine/analyzer/common/value/function'
import { graphHasFunctionDefinition } from '../util/graph'

const { Graph } = require('../util/graph')

type Site = [string, number, number, number, number]
interface Root {
  hash: string
  uuid: string
  required: Array<[string, string, string]>
  sites: Site[]
  nodes: any[]
  edges: any[]
}
interface Stats {
  threadId: number
  startedMs: number
  finishedMs: number
  executed: number
  committed: number
  instructions: number
  calls?: number
  interpretMs: number
  waitMs: number
}
interface Batch { roots: Root[]; stats: Stats }
const now = () => performance.timeOrigin + performance.now()
function stats(): Stats {
  return { threadId, startedMs: 0, finishedMs: 0, executed: 0, committed: 0, instructions: 0, interpretMs: 0, waitMs: 0 }
}

function interpret(stats: Stats, run: () => void): void {
  const start = now()
  if (!stats.executed) stats.startedMs = start
  run()
  stats.executed++
  stats.finishedMs = now()
  stats.interpretMs += stats.finishedMs - start
}

// With fewer units than threads each replica sees the same ordered roots.
// Give the primary a contiguous prefix so it can compute while peers run.
function partition(index: number, total: number, slots: number): number {
  return Math.min(slots - 1, Math.floor(index * slots / Math.max(1, total)))
}

// A root has no actual arguments. Admit only local computation and direct
// compiler-bound C calls. In particular a store through a pointer can update
// graphOutputs, and a callback or an address argument needs the domain index.
function independent(node: any, functions: Map<string, any> | undefined, required: Set<string>, direct = false): boolean {
  if (!node || typeof node !== 'object') return true
  if (Array.isArray(node)) return node.every(child => independent(child, functions, required))
  const symbol = node._meta?.cFamilySymbol
  // References taken as values, e.g. passing &fn, need the domain's
  // callback state even if the enclosing call itself is direct.
  if (symbol && (!direct || symbol.kind !== 'function')) return false
  switch (node.type) {
    case 'FunctionDefinition':
    case 'ClassDefinition':
    case 'NewExpression':
    case 'ImportExpression':
      return false
    case 'VariableDeclaration':
      if (node._meta?.storage?.length) return false
      break
    case 'AssignmentExpression':
      if (node.left?.type !== 'Identifier' && node.left?.type !== 'MemberAccess') return false
      break
    case 'UnaryExpression':
      if ((node.operator === '++' || node.operator === '--') && node.argument?.type !== 'Identifier') return false
      break
    case 'CallExpression': {
      const ref = node.callee?._meta?.cFamilySymbol
      if (!ref && node.callee?.type === 'Identifier' && ['sizeof', 'sizeof...', 'alignof', '_Alignof', '__alignof__', 'offsetof', '__builtin_types_compatible_p'].includes(node.callee.name)) break
      if (node.callee?.type !== 'Identifier' || ref?.kind !== 'function' || ref.library) return false
      if (!functions) {
        required.add(ref.key)
        break
      }
      const callee = functions.get(ref.key)
      if (!callee || callee.runtime?.execute || callee.overloaded?.length > 1) return false
      required.add(callee.uuid)
      break
    }
  }
  for (const key in node) {
    if (key === '_meta' || key === 'parent' || key === 'loc') continue
    if (!independent(node[key], functions, required, key === 'callee' && node.type === 'CallExpression')) return false
  }
  return true
}

// Run the same Engine root interpreter in an isolated V8 heap. A direct
// call may be summarized only if the coordinator subsequently confirms
// that its definition was already present at this exact point in root order.
export class FunctionShard {
  readonly batch: Batch = { roots: [], stats: stats() }
  private functions = new Map<string, any>()
  readonly imports = new Map<string, any>()
  private sites: Site[] = []
  private file = ''
  private valid = false
  private count = 0

  constructor(private rank: number, private stride: number, private gate: Int32Array) {}

  // Only declarations cross heaps. A remote body is never interpreted
  // without its module: if a call needs one, the primary runs that root.
  link(message: { headers: string; types?: string }, analyzer: any): void {
    if (message.types) analyzer.graphTypes.useGraphDeclarations(JSON.parse(message.types))
    for (const [sid, qid, uuid, def] of JSON.parse(message.headers)) {
      if (analyzer.symbolTable.get(uuid)) continue
      const f = new FunctionValue({ sid, qid, ast: def })
      f.ast.fdef = def
      if (f.uuid === uuid) this.imports.set(def.id.name, f)
    }
  }

  start(analyzer: any, total: number, functions: any[]): void {
    this.count = total
    for (const f of functions) {
      const name = f.ast?.fdef?.id?.name
      if (name) this.functions.set(name, this.functions.has(name) ? null : f)
    }
    for (const [name, f] of this.imports) if (!this.functions.has(name)) this.functions.set(name, f)
    analyzer.performanceTracker = Object.create(analyzer.performanceTracker)
    analyzer.performanceTracker.endInstructionAndUpdateStats = (node: any) => {
      const loc = node.loc
      if (!loc?.start || !loc.end || loc.sourcefile !== this.file) this.valid = false
      else this.sites.push([node.type, loc.start.line, loc.start.column, loc.end.line, loc.end.column])
    }
    Atomics.add(this.gate, 0, 1)
    Atomics.notify(this.gate, 0)
    const barrier = now()
    const until = barrier + 4000
    for (;;) {
      if (Atomics.load(this.gate, 1) || now() >= until) break
      Atomics.wait(this.gate, 1, 0, until - now())
    }
    this.batch.stats.waitMs = now() - barrier
  }

  execute(analyzer: any, closure: any, ordinal: number, run: () => void): void {
    if (partition(ordinal, this.count, this.stride) !== this.rank) return
    const def = closure.ast.fdef
    const hash = def._meta?.nodehash
    const required = new Set<string>()
    if (!hash || !def.body || def._meta?.conditional || closure.runtime?.execute || closure.overloaded?.length > 1 ||
        !independent(def.body, this.functions, required)) return
    const graph = analyzer.ainfo.callgraph = new Graph()
    this.valid = true
    this.file = def.loc.sourcefile
    this.sites = []
    analyzer.options.cFamilyRequiredDefinitions = required
    interpret(this.batch.stats, run)
    if (!this.valid || !graph.nodes.size) return
    const dependencies: Root['required'] = []
    for (const uuid of required) {
      const callee = analyzer.symbolTable.get(uuid)?.ast?.fdef
      if (!callee?.id?.name || !callee._meta?.nodehash) return
      dependencies.push([callee.id.name, uuid, callee._meta.nodehash])
    }
    this.batch.roots.push({ hash, uuid: closure.uuid, required: dependencies, sites: this.sites,
      nodes: Array.from(graph.nodes.values()), edges: Array.from(graph.edges.values()) })
  }

  finish(analyzer: any): void {
    delete analyzer.options.cFamilyRequiredDefinitions
  }
}

interface Peer {
  worker: Worker
  port: MessagePort
  done: Int32Array
  required: Set<string>
  stats?: Stats
  results?: Map<string, Root>
}

export class FunctionPool {
  private peers: Peer[] = []
  private owners = new Map<string, number>()
  private primary = stats()
  private count = 0
  private shared: boolean
  private readonly gate = new Int32Array(new SharedArrayBuffer(8))

  constructor(filename: string, request: any, args: string[]) {
    const count = Math.min(request.functionWorkers, Math.max(2, availableParallelism()))
    const units = request.units
    this.shared = units.length < count
    for (let i = 0; i < units.length; i++)
      this.owners.set(units[i].moduleFile, i < Math.max(1, Math.floor(units.length / (count * 2))) ? 0 : 1 + (i % (count - 1)))
    for (let slot = 1; slot < count; slot++) {
      const channels = new MessageChannel()
      const done = new Int32Array(new SharedArrayBuffer(4))
      const worker = new Worker(filename, {
        workerData: { slot, args, done, gate: this.gate, port: channels.port2,
          units: units.filter((u: any) => this.shared || this.owners.get(u.moduleFile) === slot)
            .map((u: any) => ({ moduleFile: u.moduleFile, language: u.language })), rank: this.shared ? slot : 0,
          stride: this.shared ? count : 1 },
        transferList: [channels.port2],
      })
      worker.on('error', () => { Atomics.store(done, 0, -1); Atomics.notify(done, 0) })
      this.peers.push({ worker, done, port: channels.port1, required: new Set() })
    }
  }

  async *publish(input: AsyncIterable<any> | any[]): AsyncGenerator<any> {
    for await (const unit of input) {
      if (this.shared) for (const peer of this.peers) peer.port.postMessage(unit)
      yield unit
    }
    for (const peer of this.peers) peer.port.postMessage(null)
  }

  // Independent work is classified on the bound UAST, before it acquires
  // parent cycles. All peers see the same ordered C type declarations.
  // No peer needs to parse every source file or rerun global initializers.
  project(ast: any, file: string): void {
    if (this.shared || ast.type !== 'CompileUnit') return
    const slot = this.owners.get(file)
    if (!slot) return
    const owner = this.peers[slot - 1]
    const body: any[] = []
    for (const def of ast.body) {
      if (def?.type !== 'FunctionDefinition' || !def.body || def._meta?.conditional || !def._meta?.nodehash) continue
      // Empty bodies have no instructions to offload. The primary still
      // invokes the checker for every one in its original position.
      if (def.body.type === 'ScopedStatement' && def.body.body?.every((n: any) => n.type === 'Noop')) continue
      const keys = new Set<string>()
      if (!independent(def.body, undefined, keys)) continue
      for (const key of keys) owner.required.add(key)
      body.push(def)
    }
    if (body.length) owner.port.postMessage({ moduleFile: file, language: 'c', graphTransfer: true,
      projected: JSON.stringify({ ...ast, body }) })
  }

  private collect(peer: Peer): void {
    if (peer.results) return
    peer.results = new Map()
    // Engine execution is synchronous. The producer posts the complete
    // batch before signalling. An unavailable shard simply runs locally.
    const start = now()
    const timedOut = Atomics.wait(peer.done, 0, 0, 5000) === 'timed-out'
    this.primary.waitMs += now() - start
    if (timedOut) return
    if (Atomics.load(peer.done, 0) !== 1) return
    const batch = receiveMessageOnPort(peer.port)?.message as Batch | undefined
    if (!batch) return
    peer.stats = batch.stats
    for (const root of batch.roots) peer.results.set(root.hash, root)

  }

  start(analyzer: any, total: number, functions: any[]): void {
    this.count = total
    // Import only requested compiler identities. This includes internal
    // callees that are themselves ineligible for independent execution.
    const declarations = new Map<string, any>()
    if (!this.shared) for (const f of functions) {
      const def = f.ast?.fdef
      const symbol = def?.id?._meta?.cFamilySymbol
      if (symbol?.kind !== 'function' || symbol.library ||
          f.runtime?.execute || f.overloaded?.length > 1 || !def.body) continue
      declarations.set(symbol.key, f)
    }
    const omitParent = (key: string, value: any) => key === 'parent' ? undefined : value
    const types = this.shared ? undefined : JSON.stringify(analyzer.graphTypes.graphDeclarations(), omitParent)
    for (const peer of this.peers) {
      const headers: any[] = []
      for (const key of peer.required) {
        const f = declarations.get(key)
        if (f) headers.push([f.sid, f.qid, f.uuid, { ...f.ast.fdef, body: undefined }])
      }
      peer.port.postMessage({ types, headers: JSON.stringify(headers, omitParent) })
    }
    this.primary.instructions = -analyzer.performanceTracker.instructionCount()
    // Start the interpreters together, including short single-TU jobs. A
    // failed peer cannot hold the coordinator indefinitely.
    const barrier = now()
    const deadline = barrier + 3000
    let ready = Atomics.load(this.gate, 0)
    while (ready < this.peers.length && now() < deadline) {
      Atomics.wait(this.gate, 0, ready, deadline - now())
      ready = Atomics.load(this.gate, 0)
    }
    Atomics.store(this.gate, 1, 1)
    Atomics.notify(this.gate, 1)
    this.primary.waitMs += now() - barrier
  }

  execute(analyzer: any, closure: any, ordinal: number, run: () => void): void {
    const def = closure.ast.fdef
    const slot = this.shared ? partition(ordinal, this.count, this.peers.length + 1) : this.owners.get(def.loc?.sourcefile)
    if (slot) {
      const peer = this.peers[slot - 1]
      this.collect(peer)
      const root = peer.results?.get(def._meta?.nodehash)
      if (root && root.uuid === closure.uuid && this.accept(analyzer, def, root)) {
        peer.stats!.committed++
        peer.stats!.calls = (peer.stats!.calls ?? 0) + root.sites.filter(site => site[0] === 'CallExpression').length
        peer.stats!.instructions += root.sites.length
        return
      }
    }
    interpret(this.primary, run)
    this.primary.committed++
  }

  private accept(analyzer: any, def: any, root: Root): boolean {
    const graph = analyzer.ainfo.callgraph
    for (const [key, uuid, hash] of root.required) {
      if (!analyzer.matchesGraphCallee(key, uuid, hash)) return false
      const callee = analyzer.symbolTable.get(uuid)
      if (!callee?.ast?.fdef || !graphHasFunctionDefinition(graph.nodes, callee.ast.fdef, analyzer.astManager)) return false
    }
    for (const node of root.nodes) {
      const { funcSymbolUuid: uuid, funcDefNodehash: hash } = node.opts
      if (!uuid && !hash && node.id.includes('entry_point')) continue
      if (!uuid || !hash || analyzer.symbolTable.get(uuid)?.ast?.fdef?._meta?.nodehash !== hash) return false
    }
    const calls = new Map<string, any>()
    if (root.required.length) {
      const visit = (n: any): void => {
        if (!n || typeof n !== 'object') return
        if (n.type === 'CallExpression') calls.set(n._meta?.nodehash, n)
        for (const k in n) if (k !== 'parent' && k !== '_meta' && k !== 'loc') visit(n[k])
      }
      visit(def.body)
    }
    for (const edge of root.edges) {
      const hash = edge.opts.callSiteNodehash
      if (hash !== root.hash && !calls.has(hash)) return false
    }
    for (const edge of root.edges) {
      const hash = edge.opts.callSiteNodehash
      if (hash !== root.hash && !analyzer.astManager.has(hash)) analyzer.astManager.register(calls.get(hash))
    }
    graph.mergeFunction(root.nodes, root.edges)
    const locationKey = (node: any, type: string) => analyzer.getLocationKey(node, type)
    for (const [type, line, column, last, end] of root.sites) {
      const loc = { sourcefile: def.loc.sourcefile, start: { line, column }, end: { line: last, column: end } }
      analyzer.performanceTracker.endInstructionAndUpdateStats({ type, loc }, locationKey)
    }
    return true
  }

  finish(analyzer: any): void {
    this.primary.instructions += analyzer.performanceTracker.instructionCount()
    for (const peer of this.peers) {
      this.collect(peer)
      this.primary.instructions -= peer.stats?.instructions ?? 0
    }
  }

  summary(): Stats[] {
    return [this.primary, ...this.peers.flatMap(p => p.stats ? [p.stats] : [])]
  }

  async close(): Promise<void> {
    await Promise.all(this.peers.map(p => { p.port.close(); return p.worker.terminate() }))
  }
}
