#!/bin/sh
set -eu
srcdir=$(CDPATH='' cd "$(dirname "$0")" && pwd)
builddir=${BUILD_DIR:-"$srcdir/build"}
cmake_bin=${CMAKE:-cmake}

# LLVM_PREFIX selects the compiler, development headers and matching shared libraries.
if [ -z "${LLVM_PREFIX:-}" ]; then
  for config in llvm-config-23 llvm-config; do
    if command -v "$config" >/dev/null 2>&1; then
      case $("$config" --version) in 23.*) LLVM_PREFIX=$("$config" --prefix); break ;; esac
    fi
  done
  if [ -z "${LLVM_PREFIX:-}" ] && command -v brew >/dev/null 2>&1; then
    for formula in llvm llvm@23; do
      prefix=$(brew --prefix "$formula" 2>/dev/null) || continue
      if [ -x "$prefix/bin/llvm-config" ]; then
        case $("$prefix/bin/llvm-config" --version) in 23.*) LLVM_PREFIX=$prefix; break ;; esac
      fi
    done
  fi
  if [ -z "${LLVM_PREFIX:-}" ]; then
    echo 'Set LLVM_PREFIX to a matching LLVM/Clang 23 development installation.' >&2
    exit 2
  fi
fi
"$cmake_bin" -S "$srcdir" -B "$builddir" \
  "-DCMAKE_PREFIX_PATH=$LLVM_PREFIX" \
  "-DCMAKE_C_COMPILER=$LLVM_PREFIX/bin/clang" \
  "-DCMAKE_CXX_COMPILER=$LLVM_PREFIX/bin/clang++" \
  -DCMAKE_BUILD_TYPE=Release
"$cmake_bin" --build "$builddir" --config Release --parallel "${BUILD_JOBS:-2}"
"$builddir/yasa-clang-extractor" --capabilities
