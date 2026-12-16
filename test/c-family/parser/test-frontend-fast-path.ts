import * as assert from 'assert'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { Readable } from 'stream'
import { pipeline } from 'stream/promises'
import { compactCompilerJson } from '../../../src/engine/parser/c-family/compiler-json'
import { CompilerAstPlan, compilerAstBatches } from '../../../src/engine/parser/c-family/compiler-ast-batches'
import { CompilerVersionCache } from '../../../src/engine/parser/c-family/compiler-version'

describe('scan-local compiler frontend fast paths', () => {
  let root: string
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-frontend-'))
  })
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

  const nativeCacheTest = ['linux', 'darwin'].includes(process.platform) ? it : it.skip

  nativeCacheTest('shares only successful equivalent probes, including concurrent callers', async () => {
    for (const name of ['clang', 'other']) fs.symlinkSync(process.execPath, path.join(root, name))
    const cache = new CompilerVersionCache()
    const env = { PATH: root, SDKROOT: 'sdk-a' }
    let calls = 0
    const probe = async () => ({ stdout: 'Apple clang version ' + ++calls, stderr: 'driver note' })
    const query = (driver = 'clang', dir = root, environment = env) =>
      cache.query(driver, dir, environment, 1000, probe)
    const [one, two] = await Promise.all([query(), query()])
    assert.deepStrictEqual(one, two)
    assert.strictEqual(calls, 1)
    await query('other')
    await query('clang', root, { ...env, SDKROOT: 'sdk-b' })
    const sub = fs.mkdtempSync(path.join(root, 'sub'))
    await query('clang', sub)
    await query('clang', root, { ...env, PATH: root + path.delimiter + sub })
    assert.strictEqual(calls, 5)
    const cache2 = new CompilerVersionCache()
    await assert.rejects(
      cache2.query('clang', root, env, 1000, async () => {
        throw Error('driver failed')
      })
    )
    assert.strictEqual((await cache2.query('clang', root, env, 1000, probe)).stdout, 'Apple clang version 6')
  })

  nativeCacheTest('does not reuse wrapper, missing-driver or non-Clang probe results', async () => {
    const cache = new CompilerVersionCache()
    const wrapper = path.join(root, 'wrapper')
    fs.writeFileSync(wrapper, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    fs.symlinkSync(process.execPath, path.join(root, 'gcc'))
    for (const driver of ['missing', 'wrapper', 'gcc']) {
      let calls = 0
      const probe = async () => ({
        stdout: driver === 'gcc' ? 'gcc version ' + ++calls : 'clang version ' + ++calls,
        stderr: '',
      })
      for (let i = 0; i < 2; i++) await cache.query(driver, root, { PATH: root }, 1000, probe)
      assert.strictEqual(calls, 2, driver)
    }
  })

  nativeCacheTest('invalidates the result when the executable selected by PATH changes', async () => {
    const cache = new CompilerVersionCache()
    const executable = path.join(root, 'clang')
    fs.symlinkSync(process.execPath, executable)
    let calls = 0
    const query = () =>
      cache.query('clang', root, { PATH: root }, 1000, async () => ({
        stdout: 'clang version ' + ++calls,
        stderr: '',
      }))
    assert.strictEqual((await query()).stdout, 'clang version 1')
    fs.symlinkSync('/usr/bin/true', executable + '.new')
    fs.renameSync(executable + '.new', executable)
    assert.strictEqual((await query()).stdout, 'clang version 2')
  })

  nativeCacheTest('resolves parent PATH components after traversing symlinks, like execFile', async () => {
    const cache = new CompilerVersionCache()
    for (const part of ['bin', 'a/deep', 'a/bin', 'b/deep', 'b/bin']) {
      fs.mkdirSync(path.join(root, part), { recursive: true })
    }
    fs.symlinkSync(process.execPath, path.join(root, 'bin/clang'))
    fs.symlinkSync(process.execPath, path.join(root, 'a/bin/clang'))
    fs.symlinkSync('/usr/bin/true', path.join(root, 'b/bin/clang'))
    const link = path.join(root, 'link')
    fs.symlinkSync('a/deep', link)
    let calls = 0
    const query = () => cache.query('clang', root, { PATH: 'link/../bin' }, 1000, async () => ({
      stdout: 'clang version ' + (++calls), stderr: '',
    }))
    await query()
    fs.symlinkSync('b/deep', link + '.new')
    fs.renameSync(link + '.new', link)
    await query()
    assert.strictEqual(calls, 2)
  })

  async function compact(input: string | Buffer, chunkSize: number, budget = 512) {
    const bytes = Buffer.from(input)
    const chunks: Buffer[] = []
    for (let i = 0; i < bytes.length; i += chunkSize) chunks.push(bytes.subarray(i, i + chunkSize))
    const file = path.join(root, 'ast.json')
    const plan = new CompilerAstPlan(budget)
    await pipeline(Readable.from(chunks), compactCompilerJson(plan), fs.createWriteStream(file))
    plan.seal(file)
    return { file, plan }
  }
  const tree = (inner: unknown[]) =>
    JSON.stringify({ id: '0x1', kind: 'TranslationUnitDecl', loc: {}, range: { begin: {}, end: {} }, inner }, null, 2)

  it('replays identical ordered groups across split escapes, nested delimiters and UTF-8', async () => {
    const nodes = Array.from({ length: 70 }, (_, i) => ({
      kind: 'VarDecl',
      i,
      note: '中😀 " ] , \\\\ [',
      inner: [{ value: i }],
    }))
    for (const chunk of [1, 7, 163]) {
      const { file, plan } = await compact(tree(nodes), chunk)
      assert.ok(plan.groups()?.retainFirst)
      const batches = compilerAstBatches(file, 512, plan)!
      assert.deepStrictEqual([...batches].flat(), nodes)
      assert.deepStrictEqual([...batches].flat(), nodes)
      assert.deepStrictEqual([...compilerAstBatches(file, 512)!].flat(), nodes)
    }
  })

  it('emits byte-identical compact output with and without a plan on arbitrary chunk boundaries', async () => {
    const bytes = Buffer.from(tree([{ text: '中文😀 "  []  \\', integer: '9007199254740993' }]) + ' \n\t')
    for (const step of [1, 2, 7, 31]) {
      const { file } = await compact(bytes, step)
      const chunks: Buffer[] = []
      for (let i = 0; i < bytes.length; i += step) chunks.push(bytes.subarray(i, i + step))
      const reference = path.join(root, 'small.json')
      await pipeline(Readable.from(chunks), compactCompilerJson(), fs.createWriteStream(reference))
      assert.deepStrictEqual(fs.readFileSync(file), fs.readFileSync(reference))
    }
  })

  it('invalidates range and integer hints when the compact file changes', async () => {
    const original = tree([{ value: '0123456789abcdef' }])
    const { file, plan } = await compact(original, 3)
    const text = fs.readFileSync(file, 'utf8')
    const replacement = text.replace('"0123456789abcdef"', '9007199254740993  ')
    assert.strictEqual(replacement.length, text.length)
    fs.writeFileSync(file + '.new', replacement)
    fs.renameSync(file + '.new', file)
    assert.throws(() => [...compilerAstBatches(file, 512, plan)!], RangeError)
  })

  it('retains the streaming fallback for an oversized declaration and rejects stale replays', async () => {
    const huge = await compact(tree([{ value: 'x'.repeat(800) }]), 7)
    assert.strictEqual(compilerAstBatches(huge.file, 512, huge.plan), undefined)
    const nodes = Array.from({ length: 45 }, (_, id) => ({ id, value: 'repeat' }))
    const { file, plan } = await compact(tree(nodes), 13)
    const replay = compilerAstBatches(file, 512, plan)!
    assert.deepStrictEqual([...replay].flat(), nodes)
    fs.truncateSync(file, 50)
    assert.throws(() => [...replay], /changed/)
  })

  it('rejects unsafe native integers, invalid UTF-8, malformed tails and unsupported roots', async () => {
    const s = tree([{ value: 123 }])
    for (const bad of [s.replace('123', '9007199254740993'), s.replace('123', '123 456')]) {
      const { file, plan } = await compact(bad, 1)
      assert.throws(() => [...compilerAstBatches(file, 512, plan)!])
    }
    const invalid = Buffer.from(tree([{ v: 'XYZ' }]))
    invalid[invalid.indexOf('XYZ')] = 255
    const x = await compact(invalid, 1)
    assert.throws(() => [...compilerAstBatches(x.file, 512, x.plan)!])
    for (const input of [s + ' 0', s.replace('"loc"', '"unknown"')]) {
      const { file, plan } = await compact(input, 2)
      assert.strictEqual(compilerAstBatches(file, 512, plan), undefined)
    }
  })
})
