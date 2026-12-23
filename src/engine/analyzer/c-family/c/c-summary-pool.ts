import { availableParallelism } from 'node:os'
import { performance } from 'node:perf_hooks'
import { Worker, parentPort, threadId, workerData } from 'node:worker_threads'
import { summarizeDeclarations, type FunctionSummary } from './c-function-summary'

interface Batch {
  index: number
  rows: FunctionSummary[]
  functions: number
  start: number
  end: number
  threadId: number
}

const now = () => performance.timeOrigin + performance.now()

function run(index: number, input: string | any[]): Batch {
  const start = now()
  const tree = typeof input === 'string' ? JSON.parse(input) : input
  const rows = summarizeDeclarations(Array.isArray(tree) ? tree : tree.body)
  const functions = rows.filter(row => row.hash && !row.key?.startsWith('global:')).length
  return { index, rows, functions, start, end: now(), threadId }
}

if (workerData?.cSummaryWorker) {
  parentPort!.on('message', request => {
    if (request === null) parentPort!.close()
    else parentPort!.postMessage(run(request.index, request.input))
  })
}

// Only the coordinator owns live closures and graph nodes. Workers take
// immutable, already bound UASTs and return context-independent summaries.
export class CSummaryPool {
  private workers: Worker[] = []
  private done: Promise<void>[] = []
  private batches: Batch[] = []
  private count = 0
  private pending: { slot: number; input: string }[] = []
  private queuedChars = 0
  private failure?: Error
  private readonly slots: number
  private readonly split: boolean

  constructor(workers: number, units: number) {
    this.slots = Math.min(workers, availableParallelism())
    this.split = units < this.slots
  }

  private submit(slot: number, input: string | any[]): void {
    const index = this.count++
    if (!slot) {
      this.batches[index] = run(index, input)
      return
    }
    if (!this.workers[slot - 1]) {
      const worker = new Worker(__filename, {
        workerData: { cSummaryWorker: true },
        ...(__filename.endsWith('.ts') ? { execArgv: ['--require', 'tsx/cjs'] } : {}),
      })
      worker.on('message', (batch: Batch) => { this.batches[batch.index] = batch })
      worker.on('error', error => { this.failure = error })
      this.done.push(new Promise<void>(resolve => {
        worker.on('exit', code => {
          if (code) this.failure ??= new Error('C summary worker exited with code ' + code)
          resolve()
        })
      }))
      this.workers[slot - 1] = worker
    }
    this.workers[slot - 1].postMessage({ index, input })
  }

  private dispatch(): void {
    for (const { slot, input } of this.pending) this.submit(slot, input)
    this.pending = []
    this.queuedChars = 0
  }

  project(tree: any, json: string): void {
    if (!this.split) {
      // A module scan can take longer than a whole batch of summaries.
      // Submit one group together so peers can work concurrently during
      // the coordinator's local pass. Bound the retained JSON text.
      const slot = (this.count + this.pending.length + 1) % this.slots
      if (slot) {
        this.pending.push({ slot, input: json })
        this.queuedChars += json.length
        if (this.queuedChars < 8 * 1024 * 1024) return
        this.dispatch()
      } else {
        this.dispatch()
        this.submit(0, tree.body)
      }
      return
    }
    // Small projects may have just one translation unit. Split the top-level
    // declarations in order before the reader installs cyclic parent links.
    const body = tree.body.filter((n: any) =>
      n.type === 'FunctionDefinition' || n.type === 'VariableDeclaration' || n.type === 'Sequence')
    const count = Math.min(Math.max(1, body.length), this.slots)
    for (let i = 0; i < count; i++) {
      const part = body.slice(Math.floor(i * body.length / count), Math.floor((i + 1) * body.length / count))
      this.submit(i, i ? JSON.stringify(part) : part)
    }
  }

  async finish() {
    this.dispatch()
    for (const worker of this.workers) worker.postMessage(null)
    await Promise.all(this.done)
    if (this.failure) throw this.failure
    const workers = new Map<number, { threadId: number; functions: number; batches: number; computeMs: number }>()
    const summaries: FunctionSummary[] = []
    const events: [number, number][] = []
    for (let i = 0; i < this.count; ++i) {
      const batch = this.batches[i]
      if (!batch) throw new Error('Missing UAST summary batch ' + i)
      for (const row of batch.rows) summaries.push(row)
      const id = batch.threadId
      const stat = workers.get(id) || { threadId: id, functions: 0, batches: 0, computeMs: 0 }
      stat.functions += batch.functions
      stat.computeMs += batch.end - batch.start
      stat.batches++
      workers.set(id, stat)
      if (batch.functions) events.push([batch.start, 1], [batch.end, -1])
    }
    let peak = 0
    let active = 0
    for (const [, delta] of events.sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
      active += delta
      peak = Math.max(peak, active)
    }
    return { summaries, workers: Array.from(workers.values()), peak }
  }

  async close(): Promise<void> {
    await Promise.all(this.workers.map(worker => worker.terminate()))
  }
}
