# Experimental C/C++ build-profile scanning

Use `--language c-cpp` for C, C++ and mixed targets. The compile command selects each unit's language. The same Clang frontend supplies `--dumpAST`, `--dumpAllAST` and the full call graph. Legacy single-language export flags remain available for reproducing older runs.

## Route B

1. Select the target's compile commands and build profile. Clang expands includes, macros and conditional branches with `-E`, producing a C `unit.i` or C++ `unit.ii` with line markers.
2. Clang builds a typed AST with the system declarations present. The native helper emits selected nodes, declaration identities and constants. The CLI fallback also uses Clang. Both paths feed `ClangUastConverter`.
3. An AST export ends here. For analysis, the domain index resolves symbols, including internal linkage. One `CFamilyAnalyzer` runs the common callgraph checker, including indirect calls. A partial result retains the diagnostics and the edges the analyzer could establish.

## Analyzer and checker layout

The [worker](../src/interface/c-family-analysis-worker.ts) selects the analyzer and checker separately. Each has one C-family directory with language-specific code underneath.

| Module | Unified entry | Implementation |
| --- | --- | --- |
| Analyzer | [CFamilyAnalyzer](../src/engine/analyzer/c-family/c-family-analyzer.ts) | Extends [CppAnalyzer](../src/engine/analyzer/c-family/cpp/cpp-analyzer.ts), which extends [CAnalyzer](../src/engine/analyzer/c-family/c/c-analyzer.ts). |
| Taint checker | [CFamilyDefaultTaintChecker](../src/checker/taint/c-family/c-family-default-taint-checker.ts) | Extends the [C checker](../src/checker/taint/c-family/c/c-default-taint-checker.ts) directly. The [legacy C++ checker](../src/checker/taint/c-family/cpp/cpp-default-taint-checker.ts) also extends the C checker. |

The legacy single-language registrations remain available for compatibility tests. Graph-only runs use the shared [call graph checker](../src/checker/callgraph/callgraph-checker.ts).

## Inputs

Use a real Clang compilation database and select the translation units of each linked program explicitly. GCC metadata, response files, shell wrappers, C++ modules, and unsupported object/template semantics do not silently fall back to another parser.

List normalized compilation entry IDs from the source checkout:

```sh
node --import tsx -e 'require("./src/engine/parser/c-family/compilation-database").readCompilationDatabase(process.argv[1]).then(entries => console.log(JSON.stringify(entries, null, 2)))' /path/to/compile_commands.json
```

A build profile selects those IDs, each with the link domain to which the object actually belongs:

```json
{
  "version": 1,
  "profileId": "my-build-debug",
  "units": [
    { "entryId": "<normalized compilation entry ID>", "domainId": "my-linked-program" }
  ]
}
```

Repeat a compilation entry in separate domains when the same object belongs to independent programs. Never combine unrelated executables into one domain just because they live in one repository. The manifest records the selected inputs and frontend. Large intermediate files, including transient native output, can be released after conversion.

```sh
node --import tsx src/main.ts --language c-cpp \
  --sourcePath /path/to/project \
  --compileCommands /path/to/compile_commands.json \
  --buildProfile /path/to/build-profile.json \
  --report /path/to/new-empty-report-directory \
  --workerCount 2 --callgraphOnly --dumpAllCG
```

The compiled JavaScript entry also supports this mode. Clang and the appropriate SDK/system headers must be available to the compiler invocation. Compiler-provided contexts, including the language at the source argument's original position, determine header interpretation.

## Interpreting results

`analysis-manifest.json` records every selected translation unit, its domain, diagnostics, and terminal state. It also discloses compilation entries outside the selected profile and source files without compilation commands; it does not claim those files were analyzed. `complete` means the selected profile completed under the implemented semantics. Partial, failed, compiler-failed, conflicting-definition, changed-input, and timed-out analyses return a nonzero process status. An empty vulnerability report alone is never proof of completion.

Raw preprocessed files include full system headers. Compiler declaration metadata resolves real ABI identities; explicitly modeled APIs use those identities. Required ordinary wrappers without models retain their bodies transitively. Required unsupported system bodies and unsupported global initialization produce coverage diagnostics. Original file/line provenance appears in SARIF and callgraph output; unproven original columns are omitted.

Custom rules use declared API names and the existing trailing prefix wildcard syntax. Canonical symbol IDs remain internal. Default taint rules, exact compiler binding, link-domain isolation, and explicit incomplete states are part of this opt-in mode; general C++ class/virtual/STL semantics are not claimed.

## Acceptance evidence

The integration repository preserves the frozen 27 buildable fixtures, independent scorer, complete old C/CPP regression scores, source snapshots, and all failed real-project attempts. It has 13 dangerous cases, 13 safe controls, and one intentional preprocessing failure. The original C and C++ baselines are not rewritten.

## Export one compiler-configured AST

To inspect one translation unit, select a source file and provide its compilation database.

```sh
node --import tsx src/main.ts --language c-cpp --dumpAST \
  --sourcePath /path/to/project/src/file.c \
  --compileCommands /path/to/build/compile_commands.json \
  --report /path/to/new-ast.json
```

The same command accepts a C++ file. The report path must not already exist.
Without `--report`, the JSON is written to stdout. This differs from the legacy
single-file exporter, which can overwrite an existing report. A source file with
multiple distinct compilation entries is rejected and the error lists their IDs;
pass `--cCompileEntry <ID>` to choose one explicitly. Identical entries are
considered one command. Other C preprocessor CLI flags do not combine with this
mode; use the build's compilation command instead.

The default Clang backend uses a direct Clang compile command. It retains system
declarations while Clang resolves names and types, then excludes system
definitions from the exported tree. The preprocessed text keeps its compiler
line markers. `loc` refers to that text. `_meta.originalLocation` records the
presumed source file and start line. Original columns and end ranges are unknown.

The root's `_meta.compilerDump` records the selected command, backend, header
policy, and conversion status. A successful export may have
`partial_conversion` when some language features have only partial mappings.
The optional `--astBackend tree-sitter` export masks system headers before
parsing. The unified Clang backend does not mask those headers.

Choose a trusted compilation database. Supply the original build environment
when needed. Unsupported compiler options produce diagnostics. Export does
not create object files.

## Export a compiler-configured build target

The compile-database exporter also supports `--dumpAllAST`. Pass the source
root, the target compilation database and a new output directory. Add `--buildProfile` to restrict the export to a specific build.

```sh
node --import tsx src/main.ts --language c-cpp --dumpAllAST \
  --sourcePath /path/to/project \
  --compileCommands /path/to/build/compile_commands.json \
  --report /path/to/new-report-directory
```

The exporter selects entries whose source files lie within the source path and
match the requested language. Repeated identical entries are deduplicated.
Different configurations of the same file are exported separately under their
entry IDs. Select the intended build target when generating or filtering the
compilation database.

`manifest.json` records each entry, output, duration, and failure or syntax
status. The unified entry runs independent units concurrently, up to six by default. Use `--workerCount 1` for a serial run. Results follow the selection order. A compiler failure is recorded and later
entries continue. The process exits with code 2 when any entry fails. ASTs with
syntax diagnostics retain their diagnostics and have `syntax_errors` status.
Use a new output directory for each experiment.

## Experimental Clang AST frontend

The unified exporter defaults to `--astBackend clang`. This frontend
converts the selected Clang AST nodes into YASA UAST. It requires a direct Clang
compilation command and the target's working headers, generated files and macros.

```sh
node --import tsx src/main.ts --language c-cpp --dumpAST \
  --sourcePath /path/to/project/src/file.cpp \
  --compileCommands /path/to/build/compile_commands.json \
  --astBackend clang --report /path/to/new-clang-uast.json
```

Use the same flag with `--dumpAllAST` to export the selected compilation database
entries. `manifest.json` identifies the frontend and records
`conversionDiagnostics` for each successful export. Each partial conversion has
`partial_conversion` status. Compiler failures remain failed entries with a
nonzero final exit code. `--astBackend tree-sitter` explicitly selects the older syntax frontend.

The native input includes compiler line markers. Byte offsets are interpreted
against that exact preprocessed input, then mapped to presumed original start
lines. Project header definitions participate in the UAST. System definitions
are excluded from the standalone export. Original columns remain unknown.

### Build a project call graph

Configure the target with Clang and select its linked objects in the build profile. Use separate fresh report directories for the two commands.

```sh
node --import tsx src/main.ts --language c-cpp \
  --sourcePath /path/to/project --compileCommands /path/to/compile_commands.json \
  --buildProfile /path/to/profile.json --dumpAllAST --report /path/to/trees

node --import tsx src/main.ts --language c-cpp \
  --sourcePath /path/to/project --compileCommands /path/to/compile_commands.json \
  --buildProfile /path/to/profile.json --callgraphOnly --dumpAllCG --report /path/to/graph
```

The graph command accepts `--checkerIds callgraph` as an alternative to `--callgraphOnly`. Both invoke the common symbolic call-graph checker. A single `CFamilyAnalyzer` instance owns each link domain. It records direct calls, function-pointer assignments, callback registrations and candidate targets. No standalone graph is built from the compiler's direct references. Public project graph commands using the historical `--language c` or `--language cpp` show the migration command.

The public language is `c-cpp` for all three workloads. The isolated worker in `src/interface/c-family-analysis-worker.ts` uses the internal `cpp` runtime and explicitly selects `CFamilyAnalyzer`. This worker reads already converted UASTs. It takes each unit's language from its selected compile command and does not start a second source parser. Use `--callgraphOnly` or `--checkerIds callgraph` for graph-only timing. Adding just `--dumpAllCG` to a normal scan also runs the configured analysis.

The graph includes candidates from function-pointer parameters, forwarded
callbacks, and typed callback fields. Supported C++ patterns include local
static methods and callbacks stored by a known constructor or a typed
`std::queue` element. A candidate edge does not prove that the callback runs.
The analyzer does not simulate queue order, and dynamic dispatch can remain
partial. Check both diagnostics and target locations in `callgraph.json`.

### Shared frontend acceleration

Build the [native helper and driver](../native/clang-extractor/README.md) against the Clang 23 installation used by the compilation database. The scanner discovers the local build or accepts `YASA_NATIVE_CLANG_EXTRACTOR`. The default `auto` selection can retry a unit with Clang's JSON AST reader. Use `--nativeExtractor required` to diagnose incompatibilities and `--nativeExtractor off` for a Clang CLI baseline. The selection applies to C and C++.

1. A pool prepares the ordered compilation entries. A resident driver handles dependency snapshots and `-E`. Each unit retains its own flags, line map and input bytes.
2. The native extractor starts a fresh Clang compiler instance per unit. It reuses the PR #15 writer and its per-unit token-position and type-spelling caches. For both languages the pool can share the largest previously seen compatible expanded header prefix. An inner header is eligible only when the preceding wrappers contain no code or pragmas. The cache is scoped to one run and separates language, driver, semantic flags, directory, environment and expanded bytes. Preprocessing still runs per unit.
3. The compiler adapter converts selected nodes to UAST with declaration IDs. Symbol binding respects translation-unit-local declarations, C++ methods and overloads. A private compact transfer is available to graph-only jobs. The public AST export retains the standalone tree and original source mapping.

Inspect `manifest.json` for exports and `analysis-manifest.json` for graph jobs. Each unit records `frontend.actual`. A partial conversion keeps its diagnostics. An exported tree or a graph with edges does not imply complete semantics.

In `phase-timings.json`, `residentDriverJobs` counts dependency and preprocessing requests served by the paired driver. `expandedPchUnits` counts units using a precompiled prefix. The per-unit totals such as `nativeExtractMs` and `fusedConversionMs` overlap across workers. Use `totalMs` for the internal elapsed time. The preparation phase includes native extraction and early conversion. `uastConversionMs` includes late binding and transfer. `callgraphBuildMs` is part of `workerWallMs`.

### Analyze a mixed C and C++ build profile

The mixed-language analysis CLI accepts `--astBackend clang` with its existing
compilation database and build profile. It binds native declaration IDs to the
compiler symbol index, then passes UAST to the existing C-family analyzer.

```sh
node --import tsx src/main.ts --language c-cpp \
  --sourcePath /path/to/project \
  --compileCommands /path/to/build/compile_commands.json \
  --buildProfile /path/to/build/profile.json \
  --astBackend clang --dumpAllCG --report /path/to/new-analysis-directory
```

`analysis-manifest.json` records `astBackend`. Converter gaps make the unit
partial. Existing library-model, link-domain, uncovered-source and execution
checks still contribute their own diagnostics. The analysis consumes the
compiler-selected configuration. Additional macro configurations require
additional compile entries and an appropriate build profile.

The prototype covers common C declarations and expressions, direct and pointer
calls, compiler-expanded macros, aggregate initializers, selected `_Generic`
associations, common control flow, C++ records, template definitions and emitted
instantiations, captureless lambdas, range loops, exceptions and explicit member
initializers. Out-of-line methods are attached to their owning record.

Captured and generic lambdas, dependent template resolution, default arguments,
inline assembly, goto control flow and several allocation/lifetime constructs
have explicit partial-conversion markers. Inheritance and virtual dispatch also
remain partial. Unhandled nodes are retained as marked Noop nodes.
`_meta.clangBackend.unsupported` lists the categories encountered in the export.
A `converted` status measures this adapter's implemented syntax coverage. Engine
semantic coverage requires separate tests for the language feature in use.

Clang AST JSON includes system-library trees and template instantiations before
filtering. A template-heavy translation unit can therefore produce hundreds of
megabytes of intermediate JSON and require substantially more time than the
Tree-sitter route. Output node counts include those instantiations. Compare
call-site identities and independently adjudicated edges when evaluating graph
precision and recall.


### Native frontend hardening

Configured AST export now converts selected project declarations during the
strict declaration-reader pass. Compiler JSON formatting whitespace is collapsed
as the compiler writes it, with backpressure and preserved string contents and
token separators. Engine analysis retains its separate conversion pass because
required system wrappers are selected after declaration analysis.

Project default arguments are recovered from declaration IDs, including inherited
function defaults, method and constructor defaults, and in-class field
initializers. Call-site expansion records unresolved defaults as partial.
Explicit supplied arguments keep their own values. Simple reference captures
use the existing lexical closure binding. Value captures, init-captures and
`this` captures continue to carry partial diagnostics.

Forward goto statements use the existing label/state handling in the C-family
analyzer. Backward or unresolved jumps retain coverage diagnostics. Transparent
Clang wrappers preserve throw statements and their nested calls. String decoding
handles C escapes, UTF-8 and non-UTF-8 bytes, wide strings, and char32_t literals
used as numeric tables. Numeric tables become null-terminated UAST arrays.

Compiler metadata records implicit inline linkage for constexpr/consteval
functions and class-local friend definitions. Identical template definitions can
participate in multiple translation units. Conflicting bodies and ordinary
non-inline repeated definitions remain errors.
