#pragma once

#include "clang/AST/ASTContext.h"
#include "clang/Basic/SourceManager.h"
#include "clang/AST/JSONNodeDumper.h"
#include "clang/Lex/Lexer.h"
#include "llvm/ADT/DenseMap.h"
#include "llvm/ADT/StringExtras.h"
#include "llvm/Support/SaveAndRestore.h"
#include <memory>
#include <new>
#include <vector>

namespace yasa {
struct ProjectCache {
  bool compactRanges = false;
  llvm::DenseMap<const void *, std::string> types;
  llvm::DenseMap<unsigned, std::string> points;
  llvm::DenseMap<const void *, bool> pruneTypes;
};

// GNU typeof can contain a statement expression, including declarations and
// jumps. The raw converter's function-wide label/scope and backedge passes
// also inspect those nodes, even when the containing expression is unevaluated.
class TypeScopeProbe final : public clang::ASTNodeTraverser<TypeScopeProbe, TypeScopeProbe> {
public:
  bool needed = false;
  TypeScopeProbe &doGetNodeDelegate() { return *this; }
  template <typename F> void AddChild(F visit) { if (!needed) visit(); }
  template <typename F> void AddChild(llvm::StringRef, F visit) { AddChild(visit); }
  void Visit(const clang::Stmt *stmt) {
    needed |= llvm::isa_and_nonnull<clang::LabelStmt, clang::GotoStmt, clang::IndirectGotoStmt,
                                    clang::AddrLabelExpr, clang::BreakStmt, clang::ContinueStmt,
                                    clang::CaseStmt, clang::DefaultStmt>(stmt);
  }
  void Visit(const clang::Decl *decl) {
    needed |= llvm::isa_and_nonnull<clang::VarDecl, clang::EnumDecl, clang::TypedefDecl>(decl);
  }
  template <typename... Args> void Visit(Args...) {}
};

class CNodeFields final : public clang::JSONNodeDumper {
  clang::ASTContext &ctx;
  ProjectCache &cache;
  bool inComment = false;

  llvm::StringRef typeFields(clang::QualType type) {
    auto inserted = cache.types.try_emplace(type.getAsOpaquePtr());
    auto &result = inserted.first->second;
    if (inserted.second) {
      // Ask Clang for the exact spelling and target-dependent desugaring once
      // for each qualified type used in this translation unit.
      llvm::SmallString<128> text;
      llvm::raw_svector_ostream buf(text);
      {
        clang::JSONNodeDumper fields(buf, ctx.getSourceManager(), ctx, ctx.getPrintingPolicy(), &ctx.getCommentCommandTraits());
        fields.AddChild([&] { fields.Visit(type); });
      }
      auto object = llvm::json::parse(text);
      if (!object) llvm::consumeError(object.takeError());
      else if (const auto *fields = object->getAsObject())
        if (const auto *spelling = fields->get("type")) {
          llvm::raw_string_ostream out(result);
          out << *spelling;
        }
    }
    return result;
  }

  llvm::StringRef point(clang::SourceLocation loc) {
    if (loc.isInvalid()) return "{}";
    const auto &sm = ctx.getSourceManager();
    auto fileLoc = sm.getExpansionLoc(loc);
    // Different macro arguments can expand at the same physical token.
    const auto key = (fileLoc.getRawEncoding() << 1) | loc.isMacroID();
    auto inserted = cache.points.try_emplace(key);
    auto &result = inserted.first->second;
    if (inserted.second) {
      llvm::raw_string_ostream out(result);
      auto offset = sm.getFileOffset(fileLoc);
      auto length = clang::Lexer::MeasureTokenLength(fileLoc, sm, ctx.getLangOpts());
      if (cache.compactRanges) {
        // v4 end point: [byte offset, token length, optional macro flag].
        out << '[' << offset << ',' << length << (loc.isMacroID() ? ",1]" : "]");
      } else {
        if (loc.isMacroID()) out << "{\"expansionLoc\":";
        out << "{\"offset\":" << offset << ",\"tokLen\":" << length << '}';
        if (loc.isMacroID()) out << '}';
      }
    }
    return result;
  }

public:
  CNodeFields(llvm::raw_ostream &out, clang::ASTContext &ctx, ProjectCache &cache)
      : clang::JSONNodeDumper(llvm::nulls(), ctx.getSourceManager(), ctx, ctx.getPrintingPolicy(), &ctx.getCommentCommandTraits()),
        ctx(ctx), cache(cache) {
    // Clang's NodeStreamer constructs its protected JSON stream with a fixed
    // indent of two. Finish that unused stream, then bind a compact stream
    // before visiting the first node. This keeps every upstream node visitor.
    JOS.value(nullptr);
    std::destroy_at(&JOS);
    new (&JOS) llvm::json::OStream(out);
  }
  using clang::JSONNodeDumper::Visit;

  void Visit(const clang::Decl *decl) {
    clang::JSONNodeDumper::Visit(decl);
    // The JSON "virtual" spelling is absent for implicit overrides. Ask the
    // compiler about the actual method after base class lookup has finished.
    if (const auto *method = llvm::dyn_cast_or_null<clang::CXXMethodDecl>(decl);
        method && method->getKind() == clang::Decl::CXXMethod &&
        !method->getParent()->isDependentContext())
      JOS.attribute("yasaVirtual", method->isVirtual());
  }

  // The converter reports a FullComment at its original location. Its
  // paragraph, word and documentation command nodes have no C semantics.
  template <class Fn> void AddChild(llvm::StringRef label, Fn visit) {
    if (inComment) return;
    clang::NodeStreamer::AddChild(label, [this, visit = std::move(visit)] {
      llvm::SaveAndRestore<bool> extent(inComment, false);
      visit();
    });
  }
  template <class Fn> void AddChild(Fn visit) { AddChild("", std::move(visit)); }
  void Visit(const clang::comments::Comment *comment, const clang::comments::FullComment *full) {
    clang::JSONNodeDumper::Visit(comment, full);
    inComment = comment && comment == full;
  }

  void Visit(const clang::Stmt *stmt) {
    if (!stmt) return;
    const auto *expr = llvm::dyn_cast<clang::Expr>(stmt);
    const auto type = expr && !expr->getType().isNull() ? typeFields(expr->getType()) : llvm::StringRef();
    if (expr && type.empty()) {
      clang::JSONNodeDumper::Visit(stmt);
      return;
    }
    JOS.attribute("id", "0x" + llvm::utohexstr(reinterpret_cast<uintptr_t>(stmt), true));
    JOS.attribute("kind", stmt->getStmtClassName());
    JOS.attributeBegin("range");
    JOS.rawValue([&](llvm::raw_ostream &out) {
      const auto begin = stmt->getBeginLoc();
      out << "{\"begin\":";
      if (cache.compactRanges && begin.isValid()) {
        const auto &sm = ctx.getSourceManager();
        out << sm.getFileOffset(sm.getExpansionLoc(begin));
      } else out << point(begin);
      out << ",\"end\":" << point(stmt->getEndLoc()) << '}';
    });
    JOS.attributeEnd();
    if (expr) {
      JOS.attributeBegin("type");
      JOS.rawValue([&](llvm::raw_ostream &out) { out << type; });
      JOS.attributeEnd();
      JOS.attribute("valueCategory", expr->isLValue() ? "lvalue" : expr->isXValue() ? "xvalue" : "prvalue");
    }
    // Upstream still emits all kind-specific fields, including referenced
    // declarations, literal values, labels and cast metadata.
    clang::ConstStmtVisitor<clang::JSONNodeDumper>::Visit(stmt);
  }
};

// Reproduce JSONDumper's template specialization traversal. Noncanonical
// references and explicit specializations are bare references; they are not
// declarations with locations that the converter could select.
template <class T>
void appendSpecializations(const T *templ, std::vector<const clang::Decl *> &children,
                           bool explicitInstances) {
  children.push_back(templ->getTemplatedDecl());
  if (!templ->isCanonicalDecl())
    return;
  for (const auto *spec : templ->specializations())
    for (const auto *redeclaration : spec->redecls()) {
      const auto *d =
          llvm::dyn_cast<std::remove_pointer_t<decltype(spec)>>(redeclaration);
      if (!d)
        continue;
      const auto k = d->getTemplateSpecializationKind();
      if (k == clang::TSK_ExplicitSpecialization ||
          (!explicitInstances && (k == clang::TSK_ExplicitInstantiationDeclaration ||
                                  k == clang::TSK_ExplicitInstantiationDefinition)))
        continue;
      children.push_back(d);
    }
}

class CProjectDumper final : public clang::ASTNodeTraverser<CProjectDumper, CNodeFields> {
  CNodeFields nodes;
  ProjectCache &cache;

  bool prune(clang::QualType type) {
    auto found = cache.pruneTypes.try_emplace(type.getAsOpaquePtr(), false);
    if (found.second) {
      TypeScopeProbe probe;
      probe.clang::ASTNodeTraverser<TypeScopeProbe, TypeScopeProbe>::Visit(type);
      found.first->second = !probe.needed;
    }
    return found.first->second;
  }

public:
  CProjectDumper(llvm::raw_ostream &out, clang::ASTContext &ctx, ProjectCache &cache)
      : nodes(out, ctx, cache), cache(cache) {}

  CNodeFields &doGetNodeDelegate() { return nodes; }

  // The default ASTNodeTraverser expands *all* redeclarations from each
  // template, including injected class names. Use Clang JSON's canonical
  // specialization policy for nested templates as well as filtered roots.
  template <typename Template>
  void visitTemplate(const Template *decl, bool explicitInstances) {
    dumpTemplateParameters(decl->getTemplateParameters());
    std::vector<const clang::Decl *> retained;
    appendSpecializations(decl, retained, explicitInstances);
    for (const auto *child : retained) Visit(child);
  }
  void VisitFunctionTemplateDecl(const clang::FunctionTemplateDecl *decl) { visitTemplate(decl, true); }
  void VisitClassTemplateDecl(const clang::ClassTemplateDecl *decl) { visitTemplate(decl, false); }
  void VisitVarTemplateDecl(const clang::VarTemplateDecl *decl) { visitTemplate(decl, false); }

  void VisitTypeTraitExpr(const clang::TypeTraitExpr *expr) {
    for (const auto *arg : expr->getArgs()) {
      const auto type = arg->getType();
      if (!prune(type)) {
        Visit(type);
        continue;
      }
      // The converter only consumes the outer type of each trait operand.
      nodes.AddChild([this, type] {
        if (type.hasLocalQualifiers()) nodes.Visit(type);
        else nodes.Visit(type.getTypePtr());
      });
    }
  }

  void VisitTypedefDecl(const clang::TypedefDecl *decl) {
    if (!prune(decl->getUnderlyingType())) Visit(decl->getUnderlyingType());
  }
};

} // namespace yasa
