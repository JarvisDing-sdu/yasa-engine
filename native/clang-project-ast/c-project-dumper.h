#pragma once

#include "clang/AST/ASTContext.h"
#include "clang/AST/DeclTemplate.h"
#include "clang/AST/ExprCXX.h"
#include "clang/AST/TypeLoc.h"
#include "clang/Basic/SourceManager.h"
#include "clang/AST/JSONNodeDumper.h"
#include "clang/Lex/Lexer.h"
#include "llvm/ADT/DenseMap.h"
#include "llvm/ADT/StringExtras.h"
#include "llvm/Support/JSON.h"
#include "llvm/Support/SaveAndRestore.h"
#include <memory>
#include <new>
#include <vector>

namespace yasa {
struct ProjectCache {
  bool compactRanges = false;
  bool compactCDeclarations = false;
  llvm::StringRef expandedPrefix;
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
  struct SourceSite {
    const clang::Expr *use = nullptr;
    bool deferred = false;
  } sourceSite;

  void sourceValue(const clang::SourceLocExpr *expr) {
    using Kind = clang::SourceLocIdentKind;
    const auto kind = expr->getIdentKind();
    // A declaration has no caller yet. Rewriting -E output can also change
    // token columns. Never substitute either value with a nearby location.
    if (sourceSite.deferred || expr->containsErrors() || expr->isValueDependent() ||
        expr->getLocation().isInvalid() || kind == Kind::Column ||
        kind == Kind::SourceLocStruct || kind == Kind::FuncSig) return;
    const auto value = expr->EvaluateInContext(ctx, sourceSite.use);
    if (kind == Kind::Line) {
      if (!value.isInt() || value.getInt().getActiveBits() > 32) return;
      JOS.attributeObject("yasaSourceLocation", [&] {
        JOS.attribute("kind", "line");
        JOS.attribute("value", static_cast<int64_t>(value.getInt().getZExtValue()));
      });
    } else {
      if (!value.isLValue() || value.isNullPointer() || !value.getLValueOffset().isZero()) return;
      const auto *string = llvm::dyn_cast_or_null<clang::StringLiteral>(
          value.getLValueBase().dyn_cast<const clang::Expr *>());
      if (!string || !string->isOrdinary() || !llvm::json::isUTF8(string->getString())) return;
      JOS.attributeObject("yasaSourceLocation", [&] {
        JOS.attribute("kind", kind == Kind::Function ? "function" :
                              kind == Kind::FileName ? "basename" : "file");
        JOS.attribute("value", string->getString());
      });
    }
  }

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

  // Preprocessed units use one byte-address space. Keep just the layout
  // needed at a use site if the defining header was filtered from the AST.
  bool externalPoint(clang::SourceLocation loc) const {
    auto &sm = ctx.getSourceManager();
    if (loc.isInvalid() || !sm.isInSystemHeader(loc)) return false;
    if (sm.isWrittenInMainFile(loc)) return true;
    // Only the byte-matched prefix verified by the extractor shares offsets
    // with this input. An unrelated forced include has its own coordinate space.
    if (cache.expandedPrefix.empty()) return false;
    auto file = sm.getFileEntryRefForID(sm.getFileID(loc));
    return file && file->getName() == cache.expandedPrefix;
  }

  static unsigned firstField(const clang::RecordDecl *record) {
    if (const auto *cxx = llvm::dyn_cast<clang::CXXRecordDecl>(record)) return cxx->getNumBases();
    return 0;
  }

  void externalMember(const clang::MemberExpr *member) {
    const auto *field = llvm::dyn_cast<clang::FieldDecl>(member->getMemberDecl());
    if (!field) return;
    auto &sm = ctx.getSourceManager();
    const auto name = sm.getExpansionLoc(field->getLocation());
    if (!externalPoint(name)) return;
    const auto begin = sm.getExpansionLoc(field->getBeginLoc());
    if (!externalPoint(begin)) return;
    JOS.attributeObject("yasaExternalField", [&] {
      JOS.attribute("begin", sm.getFileOffset(begin));
      JOS.attribute("nameOffset", sm.getFileOffset(name));
      if (field->isAnonymousStructOrUnion()) {
        const auto *record = field->getParent();
        unsigned slot = firstField(record);
        for (const auto *other : record->fields()) {
          if (other == field) { JOS.attribute("slot", slot); break; }
          if (!other->isUnnamedBitField()) ++slot;
        }
      }
    });
  }

  void externalLayout(const clang::RecordDecl *record, const clang::InitListExpr *list) {
    if (!list->getNumInits() || !externalPoint(ctx.getSourceManager().getExpansionLoc(record->getLocation()))) return;
    const auto *selected = record->isUnion() ? list->getInitializedFieldInUnion() : nullptr;
    if (record->isUnion() && !selected) return;
    JOS.attributeArray("yasaExternalLayout", [&] {
      unsigned slot = firstField(record), written = 0;
      for (; written < slot && written < list->getNumInits(); ++written) JOS.value(nullptr);
      for (const auto *field : record->fields()) {
        if (written == list->getNumInits()) break;
        if (field->isUnnamedBitField()) continue;
        if (!selected || field == selected) {
          if (field->isAnonymousStructOrUnion()) JOS.value(slot);
          else if (const auto *id = field->getIdentifier()) JOS.value(id->getName());
          else JOS.value(nullptr);
          ++written;
        }
        ++slot;
      }
    });
  }

  // An explicit VLA extent runs at the declaration, not at each later use of
  // the type. Do not place it among the VarDecl children used for initializers.
  void arrayBound(const clang::Decl *owner, unsigned dimension) {
    JOS.attribute("kind", "YasaVariableArrayBound");
    JOS.attribute("declarationId", "0x" + llvm::utohexstr(reinterpret_cast<uintptr_t>(owner), true));
    JOS.attribute("dimension", dimension);
  }

  // A class may use several aliases for both the index and the returned
  // reference. Ask Clang for the specialization instead of parsing T's name.
  void indexedElement(const clang::CXXMethodDecl *method) {
    if (method->getOverloadedOperator() != clang::OO_Subscript &&
        !(method->getIdentifier() && method->getName() == "at")) return;
    const auto *owner = llvm::dyn_cast<clang::ClassTemplateSpecializationDecl>(method->getParent());
    if (!owner || !owner->getIdentifier() || !owner->isInStdNamespace() ||
        method->isStatic() || method->isVirtual() || method->getNumParams() != 1 ||
        !ctx.hasSameUnqualifiedType(method->getParamDecl(0)->getType(), ctx.getSizeType()) ||
        !method->getReturnType()->isLValueReferenceType()) return;
    const auto container = owner->getName();
    if (container != "vector" && container != "array" && container != "basic_string") return;
    const auto args = owner->getTemplateArgs().asArray();
    if (args.empty() || args.front().getKind() != clang::TemplateArgument::Type) return;
    if (container == "array" && (args.size() != 2 || args[1].getKind() != clang::TemplateArgument::Integral ||
                                 args[1].getAsIntegral().isZero())) return;
    const auto element = args.front().getAsType();
    const auto result = method->getReturnType()->getPointeeType();
    if (result.isVolatileQualified() || element.isVolatileQualified() ||
        (!element->isArithmeticType() && !element->isEnumeralType() && !element->isPointerType()) ||
        (container == "vector" && element->isBooleanType()) ||
        !ctx.hasSameUnqualifiedType(result, element)) return;
    JOS.attribute("yasaSequenceElement", container);
  }

  // A spelling such as "mapped_type" is not enough to distinguish an
  // ordered string table from a proxy, custom comparison or custom traits.
  // Accept allocator variations, but only for the normal return of the
  // selected library overload. The key expression remains in the tree.
  void literalMapKey(const clang::CXXOperatorCallExpr *call) {
    if (call->getOperator() != clang::OO_Subscript || call->getNumArgs() != 2 ||
        !call->isLValue() || call->isTypeDependent() || call->containsErrors()) return;
    const auto *method = llvm::dyn_cast_or_null<clang::CXXMethodDecl>(call->getDirectCallee());
    if (!method || method->isStatic() || method->isVirtual() || method->getNumParams() != 1 ||
        !method->getReturnType()->isLValueReferenceType()) return;
    auto standard = [&](const clang::CXXRecordDecl *record, llvm::StringRef name) {
      const auto *decl = llvm::dyn_cast_or_null<clang::ClassTemplateSpecializationDecl>(record);
      return decl && decl->getIdentifier() && decl->getName() == name && decl->isInStdNamespace() &&
             ctx.getSourceManager().isInSystemHeader(decl->getLocation()) ? decl : nullptr;
    };
    const auto *table = standard(method->getParent(), "map");
    if (!table) return;
    auto types = [](const clang::ClassTemplateSpecializationDecl *spec, unsigned count) {
      if (!spec || spec->getTemplateArgs().size() != count) return false;
      for (const auto &arg : spec->getTemplateArgs().asArray())
        if (arg.getKind() != clang::TemplateArgument::Type) return false;
      return true;
    };
    if (!types(table, 4)) return;
    const auto args = table->getTemplateArgs().asArray();
    const auto key = args[0].getAsType(), mapped = args[1].getAsType();
    if (key.hasQualifiers() || mapped.isVolatileQualified() ||
        (!mapped->isArithmeticType() && !mapped->isEnumeralType() && !mapped->isPointerType()) ||
        !ctx.hasSameType(method->getReturnType()->getPointeeType(), mapped)) return;
    const auto *str = standard(key->getAsCXXRecordDecl(), "basic_string");
    const auto *compare = standard(args[2].getAsType()->getAsCXXRecordDecl(), "less");
    if (!types(str, 3) || !ctx.hasSameType(str->getTemplateArgs()[0].getAsType(), ctx.CharTy) ||
        !types(compare, 1) || !ctx.hasSameType(compare->getTemplateArgs()[0].getAsType(), key)) return;
    const auto *traits = standard(str->getTemplateArgs()[1].getAsType()->getAsCXXRecordDecl(), "char_traits");
    if (!types(traits, 1) || !ctx.hasSameType(traits->getTemplateArgs()[0].getAsType(), ctx.CharTy)) return;
    // A second map subobject would require an explicit base path in UAST.
    const auto *receiver = call->getArg(0)->IgnoreParenImpCasts()->getType()->getAsCXXRecordDecl();
    if (!receiver || !receiver->hasDefinition()) return;
    if (receiver->getCanonicalDecl() != table->getCanonicalDecl()) {
      if (receiver->getNumBases() != 1 || receiver->getNumVBases() != 0) return;
      const auto *base = receiver->bases_begin()->getType()->getAsCXXRecordDecl();
      if (!base || base->getCanonicalDecl() != table->getCanonicalDecl()) return;
    }
    const auto *ctor = llvm::dyn_cast<clang::CXXConstructExpr>(call->getArg(1)->IgnoreImplicit());
    if (!ctor || ctor->getNumArgs() != 2 || !ctx.hasSameUnqualifiedType(ctor->getType(), key) ||
        !llvm::isa<clang::CXXDefaultArgExpr>(ctor->getArg(1))) return;
    const auto *expr = ctor->getArg(0)->IgnoreParenImpCasts();
    if (const auto *ref = llvm::dyn_cast<clang::DeclRefExpr>(expr)) {
      const auto *var = llvm::dyn_cast<clang::VarDecl>(ref->getDecl());
      if (!var || !var->hasInit() || var->getType().isVolatileQualified() ||
          !var->getType().isConstQualified()) return;
      expr = var->getInit()->IgnoreParenImpCasts();
    }
    const auto *literal = llvm::dyn_cast<clang::StringLiteral>(expr);
    if (!literal || !literal->isOrdinary() || literal->getString().contains('\0') ||
        !llvm::json::isUTF8(literal->getString())) return;
    JOS.attributeObject("yasaMapKey", [&] {
      JOS.attribute("method", "0x" + llvm::utohexstr(reinterpret_cast<uintptr_t>(method), true));
      JOS.attribute("value", literal->getString());
    });
  }

  // Only a complete top-level C enum whose values are all resolved can be
  // projected away by the graph converter. Check the whole declaration first.
  // Keep initializer absence and each ID, even when several values coincide.
  bool emitGraphEnum(const clang::Decl *decl) {
    if (!cache.compactCDeclarations) return false;
    const auto *enumeration = llvm::dyn_cast<clang::EnumDecl>(decl);
    if (!enumeration || !enumeration->isCompleteDefinition() || enumeration->isImplicit() ||
        enumeration->isInvalidDecl() || enumeration->hasAttrs() ||
        ctx.getLocalCommentForDeclUncached(enumeration)) return false;
    int64_t next = 0;
    for (const auto *member : enumeration->decls()) {
      const auto *item = llvm::dyn_cast<clang::EnumConstantDecl>(member);
      if (!item || !item->getIdentifier() || item->isImplicit() || item->isInvalidDecl() ||
          item->hasAttrs() || ctx.getLocalCommentForDeclUncached(item)) return false;
      const auto &value = item->getInitVal();
      // Leave wide values and intervening casts to the normal AST visitor.
      if (value.isSigned() ? !value.isSignedIntN(32) : !value.isIntN(31)) return false;
      if (const auto *expr = item->getInitExpr()) {
        const auto *constant = llvm::dyn_cast<clang::ConstantExpr>(expr);
        if (!constant || constant->getResultAPValueKind() != clang::APValue::Int ||
            llvm::APSInt::compareValues(value, constant->getResultAsAPSInt())) return false;
      } else if (next != value.getExtValue()) {
        return false;
      }
      next = value.getExtValue() + 1;
    }
    AddChild([this, enumeration] {
      Visit(static_cast<const clang::Decl *>(enumeration));
      JOS.attributeArray("inner", [&] {
        for (const auto *item : enumeration->enumerators()) {
          JOS.object([&] {
            JOS.attribute("kind", "EnumConstantDecl");
            JOS.attribute("id", "0x" + llvm::utohexstr(reinterpret_cast<uintptr_t>(item), true));
            JOS.attribute("name", item->getName());
            if (item->getInitExpr()) {
              JOS.attributeArray("inner", [&] {
                JOS.object([&] {
                  JOS.attribute("kind", "ConstantExpr");
                  JOS.attribute("value", std::to_string(item->getInitVal().getExtValue()));
                });
              });
            }
          });
        }
      });
    });
    return true;
  }

  // Types and members in a preprocessed C file need three token
  // positions, but no repeated include stack. TS resolves the byte offsets
  // against the original source map. Keep the upstream kind-specific visitor
  // for names, types, bit fields and the usual children.
  bool compactDeclaration(const clang::Decl *decl) {
    if (!cache.compactCDeclarations || !decl ||
        !llvm::isa<clang::FieldDecl, clang::EnumConstantDecl, clang::RecordDecl,
                   clang::EnumDecl, clang::TypedefDecl>(decl) ||
        decl->isImplicit() || decl->isInvalidDecl() || decl->getPreviousDecl() ||
        decl->getLexicalDeclContext() != decl->getDeclContext())
      return false;
    const auto &sm = ctx.getSourceManager();
    for (auto loc : {decl->getLocation(), decl->getBeginLoc(), decl->getEndLoc()})
      if (!loc.isValid() || loc.isMacroID() || !sm.isWrittenInMainFile(loc)) return false;

    auto position = [&](llvm::StringRef key, clang::SourceLocation loc) {
      JOS.attributeObject(key, [&] {
        JOS.attribute("offset", sm.getFileOffset(loc));
        JOS.attribute("tokLen", clang::Lexer::MeasureTokenLength(loc, sm, ctx.getLangOpts()));
      });
    };
    JOS.attribute("id", "0x" + llvm::utohexstr(reinterpret_cast<uintptr_t>(decl), true));
    JOS.attribute("kind", std::string(decl->getDeclKindName()) + "Decl");
    position("loc", decl->getLocation());
    JOS.attributeObject("range", [&] {
      position("begin", decl->getBeginLoc());
      position("end", decl->getEndLoc());
    });
    if (decl->isUsed()) JOS.attribute("isUsed", true);
    else if (decl->isReferenced()) JOS.attribute("isReferenced", true);
    clang::ConstDeclVisitor<clang::JSONNodeDumper>::Visit(decl);
    return true;
  }

  void Visit(const clang::Decl *decl) {
    if (!compactDeclaration(decl)) clang::JSONNodeDumper::Visit(decl);
    if (const auto *field = llvm::dyn_cast_or_null<clang::FieldDecl>(decl);
        field && field->isAnonymousStructOrUnion())
      JOS.attribute("yasaAnonymousField", true);
    if (decl && (llvm::isa<clang::ParmVarDecl>(decl) || llvm::isa<clang::FieldDecl>(decl)))
      sourceSite.deferred = true;
    // PCH lookup can interleave implicit instantiations with incomplete
    // template-ids that have never been instantiated. Neither was written
    // as a separate declaration. Explicit specializations are different.
    if (decl && ctx.getLangOpts().CPlusPlus) {
      auto kind = clang::TSK_Undeclared;
      if (const auto *record = llvm::dyn_cast<clang::ClassTemplateSpecializationDecl>(decl);
          record && !llvm::isa<clang::ClassTemplatePartialSpecializationDecl>(decl)) {
        kind = record->getSpecializationKind();
        if (kind == clang::TSK_Undeclared && !record->isCompleteDefinition())
          JOS.attribute("yasaTemplateInstance", "undeclared");
      } else if (const auto *function = llvm::dyn_cast<clang::FunctionDecl>(decl);
               function && function->getPrimaryTemplate())
        kind = function->getTemplateSpecializationKind();
      if (kind != clang::TSK_Undeclared)
        JOS.attribute("yasaTemplateInstance",
                      kind == clang::TSK_ImplicitInstantiation ? "implicit" : "explicit");
    }
    // The JSON "virtual" spelling is absent for implicit overrides. Ask the
    // compiler about the actual method after base class lookup has finished.
    if (const auto *method = llvm::dyn_cast_or_null<clang::CXXMethodDecl>(decl);
        method && method->getKind() == clang::Decl::CXXMethod &&
        !method->getParent()->isDependentContext()) {
      JOS.attribute("yasaVirtual", method->isVirtual());
      // A return type written using an alias can have no '&' in the JSON
      // signature. Keep Clang's answer, never infer a reference from its name.
      const auto result = method->getReturnType();
      if (!method->isImplicit() && !method->isStatic() && !method->isVirtual() &&
          result->isLValueReferenceType() && !result.getNonReferenceType().isVolatileQualified())
        JOS.attribute("yasaReturnsLValue", true);
      // Two overrides may spell the same parameter type differently, or
      // return covariant pointers. Keep an empty list for newly introduced
      // virtuals, even when a base method has an identical printed type.
      if (method->isVirtual() && method->getParent()->hasDefinition() &&
          method->getParent()->getNumBases() != 0) {
        JOS.attributeArray("yasaOverrides", [&] {
          for (const auto *target : method->overridden_methods())
            JOS.value("0x" + llvm::utohexstr(reinterpret_cast<uintptr_t>(target->getCanonicalDecl()), true));
        });
      }
      indexedElement(method);
    }
    // Clang's JSON normally keeps only the spelling of a template-template
    // default. Link to the primary declaration that we actually serialize,
    // never to an instantiation selected by name.
    if (const auto *param = llvm::dyn_cast_or_null<clang::TemplateTemplateParmDecl>(decl);
        param && param->hasDefaultArgument()) {
      const auto &arg = param->getDefaultArgument().getArgument();
      if (arg.getKind() != clang::TemplateArgument::Template || arg.isDependent()) return;
      const auto *templ = arg.getAsTemplate().getAsTemplateDecl();
      if (!llvm::isa_and_nonnull<clang::ClassTemplateDecl, clang::TypeAliasTemplateDecl>(templ) ||
          templ->getDeclContext()->isDependentContext()) return;
      const auto *target = templ->getTemplatedDecl();
      if (!target || !target->getIdentifier()) return;
      JOS.attributeObject("yasaDefaultTemplate", [&] {
        JOS.attribute("declarationId", "0x" + llvm::utohexstr(reinterpret_cast<uintptr_t>(target), true));
        JOS.attribute("kind", llvm::isa<clang::ClassTemplateDecl>(templ) ? "CXXRecordDecl" : "TypeAliasDecl");
        JOS.attribute("qualifiedName", target->getQualifiedNameAsString());
      });
    }
  }

  // The converter reports a FullComment at its original location. Its
  // paragraph, word and documentation command nodes have no C semantics.
  template <class Fn> void AddChild(llvm::StringRef label, Fn visit) {
    if (inComment) return;
    // NodeStreamer may defer the last sibling. Capture its parent context at
    // scheduling time, so it cannot inherit a different sibling's call site.
    clang::NodeStreamer::AddChild(label, [this, parent = sourceSite, visit = std::move(visit)] {
      llvm::SaveAndRestore<bool> extent(inComment, false);
      llvm::SaveAndRestore<SourceSite> scope(sourceSite, parent);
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
    // Match Clang's outermost default-expression scope. A default argument
    // may construct an object whose constructor in turn has defaults.
    if (!sourceSite.use && !sourceSite.deferred) {
      if (const auto *arg = llvm::dyn_cast<clang::CXXDefaultArgExpr>(stmt)) {
        sourceSite.use = arg;
        sourceSite.deferred = arg->getUsedLocation().isInvalid() || !arg->getUsedContext();
      } else if (const auto *init = llvm::dyn_cast<clang::CXXDefaultInitExpr>(stmt)) {
        sourceSite.use = init;
        sourceSite.deferred = init->getUsedLocation().isInvalid() || !init->getUsedContext();
      }
    }
    if (sourceSite.use && llvm::isa<clang::LambdaExpr>(stmt)) sourceSite.deferred = true;
    if (const auto *location = llvm::dyn_cast<clang::SourceLocExpr>(stmt)) sourceValue(location);
    if (const auto *size = llvm::dyn_cast<clang::SizeOfPackExpr>(stmt);
        size && !size->isValueDependent() && !size->containsErrors())
      JOS.attribute("yasaPackLength", static_cast<int64_t>(size->getPackLength()));
    if (const auto *call = llvm::dyn_cast<clang::CXXOperatorCallExpr>(stmt)) literalMapKey(call);
    if (const auto *member = llvm::dyn_cast<clang::MemberExpr>(stmt)) externalMember(member);
    // Match semantic aggregate initializers by declaration, not printed type.
    // Anonymous records and two locally shadowed tags can have the same text.
    if (const auto *list = llvm::dyn_cast<clang::InitListExpr>(stmt);
        list && !list->getType().isNull() && !list->isTypeDependent() && !list->containsErrors()) {
      if (const auto *record = list->getType()->getAsRecordDecl())
        if (const auto *definition = record->getDefinition()) {
          JOS.attribute("yasaInitRecord", "0x" + llvm::utohexstr(reinterpret_cast<uintptr_t>(definition), true));
          externalLayout(definition, list);
        }
    }
    if (const auto *fold = llvm::dyn_cast<clang::CXXFoldExpr>(stmt);
        fold && !fold->containsErrors() && fold->getPattern()) {
      JOS.attributeObject("yasaFold", [&] {
        JOS.attribute("operator", clang::BinaryOperator::getOpcodeStr(fold->getOperator()));
        JOS.attribute("direction", fold->isLeftFold() ? "left" : "right");
      });
    }
    // Only concrete C++ predicates carry a boolean value. The same trait in
    // the uninstantiated pattern may still depend on a template argument.
    if (const auto *test = llvm::dyn_cast<clang::TypeTraitExpr>(stmt);
        test && ctx.getLangOpts().CPlusPlus && !test->isValueDependent() &&
        !test->isTypeDependent() && test->isStoredAsBoolean() &&
        !test->containsErrors() && test->getType()->isBooleanType())
      JOS.attribute("yasaTraitResult", test->getBoolValue());
    // sizeof on a variable array evaluates the operand. A pointer to the
    // same array still has fixed size, and alignof never evaluates it.
    if (const auto *trait = llvm::dyn_cast<clang::UnaryExprOrTypeTraitExpr>(stmt);
        trait && trait->getKind() == clang::UETT_SizeOf &&
        trait->getTypeOfArgument()->isVariableArrayType()) {
      if (trait->child_begin() != trait->child_end())
        JOS.attribute("yasaVlaSize", trait->isArgumentType() ? "type" : "expression");
      // A typedef may contribute an earlier, already evaluated extent. Clang
      // reuses the size Expr for that dimension. Do not serialize it twice.
      JOS.attributeArray("yasaVlaBounds", [&] {
        auto type = trait->getTypeOfArgument();
        while (const auto *array = ctx.getAsArrayType(type)) {
          if (const auto *vla = llvm::dyn_cast<clang::VariableArrayType>(array)) {
            const auto *size = vla->getSizeExpr();
            if (size && !size->isValueDependent() && !size->isTypeDependent() &&
                !size->isIntegerConstantExpr(ctx))
              JOS.value("0x" + llvm::utohexstr(reinterpret_cast<uintptr_t>(size), true));
          }
          type = array->getElementType();
        }
      });
    }
    // The name of [v = f(a,b)] belongs to the closure, not to any
    // DeclRefExpr in the initializer. Keep the initializer/field ordering.
    if (const auto *lambda = llvm::dyn_cast<clang::LambdaExpr>(stmt)) {
      bool named = false, supported = true;
      for (const auto &capture : lambda->captures()) {
        if (capture.isPackExpansion()) { supported = false; break; }
        if (!capture.capturesVariable() || !lambda->isInitCapture(&capture)) continue;
        if (capture.getCaptureKind() != clang::LCK_ByCopy ||
            !capture.getCapturedVar()->getIdentifier()) { supported = false; break; }
        named = true;
      }
      if (named && supported) JOS.attributeArray("yasaInitCaptures", [&] {
        for (const auto &capture : lambda->captures()) {
          if (capture.capturesVariable() && lambda->isInitCapture(&capture))
            JOS.value(capture.getCapturedVar()->getName());
          else JOS.value(nullptr);
        }
      });
    }
    // A larger rank need not mean a larger value range (ILP32 vs LP64).
    // Distinguish lossless widening from retaining the same bits with a
    // different signedness. Never derive a target width from the host ABI.
    if (const auto *cast = llvm::dyn_cast<clang::CastExpr>(stmt);
        cast && cast->getCastKind() == clang::CK_IntegralCast) {
      const auto from = cast->getSubExpr()->getType();
      const auto to = cast->getType();
      if (!from.isNull() && !to.isNull() && from->isBuiltinType() && to->isBuiltinType() &&
          from->isUnsignedIntegerType() && !from->isBooleanType() && to->isSignedIntegerType()) {
        const unsigned sourceBits = ctx.getIntWidth(from), targetBits = ctx.getIntWidth(to);
        if (sourceBits <= 53 && sourceBits < targetBits) {
          JOS.attribute("yasaUnsignedWidening", true);
        } else if (sourceBits == targetBits && (sourceBits == 8 || sourceBits == 16 || sourceBits == 32) &&
                   llvm::isa<clang::ImplicitCastExpr>(cast) &&
                   (!from->isAnyCharacterType() || from->isSpecificBuiltinType(clang::BuiltinType::UChar)) &&
                   (!to->isAnyCharacterType() || to->isSpecificBuiltinType(clang::BuiltinType::SChar))) {
          JOS.attribute("yasaSignedCastBits", sourceBits);
        }
      }
    }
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

  void VisitDeclStmt(const clang::DeclStmt *stmt) {
    for (const auto *decl : stmt->decls()) {
      const clang::TypeSourceInfo *source = nullptr;
      if (const auto *var = llvm::dyn_cast<clang::VarDecl>(decl)) {
        if (var->isLocalVarDecl() && var->getType()->isVariablyModifiedType())
          source = var->getTypeSourceInfo();
      } else if (const auto *alias = llvm::dyn_cast<clang::TypedefNameDecl>(decl)) {
        if (alias->getUnderlyingType()->isVariablyModifiedType())
          source = alias->getTypeSourceInfo();
      }
      if (source) {
        // TypeLoc stops at a typedef name. Following its canonical type here
        // would execute the original length a second time.
        unsigned dimension = 0;
        for (auto loc = source->getTypeLoc(); !loc.isNull(); loc = loc.getNextTypeLoc()) {
          if (loc.getAs<clang::ArrayTypeLoc>()) {
            if (auto vla = loc.getAs<clang::VariableArrayTypeLoc>()) {
              // Even a fixed outer dimension of int a[2][n] is represented
              // by a VariableArrayType when its element has a dynamic size.
              // TypeLoc preserves exactly what was written. Its type owns
              // the expression after implicit conversion (e.g. an lvalue
              // read), which later sizeof nodes refer to by identity.
              const auto *size = vla.getSizeExpr() ? vla.getTypePtr()->getSizeExpr() : nullptr;
              if (size && !size->isValueDependent() && !size->isTypeDependent() &&
                  !size->isIntegerConstantExpr(decl->getASTContext())) {
                nodes.AddChild([this, decl, dimension, size] {
                  nodes.arrayBound(decl, dimension);
                  Visit(size);
                });
              }
            }
            ++dimension;
          }
        }
      }
      Visit(decl);
    }
  }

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
