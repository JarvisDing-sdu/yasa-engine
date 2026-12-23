// Traverse the same lexical children as Clang's JSONDumper, collecting only
// the fields consumed by compiler-declarations.ts. Do not materialize an AST
// DOM.
#include "metadata.h"
#include "clang/AST/ASTContext.h"
#include "clang/AST/ASTNodeTraverser.h"
#include "clang/AST/DeclCXX.h"
#include "clang/AST/DeclTemplate.h"
#include "clang/AST/ExprCXX.h"
#include "clang/AST/Mangle.h"
#include "clang/Basic/SourceManager.h"
#include "clang/Lex/Lexer.h"
#include "llvm/ADT/DenseMap.h"
#include "llvm/ADT/SmallString.h"
#include "llvm/ADT/SmallVector.h"
#include "llvm/ADT/StringExtras.h"
#include "llvm/ADT/StringSet.h"
#include <algorithm>
#include <optional>
#include <stdexcept>
#include <type_traits>

namespace yasa {
namespace {
using namespace clang;
using Object = llvm::json::Object;
using Array = llvm::json::Array;
using Bytes = std::pair<unsigned, unsigned>;

std::string pointerId(const void *ptr) {
  return "0x" + llvm::utohexstr(reinterpret_cast<uintptr_t>(ptr), true);
}

Object rangeObject(Bytes range) {
  return Object{{"begin", range.first}, {"end", range.second}};
}

struct Frame {
  const Decl *decl = nullptr;
  const Stmt *stmt = nullptr;
  bool inner = true;
  std::optional<bool> childrenInInner;
};

struct Collector {
  ASTContext &ctx;
  SourceManager &sm;
  ASTNameGenerator names;
  llvm::SmallVector<Frame, 32> frames;
  Array declarations, references, unsupported;
  Object constants, unsupportedConstants;
  llvm::StringSet<> trivial;
  // A missing entry means no direct compound body; nullopt means its range is
  // unavailable.
  llvm::DenseMap<const Decl *, std::optional<Bytes>> bodies;

  llvm::StringRef prefixFile;
  MetadataUse use;
  Collector(ASTContext &ctx, llvm::StringRef prefix, MetadataUse use)
      : ctx(ctx), sm(ctx.getSourceManager()), names(ctx), prefixFile(prefix), use(use) {}

  template <class F> void AddChild(F run) { AddChild("", run); }
  template <class F> void AddChild(llvm::StringRef label, F run) {
    if (frames.size() >= 1024)
      throw std::runtime_error(
          "metadata AST nesting exceeds native traversal limit");
    bool inner = true;
    if (!frames.empty()) {
      // JSONNodeDumper opens a single child array, named by the FIRST child.
      // With array_filler, later explicit siblings also sit outside "inner".
      auto &childArray = frames.back().childrenInInner;
      if (!childArray)
        childArray = label.empty() || label == "inner";
      inner = *childArray;
    }
    frames.emplace_back();
    frames.back().inner = inner;
    run();
    if (frames.back().inner)
      finish(frames.back());
    frames.pop_back();
  }
  void Visit(const Decl *d) { frames.back().decl = d; }
  void Visit(const Stmt *s) { frames.back().stmt = s; }
  template <class... T> void Visit(const T &...) {}

  std::optional<unsigned> offset(SourceLocation location) const {
    if (location.isInvalid())
      return {};
    const auto spelling = sm.getSpellingLoc(location);
    if (spelling != sm.getExpansionLoc(location))
      return {};
    // JSON offsets are raw file offsets. The contract receives a preprocessed
    // .i/.ii as the main physical file; #line affects only presumed locations.
    if (!sm.isWrittenInMainFile(spelling)) {
      auto file = sm.getFileEntryRefForID(sm.getFileID(spelling));
      if (prefixFile.empty() || !file || file->getName() != prefixFile) return {};
    }
    return sm.getFileOffset(spelling);
  }

  std::optional<Bytes> bytes(SourceRange range) const {
    const auto begin = offset(range.getBegin()), end = offset(range.getEnd());
    if (!begin || !end || *end < *begin)
      return {};
    unsigned token = Lexer::MeasureTokenLength(
        sm.getSpellingLoc(range.getEnd()), sm, ctx.getLangOpts());
    return Bytes{*begin, *end + token};
  }

  std::string mangled(const NamedDecl *d) {
    if (!d->getDeclName() || d->isTemplated() ||
        isa<RequiresExprBodyDecl>(d->getDeclContext()) ||
        isa<CXXDeductionGuideDecl>(d))
      return {};
    const auto *var = dyn_cast<VarDecl>(d);
    if (var && var->hasLocalStorage())
      return {};
    return names.getName(d);
  }

  llvm::SmallVector<llvm::StringRef, 4> scope() const {
    llvm::SmallVector<llvm::StringRef, 4> out;
    for (const auto &f : llvm::ArrayRef(frames).drop_back())
      if (f.childrenInInner.value_or(false))
        if (const auto *ns = dyn_cast_or_null<NamespaceDecl>(f.decl))
          out.push_back(ns->getName());
    return out;
  }

  void constant(const VarTemplateSpecializationDecl *v) {
    if (!v->isConstexpr() || !v->hasInit() || v->isTemplated() ||
        v->getType()->isDependentType() || !v->getType()->isIntegerType() ||
        v->getType().isVolatileQualified())
      return;
    const auto key = mangled(v);
    if (key.empty() || constants.get(key) || unsupportedConstants.get(key))
      return;
    // evaluateValue uses the compiler's completed initializer and caches its
    // APValue.
    const auto *value = v->evaluateValue();
    if (!value || !value->isInt()) {
      unsupportedConstants[key] = "no-integral-apvalue";
      return;
    }
    const auto &integer = value->getInt();
    if (v->getType()->isBooleanType()) {
      constants[key] = !integer.isZero();
      return;
    }
    const bool negative = integer.isSigned() && integer.isNegative();
    const auto magnitude = negative ? -static_cast<const llvm::APInt &>(integer)
                                    : static_cast<const llvm::APInt &>(integer);
    if (magnitude.getActiveBits() > 53) {
      unsupportedConstants[key] = "outside-js-safe-integer";
      return;
    }
    if ((v->getType()->isSpecificBuiltinType(BuiltinType::Char_S) ||
         v->getType()->isSpecificBuiltinType(BuiltinType::Char_U)) &&
        integer.isSignBitSet()) {
      unsupportedConstants[key] = "plain-char-signedness";
      return;
    }
    llvm::SmallString<32> text;
    integer.toString(text, 10);
    constants[key] = text.str().str();
  }

  bool globalInit() const {
    bool inInitializer = false;
    for (const auto &f : llvm::ArrayRef(frames).drop_back()) {
      if (!f.childrenInInner.value_or(false))
        continue;
      if (isa_and_nonnull<ConstantExpr>(f.stmt))
        return false;
      if (!f.decl)
        continue;
      if (isa<FunctionDecl, ClassTemplatePartialSpecializationDecl,
              VarTemplatePartialSpecializationDecl>(f.decl))
        return false;
      if (const auto *v = dyn_cast<VarDecl>(f.decl); v && v->hasInit()) {
        if (v->isConstexpr() || v->isTemplated())
          return false;
        inInitializer = true;
      }
    }
    return inInitializer;
  }

  void unsupportedNode(llvm::StringRef kind, SourceLocation location,
                       const CXXConstructExpr *construct = nullptr,
                       bool expression = false) {
    // The Clang UAST converter reports project coverage itself. Only system
    // initializers outside the selected bodies need the supplementary rows.
    const bool global = expression && globalInit();
    if (use == MetadataUse::Graph && !global) return;
    auto pos = offset(location);
    if (!pos)
      return;
    Object row{{"kind", kind.str()}, {"offset", *pos}};
    if (construct && construct->getStmtClass() == Stmt::CXXConstructExprClass)
      row["type"] =
          QualType::getAsString(construct->getType().getSplitDesugaredType(),
                                ctx.getPrintingPolicy());
    if (global)
      row["globalInitializer"] = true;
    unsupported.push_back(std::move(row));
  }

  void statement(const Stmt *s) {
    if (isa<CompoundStmt, CoroutineBodyStmt, CXXTryStmt>(s) && frames.size() >= 2) {
      const auto *parent = frames[frames.size() - 2].decl;
      if (parent && parent->getKind() == Decl::Function)
        bodies[parent] = bytes(s->getSourceRange());
    }
    if (const auto *ref = dyn_cast<DeclRefExpr>(s)) {
      // The graph side index can bind only FunctionDecl and VarDecl rows.
      // Automatic locals, parameters and enumerators still have their full
      // DeclRefExpr in the tree, including IDs used by callback analysis.
      auto *target = ref->getDecl();
      if (use == MetadataUse::Graph && target->getKind() != Decl::Function &&
          (target->getKind() != Decl::Var || cast<VarDecl>(target)->hasLocalStorage()))
        return;
      // Selection::selectWrappers follows references to FunctionDecl only.
      // The actual DeclRefExpr stays in the selected AST in all modes.
      if (use == MetadataUse::Dump && target->getKind() != Decl::Function) return;
      if (const auto span = bytes(ref->getSourceRange())) {
        references.push_back(Object{{"offset", span->first},
                                    {"end", span->second},
                                    {"declarationId", pointerId(target)},
                                    {"name", target->getNameAsString()}});
      }
    }
    if (use == MetadataUse::Dump) return;
    switch (s->getStmtClass()) {
    case Stmt::CXXMemberCallExprClass:
    case Stmt::CXXOperatorCallExprClass:
    case Stmt::CXXConstructExprClass:
    case Stmt::CXXTemporaryObjectExprClass:
    case Stmt::CXXDynamicCastExprClass:
    case Stmt::CXXThrowExprClass:
    case Stmt::LambdaExprClass:
    case Stmt::CXXNewExprClass:
    case Stmt::CXXDeleteExprClass:
    case Stmt::CXXTryStmtClass:
      unsupportedNode(s->getStmtClassName(), s->getBeginLoc(),
                      dyn_cast<CXXConstructExpr>(s), isa<Expr>(s));
      break;
    default:
      break;
    }
  }

  void declaration(const Decl *d) {
    if (use != MetadataUse::Dump && d->getKind() == Decl::CXXRecord) {
      const auto *rec = cast<CXXRecordDecl>(d);
      if (rec->isThisDeclarationADefinition() && rec->getIdentifier() &&
          rec->isTrivial()) {
        auto parts = scope();
        parts.push_back(rec->getName());
        trivial.insert(llvm::join(parts, "::"));
      }
    }
    if (const auto *v = dyn_cast<VarTemplateSpecializationDecl>(d))
      constant(v);
    // A standalone dump has no link index or system initializer analysis.
    // Keep constants and the full wrapper closure, including redeclarations.
    // Conversion diagnostics are derived from the unchanged AST by the adapter.
    if (use == MetadataUse::Dump && d->getKind() != Decl::Function) return;
    if (d->isImplicit())
      return;
    switch (d->getKind()) {
    case Decl::CXXMethod:
    case Decl::CXXConstructor:
    case Decl::FunctionTemplate:
    case Decl::ClassTemplate:
      unsupportedNode(std::string(d->getDeclKindName()) + "Decl",
                      offset(d->getLocation()) ? d->getLocation()
                                               : d->getBeginLoc());
      break;
    default:
      break;
    }
    if (d->getKind() != Decl::Function && d->getKind() != Decl::Var &&
        d->getKind() != Decl::ParmVar)
      return;
    if (use == MetadataUse::Graph && d->getKind() == Decl::ParmVar) return;
    auto pos = offset(d->getLocation());
    auto span = bytes(d->getSourceRange());
    if (!pos || !span)
      return;
    const FunctionDecl *owner = nullptr;
    bool inFunctionTemplate = false, inRecord = false;
    llvm::StringRef linkage = "C++";
    Array namespaces;
    for (const auto &f : llvm::ArrayRef(frames).drop_back()) {
      if (!f.childrenInInner.value_or(false) || !f.decl)
        continue;
      switch (f.decl->getKind()) {
      case Decl::Function:
      case Decl::CXXMethod:
      case Decl::CXXConstructor:
      case Decl::CXXDestructor:
      case Decl::CXXConversion:
        owner = cast<FunctionDecl>(f.decl);
        break;
      case Decl::FunctionTemplate:
        inFunctionTemplate = true;
        break;
      case Decl::CXXRecord:
      case Decl::ClassTemplateSpecialization:
      case Decl::ClassTemplatePartialSpecialization:
        inRecord = true;
        break;
      case Decl::Namespace:
        namespaces.push_back(cast<NamespaceDecl>(f.decl)->getName().str());
        break;
      case Decl::LinkageSpec:
        linkage = cast<LinkageSpecDecl>(f.decl)->getLanguage() ==
                          LinkageSpecLanguageIDs::C
                      ? "C"
                      : "C++";
        break;
      default:
        break;
      }
    }
    // Mirror indexUnitSymbols: automatic local variables do not participate
    // in cross-unit binding. Static locals and their owners must be retained.
    if (use == MetadataUse::Graph && owner && d->getKind() == Decl::Var &&
        cast<VarDecl>(d)->getStorageClass() != SC_Static) return;
    if (d->getKind() == Decl::ParmVar && !owner)
      return;
    auto *vd = cast<ValueDecl>(d);
    const auto symbol = mangled(vd);
    const auto name = vd->getNameAsString();
    if (d->getKind() == Decl::Function && !symbol.empty() &&
        (symbol == name || symbol == "_" + name))
      linkage = "C";
    const auto body = bodies.find(d);
    const bool hasBody = body != bodies.end();
    Object row{{"id", pointerId(d)},
               {"kind", std::string(d->getDeclKindName()) + "Decl"},
               {"name", name},
               {"offset", *pos},
               {"range", rangeObject(*span)},
               {"type", vd->getType().getAsString(ctx.getPrintingPolicy())},
               {"scopeNames", std::move(namespaces)},
               {"languageLinkage", linkage.str()},
               {"hasBody", hasBody}};
    if (!symbol.empty())
      row["mangledName"] = symbol;
    if (const Decl *previous = d->getPreviousDecl())
      row["previousDecl"] = pointerId(previous);
    StorageClass storage = SC_None;
    bool isInline = false;
    if (const auto *var = dyn_cast<VarDecl>(d)) {
      storage = var->getStorageClass();
      isInline = var->isInline();
      if (owner)
        row["functionId"] = pointerId(owner);
    } else {
      const auto *function = cast<FunctionDecl>(d);
      storage = function->getStorageClass();
      isInline = function->isInlineSpecified() || function->isConstexpr() ||
                 (hasBody && inRecord);
    }
    if (storage != SC_None)
      row["storage"] = VarDecl::getStorageClassSpecifierString(storage);
    if (isInline)
      row["inline"] = true;
    if (hasBody && body->second)
      row["bodyRange"] = rangeObject(*body->second);
    if (inFunctionTemplate)
      row["template"] = true;
    declarations.push_back(std::move(row));
  }

  void finish(const Frame &frame) {
    if (frame.decl) {
      declaration(frame.decl);
      if (frame.decl->getKind() == Decl::Function)
        bodies.erase(frame.decl);
    } else if (frame.stmt)
      statement(frame.stmt);
  }

  ExtractionMetadata result() {
    auto end = std::remove_if(unsupported.begin(), unsupported.end(),
                              [&](const llvm::json::Value &row) {
                                auto type =
                                    row.getAsObject()->getString("type");
                                return type && trivial.contains(*type);
                              });
    auto count = static_cast<size_t>(end - unsupported.begin());
    while (unsupported.size() > count)
      unsupported.pop_back();
    Object metadata{{"declarations", std::move(declarations)},
                    {"references", std::move(references)},
                    {"unsupported", std::move(unsupported)}};
    return {std::move(metadata), std::move(constants),
            std::move(unsupportedConstants)};
  }
};

// JSONDumper suppresses reference-only template redeclarations and only walks
// explicit instantiations under function templates. Reproduce those choices to
// avoid duplicating or omitting declarations compared with the baseline reader.
class Walker : public ASTNodeTraverser<Walker, Collector> {
  Collector &collector;
  template <class TD>
  void visitTemplate(const TD *decl, bool explicitInstantiations) {
    this->dumpTemplateParameters(decl->getTemplateParameters());
    this->Visit(decl->getTemplatedDecl());
    if (!decl->isCanonicalDecl())
      return;
    for (auto *specialization : decl->specializations()) {
      for (auto *item : specialization->redecls()) {
        auto *actual =
            dyn_cast<std::remove_pointer_t<decltype(specialization)>>(item);
        if (!actual)
          continue;
        switch (actual->getTemplateSpecializationKind()) {
        case TSK_ExplicitInstantiationDeclaration:
        case TSK_ExplicitInstantiationDefinition:
          if (!explicitInstantiations)
            break;
          [[fallthrough]];
        case TSK_Undeclared:
        case TSK_ImplicitInstantiation:
          this->Visit(actual);
          break;
        default:
          break;
        }
      }
    }
  }

public:
  explicit Walker(Collector &collector) : collector(collector) {}
  Collector &doGetNodeDelegate() { return collector; }
  void VisitFunctionTemplateDecl(const FunctionTemplateDecl *d) {
    visitTemplate(d, true);
  }
  void VisitClassTemplateDecl(const ClassTemplateDecl *d) {
    visitTemplate(d, false);
  }
  void VisitVarTemplateDecl(const VarTemplateDecl *d) {
    visitTemplate(d, false);
  }
};
} // namespace

ExtractionMetadata collectMetadata(clang::ASTContext &ctx, llvm::StringRef prefixFile, MetadataUse use) {
  Collector collector(ctx, prefixFile, use);
  Walker walker(collector);
  walker.setDeserialize(!prefixFile.empty());
  walker.Visit(ctx.getTranslationUnitDecl());
  return collector.result();
}
} // namespace yasa
