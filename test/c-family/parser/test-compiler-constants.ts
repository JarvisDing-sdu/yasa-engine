import * as assert from 'assert'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { compilerConstantResolver } from '../../../src/engine/parser/c-family/compiler-constants'

describe('compiler constants with target-specific object symbols', function () {
  this.timeout(15_000)
  const irName = '_Z5countILi7EE'
  for (const [target, name] of [['x86_64-unknown-linux-gnu', irName], ['arm64-apple-darwin', '_' + irName]]) {
    it(`matches the Clang AST spelling on ${target} and prioritizes exact names`, async () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-constant-target-'))
      try {
        const sourceFile = path.join(directory, 'unit.ii')
        fs.writeFileSync(sourceFile, 'template<int N> constexpr int count = N; int use() { return count<7>; }')
        const resolve = compilerConstantResolver({
          directory, sourceFile, argv: ['clang++', '-target', target, '-std=c++17', '-c', sourceFile],
          language: 'cpp', standard: 'c++17', entryId: 'test', unitId: 'test', domainId: 'test', profileId: 'test', environment: {},
        }, directory)
        assert.deepStrictEqual([...await resolve(new Map([[name, 'int']]))], [[name, 7]])
        assert.deepStrictEqual([...await resolve(new Map([[irName, 'int'], ['_' + irName, 'int']]))], [[irName, 7]])
        if (target.includes('linux')) {
          assert.strictEqual((await resolve(new Map([['_' + irName, 'int']]))).size, 0)
        } else {
          // Even an unrepresentable exact IR symbol must not borrow a different constant.
          fs.appendFileSync(sourceFile, '\nextern "C" const unsigned long long __Z5countILi7EE = ~0ULL;')
          assert.strictEqual((await resolve(new Map([[name, 'unsigned long long']]))).size, 0)
        }
      } finally {
        fs.rmSync(directory, { recursive: true, force: true })
      }
    })
  }
})

describe('native compiler constants', () => {
  const { nativeConstantResolver } = require('../../../src/engine/parser/c-family/compiler-constants')
  const context = { language: 'cpp', argv: ['clang++', '-c', '/src.cpp'], sourceFile: '/src.cpp', directory: '/' }
  it('reads exact integer and boolean values only for requested AST symbols', async () => {
    const resolve = nativeConstantResolver(context, { _Zcount: '9007199254740991', __Zflag: false }, { unused: 'too wide' })
    assert.deepStrictEqual([...await resolve(new Map([['_Zcount', 'long'], ['__Zflag', 'bool']]))],
      [['_Zcount', Number.MAX_SAFE_INTEGER], ['__Zflag', false]])
  })

  it('requires fallback for missing, explicitly unsupported, or inexact requested values', async () => {
    const targets = new Map([['sym', 'unsigned long long']])
    for (const value of ['1208925819614629174706183', '-1', '1.5']) {
      await assert.rejects(nativeConstantResolver(context, { sym: value }, {})(targets), /native constant/i)
    }
    await assert.rejects(nativeConstantResolver(context, {}, { sym: 'wide' })(targets), /wide/)
    await assert.rejects(nativeConstantResolver(context, {}, {})(targets), /missing/i)
  })
})
