# Experimental C/C++ build-profile scanning

Use `--language c` for a C profile, `--language cpp` for a C++ profile, or `--language c-cpp` for a mixed profile. The mixed form also accepts single-language profiles. The compile command selects each unit's language. The same Clang frontend supplies `--dumpAST`, `--dumpAllAST` and the full call graph. Legacy single-language export flags remain available for reproducing older runs.

## Engine interface

Run a full C graph from the Engine checkout with an empty or new report directory.

```sh
node --import tsx src/main.ts --language c \
  --sourcePath /path/to/project \
  --compileCommands /path/to/compile_commands.json \
  --buildProfile /path/to/build-profile.json \
  --report /path/to/graph \
  --dumpAllCG --cgAlgo SUMMARY --workerCount 6 --backendWorkers 4
```

| Request | Behavior |
| --- | --- |
| `--dumpAllCG --cgAlgo DEFAULT` | Build the full graph with the existing Engine interpreter. Works for C, C++ and mixed profiles. |
| `--dumpAllCG --cgAlgo SUMMARY` | Build a full graph from C UAST summaries. Selects lean graph-only mode automatically. Requires the native Clang helper. |
| `--dumpCG --checkerIds callgraph` | Interpret from `main` and configured entry points. Use `--entrypointMode ONLY_CUSTOM` to restrict it to configured roots or `SELF_COLLECT` for `main`. |
| `--dumpAST` or `--dumpAllAST` | Export the selected ASTs. A build profile is optional for exports. |

Project scans use the Engine command parser and `initAnalyzer(dir, args)`. In the SDK, call `await analyzer.analyzeProject(dir)` to obtain `status` and `manifestPath`. On a build, [CFamilyAnalyzer.preProcess](../src/engine/analyzer/c-family/c-family-analyzer.ts) calls `Parser.parseProject` once for the entire project. Existing nonempty report directories remain intact.

### Project dispatch

The [analyzer registry](../src/interface/analyzer-registry.ts) owns language defaults, framework analyzers and project selection. The CLI and SDK use the same constructor lookup in `initAnalyzer`. All project scans enter `analyzeProject` through the common dispatcher.

| Request | Registered analyzer |
| --- | --- |
| Standalone C or C++ without a build profile | `CAnalyzer` or `CppAnalyzer` |
| C, C++ or mixed project with compilation database and build profile | `CFamilyAnalyzer` |
| Link-domain worker with bound translation units | `CFamilyAnalyzer` |

The build flags select `CFamilyAnalyzer` automatically. The CLI also accepts `--analyzer CFamilyAnalyzer` and maps the former project name `--analyzer CFamilyProjectAnalyzer` to the same class for compatibility.

The C-family registration validates incomplete build requests before the ordinary Engine can clean a report directory. The host uses request-local options. [withBuildReport](../src/interface/c-family-runner.ts) installs the graph cache and domain consumers before preprocessing and publishes the combined report afterwards. Each worker initializes its own checker and symbol tables so independent link domains and live SDK analyzers keep separate state.

### Parser entry point

[Parser.parseProject](../src/engine/parser/parser.ts) accepts a C, C++ or mixed build profile. It selects compilation commands, preprocesses each translation unit, converts it to UAST and binds symbols separately within each link domain. A direct caller can read the bound modules after the compiler workers have exited. Use a fresh report directory for each build and keep it until the last reader finishes.

```ts
const project = await Parser.parseProject(root, {
  language: 'c', compileCommands, buildProfile, reportDir,
  workers: 6, backendWorkers: 4, callgraphOnly: true,
})
for (const domain of project.domains) {
  for await (const { moduleFile, ast } of domain.modules()) {
    console.log(domain.domainId, moduleFile, ast.type)
  }
}
```

The Engine supplies a [domain consumer](../src/engine/parser/c-family/parse-domain.ts) so analysis can overlap binding. In pooled graph-only runs with multiple backend workers and no configured entry points, each multi-unit domain publishes readiness flags in profile order as the compiler workers finish binding. Other runs deliver bound files after that domain finishes. The compiler still builds the symbol index from all prepared units in a domain before publishing any of them.

When a worker receives `cFamilyUnits`, its `preProcess` calls `scanModules` to read bound UASTs lazily through `parseTranslationProject`. Workers never re-enter `Parser.parseProject`. The common callgraph checker selects the algorithm in `startAnalyze`. AST export uses the compiler frontend and ends at conversion. Single-file parsers without build inputs remain available.

The standard `callgraph.json` exposes top-level `nodes` and `edges`. A single domain keeps the original Engine IDs. Multiple domains qualify the IDs and both edge endpoints with the profile/domain pair. For compatibility, `--language c-cpp` without `--cgAlgo` or `--dumpCG` retains the previous `domains[].graph` envelope. Select either representation explicitly with `--graphFormat standard` or `--graphFormat domains`. Both read the same internal graph cache. The project manifest records `cgAlgo` and `graphFormat`. The scan summary exposes `cgAlgorithm` and `totalTimeMs`.

`--functionSummaries` remains an alias for `--cgAlgo SUMMARY`. The summary algorithm rejects C++ units, explicit entry points, entry-only graphs, additional checkers and `--cacheDir`. C/C++ profiles reject `--cgAlgo CHA`. For libraries without `main`, use a full graph or supply custom entry points for `--dumpCG`.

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

The graph command accepts `--checkerIds callgraph` as an alternative to `--callgraphOnly`. Both invoke the common callgraph checker. One primary `CFamilyAnalyzer` owns the ordered graph in each link domain. It records direct calls, function-pointer assignments, callback registrations and candidate targets. No standalone graph is built from the compiler's direct references. Single-language project graph commands also require both build inputs.

#### Optional parallel graph backend

For graph-only analysis, add `--workerCount 6 --backendWorkers 4` to the graph
command above. The first flag limits compilation tasks. The second limits
the number of concurrent backend workers and defaults to one. With multiple
domains each worker takes one domain. Keep the original build profile.

For one all-C link domain, `--leanGraph --callgraphOnly --backendWorkers 4`
uses the primary interpreter and up to three additional Node worker threads
(subject to available CPU parallelism). This requires Clang and no explicit
entrypoint rules. All threads run the Engine's symbolic interpreter. The
primary reads each UAST once and processes roots in profile order. Before
installing parent links it forwards eligible function bodies and ordered C
type declarations to the other threads. Each thread receives declarations
for its own direct callees. The primary handles empty bodies and retains
all executable code for fallback. This projection is private to the reader.
The UAST files on disk still contain the original declarations. With fewer
units than workers each thread loads the same units and interprets a
different range of function roots.

Only local computations and eligible direct calls run on other threads.
The primary verifies the callee binding and prior graph visibility before
merging each root. It interprets the root locally if a dependency is missing,
a pointer output matters, or a worker fails. Globals, indirect calls and
callbacks stay on the primary. The extra heaps, module scans and merging
can cost more than the parallel work saves. Use `--backendWorkers 1` for
a serial reference.

With a limit above one, the native Clang compiler pool can deliver completed
UAST files while subsequent units are being converted. The analyzer waits
for each file in profile order. Failed units keep their diagnostics and are
skipped. Rules that resolve explicit entrypoints after conversion, domains
with fewer than two prepared units, and runs without the compiler pool
use the existing batch handoff. Independent domains can still overlap.
Each active analyzer has its own heap. Reduce the limit on memory-constrained
machines.

Check `analysis-manifest.json` under `backend` for `workerLimit`, `peakWorkers`
and `pipelinedDomains`. For function parallelism, inspect each domain's
`functionWorkers`. Worker 0 is the primary in the domain process. `executed`
counts root attempts, `committed` counts accepted roots, and `instructions`
counts accepted interpretation events. A trivial leaf may have none. The
`calls` field on auxiliary threads counts accepted call expressions.
`interpretMs` sums time inside root execution and `waitMs` measures waiting
for peer readiness or results. `peakWorkers` uses overlapping execution
intervals of workers with accepted results. Compare `domainWallMs` in `phase-timings.json` to time
the domain stage including conversion, analysis and collection. The other
stage counters accumulate durations across domains and may overlap. Use
fresh report directories and measure process start to exit for total latency.
The stored `argv.json` uses the completed request and can be replayed without
a readiness pipe while the unit files are retained.

#### Experimental C function summaries

Use `--dumpAllCG --cgAlgo SUMMARY` for a C-only profile. To compare the original interpreter on the same lean UAST pipeline, use `--dumpAllCG --cgAlgo DEFAULT --leanGraph`. Keep both worker counts and the build inputs fixed.

The Engine reads the bound UAST, summarizes definitions and initializers,
and collects assignments, calls and returns. Within a link domain a worklist
propagates function addresses through parameters, return values, globals and
typed fields. Discovering an indirect target connects its arguments and return
slot, including values that arrived earlier. The common callgraph checker
emits the graph using the original call sites. Targets without project
definitions and unresolved calls must be excluded from internal edge counts.

The local CFG preserves statement order, branches and joins. A simple
return such as `return callback` is represented as a dependency on a formal
parameter. Each caller substitutes its own arguments. This also works across
forwarding calls. Cycles and unsupported expressions retain the shared
fixed-point constraints.

A field location consists of a declaration or global identity, an optional
array index and a member path. Writes through formals are instantiated with
the receiver and value from the same call. A read with an unknown index sees
all tracked elements, and a write with an unknown index may affect each
element.

For a chain such as `view->channel->ops.run`, the solver first locates
the `channel` field of this view, then follows its possible pointees before
appending `.ops.run`. The index includes aggregate initializers and stores
from the whole link domain. A helper that returns a pointer field is
instantiated using the actual arguments at the call site. The same binding
is used for the destination and the value of an indirect store. Indexes
are built on demand. Cyclic dependencies, unknown stores, a pointer member
whose address is taken, and unsupported array receivers prevent use of a
partial index. A known whole-record store also invalidates the affected
receiver type. This is a bounded analysis and some identifiers can still
be merged across calls.

For an automatic record, the CFG can keep the most recent explicit callback
or object address and capture it at a read, including a copy by value.
An explicit null assignment contributes no callback at a branch join.
An unknown assignment discards the local snapshot. A private pointer
initialized to that record's address can access the same binding. Passing
the pointer on, entering a loop header, or joining a branch with an unknown
definition drops the refinement. Other stores still accumulate possible
targets. A repeated branch on an unchanged int parameter can select one
of two known callback addresses. Small integer guards support simple local
arithmetic, comparisons and masks.

Within a closed link domain the analyzer can relate a record's tag to an
immutable dispatch table. The two fields must have a unique paired assignment
from formals and all known calls to the initializer must supply constant tags
and known table addresses. Narrowing requires an equality at the call or the
normal exit of a guarded search loop followed by a non-null check, and the
tables must account for the full candidate set. Unknown tags or additional
field writers keep the original candidates. This assumes all relevant writes
are visible in the selected C units. Bytewise writes and unmodeled external
mutation can invalidate that assumption.

The analyzer also checks whether a global pointer to a constant table
can ever leave its initial value. For example, assume `p` starts at
`&a` and every write changing it follows an entry guard
`if (p != &b) return;`. When `a` and `b` are distinct immutable tables,
no such write can be the first change. Taking the address of `p` or
adding an unguarded write of another value disables this refinement.
Forwarding through a member additionally requires a unique table source
and no other usable table of that type in the closed domain.

Unknown aliases and excessive expansion fall back to the field index.
Distinct runtime instances of one declaration can still share a location.
The model tracks callback propagation only.

After the ordinary fixed point, an indirect call through a guarded callback
on the current frame can use a more precise set of targets. The reader and
writer must load the frame through the same typed field, use the same bit
test and agree on the transition from an active state back to idle. The
solver checks the callback arguments at every observed registration. An
explicit null registration can rule out even a single stale target. In
that case the graph keeps the unresolved call site. An unknown argument
leaves the existing set intact. Reads through other frames are unaffected.

The model recognizes adjacent registration and dispatch, and a protected
transfer that uses setjmp and longjmp. It assumes a closed set of typed
registrations, representable state codes and no unobserved changes to the
current frame during a transfer. Intervening effects, unrecognized guards
and escaped registration functions can prevent refinement. The model does
not reconstruct the entire suspended stack or prove arbitrary C aliases.

For remaining calls with multiple candidates, the analyzer checks for a
callback invoked through a successor node in an ordered list. In a pointer-to-pointer insertion loop
the final comparison constrains the successor and the last successful
comparison constrains the predecessor. The resulting relation is non-strict
in either direction. Two neighboring nodes can use the same method.

The analyzer pairs the constructor's immutable method table with the range
of integer tags supplied at its call sites. A method shared between tables
gets the union of their possible ranges. A dynamic table argument contributes
to any table that might have escaped. For ascending order, a candidate is
excluded only if its maximum rank is below the current handler's minimum.
The rule also accepts descending order and one layer of direct forwarding.
It requires the same receiver at all observed invocations of that method,
a private insertion cursor and a newly allocated node. As elsewhere, this
assumes a closed set of typed writes in the analyzed units. An allocator
hook initialized from `calloc` is assumed to preserve its allocation
contract when replaced by a supplied allocator. Bit-field tags, other
link mutations, unknown receiver bindings and incomplete ranges cannot
justify removing targets. Projects with opaque object mutations, unobserved
constructors or incompatible allocator hooks can violate these assumptions.

Remaining queries enter bounded symbolic replay. The interpreter uses the same bound C UAST
and control-flow builder. It follows predecessors of the requested call,
keeps paths separate at joins, and binds known helper arguments to a new
frame while sharing the caller's memory. Equality predicates refer to the
original integer input, so assigning a different value does not carry its
old guard forward. For internal functions with no observed address escape,
the interpreter can also replay the direct caller prefixes to recover the
incoming state. Every caller must be accounted for.

A replay uses at most 512 evaluation steps, three nested helper activations
and eight direct caller contexts. Local replay and the retry from the
callers have separate step budgets. Unsupported effects, unknown targets,
loops in the prefix and exhausted budgets keep the original candidates.
An empty result from symbolic replay is inconclusive. Only a complete, nonempty strict subset
can replace a dispatch constraint. The solver then runs once more so a
discarded target does not keep contributing arguments and return values.
No second pass is needed when all candidates stay the same. This interpreter
does not reconstruct a suspended stack across a nonlocal jump.

In the manifest, `domains[].functionSummaries.replay` counts ambiguous
sites, queries retried from callers, refined sites, removed candidates,
unchanged results and fallback reasons. `ordered` counts the subset of refined
sites resolved using ordered lists. `handoffs` counts current-frame refinements,
including `emptyHandoffs` with no internal target. A single-target handoff
contributes to `refined` but not to `ambiguous`. `ms` includes all refinements.
`initialSolveMs` measures the first fixed point. `rerun` indicates a second
solve. The enclosing `solveMs` includes lookup, replay and any second solve.
The removed-candidate count excludes downstream effects of the second pass.

For this mode the compiler keeps ordered fields grouped by their owning
C record, including nested passive layouts. Declarations with initializers
or executable children stay on the ordinary path. Within each link domain
a compiler worker can omit duplicate passive tags and typedefs when an
earlier unit on that worker already emitted the declaration successfully.
The ordered Engine reader handles duplicates across workers. Consequently
each private UAST file is part of a domain and must be replayed in the
original profile order. The standalone AST export is unaffected.
`uastConversionUnitTotals.repeatedLayouts` counts declarations omitted
before hashing and writing the private UAST.

The Engine still predeclares functions before processing global initializers.
When a C definition matches its module's unique predeclared UAST node, the
definition pass reuses that closure and clears its pending flag. Conditional
definitions, different nodes sharing a name, and nested functions keep the
normal registration logic. The type and callback indexes still see the
entire module in profile order.

In private C summary UASTs, the compiler keeps the parent hash chain
for call sites, member accesses and declarations. It omits hashes from
unreferenced subtrees and drops intermediate source ranges inside function
bodies and signature types. Function definitions, call sites and file-scope
initializers keep their ranges. The Engine restores module file names and
parent pointers while indexing calls and tables in breadth-first order.
The reader visits a declaration after restoring its direct children so
local table identifiers can be distinguished by compilation unit.

For one domain, `--backendWorkers` limits parallel summary extraction, including
the primary thread. Propagation and graph emission run on the primary. Threads
incur startup and UAST decoding costs. Test both one and four workers.
Inspect `domains[].functionSummaries` in `analysis-manifest.json` for per-thread
function counts, peak overlapping extraction batches, call sites, unresolved
calls, propagated facts and solve/emit timings. Extraction overlaps module
loading. Measure start to exit for the full cost.

This approximation merges callers at shared formals and return slots. Mutable
fields can merge separate objects of the same type. General pointer arithmetic,
writes through pointer parameters and path conditions are only partly modeled.
Check extra and missing targets against labelled sites before adopting it.
The mode is intended for graph-only experiments.

#### Stream native graph data

Add `--leanGraph` to a Clang `--callgraphOnly` or `--checkerIds callgraph`
command after rebuilding the native extractor. The flag is optional and
can be combined with `--backendWorkers` and `--cacheDir`. A compatible
resident helper sends the tree, declaration metadata and constants over
its existing pipe. The compiler still converts the tree to UAST, binds
cross-unit symbols and sends the result to `CFamilyAnalyzer`. The link
index omits references to automatic locals, parameters and enumerators.
Their expressions remain in the tree for conversion and callback analysis.
Each payload is checked against the sizes and SHA-256
digests in `native/manifest.json` before conversion. Older helpers and
one-shot invocations keep the usual file handoff.

For streamed C inputs, a paired driver supporting `--snapshot-version`
can expand macros and collect dependencies in one `-E -MD` request.
It hashes the compiler's input buffers and reports the digests over the
same pipe. The caller checks them against the dependency file and reads
the files again after expansion and after declaration analysis. When the
input snapshot is complete, the first check overlaps Clang parsing the
frozen preprocessed input. Both checks must pass. Missing
coverage triggers a new `-M` and a fresh expansion. Conflicting digests
fail the unit. C++, older drivers and ordinary AST dumps keep both passes.
Check `singlePassUnits`, `snapshotReplayUnits` and `residentDriverJobs` in
`precompileUnitTotals` to distinguish these cases. Rebuild both native
executables when upgrading an existing installation.

For each streamed unit, `selection-map.json` contains only the line ranges
needed to select declarations. The complete source map stays in memory.
The report omits `source-map.json`, `prepared.json`, `declarations.json`
and the three native JSON payload files. It retains the UAST and project
text for backend replay. Leave the flag off to inspect all intermediate
files. Cache hits may skip unit generation entirely.

Check `precompileUnitTotals.streamedGraphUnits` and `streamedGraphBytes`
in `phase-timings.json` for the number of streamed units and the total
payload bytes. Compare cold runs with fresh reports and no `--cacheDir`.

The compiler pool keeps its existing memory budget. When a pending UAST
exceeds that budget, the compiler serializes it to `unbound-uast.v8`
until the domain symbol index is ready. For streamed C units, redundant
paths and unused expression metadata are omitted from that temporary
file. Conversion and symbol indexing share the same byte coordinates.
The parser restores generated
paths before hashing. Fully resolved top-level C enums and simple record
layouts also skip construction of nodes the graph would discard.

In the private C stream, Clang sends each eligible top-level enumerator's
name and declaration ID, plus the folded value for explicit initializers.
The extractor checks every value, including implicit successors, before
shortening any member. Wide values, casts it cannot verify, attributes
and local enums keep their initializer trees. Type declarations can use
byte offsets and token lengths in place of repeated include stacks.
The converter resolves those positions using the original source map.
These changes leave C++ and the full AST export unchanged.

Check `inMemoryUastUnits`, `spilledUastUnits` and `spilledUastBytes` in
`precompileUnitTotals`. A missing counter means zero. Temporary files
are removed after binding, so the final report size excludes these writes.
Memory availability can change the number of spills between runs.

In lean mode the instruction summary uses compact keys for the instruction
type, source file and four coordinates. Large coordinates use the full
text key. Detailed performance logs always keep readable file paths.

The engine now builds for ES2022 to keep native private fields on Node 18
and newer. Across analysis modes, each Unit keeps its symbol identity in
a private field. Proxies and prototype-based clones use a separate weak
map so that registering a copy cannot reuse the original object's token.

#### Optional local call graph cache

Add `--cacheDir /path/to/local-cache` to the Clang graph command. Reuse the
cache directory across runs and give each run a fresh, separate `--report`
directory. The cache is opt-in and works with native extraction on macOS or
Linux, graph-only runs and rules without explicit entrypoints. Keep the cache
private. It contains project text, compiler contexts, generated UASTs and
graph data. Old objects are retained. Delete the cache directory between
runs to reclaim space.

The first run writes a snapshot after validating the scan inputs. Later runs
check the engine, native executables, build contexts, configuration and
dependency contents. They repeat Clang preprocessing to detect changed
include resolution and macro expansion. An unchanged scan reuses the graph
and emits the top-level reports without recreating per-unit files or domain
worker logs. For a partial hit, the compiler pool restores the matching
UASTs and local indexes, then merges symbols and rebuilds domain graphs.
A changed set of function definitions additionally invalidates reused units
in that link domain. Omit the flag when you need all intermediate files or
worker replay. Generated call-site hashes in cache mode use unit identities
so they remain stable when the report directory changes.

Read `cache` in `analysis-manifest.json` or `scan_summary.json` for
`graphHit`, `unitHits`, `unitMisses`, `validationMs` and `stored`. A hit
retains the original unit diagnostics and partial status. Compare end-to-end
process time including validation, report output and cold cache writes.

The public language can be `c`, `cpp`, or `c-cpp` with a matching profile. The isolated worker in `src/interface/c-family-analysis-worker.ts` uses the internal `cpp` runtime and explicitly selects `CFamilyAnalyzer`. This worker reads already converted UASTs. It takes each unit's language from its selected compile command and does not start a second source parser. Use `--callgraphOnly` or `--checkerIds callgraph` for graph-only timing. The legacy `--language c-cpp --dumpAllCG` command without an algorithm or checker selection continues to run the configured analysis as well.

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
