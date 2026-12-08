#include "clang/AST/ASTConsumer.h"
#include "clang/AST/DeclGroup.h"
#include "clang/Basic/SourceManager.h"
#include "clang/Frontend/CompilerInstance.h"
#include "clang/Frontend/FrontendPluginRegistry.h"
#include "clang/Lex/PPCallbacks.h"
#include "clang/Lex/Preprocessor.h"
#include "clang/Lex/HeaderSearch.h"
#include "llvm/Support/raw_ostream.h"

namespace {
struct PrefixInfo {
  clang::Preprocessor &pp;
  clang::SourceManager &sm;
  std::string header, marker, includedFile;
  clang::OptionalFileEntryRef includedEntry;
  bool reusable = true;
};

class PrefixCallbacks final : public clang::PPCallbacks {
  PrefixInfo &info;
public:
  explicit PrefixCallbacks(PrefixInfo &info) : info(info) {}
  void MacroExpands(const clang::Token &token, const clang::MacroDefinition &definition,
                    clang::SourceRange, const clang::MacroArgs *) override {
    const auto *macro = definition.getMacroInfo();
    const auto *id = token.getIdentifierInfo();
    if (!id || !macro || !macro->isBuiltinMacro()) return;
    // Other builtins depend only on the header location, the unchanged include
    // stack depth, language options, or the counter restored by Clang's PCH.
    auto name = id->getName();
    if (name == "__BASE_FILE__" || name == "__DATE__" || name == "__TIME__" || name == "__TIMESTAMP__")
      info.reusable = false;
  }

  void InclusionDirective(clang::SourceLocation hash, const clang::Token &, llvm::StringRef name,
                          bool angled, clang::CharSourceRange, clang::OptionalFileEntryRef file,
                          llvm::StringRef, llvm::StringRef, const clang::Module *, bool moduleImported,
                          clang::SrcMgr::CharacteristicKind) override {
    if (moduleImported || !file) info.reusable = false;
    if (!info.sm.isWrittenInMainFile(hash)) return;
    if (angled || name != info.header || !file || !info.includedFile.empty()) { info.reusable = false; return; }
    info.includedFile = file->getFileEntry().tryGetRealPathName().str();
    info.includedEntry = file;
  }
};

class AuditConsumer final : public clang::ASTConsumer {
  std::shared_ptr<PrefixInfo> info;
public:
  explicit AuditConsumer(std::shared_ptr<PrefixInfo> info) : info(std::move(info)) {}
  bool HandleTopLevelDecl(clang::DeclGroupRef group) override {
    for (const auto *decl : group)
      if (info->sm.isWrittenInMainFile(info->sm.getExpansionLoc(decl->getLocation()))) info->reusable = false;
    return true;
  }
  void HandleTranslationUnit(clang::ASTContext &) override {
    if (!info->reusable || info->includedFile.empty() || !info->includedEntry ||
        !info->pp.getHeaderSearchInfo().isFileMultipleIncludeGuarded(*info->includedEntry)) return;
    std::error_code ec;
    llvm::raw_fd_ostream file(info->marker, ec);
    if (!ec) file << info->includedFile;
  }
};

class AuditPreamble final : public clang::PluginASTAction {
  std::string header, marker;
  bool ParseArgs(const clang::CompilerInstance &, const std::vector<std::string> &args) override {
    if (args.size() != 2) return false;
    header = args[0];
    marker = args[1];
    return true;
  }
  std::unique_ptr<clang::ASTConsumer> CreateASTConsumer(clang::CompilerInstance &ci, llvm::StringRef) override {
    auto info = std::make_shared<PrefixInfo>(PrefixInfo{ci.getPreprocessor(), ci.getSourceManager(),
                                                        header, marker, {}, {}, true});
    ci.getPreprocessor().addPPCallbacks(std::make_unique<PrefixCallbacks>(*info));
    return std::make_unique<AuditConsumer>(std::move(info));
  }
};

clang::FrontendPluginRegistry::Add<AuditPreamble> action("yasa-pch-audit", "Check a C prefix for cross-TU PCH reuse");
}
