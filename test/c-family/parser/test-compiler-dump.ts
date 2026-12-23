import * as assert from 'assert'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { createHash } from 'crypto'
import { spawnSync } from 'child_process'
import { safeArguments } from '../../../src/engine/parser/c-family/compiler-export-options'

const engine = path.resolve(__dirname, '../../..')

describe('compiler export options', () => {
  it('retains floating point model and x86 feature flags without accepting extra arguments', () => {
    const flags = ['-ffp-model=precise', '-mlzcnt', '-mf16c', '-mfpmath=sse', '-mno-f16c', '-mno-lzcnt']
    assert.deepStrictEqual(safeArguments([...flags]), flags)
    for (const arg of ['-ffp-model=', '-ffp-model=precise,extra', '-ffp-model=precise-more',
      '-mlzcnt2', '-mno-lzcnt,x', '-mf16cX', '-mfpmath=sse,387', '-mfpmath=unknown', '-mfpmath=sse\n'])
      assert.throws(() => safeArguments([arg]), /Unsupported compiler option/, arg)
  })

  it('preserves individual floating-point switches and rejects altered spellings', () => {
    const flags = ['-fassociative-math', '-fno-signed-zeros', '-fno-trapping-math', '-freciprocal-math',
      '-fno-associative-math', '-fsigned-zeros', '-ftrapping-math', '-fno-reciprocal-math']
    assert.deepStrictEqual(safeArguments([...flags]), flags)
    for (const invalid of ['-fsigned-zeros=off', '-fno-trapping-math,extra', '-freciprocal-mathX', '-fassociative'])
      assert.throws(() => safeArguments([invalid]), /Unsupported compiler option/, invalid)
  })

  it('preserves target options and their overrides without accepting arbitrary option families', () => {
    const options = ['-fno-lto', '-mbmi2', '-mxsave', '-mavx512f', '-mavx512dq', '-mavx512bw',
      '-mavx512vl', '-mavx512vnni', '-mvpclmulqdq', '-mtune=cascadelake', '-mno-bmi2', '-mtune=x86-64']
    assert.deepStrictEqual(safeArguments([...options]), options)
    for (const invalid of ['-flto=extra', '-fno-lto-path', '-mxsave2', '-mbmi2,extra', '-mavx512wrong',
      '-mtune=', '-mtune=@flags', '-mtune=a,b', '-mtune=cpu/other', '-mtune=-x', '-munknown'])
      assert.throws(() => safeArguments([invalid]), /Unsupported compiler option/, invalid)
  })

  it('preserves supported contraction, comment and hardening options in order', () => {
    const flags = [
      '-ffp-contract=off', '-ffp-contract=on', '-ffp-contract=fast',
      '-fcomment-block-commands=threadsafety', '-fcomment-block-commands=math,steps_2',
      '-fstack-clash-protection', '-fcf-protection=full',
    ]
    assert.deepStrictEqual(safeArguments([...flags]), flags)
  })

  it('rejects malformed or unsupported variations instead of accepting whole flag families', () => {
    for (const flag of [
      '-ffp-contract=', '-ffp-contract=fastest', '-ffp-contract=on,off',
      '-fcomment-block-commands=', '-fcomment-block-commands=a,', '-fcomment-block-commands=a,,b',
      '-fcomment-block-commands=2a', '-fcomment-block-commands=a,b c',
      '-fstack-clash-protectionextra', '-fcf-protection=fullextra', '-fcf-protection',
    ]) {
      assert.throws(() => safeArguments([flag]), /Unsupported compiler option/, flag)
    }
  })
})

describe('compiler-configured dumpAST', function () {
  this.timeout(300_000)
  let dir: string
  let source: string
  let header: string
  let database: string
  let report: string
  let argv: string[][]
  const cli = (extra: string[] = []) => spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
    '--language', 'c', '--dumpAST', '--cCompileCommands', database, '--report', report, ...extra], { cwd: engine, encoding: 'utf8' })
  const id = (args: string[]) => createHash('sha256').update(JSON.stringify([dir, source, args])).digest('hex')
  const writeDb = (commands: string[][]) => fs.writeFileSync(database, JSON.stringify(commands.map(args => ({ directory: dir, file: source, arguments: args }))))
  const functions = (ast: any) => {
    const found: Record<string, any> = {}
    const pending = [ast]
    while (pending.length) {
      const value = pending.pop()
      if (!value || typeof value !== 'object') continue
      if (value.type === 'FunctionDefinition') found[value.id.name] = value
      for (const [key, child] of Object.entries(value)) if (!['_meta', 'loc', 'parent'].includes(key)) pending.push(child)
    }
    return found
  }
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yasa-compiler-dump-'))
    source = path.join(dir, 'main.c')
    header = path.join(dir, 'include.h')
    database = path.join(dir, 'compile_commands.json')
    report = path.join(dir, 'ast.json')
    fs.writeFileSync(header, 'static int in_header(void) { return 3; }\n')
    fs.writeFileSync(source, '#include "include.h"\nint f(int x) {\n#if FEATURE\n if (x) {\n#else\n if (x + 1) {\n#endif\n  return x;\n }\n return 0;\n}\n')
    argv = [0, 1].map(flag => ['clang', `-DFEATURE=${flag}`, '-c', source, '-o', path.join(dir, `object-${flag}.o`)])
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  it('keeps the line of an ordinary return following a multiline invocation', () => {
    fs.writeFileSync(source, ['#define WRAP(f, x) f(x)', 'void f(int);', 'int endpoint(int x) {',
      '  WRAP(f,', '       x); return x;', '}'].join('\n'))
    writeDb([['clang', '-c', source]])
    const single = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--language', 'c-cpp',
      '--sourcePath', source, '--compileCommands', database, '--dumpAST', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(single.status, 0, single.stderr)
    const fn = functions(JSON.parse(fs.readFileSync(report, 'utf8'))).endpoint
    const [call, ret] = fn.body.body
    assert.strictEqual(call.loc.start.line, ret.loc.start.line)
    assert.deepStrictEqual([call, ret, ret.argument].map(x => x._meta.originalLocation.start.line), [4, 5, 5])
    assert.strictEqual(ret._meta.originalColumnKnown, false)
  })

  it('preserves both sides of a line splice in a single generated statement', () => {
    fs.writeFileSync(source, ['int f(void); int g(void);', 'int endpoint(void) {', '  return f() + \\', '    g();', '}'].join('\n'))
    writeDb([['clang', '-c', source]])
    const single = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--language', 'c-cpp',
      '--sourcePath', source, '--compileCommands', database, '--dumpAST', '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(single.status, 0, single.stderr)
    const fn = functions(JSON.parse(fs.readFileSync(report, 'utf8'))).endpoint
    const {left, right} = fn.body.body[0].argument
    assert.strictEqual(left.loc.start.line, right.loc.start.line)
    assert.deepStrictEqual([left, right].map(x => [
      x.callee.name, x._meta.originalLocation.start.line, x.callee._meta.originalLocation.start.line,
      x._meta.originalColumnKnown,
    ]), [['f', 3, 3, false], ['g', 4, 4, false]])
  })

  it('uses target options to select the proper conditional branch for each translation unit', () => {
    fs.writeFileSync(source, `#if defined(__BMI2__) && defined(__AVX512BW__) && defined(__XSAVE__)
int selected(void) { return 42; }
#else
int ordinary(void) { return 7; }
#endif
`)
    const flags = ['clang', '--target=x86_64-unknown-linux-gnu', '-fno-lto', '-mxsave',
      '-mbmi2', '-mavx512f', '-mavx512bw', '-mtune=cascadelake']
    const entries = [[...flags, '-c', source], [...flags, '-mno-bmi2', '-c', source]]
    writeDb(entries)
    const out = path.join(dir, 'all')
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts',
      '--language', 'c-cpp', '--sourcePath', dir, '--dumpAllAST', '--compileCommands', database,
      '--report', out], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(result.status, 0, result.stderr)
    for (const [i, args] of entries.entries()) {
      const ast = JSON.parse(fs.readFileSync(path.join(out, id(args) + '.json'), 'utf8'))
      assert.deepStrictEqual(ast._meta.compilerDump.argv, args)
      assert.deepStrictEqual(Object.keys(functions(ast)), [i === 0 ? 'selected' : 'ordinary'])
    }
  })

  it('exports every distinct compile context through dumpAllAST and preserves failures', () => {
    const broken = path.join(dir, 'broken.c')
    fs.writeFileSync(broken, '#include "missing-required.h"\n')
    const records = argv.map(args => ({ directory: dir, file: source, arguments: args }))
    records.push({ directory: dir, file: broken, arguments: ['clang', '-c', broken] })
    fs.writeFileSync(database, JSON.stringify(records))
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts',
      '--sourcePath', dir, '--language', 'c', '--dumpAllAST', '--cCompileCommands', database,
      '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(result.status, 2, result.stderr)
    const manifest = JSON.parse(fs.readFileSync(path.join(report, 'manifest.json'), 'utf8'))
    assert.strictEqual(manifest.total, 3)
    assert.strictEqual(manifest.completed, 3)
    assert.deepStrictEqual(manifest.results.map((row: any) => row.status), ['no_syntax_errors', 'no_syntax_errors', 'failed'])
    assert.strictEqual(manifest.results[2].output, null)
    for (const row of manifest.results.slice(0, 2)) {
      const ast = JSON.parse(fs.readFileSync(path.join(report, row.output), 'utf8'))
      assert.strictEqual(ast._meta.compilerDump.entryId, row.entryId)
    }
    const repeat = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts',
      '--sourcePath', dir, '--language', 'c', '--dumpAllAST', '--cCompileCommands', database,
      '--report', report], { cwd: engine, encoding: 'utf8' })
    assert.notStrictEqual(repeat.status, 0)
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(report, 'manifest.json'), 'utf8')).completed, 3)
  })

  it('forwards source-prefix mapping and target ISA switches to Clang preprocessing', () => {
    fs.writeFileSync(source, '#if !defined(__RTM__) || !defined(__WAITPKG__) || !defined(__AES__) || !defined(__POPCNT__) || defined(__AVX__) || !defined(__x86_64__) || !defined(__SSP_ALL__)\n#error target flags lost\n#endif\nconst char *mapped_file = __FILE__;')
    writeDb([['clang', '--target=x86_64-unknown-linux-gnu', '-m64', '-mrtm', '-mwaitpkg', '-maes', '-mpopcnt', '-mno-avx', '-fstack-protector-all',
      '-Wl,-z,relro,-z,now', '-Wl,-znoexecheap', '-ffile-prefix-map=' + dir + '=/mapped', '-c', source]])
    const result = cli(['--cAstBackend', 'clang'])
    assert.strictEqual(result.status, 0, result.stdout + result.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    assert.strictEqual(ast.body.find((n:any) => n.id?.name === 'mapped_file').init.value, '/mapped/main.c')
    fs.unlinkSync(report)
    writeDb([[...argv[0], '-Wl,-z,now,-z,unknown']])
    assert.match(cli(['--cAstBackend', 'clang']).stderr, /Unsupported compiler option/)
  })

  it('uses the selected command and maps project headers and shared-brace branches to original lines', () => {
    writeDb(argv)
    const ambiguous = cli()
    assert.notStrictEqual(ambiguous.status, 0)
    assert.match(ambiguous.stderr, /exactly one matching compile command/)
    assert.ok(!fs.existsSync(report))
    for (let flag = 0; flag <= 1; flag++) {
      const result = cli(['--cCompileEntry', id(argv[flag])])
      assert.strictEqual(result.status, 0, result.stderr)
      const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
      assert.strictEqual(ast.type, 'CompileUnit')
      assert.deepStrictEqual(ast._meta.parseErrors, [])
      assert.strictEqual(ast._meta.compilerDump.entryId, id(argv[flag]))
      assert.strictEqual(ast._meta.compilerDump.coverage, 'single_configuration')
      const fns = functions(ast)
      assert.strictEqual(fns.in_header._meta.originalLocation.sourcefile, header)
      assert.strictEqual(fns.in_header._meta.originalLocation.start.line, 1)
      const branch = fns.f.body.body[0]
      assert.strictEqual(branch._meta.originalLocation.sourcefile, source)
      assert.strictEqual(branch._meta.originalLocation.start.line, flag ? 4 : 6)
      assert.strictEqual(branch._meta.originalColumnKnown, false)
      assert.strictEqual(branch._meta.originalLocation.end, undefined)
      assert.ok(!fs.existsSync(path.join(dir, `object-${flag}.o`)))
      fs.unlinkSync(report)
    }
  })

  it('accepts repeated identical command records and rejects conflicting output or unsupported options', () => {
    writeDb([argv[0], argv[0]])
    assert.strictEqual(cli().status, 0)
    const before = fs.readFileSync(header, 'utf8')
    const toHeader = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'c', '--dumpAST', '--cCompileCommands', database, '--report', header], { cwd: engine, encoding: 'utf8' })
    assert.notStrictEqual(toHeader.status, 0)
    assert.match(toHeader.stderr, /Report path already exists/)
    assert.strictEqual(fs.readFileSync(header, 'utf8'), before)
    writeDb([[...argv[0], '-save-temps']])
    const unsupported = cli()
    assert.notStrictEqual(unsupported.status, 0)
    assert.match(unsupported.stderr, /Unsupported compiler option/)
    const dependencyOutput = path.join(dir, 'forbidden.d')
    writeDb([[...argv[0], `-Wp,-MD,${dependencyOutput}`]])
    assert.notStrictEqual(cli().status, 0)
    assert.ok(!fs.existsSync(dependencyOutput))
  })

  it('fails visibly for missing databases, wrong language and compiler failures', () => {
    let result = cli()
    assert.notStrictEqual(result.status, 0)
    assert.ok(!fs.existsSync(report))
    writeDb([argv[0]])
    result = cli(['--language', 'cpp'])
    assert.notStrictEqual(result.status, 0)
    assert.match(result.stderr, /language does not match/)
    fs.writeFileSync(source, '#include "missing-required-header.h"\n')
    result = cli()
    assert.notStrictEqual(result.status, 0)
    assert.ok(!fs.existsSync(report))
  })

  it('retains the native CPU flag for host builds', () => {
    const flags = ['clang', '-march=native', '-c', source]
    writeDb([flags])
    const result = cli(['--cAstBackend', 'clang'])
    assert.strictEqual(result.status, 0, result.stderr)
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(report, 'utf8'))._meta.compilerDump.argv, flags)
  })

  it('preserves floating-point and CPU build flags through both AST backends', () => {
    fs.writeFileSync(source, '#if defined(__FAST_MATH__) && defined(__SSE2__) && defined(__FMA__)\nint selected(void){return 1;}\n#else\nint fallback(void){return 0;}\n#endif\n')
    // The fixture checks x86 feature macros. An ARM host cannot combine
    // its native CPU with SSE/FMA, so select the same target as the test above.
    const cpu = process.arch === 'x64' ? '-march=native' : '--target=x86_64-unknown-linux-gnu'
    const flags = ['-ffast-math', '-fvisibility-inlines-hidden', '-fno-strict-aliasing', '-fno-semantic-interposition', '-fdiagnostics-color', '-funwind-tables', '-momit-leaf-frame-pointer', cpu, '-ffunction-sections', '-fdata-sections', '-fdiagnostics-color=always', '-mbranches-within-32B-boundaries', '-msse', '-msse2', '-mfma', '-mrecip=none', '-coverage', '-Qunused-arguments', '-Wa,--noexecstack']
    writeDb([['clang', ...flags, '-c', source, '-o', path.join(dir, 'unused.o')]])
    for (const backend of ['tree-sitter', 'clang']) {
      const result = cli(['--cAstBackend', backend])
      assert.strictEqual(result.status, 0, result.stderr)
      const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
      assert.deepStrictEqual(Object.keys(functions(ast)), ['selected'])
      for (const flag of flags) assert.ok(ast._meta.compilerDump.argv.includes(flag))
      assert.ok(!fs.existsSync(path.join(dir, 'unused.o')))
      fs.unlinkSync(report)
    }
  })

  it('preserves disabled RTTI and exception semantics in C++ exports', () => {
    const cpp = path.join(dir, 'config.cpp')
    fs.writeFileSync(cpp, '#if defined(__cpp_exceptions) || defined(__cpp_rtti)\n#error unexpected C++ configuration\n#endif\nint selected() { return 1; }\n')
    const flags = ['-fno-exceptions', '-fno-cxx-exceptions', '-fno-rtti', '-fmerge-all-constants', '-fmath-errno',
      '-fno-vectorize', '-fno-slp-vectorize', '-fcolor-diagnostics', '-fdiagnostics-show-option']
    const args = ['clang++', ...flags, '-c', cpp]
    fs.writeFileSync(database, JSON.stringify([{ directory: dir, file: cpp, arguments: args }]))
    const result = cli(['--sourcePath', cpp, '--language', 'cpp', '--cAstBackend', 'clang'])
    assert.strictEqual(result.status, 0, result.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    assert.ok(functions(ast).selected)
    for (const flag of flags) assert.ok(ast._meta.compilerDump.argv.includes(flag))
  })

  it('records diagnostics, #line presumed source and direct cc flags', () => {
    fs.writeFileSync(source, '#warning test-warning\n#line 77 "logical.c"\nint mapped(void) { return 1; }\n')
    writeDb([['cc', '-W', '-fvisibility=hidden', '-funroll-loops', '-fno-unroll-loops', '-c', source, '-o', path.join(dir, 'would-be-output.o')]])
    const result = cli()
    assert.strictEqual(result.status, 0, result.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    const fn = functions(ast).mapped
    assert.strictEqual(fn._meta.originalLocation.sourcefile, path.join(dir, 'logical.c'))
    assert.strictEqual(fn._meta.originalLocation.physicalFile, source)
    assert.strictEqual(fn._meta.originalLocation.start.line, 77)
    assert.match(ast._meta.compilerDump.compilerStderr, /test-warning/)
    assert.strictEqual(ast._meta.compilerDump.environment, 'current_process')
    assert.strictEqual(ast._meta.compilerDump.systemHeaders, 'masked')
    assert.ok(ast._meta.compilerDump.argv.includes('-funroll-loops'))
    assert.ok(ast._meta.compilerDump.argv.includes('-fno-unroll-loops'))
    assert.ok(!fs.existsSync(path.join(dir, 'would-be-output.o')))
  })

  it('supports direct c++ commands and identifies the configured language', () => {
    source = path.join(dir, 'main.cpp')
    fs.writeFileSync(source, 'int f(int x) { return x + 1; }\n')
    writeDb([['c++', '-std=c++17', '-c', source]])
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
      '--language', 'cpp', '--dumpAST', '--cCompileCommands', database], { cwd: engine, encoding: 'utf8' })
    assert.strictEqual(result.status, 0, result.stderr)
    const ast = JSON.parse(result.stdout)
    assert.strictEqual(ast.language, 'cpp')
    assert.strictEqual(functions(ast).f._meta.originalLocation.sourcefile, source)
  })

  it('refuses existing source, unusual header names and dangling output symlinks', () => {
    const dollarHeader = path.join(dir, 'dollar$.h')
    fs.writeFileSync(dollarHeader, 'int sentinel;\n')
    fs.writeFileSync(source, '#include "dollar$.h"\nint f(void) { return 1; }\n')
    writeDb([argv[0]])
    for (const target of [source, dollarHeader, database]) {
      const before = fs.readFileSync(target, 'utf8')
      const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', '--sourcePath', source,
        '--language', 'c', '--dumpAST', '--cCompileCommands', database, '--report', target], { cwd: engine, encoding: 'utf8' })
      assert.notStrictEqual(result.status, 0)
      assert.strictEqual(fs.readFileSync(target, 'utf8'), before)
    }
    fs.symlinkSync(path.join(dir, 'missing'), report)
    assert.notStrictEqual(cli().status, 0)
    assert.ok(!fs.existsSync(path.join(dir, 'missing')))
    assert.ok(fs.lstatSync(report).isSymbolicLink())
  })

  it('preserves parser diagnostics and marks a syntax-error AST as partial', () => {
    fs.writeFileSync(source, 'int f(void) { return ; + ; }\n')
    writeDb([argv[0]])
    const result = cli()
    assert.strictEqual(result.status, 0, result.stderr)
    const ast = JSON.parse(fs.readFileSync(report, 'utf8'))
    assert.ok(ast._meta.parseErrors.length > 0)
    assert.strictEqual(ast._meta.compilerDump.status, 'syntax_errors')
    assert.ok(ast._meta.parseErrors.some((error: any) => error.originalLocation?.sourcefile === source))
  })
})
