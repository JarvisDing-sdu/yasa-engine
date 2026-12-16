import * as assert from 'assert'
import { decodeLineMarkers, mapOrigin, normalizeMarkerPaths, projectText, RawCoordinates } from '../../../src/engine/parser/c-family/source-map'

describe('compiler source provenance', () => {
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
