import type { FunctionSummary, SummaryCall } from './c-function-summary'

export interface FieldInfo {
  name?: string
  key?: string
  exact?: boolean
  pointerValue?: boolean
  overwritten?: boolean
  candidates: string[]
}

/**
 * Identify untagged fields when the type index has no named record. An
 * anonymous record's source location survives a translation unit boundary,
 * whereas a Clang declaration id is meaningful only inside its own unit.
 * @param node Bound member access.
 * @returns {string | undefined} Stable field identity when available.
 */
export function summaryFieldIdentity(node: any): string | undefined {
  const name = node?.property?.name
  if (!name) return
  const type = node.object?._meta?.clang?.type
  const id = node.property?._meta?.clangDeclarationId
  const file = node.loc?.sourcefile
  const record = type?.match(/\((?:unnamed|anonymous) .*?at .+?:\d+:\d+\)/)?.[0]
  if (record) return `record:${record}.${name}`
  if (file && id) return `declaration:${file}:${id}`
}

const terminal = (slot: string) => slot.startsWith('param:') || slot.startsWith('@') || slot.startsWith('global:')
const regionRoot = (slot: string) =>
  slot.startsWith('obj:') || slot.startsWith('global:') || slot.startsWith('element:')

// The symbolic name of a formal parameter already includes the linked function
// identity. Substitute it only in its own activation, never in an outer frame.
const actual = (slot: string, owner: string, call: SummaryCall): string => {
  const prefix = `param:${owner}:`
  return slot.startsWith(prefix) ? call.args[Number(slot.slice(prefix.length))] || '' : slot
}

const append = <T>(map: Map<string, T[]>, key: string, value: T): void => {
  const entries = map.get(key)
  if (entries) entries.push(value)
  else map.set(key, [value])
}

const directTarget = (call: SummaryCall) => (call.callee.startsWith('@') ? call.callee.slice(1) : '')

// A context-free union of formal inputs remains useful for calls *inside*
// a function. For its result, keep dependencies symbolic until the call site.
// Unknown and recursive expressions use the original fixed-point solver.
const returnRelations = (parents: Map<string, string[]>, results: Map<string, SummaryCall>) => {
  const cache = new Map<string, string[] | undefined>()
  const trace = (slot: string, depth: number): string[] | undefined => {
    if (terminal(slot)) return [slot]
    if (!slot || depth > 24) return
    if (cache.has(slot)) return cache.get(slot)
    cache.set(slot, undefined)
    const call = results.get(slot)
    const owner = call && directTarget(call)
    let inputs = parents.get(slot)
    if (call && owner) {
      const deps = trace(`return:${owner}`, depth + 1)
      if (deps) inputs = deps.map((dep) => actual(dep, owner, call))
    }
    if (!inputs) return
    const roots = new Set<string>()
    for (const parent of inputs) {
      const deps = trace(parent, depth + 1)
      if (!deps) return
      for (const dep of deps) roots.add(dep)
      if (roots.size > 32) return
    }
    const out = [...roots]
    cache.set(slot, out)
    return out
  }
  const instantiate = (name: string, call: SummaryCall): string[] | undefined => {
    const slot = `return:${name}`
    if (!parents.has(slot)) return
    return trace(slot, 0)?.map((dep) => actual(dep, name, call))
  }
  return { instantiate, trace }
}

interface Region {
  root: string
  path: string
  source: string
}

type Locate = (site: string, source: string, binding?: SummaryCall) => Region[] | undefined

/** Build indexes only for fields that are actually dereferenced.
 * @returns {object} Pointer stores and an object-relative load operation.
 */
function pointerFields() {
  let active = 0
  const initial = new Map<string, string[]>()
  const writers = new Map<string, [string, string][]>()
  const indexes = new Map<string, Map<string, string[]> | undefined>()
  const invalidate = (name: string) => indexes.set(name, undefined)
  const index = (name: string, locate: Locate) => {
    if (indexes.has(name)) return indexes.get(name)
    // A cycle in the index dependencies, or an unresolved store, must not
    // expose a partially built index. Bound even acyclic dependency chains.
    if (active >= 16) return
    invalidate(name)
    const cells = new Map<string, string[]>()
    for (const [source, site] of writers.get(name) || []) {
      active++
      const destinations = locate(site, source)
      active--
      if (!destinations?.length) return
      for (const dest of destinations) {
        if (dest.root.startsWith('element:') || !dest.source) return
        append(cells, dest.root + dest.path, dest.source)
      }
    }
    indexes.set(name, cells)
    return cells
  }
  const load = (name: string, location: Region, locate: Locate) => {
    if (location.root.startsWith('element:')) return
    const cells = index(name, locate)
    if (!cells) return
    const key = location.root + location.path
    const init = initial.get(key)
    const stored = cells.get(key)
    return init && stored ? init.concat(stored) : init || stored
  }
  return { initial, writers, invalidate, load }
}

/** Compile object-relative memory effects for an entire link domain.
 * @param summaries Worker output in declaration order.
 * @param field Metadata of a bound UAST member expression.
 * @returns {object} Instantiated stores, return dependencies and field lookup.
 */
export function memoryRelations(summaries: FunctionSummary[], field: (hash: string) => FieldInfo) {
  const pointers = pointerFields()
  const receivers = new Map<string, string>()
  const localReads = new Map<string, string>()
  const parents = new Map<string, string[]>()
  const callers = new Map<string, SummaryCall[]>()
  const results = new Map<string, SummaryCall>()
  const cells = new Set<string>()
  const escapedFunctions = new Set<string>()
  const uncertain = new Map<string, string[]>()
  const written = new Set<string>()
  const writes: [string, string][] = []
  const stores: [string, string][] = []
  const fields = new Map<string, FieldInfo>()
  const info = (site: string): FieldInfo => {
    let item = fields.get(site)
    if (!item) {
      item = field(site)
      fields.set(site, item)
    }
    return item
  }
  const indexCopy = (src: string, dst: string) => {
    if (src.startsWith('@')) escapedFunctions.add(src.slice(1))
    if (dst.startsWith('write:')) {
      const site = dst.slice(6)
      writes.push([src, site])
      const { name, pointerValue } = info(site)
      if (name && pointerValue) append(pointers.writers, name, [src, site])
    } else if (dst.startsWith('mem:')) {
      cells.add(dst)
      if (!src.startsWith('@')) append(pointers.initial, dst.slice(4), src)
      written.add(dst.slice(dst.lastIndexOf('.') + 1))
    } else append(parents, dst, src)
  }
  const index = (row: FunctionSummary) => {
    if (row.opaquePointers) for (const name of row.opaquePointers) pointers.invalidate(name)
    if (row.localReads) for (const [hash, source] of row.localReads) localReads.set(hash, source)
    if (row.receivers) for (const [hash, base] of row.receivers) receivers.set(hash, base)
    for (const [src, dst] of row.copies) indexCopy(src, dst)
    for (const call of row.calls) {
      for (const arg of call.args) if (arg.startsWith('@')) escapedFunctions.add(arg.slice(1))
      results.set(call.result, call)
      const target = directTarget(call)
      if (target) append(callers, target, call)
    }
  }
  for (const row of summaries) index(row)
  const { instantiate, trace } = returnRelations(parents, results)

  // Specialize the receiver and stored callback together. Traversing the same
  // call edge for both keeps init(&a,x) distinct from init(&b,y).
  const locate = (site: string, source: string, binding?: SummaryCall): Region[] | undefined => {
    const { name } = info(site)
    const base = receivers.get(site)
    if (!name || !base) return
    const regions: Region[] = []
    let budget = 96
    let context: Map<string, SummaryCall> | undefined
    const bindings = (owner: string): SummaryCall[] | undefined => {
      const current = context?.get(owner)
      if (current) return [current]
      if (binding && directTarget(binding) === owner) return [binding]
      // An indirect invocation might only be discovered later. Keep its
      // generic effect connected until all bindings are known.
      return escapedFunctions.has(owner) ? undefined : callers.get(owner)
    }
    type Expand = (root: string, path: string, value: string, depth: number, out: Region[]) => boolean
    let expand: Expand
    const dereference: Expand = (parent, path, value, depth, out) => {
      const { name: member, pointerValue, overwritten } = info(parent)
      const object = receivers.get(parent)
      if (!member || !object) return false
      if (!pointerValue) return expand(object, `.${member}${path}`, value, depth + 1, out)
      const snapshot = localReads.get(parent)
      if (snapshot) return expand(snapshot, path, value, depth + 1, out)
      if (overwritten) return false
      // h->p->f: locate h.p first, then dereference each binding of p.
      // Carry the specialized callback along when the access is a store.
      const holders: Region[] = []
      if (!expand(object, `.${member}`, value, depth + 1, holders)) return false
      return holders.every((holder) => {
        const aliases = pointers.load(member, holder, locate)
        return !!aliases?.length && aliases.every((alias) => expand(alias, path, holder.source, depth + 1, out))
      })
    }
    // A helper returning a pointer field needs the receiver at this call,
    // not every actual passed to that helper in the entire program.
    const returned = (call: SummaryCall, follow: (ref: string) => boolean): boolean => {
      const owner = directTarget(call)
      if (!owner || context?.has(owner) || (binding && directTarget(binding) === owner)) return false
      const inputs = instantiate(owner, call)
      if (inputs) return inputs.every(follow)
      const deps = parents.get(`return:${owner}`)
      if (!deps?.length || !deps.every((ref) => ref.startsWith('read:') || results.has(ref))) return false
      context ??= new Map()
      context.set(owner, call)
      const complete = deps.every(follow)
      context.delete(owner)
      return complete
    }
    expand = (root, path, value, depth, out) => {
      if (!root || --budget < 0 || depth > 16) return false
      const follow = (next: string) => expand(next, path, value, depth + 1, out)
      if (root.startsWith('global:')) {
        const aliases = parents.get(root)
        if (aliases) return aliases.every(follow)
      }
      if (regionRoot(root)) {
        out.push({ root, path, source: value })
        return true
      }
      if (root.startsWith('read:')) return dereference(root.slice(5), path, value, depth, out)
      if (root.startsWith('param:')) {
        const owner = root.slice(6, root.lastIndexOf(':'))
        const sites = bindings(owner)
        if (!sites) return false
        return sites.every((call) =>
          expand(actual(root, owner, call), path, actual(value, owner, call), depth + 1, out)
        )
      }
      const call = results.get(root)
      if (call) return returned(call, follow)
      return parents.get(root)?.every(follow) ?? false
    }
    return expand(base, `.${name}`, source, 0, regions) ? regions : undefined
  }

  const store = (source: string, cell: string): void => {
    cells.add(cell)
    stores.push([source, cell])
  }
  const allElements = (root: string) => `${root.slice(0, root.lastIndexOf(':') + 1)}*`
  const recordWrite = (source: string, site: string): void => {
    const description = info(site)
    if (!description.name) return
    written.add(description.name)
    const terms = terminal(source) ? [source] : trace(source, 0) || [source]
    for (const term of terms) {
      const destinations = locate(site, term)
      if (!destinations) {
        if (description.key) append(uncertain, description.key, source)
        break
      }
      for (const { root, path, source: from } of destinations) {
        if (!from) continue
        store(from, `mem:${root}${path}`)
        if (root.startsWith('element:')) {
          if (root.endsWith(':*')) store(from, `wild:${root}${path}`)
          else store(from, `mem:${allElements(root)}${path}`)
        }
      }
    }
  }
  for (const [source, site] of writes) recordWrite(source, site)
  const preciseReads = new Set<string>()
  const readCells = (site: string, binding?: SummaryCall): string[] | undefined => {
    const { name, key } = info(site)
    if (!name || !written.has(name)) return
    const locations = locate(site, '', binding)
    if (!locations?.length) return
    const sources: string[] = []
    for (const { root, path } of locations) {
      const cell = `mem:${root}${path}`
      if (!cells.has(cell)) return
      sources.push(cell)
      if (root.startsWith('element:') && !root.endsWith(':*')) {
        const dynamic = `wild:${allElements(root)}${path}`
        if (cells.has(dynamic)) sources.push(dynamic)
      }
    }
    const extra = key && uncertain.get(key)
    if (extra) for (const source of extra) sources.push(source)
    return sources
  }
  const read = (site: string, binding?: SummaryCall): string[] | undefined => {
    const snapshot = localReads.get(site)
    let sources: string[] | undefined
    if (snapshot === undefined) sources = readCells(site, binding)
    else sources = snapshot ? [snapshot] : []
    if (sources && !binding) preciseReads.add(`read:${site}`)
    return sources
  }
  const specialize = (name: string, call: SummaryCall): string[] | undefined => {
    const inputs = parents.get(`return:${name}`)
    if (inputs?.length === 1 && inputs[0].startsWith('read:')) return read(inputs[0].slice(5), call)
    return instantiate(name, call)
  }
  return { stores, read, precise: (slot: string) => preciseReads.has(slot), instantiate: specialize, info }
}
