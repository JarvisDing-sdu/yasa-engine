// An AST export should not emit object files, dependency files or plugins.
// Reject semantic options outside this narrow preprocessing-only allowlist.
export function safeArguments(args: string[]): string[] {
  const takesValue = new Set(['-I', '-isystem', '-iquote', '-idirafter', '-include', '-imacros', '-D', '-U', '-isysroot', '--sysroot', '-target', '--target', '-arch', '-std', '--std'])
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (takesValue.has(arg)) {
      const operand = args[++i]
      if (!operand || operand.startsWith('-') || operand.startsWith('@')) throw new Error(`Missing or unsupported operand for ${arg}`)
      continue
    }
    if (/^-(?:D|U|I).+/.test(arg) || /^-(?:isystem|iquote|idirafter|include|imacros).+/.test(arg) ||
        /^(?:--sysroot|--target|--std|-std)=.+/.test(arg) || /^-fvisibility=(?:default|hidden|protected|internal)$/.test(arg) ||
        /^-ffp-contract=(?:off|on|fast)$/.test(arg) ||
        /^-ffp-model=(?:precise|strict|fast)$/.test(arg) ||
        /^-f(?:no-)?(?:associative-math|reciprocal-math|signed-zeros|trapping-math)$/.test(arg) ||
        /^-fcomment-block-commands=[A-Za-z][A-Za-z0-9_]*(?:,[A-Za-z][A-Za-z0-9_]*)*$/.test(arg) ||
        /^-fdiagnostics-color(?:=(?:always|auto|never))?$/.test(arg) ||
        arg === '-fstack-clash-protection' || arg === '-fcf-protection=full' ||
        /^-f(?:no-)?stack-protector(?:-all|-strong|-explicit)?$/.test(arg) ||
        /^-f(?:no-)?(?:fast-math|math-errno|merge-all-constants|vectorize|slp-vectorize|visibility-inlines-hidden|strict-aliasing|unwind-tables|semantic-interposition|exceptions|cxx-exceptions|rtti)$/.test(arg) ||
        /^-f(?:no-)?(?:color-diagnostics|diagnostics-show-option)$/.test(arg) ||
        /^-f(?:file|macro|debug)-prefix-map=[^=\r\n]+=[^\r\n]*$/.test(arg) ||
        arg === '-fno-lto' || /^-m(?:32|64)$/.test(arg) ||
        // Keep ISA switches in order. Later -mno-... switches can change
        // predefined macros, even for two entries for the same file.
        /^-m(?:no-)?(?:sse2?|ssse3|sse3|sse4\.[12]|popcnt|aes|pclmul|rtm|waitpkg|avx2?|fma|f16c|lzcnt|bmi2?|xsave|vpclmulqdq|avx512(?:f|dq|bw|vl|vnni))$/.test(arg) ||
        arg === '-mfpmath=sse' ||
        /^-mtune=[A-Za-z0-9][A-Za-z0-9_-]*$/.test(arg) ||
        arg === '-mbranches-within-32B-boundaries' || arg === '-mrecip=none' ||
        arg === '-momit-leaf-frame-pointer' || arg === '-march=native' ||
        arg === '-Qunused-arguments' || arg === '-Wa,--noexecstack' ||
        /^-Wl(?:,-z,?(?:noexecstack|noexecheap|relro|now))+$/.test(arg) ||
        arg === '-coverage' || /^-O(?:[0-3sgz]|fast)?$/.test(arg) || /^-g(?:[0-3])?$/.test(arg) ||
        /^(?:-W|-pipe|-pthread|-ansi|-pedantic|-pedantic-errors|-fPIC|-fpic|-fPIE|-fpie|-fno-omit-frame-pointer|-fomit-frame-pointer|-fno-common|-fcommon|-funsigned-char|-fsigned-char|-fshort-wchar|-funroll-loops|-fno-unroll-loops|-ffunction-sections|-fdata-sections)$/.test(arg) ||
        /^-W(?![pale],)[a-zA-Z0-9_=,+-]+$/.test(arg)) continue
    throw new Error(`Unsupported compiler option in AST export: ${arg}`)
  }
  return args
}
