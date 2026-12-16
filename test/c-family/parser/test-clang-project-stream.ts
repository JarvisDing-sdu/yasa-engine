import * as assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { openClangProjectDriver, readClangProjectStream, runClangStream } from '../../../src/engine/parser/c/clang-project-stream'

const header = { format: 'yasa-project-ast', version: 1 }
const source = '/项目/函数.c'
const declaration = { kind: 'FunctionDecl', name: '调用🙂', inner: [{ kind: 'CompoundStmt' }] }
const record = [source, declaration]

function jsonl(rows: unknown[]): string {
  return rows.map(value => JSON.stringify(value)).join('\n')
}

function bytes(text: string, width: number = 17): Readable {
  const content = Buffer.from(text)
  return Readable.from((function* () {
    for (let offset = 0; offset < content.length; offset += width) yield content.subarray(offset, offset + width)
  })())
}

describe('Clang project JSONL transport', () => {
  it('preserves complete declarations and filenames across split UTF-8 bytes', async () => {
    const delivered: unknown[] = []
    const result = await readClangProjectStream(bytes(jsonl([header, record, { end: 1, skipped: 3, compactLayouts: 1 }]), 1),
      (node, file) => delivered.push([file, node]))
    assert.deepEqual(delivered, [record])
    assert.equal(result.skipped, 3)
    assert.equal(result.compactLayouts, 1)
  })

  it('accepts an empty TU with a complete footer and defaults its omitted skipped count to zero', async () => {
    for (const version of [1, 2, 3, 4]) {
      const result = await readClangProjectStream(bytes(jsonl([{ ...header, version }, { end: 0 }]) + '\n'), () => {
        assert.fail('empty TU delivered a declaration')
      })
      assert.equal(result.skipped, 0)
      assert.equal(result.compactLayouts, 0)
    }
  })

  it('rejects absent, unsupported or duplicated headers, malformed declarations and extra records', async () => {
    for (const rows of [
      [record, { end: 1 }], [{ ...header, version: 99 }, { end: 0 }],
      [header, header], [header, [12, declaration], { end: 1 }],
      [header, [source, {}], { end: 1 }], [header, { end: 0 }, record],
      [header, { end: 0 }, { end: 0 }],
    ]) {
      await assert.rejects(readClangProjectStream(bytes(jsonl(rows)), () => {}), /Invalid Clang project AST record/)
    }
  })

  it('rejects a short stream and validates the number of delivered and skipped declarations', async () => {
    for (const rows of [[], [header], [header, record]]) {
      await assert.rejects(readClangProjectStream(bytes(jsonl(rows)), () => {}), /incomplete/)
    }
    await assert.rejects(readClangProjectStream(bytes(jsonl([header, record, { end: 0 }])), () => {}), /Invalid/)
    await assert.rejects(readClangProjectStream(bytes(jsonl([header, record]) + '\n{"end":'), () => {}), SyntaxError)
    for (const skipped of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '1', null]) {
      await assert.rejects(readClangProjectStream(bytes(jsonl([header, { end: 0, skipped }])), () => {}), /skipped declaration count/)
    }
    for (const compactLayouts of [-1, 2, 1.5, '1']) {
      await assert.rejects(readClangProjectStream(bytes(jsonl([header, record, { end: 1, compactLayouts }])), () => {}), /compact layout count/)
    }
  })

  it('counts bytes from a successful child and reports diagnostics from a failed compiler', async () => {
    const output = jsonl([header, record, { end: 1, skipped: 2 }])
    const write = 'process.stdout.write(' + JSON.stringify(output) + ');'
    const parse = (input: Readable) => readClangProjectStream(input, () => {})
    const success = await runClangStream(process.execPath, ['-e', write, 'fixture.c'], process.cwd(), parse)
    assert.equal(success.bytes, Buffer.byteLength(output))
    assert.equal(success.result.skipped, 2)
    await assert.rejects(runClangStream(process.execPath,
      ['-e', write + 'process.stderr.write("fixture diagnostic"); process.exitCode=37', 'fixture.c'],
      process.cwd(), parse), /fixture\.c: Clang exited with status 37\s+fixture diagnostic/)
  })

  it('reaps a still-running child when the consumer fails', async () => {
    let pid: number | undefined
    // The timer also bounds the test if termination ever regresses.
    const script = 'process.stdout.write(process.pid + "\\n"); setTimeout(() => process.exit(0), 5000)'
    await assert.rejects(runClangStream(process.execPath, ['-e', script, 'fixture.c'], process.cwd(), async input => {
      let text = ''
      for await (const chunk of input) {
        text += chunk.toString()
        if (text.includes('\n')) {
          pid = Number(text.trim())
          throw new Error('consumer failed')
        }
      }
      throw new Error('missing PID')
    }), /consumer failed/)
    assert.ok(pid && Number.isInteger(pid))
    assert.throws(() => process.kill(pid!, 0), (error: NodeJS.ErrnoException) => error.code === 'ESRCH')
  })
})

describe('ordered Clang compiler workers', function () {
  this.timeout(20_000)
  const fs = require('node:fs') as typeof import('node:fs')
  const path = require('node:path') as typeof import('node:path')
  const os = require('node:os') as typeof import('node:os')
  const { orderedClangUnits } = require('../../../src/engine/parser/c/raw-clang-workers') as typeof import('../../../src/engine/parser/c/raw-clang-workers')

  it('streams large outputs in order, reuses native drivers and cancels unread pipes on error', async function () {
    if (process.platform === 'win32') this.skip()
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-clang-pool-')))
    try {
      const compiler = path.join(dir, 'clang')
      fs.symlinkSync(process.execPath, compiler)
      const program = path.join(dir, 'yasa-clang-driver')
      fs.writeFileSync(program, `#!${process.execPath}
const fs = require('node:fs')
const readline = require('node:readline')
if (process.argv[2] === '--compiler-path') { console.log(${JSON.stringify(compiler)}); process.exit(0) }
readline.createInterface({ input: process.stdin }).on('line', async line => {
  const { directory, argv } = JSON.parse(line)
  const [index, mode] = argv.slice(1)
  fs.writeFileSync(directory + '/' + mode + index, String(process.pid))
  if (index === '1') {
    const deadline = Date.now() + 3000
    while (!fs.existsSync(directory + '/' + mode + '2')) {
      if (Date.now() > deadline) { console.error('second driver failed to start'); process.exit(1) }
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    if (mode === 'bad') { console.error('pool compiler diagnostic'); process.exit(1) }
  }
  const row = ['file.c', { kind:'FunctionDecl', index, text:'x'.repeat(2 * 1024 * 1024) }]
  process.stdout.write('{"format":"yasa-project-ast","version":2}\\n' + JSON.stringify(row) + '\\n{"end":1}\\n\\0')
})
`, { mode: 0o755 })
      const entries = ['0', '1', '2', '3', '4'].map(entryId => ({ entryId, sourceFile: 'file.c', directory: dir, argv: [] }))
      const run = async (mode: string) => {
        const driver = openClangProjectDriver(compiler, path.join(dir, 'test.so'), process.env)!
        let done = false
        const received: string[] = []
        try {
          for await (const plan of orderedClangUnits({ entries, workers: 2, temporary: dir, compiler, driver,
            argumentsFor: entry => [entry.entryId, mode] })) {
            const read = plan.runNative || driver.request(plan.args, dir)
            const { bytes } = await read(node => { received.push(node.index); assert.equal(node.text.length, 2 * 1024 * 1024) })
            assert.ok(bytes > 2 * 1024 * 1024)
            assert.equal(plan.output, undefined)
          }
          done = true
          return received
        } finally {
          await driver.close(!done)
        }
      }
      assert.deepEqual(await run('ok'), entries.map(e => e.entryId))
      const pid = (mode: string, n: number) => Number(fs.readFileSync(path.join(dir, mode + n), 'utf8'))
      assert.equal(pid('ok', 0), pid('ok', 1))
      assert.equal(pid('ok', 1), pid('ok', 3))
      assert.equal(pid('ok', 2), pid('ok', 4))
      assert.notEqual(pid('ok', 1), pid('ok', 2))
      await assert.rejects(run('bad'), /pool compiler diagnostic/)
      for (const index of [1, 2]) assert.throws(() => process.kill(pid('bad', index), 0), { code: 'ESRCH' })
      assert.ok(!fs.readdirSync(dir).some(name => name.startsWith('workers-')))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('bounds concurrent jobs, freezes each seen file at launch and commits database order', async () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-clang-prefetch-test-')))
    try {
      const seenFile = path.join(directory, 'seen')
      const entries = Array.from({ length: 4 }, (_, index) => ({
        entryId: String(index), directory, sourceFile: path.join(directory, index + ' file.c'), argv: [],
      }))
      const compiler = path.join(directory, 'fixture.cjs')
      // Unit 1 waits for unit 2. A sequential prefetch would fail the test.
      fs.writeFileSync(compiler, `
const fs = require('fs')
const [id, dep, snapshot, operand] = process.argv.slice(2)
async function run() {
  fs.writeFileSync('started-' + id, '')
  if (id === '1') {
    const end = Date.now() + 3000
    while (!fs.existsSync('started-2')) {
      if (Date.now() > end) throw new Error('unit 2 did not start concurrently')
      await new Promise(r => setTimeout(r, 10))
    }
  }
  fs.writeFileSync(dep, id)
  console.log(JSON.stringify({ id, seen: fs.readFileSync(snapshot, 'utf8'), operand, cwd: process.cwd() }))
}
run().catch(e => {console.error(e); process.exitCode = 1})
`)
      fs.writeFileSync(seenFile, '')
      const names: string[] = []
      const deps = new Set<string>()
      for await (const plan of orderedClangUnits({
        entries, workers: 2, temporary: directory, compiler: process.execPath, seenFile,
        argumentsFor: (e, dep, snapshot) => [compiler, e.entryId, dep, snapshot!, 'value with spaces'],
      })) {
        const i = Number(plan.entry.entryId)
        names.push(plan.entry.entryId)
        deps.add(plan.depFile)
        if (i === 0) assert.equal(plan.output, undefined)
        else {
          const value = JSON.parse(fs.readFileSync(plan.output!, 'utf8'))
          assert.deepEqual(value, { id: String(i), seen: i <= 2 ? '0' : '01', operand: 'value with spaces', cwd: directory })
          assert.equal(fs.readFileSync(plan.depFile, 'utf8'), String(i))
          if (i === 1) assert.ok(!fs.existsSync(path.join(directory, 'started-3')))
        }
        fs.appendFileSync(seenFile, String(i))
      }
      assert.deepEqual(names, ['0', '1', '2', '3'])
      assert.equal(deps.size, 4)
      assert.ok(!fs.readdirSync(directory).some(name => name.startsWith('workers-')))
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it('reports compiler stderr and reaps other jobs before removing their files', async () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-clang-prefetch-failure-')))
    try {
      const entries = ['first.c', 'bad.c', 'slow.c'].map(file => ({
        entryId: file, directory, sourceFile: path.join(directory, file), argv: [],
      }))
      const script = `const fs=require('node:fs');
        if (process.argv[1] === 'slow.c') {
          fs.writeFileSync('slow-pid', String(process.pid)); setTimeout(()=>{}, 10000)
        } else {
          const check=setInterval(()=>{
            if (fs.existsSync('slow-pid')) { clearInterval(check); console.error('macro diagnostic'); process.exitCode=37 }
          }, 10)
        }`
      const consume = async () => {
        for await (const plan of orderedClangUnits({
          entries, workers: 2, temporary: directory, compiler: process.execPath,
          argumentsFor: e => ['-e', script, e.entryId],
        })) assert.equal(plan.entry.entryId, 'first.c')
      }
      await assert.rejects(consume(), /bad\.c: exit 37\s+macro diagnostic/)
      const slow = Number(fs.readFileSync(path.join(directory, 'slow-pid'), 'utf8'))
      assert.throws(() => process.kill(slow, 0), (e: NodeJS.ErrnoException) => e.code === 'ESRCH')
      assert.ok(!fs.readdirSync(directory).some(name => name.startsWith('workers-')))
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})
