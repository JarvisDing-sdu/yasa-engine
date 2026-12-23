import type { Writable } from 'stream'

/**
 * The request already contains the descriptors in profile order. Only publish
 * a contiguous prefix of completed files. A byte per unit avoids cloning ASTs
 * or sharing mutable analyzer state. Failed conversions still advance the cursor.
 * @param count Number of units in the original plan.
 * @param output Ordered readiness stream.
 * @returns {Function} Notify the consumer of one completed index.
 */
export function orderedPublisher(count: number, output: Writable): (index: number, ready: boolean) => void {
  const states = Buffer.alloc(count)
  let next = 0
  return (index, ready) => {
    if (!Number.isInteger(index) || index < 0 || index >= count || states[index])
      throw new Error('Invalid compiler completion index')
    states[index] = ready ? 1 : 2
    const start = next
    while (next < count && states[next]) next++
    if (next > start) output.write(states.subarray(start, next))
  }
}

/**
 * Do not let an interrupted producer silently turn a partial graph into a success.
 * @param units Descriptors in profile order.
 * @param input One readiness flag per descriptor.
 */
export async function* readyUnits<T>(units: T[], input: AsyncIterable<Uint8Array>): AsyncGenerator<T> {
  let index = 0
  for await (const chunk of input) {
    for (const flag of chunk) {
      if (index >= units.length || (flag !== 1 && flag !== 2)) throw new Error('Invalid UAST stream')
      const unit = units[index++]
      if (flag === 1) yield unit
    }
  }
  if (index !== units.length) throw new Error('Incomplete UAST stream')
}
