import * as assert from 'assert'
import { PassThrough } from 'stream'
import { describe, it } from 'mocha'
import { orderedPublisher, readyUnits } from '../../../src/interface/c-family-backend'

async function collect(input: AsyncIterable<Uint8Array>) {
  const output: string[] = []
  for await (const unit of readyUnits(['a', 'b', 'c', 'd'], input)) output.push(unit)
  return output
}

describe('Ordered backend delivery', () => {
  it('holds an out-of-order completion until its predecessors are ready, skipping failed units', async () => {
    const input = new PassThrough()
    const publish = orderedPublisher(4, input)
    publish(2, true)
    publish(1, false)
    assert.strictEqual(input.readableLength, 0)
    publish(0, true)
    assert.strictEqual(input.readableLength, 3)
    assert.throws(() => publish(0, true), /Invalid compiler completion/)
    assert.throws(() => publish(4, true), /Invalid compiler completion/)
    publish(3, true)
    input.end()
    assert.deepStrictEqual(await collect(input), ['a', 'c', 'd'])
  })

  it('rejects truncated, malformed and overlong messages', async () => {
    for (const flags of [[1, 1], [1, 3, 2, 1], [1, 1, 1, 1, 1]]) {
      const input = new PassThrough()
      input.end(Buffer.from(flags))
      await assert.rejects(collect(input), /UAST stream/)
    }
  })
})
