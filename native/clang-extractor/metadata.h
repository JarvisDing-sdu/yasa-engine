#pragma once

#include "llvm/Support/JSON.h"

namespace clang {
class ASTContext;
}

namespace yasa {
struct ExtractionMetadata {
  llvm::json::Object metadata;
  llvm::json::Object
      constants; // AST mangled name -> exact decimal string or boolean
  llvm::json::Object unsupportedConstants; // inspected specialization -> reason
};
enum class MetadataUse { Full, Graph, Dump };
ExtractionMetadata collectMetadata(clang::ASTContext &context, llvm::StringRef prefixFile, MetadataUse use);
} // namespace yasa
