import * as assert from 'assert'
import { userAngleInclude } from '../../../src/engine/parser/c-family/compiler-preprocess'
import { decodeLineMarkers, mapOrigin, normalizeMarkerPaths, projectText, RawCoordinates } from '../../../src/engine/parser/c-family/source-map'

describe('compiler source provenance', () => {
  it('restores only literal dependencies resolved in a shared, explicit user directory', () => {
    const accept = (flags: string[], spelling = 'pkg/item.h', parent = '/src/inc/pkg/wrapper.h', dest = '/src/inc/pkg/item.h') =>
      userAngleInclude(flags, '/src')(parent, spelling, dest)
    for (const flags of [['-Iinc'], ['-I', 'inc'], ['-I/src/inc']]) assert.equal(accept(flags), true)
    for (const flags of [
      [], ['-iquote', 'inc'], ['-include', '-Iinc'], ['-Xclang', '-Iinc'], ['-Iinc', '-isysteminc'],
      ['-Iinc', '-isystem', 'inc/pkg'], ['-idirafter', 'inc', '-I', 'inc'],
    ]) assert.equal(accept(flags), false)
    for (const spelling of ['item.h', 'pkg/../pkg/item.h', '/src/inc/pkg/item.h', './pkg/item.h', 'pkg//item.h'])
      assert.equal(accept(['-Iinc'], spelling), false)
    assert.equal(accept(['-Iinc'], 'pkg/item.h', '/src/inc2/pkg/wrapper.h'), false)
    assert.equal(accept(['-Iinc'], 'pkg/item.h', undefined, '/sdk/inc/pkg/item.h'), false)
    const raw = '# 1 "main.c"\n# 1 "inc/pkg/wrapper.h" 1\n# 2 "inc/pkg/wrapper.h" 3\n# 1 "inc/pkg/item.h" 1 3\nint x;'
    const system = (include: string, has = true, markers = raw) => {
      const { sourceMap } = decodeLineMarkers(markers, '/src', undefined, {
        read: () => Buffer.from('#pragma GCC system_header\n' + include),
        has: () => has, userAngleInclude: userAngleInclude(['-Iinc'], '/src'),
      })
      return mapOrigin(sourceMap, 5)?.system
    }
    const include = '#include <pkg/item.h>'
    assert.equal(system(include), false)
    assert.equal(system(include, false), true)
    assert.equal(system(include, true, raw.replace('" 1\n', '" 1 3\n')), true)
    for (const source of ['#include NEXT', '#include_next <pkg/item.h>', include + '\n#line 5 "foo.h"'])
      assert.equal(system(source), true)
  })

  it('recovers only the unchanged suffix after a multiline invocation, at UTF-16 boundaries', () => {
    const file = '/src/main.cpp'
    const head = '  check("📄")'
    const raw = '# 1 "main.cpp"\n' + head + ' { return n; }\n\n\nnext();\n'
    const source = ['  CHECK("parenthesis )",', '    f(g(2)),', '    h()) { return n; }', 'next();'].join('\r\n')
    const { sourceMap } = decodeLineMarkers(raw, '/src', {file, bytes: Buffer.from(source)})
    assert.strictEqual(mapOrigin(sourceMap, 2)!.line, 1)
    assert.deepStrictEqual([1, head.length, head.length + 2, head.length + 4].map(c =>
      mapOrigin(sourceMap, 2, c)!.line), [1, 1, 3, 3])
    assert.strictEqual(mapOrigin(sourceMap, 5, 1)!.line, 4)
  })

  it('does not assume the same suffix follows a rewritten or ambiguous multiline invocation', () => {
    const file = '/src/main.c'
    const raw = '# 1 "main.c"\nf(); g(n);\n\nnext();\n'
    const source = 'M(1,\n  2); g(n);\nnext();\n'
    const line = (s: string, r = raw) => mapOrigin(decodeLineMarkers(r, '/src', {file, bytes: Buffer.from(s)}).sourceMap, 2, 6)!.line
    assert.strictEqual(line(source), 2)
    for (const s of [source.replace('g(n)', 'G(n)'), source.replace('1', '/* 1 */'), source.replace('2)', '2'),
      source.replace('1', 'R"(x)"'), source.replace('1', 'f(1'), source + '#line 1 "main.c"\n']) assert.strictEqual(line(s), 1)
    for (const r of [raw.replace('main.c', 'other.c'), raw.replace('\n\n', '\nanother();\n'),
      raw.replace('\n\n', '\n# 3 "main.c"\n'), raw.replace('g(n);', 'g(n); g(1);')]) assert.strictEqual(line(source, r), 1)
  })

  it('keeps initial include classification after system_header, nested returns and repeated inclusions', () => {
    const raw = ['# 1 "main.c"', '# 1 "api.h" 1', '# 4 "api.h" 3', 'int first;',
      '# 1 "external.h" 1 3', 'int unrelated;', '# 9 "api.h" 2 3', 'int second;',
      '# 5 "main.c" 2', '# 1 "api.h" 1 3', 'int external;', '# 6 "main.c" 2', 'int done;'].join('\n')
    const {sourceMap, text} = decodeLineMarkers(raw, '/src')
    assert.deepStrictEqual([4,6,8,11,13].map(i => mapOrigin(sourceMap,i)?.system), [false,true,false,true,false])
    const masked = projectText(text,sourceMap,'/src/main.c')
    assert.match(masked,/int second/)
    assert.ok(!masked.includes('unrelated')&&!masked.includes('int external'))
  })

  it('retains only a proved quoted include when warning suppression propagates to a child', () => {
    const raw = ['# 1 "main.c"', '# 1 "wrap.h" 1', '# 2 "wrap.h" 3', '# 1 "box.h" 1 3', 'int first;',
      '# 3 "wrap.h" 2 3', '# 1 "other.h" 1 3', 'int unrelated;', '# 4 "wrap.h" 2 3', 'int parent;'].join('\n')
    const check = (include: string, markers = raw, suffix = '') => {
      const source = '#pragma GCC system_header\n' + include + '\n#include "other.h"\n' + suffix
      const { sourceMap } = decodeLineMarkers(markers, '/src', undefined, {
        has: file => file !== '/src/other.h',
        read: file => file === '/src/wrap.h' ? Buffer.from(source) : undefined,
      })
      return [5, 8, 10].map(i => mapOrigin(sourceMap, i)?.system)
    }
    const quoted = '#include "box.h"'
    assert.deepStrictEqual(check(quoted), [false, true, false])
    for (const s of ['#include <box.h>', '#include BOX', '#include_next "box.h"', '#include "wrong.h"'])
      assert.deepStrictEqual(check(s), [true, true, false])
    assert.deepStrictEqual(check(quoted, raw, '#line 2 "wrap.h"'), [true, true, false])
    assert.deepStrictEqual(check(quoted, raw.replace('"wrap.h" 1', '"wrap.h" 1 3')), [true, true, true])
    assert.deepStrictEqual(check(quoted, raw.replace('"box.h" 1', '"../box.h" 1')), [true, true, false])
  })

  it('maps separate tokens on a verified line splice and keeps marker-only locations conservative', () => {
    const file = '/src/main.cpp'
    const raw = '# 1 "main.cpp"\n  int n = first() + second();\n\n\nint next;\n'
    const text = ['  int n = \\', ' first() + \\', '   second();', 'int next;'].join('\r\n')
    const primary = { file, bytes: Buffer.from(text) }
    const positions = (src: string) => {
      const { sourceMap } = decodeLineMarkers(src, '/src', primary)
      return [mapOrigin(sourceMap, 2)!.line, ...[3, 10, 11, 19, 21].map(c => mapOrigin(sourceMap, 2, c)!.line), mapOrigin(sourceMap, 5)!.line]
    }
    assert.deepStrictEqual(positions(raw), [1, 1, 1, 2, 2, 3, 4])
    const adjacent = raw.replace('\n\n\n', '\n# 4 "main.cpp"\n')
    const last = decodeLineMarkers(adjacent, '/src', primary).sourceMap
    assert.strictEqual(mapOrigin(last, 2, 21)!.line, 3)
    assert.strictEqual(mapOrigin(last, 4, 1)!.line, 4)
    const splitToken = { file, bytes: Buffer.from(['int spl\\', 'it;'].join('\n')) }
    const merged = decodeLineMarkers('# 1 "main.cpp"\nint split;\n', '/src', splitToken).sourceMap
    assert.strictEqual(mapOrigin(merged, 2, 8)!.line, 1)
    for (const input of [raw.replace('second', 'other'), raw.replace('main.cpp', 'header.h')])
      assert.deepStrictEqual(positions(input), [1, 1, 1, 1, 1, 1, 4])
    const remapped = { file, bytes: Buffer.from(text + '\n#line 1 "main.cpp"\n') }
    assert.strictEqual(mapOrigin(decodeLineMarkers(raw, '/src', remapped).sourceMap, 2, 21)!.line, 1)
  })

  it('decodes compiler UTF-8 octal paths and escaped filename characters', () => {
    const raw = String.raw`# 1 "/project/\346\226\207\346\241\243/a\"b\\c.c"` + '\nint value;\n'
    const { sourceMap } = decodeLineMarkers(raw, '/project')
    assert.strictEqual(mapOrigin(sourceMap, 2)!.file, '/project/文档/a"b\\c.c')
  })

  it('normalizes UTF-8 marker filenames while preserving C++ string contents', () => {
    const marker = String.raw`# 3 "/project/\346\226\207/file.cpp" 2`
    const body = 'const char *value = R"delim(\n' + marker + '\n)delim";'
    assert.strictEqual(normalizeMarkerPaths(marker + '\n' + body), '# 3 "/project/文/file.cpp" 2\n' + body)
  })

  it('maps physical includes and logical line directives separately', () => {
    const raw = '# 1 "main.c"\nint a;\n# 1 "api.h" 1\nint b;\n# 50 "virtual.c"\nint c;\n# 3 "main.c" 2\nint d;\n'
    const { text, sourceMap } = decodeLineMarkers(raw, '/project')
    assert.strictEqual(text.split('\n').length, raw.split('\n').length)
    assert.deepStrictEqual(mapOrigin(sourceMap, 6), { file: '/project/virtual.c', line: 50, system: false, physicalFile: '/project/api.h' })
    assert.strictEqual(mapOrigin(sourceMap, 8)!.physicalFile, '/project/main.c')
    assert.strictEqual(mapOrigin(sourceMap, 2)!.line, 1)
    assert.strictEqual(mapOrigin(sourceMap, 8)!.line, 3)
    assert.strictEqual('column' in mapOrigin(sourceMap, 6)!, false)
  })

  it('restores physical files after virtual returns and #line include returns', () => {
    const raw = '# 0 "main.c"\n# 0 "<built-in>"\n# 0 "<command-line>"\n' +
      '# 1 "sys.h" 1 3\nint system_value;\n# 0 "<command-line>" 2\n' +
      '# 1 "main.c"\n# 77 "logical.c"\nint before;\n' +
      '# 1 "header.h" 1\nint header;\n# 79 "logical.c" 2\nint after;\n'
    const { sourceMap } = decodeLineMarkers(raw, '/project')
    assert.strictEqual(mapOrigin(sourceMap, 5)!.physicalFile, '/project/sys.h')
    assert.deepStrictEqual(mapOrigin(sourceMap, 9), { file: '/project/logical.c', line: 77, system: false, physicalFile: '/project/main.c' })
    assert.strictEqual(mapOrigin(sourceMap, 11)!.physicalFile, '/project/header.h')
    assert.deepStrictEqual(mapOrigin(sourceMap, 13), { file: '/project/logical.c', line: 79, system: false, physicalFile: '/project/main.c' })
  })

  it('retains project angled includes and records system declarations independently', () => {
    const raw = '# 1 "main.cpp"\nint a;\n# 1 "custom.h" 1\nint project_body() { return 1; }\n# 1 "stdlib.h" 1 3\nint system(const char *);\n'
    const decoded = decodeLineMarkers(raw, '/project')
    const masked = projectText(decoded.text, decoded.sourceMap, '/project/main.cpp')
    assert.ok(masked.includes('project_body'))
    assert.ok(!masked.includes('int system'))
    assert.strictEqual(mapOrigin(decoded.sourceMap, 6)!.system, true)
  })

  it('converts Clang byte offsets without shifting non-ASCII source columns', () => {
    const raw = '// 中文\n/* é */ target();\n'
    const coordinates = new RawCoordinates(raw)
    const offset = Buffer.byteLength(raw.slice(0, raw.indexOf('target')))
    assert.deepStrictEqual(coordinates.location(offset), { line: 2, column: 9 })
  })
  it('maps retained byte ranges across ASCII, UTF-8, CRLF and an empty last line', () => {
    const raw = 'extern int a;\r\n// 🐈 é\r\nint 变量;\n'
    const bytes = Buffer.from(raw)
    const coordinates = new RawCoordinates(bytes)
    const offsets = Array.from({ length: bytes.length + 1 }, (_, index) => index)
    // Visiting tokens can jump from a macro expansion back into earlier source lines.
    for (const offset of [...offsets, ...offsets.reverse()]) {
      const prefix = bytes.toString('utf8', 0, offset)
      const lines = prefix.split('\n')
      assert.strictEqual(coordinates.stringOffset(offset), prefix.length)
      assert.strictEqual(coordinates.lineAt(offset), lines.length)
      assert.deepStrictEqual(coordinates.location(offset), { line: lines.length, column: lines.at(-1)!.length + 1 })
    }
  })

})
