#pragma once

#include "metadata.h"
#include "llvm/Support/JSON.h"
#include <set>
#include <string>

namespace clang {
class ASTContext;
}
namespace llvm {
class raw_ostream;
}

namespace yasa {
void writeSelectedTree(clang::ASTContext &context,
                       const llvm::json::Array &sourceMap,
                       const std::string &sourceFile,
                       llvm::json::Object &metadata,
                       const std::set<std::string> &models,
                       llvm::raw_ostream &output, llvm::StringRef prefixFile, MetadataUse use,
                       bool streamGraph);
}
