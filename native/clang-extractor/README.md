# Optional native Clang extractor

The C-family scanner can read a compact projection of Clang’s C and C++ ASTs. The scanner continues to use its compilation database, selected build profile, dependency snapshots and preprocessed source map. The helper consumes the exact generated `.i` or `.ii` bytes in one LibTooling invocation.

## Build

Use CMake 3.20 or newer and matching LLVM **23.x** and Clang development packages, including their CMake package files, headers, `clang-cpp`, shared LLVM, Clang resource directory and driver. The standalone helper links against Clang’s versioned C++ ABI. Build separately for each supported platform and toolchain. Apple Command Line Tools’ `libclang.dylib` alone supplies a different API.

On macOS with Homebrew LLVM and CMake installed:

```sh
native/clang-extractor/build.sh
ctest --test-dir native/clang-extractor/build --output-on-failure
```

On Linux with the corresponding LLVM/Clang development installation:

```sh
LLVM_PREFIX="$(llvm-config-23 --prefix)" native/clang-extractor/build.sh
ctest --test-dir native/clang-extractor/build --output-on-failure
```

The build script checks llvm-config-23, llvm-config and Homebrew’s llvm and llvm@23 kegs. On Ubuntu, use matching clang-23, LLVM development headers, Clang development headers and the clang-cpp shared development library from the same package set. To use the upstream binary release or a distribution prefix directly with CMake:

```sh
cmake -S native/clang-extractor -B native/clang-extractor/build \
  -DCMAKE_PREFIX_PATH="$LLVM_PREFIX" -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_C_COMPILER="$LLVM_PREFIX/bin/clang" -DCMAKE_CXX_COMPILER="$LLVM_PREFIX/bin/clang++"
cmake --build native/clang-extractor/build --parallel 2
```

A versioned Ubuntu installation typically uses `/usr/lib/llvm-23`; a release archive can use another prefix when it includes all the development components. `CMAKE`, `BUILD_DIR` and `BUILD_JOBS` override the build executable, directory and concurrency. For a multi-toolchain host, prefer an explicit `LLVM_PREFIX`. After linking, CMake executes both the chosen driver and the helper to verify the canonical driver path, Clang version string, default target and canonical resource path. Runtime handshake checks these again for the actual selected compiler. Python 3 enables the CTest comparison against the installed driver. The default local executable is `native/clang-extractor/build/yasa-clang-extractor`. Product packages should carry the shared libraries and resources appropriate for the chosen driver or specify a supported local installation.

## Shared build-profile path

The public entry point for C, C++ and mixed targets is `--language c-cpp`. The [build-profile guide](../../docs/c-family.md) provides commands for standalone UAST export and full call graphs. A paired installation provides both `yasa-clang-driver` and `yasa-clang-extractor`. The resident driver processes dependency and preprocessing jobs. The extractor creates a separate compiler instance for each expanded translation unit. The pool can share a precompiled prefix when the language, compiler context, offset and expanded header bytes match. Prefix reuse is scoped to the current job. A failed PCH build leaves the ordinary full-unit input available.

Graph jobs negotiate `compactGraph` before requesting `--compact-graph`. The helper confirms the transfer in `manifest.json` with `graphTransfer`. In this mode a statement range can encode its start as a byte offset and its end as `[offset, tokenLength]` with an optional third value of `1` for a macro. The consumer checks bounds, the marker and the negotiated mode. Local variables are bound inside their function or method. The linker index still receives static storage and external references. The graph is produced by the standard YASA checker after conversion. The standalone UAST export does not enable the private graph format.

## Selection and fallback

The Node scanner starts the helper with `--capabilities`. Schema version 1 carries the linked Clang version string, LLVM version, build-time driver realpath, driver default target and resource directory. The consumer also checks the selected driver’s effective frontend job and the target actually used to parse the unit. Darwin’s default target string and its deployment-version triple can differ. A compiler wrapper with a different realpath falls back even if its reported version, target and resources match. Symlink aliases of the paired binary, such as the matching clang/clang++ pair, pass the identity check. Missing or incompatible installations use the existing JSON path.

Each invocation uses a fresh output directory and the following arguments:

```text
yasa-clang-extractor --input UNIT --output DIR --context CONTEXT_JSON \
  --source-map SOURCE_MAP_JSON --driver ABSOLUTE_CLANG [--modeled NAMES_FILE] \
  -- COMPILE_SEMANTIC_FLAGS -x cpp-output|c++-cpp-output
```

Run from the translation unit’s compilation directory. The caller supplies the validated semantic flags from the original command, with its compile actions and warning promotions removed as in the legacy dump. `NAMES_FILE` contains one modeled API name per line. The helper adds the syntax-only action itself.

| Output | Fields used by the scanner |
|---|---|
| `tree.json` | Clang-native JSON for project declarations and required wrapper ranges, with the system declaration shells, subscript methods and constant-related syntax consumed by the existing UAST converter. |
| `metadata.json` | Ordered declarations and references, raw byte ranges in the preprocessed unit, linkage and diagnostics for unsupported syntax. Raw Clang IDs refer to the same in-memory AST as `tree.json`. |
| `constants.json` | Supported compiler-evaluated constants keyed by the compiler symbol. Values use decimal strings or booleans. |
| `manifest.json` | Compiler and effective target, unit/language/source identity, exact input size and SHA-256, output sizes and SHA-256, and unsupported-value reasons. This file is published last. |

When `--capabilities` reports both `compactGraph` and `streamGraph`, a
resident client can request `--compact-graph --stream-graph`. A successful
response contains the UTF-8 JSON bytes for the tree, metadata and constants
in that order, followed by the usual NUL terminator. The helper publishes
`manifest.json` with `streamGraph: true` before terminating the response.
Each entry in `files` describes a slice of the response, including its
trailing newline. Only the manifest is written in the output directory.
The client checks the total byte budget, individual lengths and SHA-256
digests. For ordinary C fields and enumerators, locations can contain only
byte offsets and token lengths. The client resolves these using its full
source map. The standalone protocol is unchanged.

A successful helper process certifies the artifact contract. YASA still performs cross-unit symbol binding, rule binding, status propagation, call-graph construction and taint analysis. An unsupported conversion can therefore remain `partial` on either backend. The consumer validates the manifest and artifacts before using them. In `auto` mode a native failure or an unrepresentable requested constant retries the CLI from the original input. In `required` mode the same failure is reported for the TU. External PCH/module inputs and payloads over the consumer's validation budget also require the CLI. Source and dependency changes are scan failures.

For a successful native TU, `analysis-manifest.json` records `frontend.actual = "native"` and `frontend.constantProducer = "clang-ast-apvalue"`. The UAST retains its historical `valueSource` encoding for compiler-supplied template constants. Use the TU metadata to identify the actual producer. The native resolver consumes checked APSInt values directly without an IR-dump subprocess.
