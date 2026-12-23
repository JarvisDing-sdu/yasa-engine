#include "selection.h"
#include "../clang-project-ast/c-project-dumper.h"
#include "clang/AST/ASTContext.h"
#include "clang/AST/DeclCXX.h"
#include "clang/AST/DeclTemplate.h"
#include "clang/AST/ExprCXX.h"
#include "clang/AST/JSONNodeDumper.h"
#include "clang/Basic/SourceManager.h"
#include "llvm/ADT/SmallPtrSet.h"
#include "llvm/ADT/StringMap.h"
#include <algorithm>
#include <limits>
#include <optional>
#include <stdexcept>
#include <vector>

namespace yasa {
using namespace clang;
namespace {
struct Segment {
  int64_t first, last;
  bool project, reference;
};

class Selection {
  SourceManager &sm;
  llvm::StringRef prefixFile;
  std::vector<Segment> segments;
  std::vector<std::pair<unsigned, unsigned>> wrappers;

  const Segment *origin(unsigned offset) const {
    unsigned line = sm.getLineNumber(sm.getMainFileID(), offset);
    auto it = std::upper_bound(
        segments.begin(), segments.end(), line,
        [](unsigned l, const Segment &s) { return l < s.first; });
    if (it == segments.begin())
      return nullptr;
    --it;
    return line <= it->last ? &*it : nullptr;
  }
  static unsigned integer(const llvm::json::Object &o, llvm::StringRef key) {
    auto n = o.getInteger(key);
    if (!n || *n < 0 || *n > std::numeric_limits<unsigned>::max())
      throw std::runtime_error("invalid offset: " + key.str());
    return static_cast<unsigned>(*n);
  }
  static llvm::StringRef text(const llvm::json::Object &o, llvm::StringRef key) {
    if (auto v = o.getString(key))
      return *v;
    throw std::runtime_error("missing string: " + key.str());
  }
  // Same closure as library-bodies.ts: a project reference may require an
  // unmodeled system wrapper, whose own calls can require more wrappers.
  void selectWrappers(llvm::json::Object &meta,
                      const std::set<std::string> &models, bool dump) {
    auto *decls = meta.getArray("declarations"),
         *refs = meta.getArray("references");
    if (!decls || !refs)
      throw std::runtime_error("missing compiler metadata");
    using Obj = llvm::json::Object;
    llvm::StringMap<const Obj *> byId, byLink;
    // The standalone adapter replays wrapper selection in declaration order.
    // Only prune the side index *after* computing the entire closure below.
    // Retain redeclaration chains so even unmangled C++ templates keep their
    // original identities. Other consumers require a complete link index.
    llvm::SmallPtrSet<const Obj *, 32> keep;
    auto retain = [&](const Obj *d) {
      while (keep.insert(d).second) {
        auto prev = d->getString("previousDecl");
        if (!prev) break;
        auto it = byId.find(*prev);
        if (it == byId.end()) break;
        d = it->second;
      }
    };
    auto link = [&](const Obj &d) {
      if (auto mangled = d.getString("mangledName"))
        return mangled->str();
      if (d.getString("languageLinkage") == "C")
        return text(d, "name").str();
      // Keep unmangled C++ overloads distinct from C declarations and each
      // other, matching the redeclaration key in library-bodies.ts.
      auto *first = &d;
      while (auto previous = first->getString("previousDecl")) {
        auto it = byId.find(*previous);
        if (it == byId.end())
          return "decl:" + previous->str();
        first = it->second;
      }
      return "decl:" + text(*first, "id").str();
    };
    for (auto &v : *decls) {
      const auto &d = *v.getAsObject();
      if (text(d, "kind") != "FunctionDecl")
        continue;
      byId[text(d, "id")] = &d;
    }
    for (auto &v : *decls) {
      const auto &d = *v.getAsObject();
      if (dump) {
        auto *s = origin(integer(d, "offset"));
        if (s && s->reference) retain(&d);
      }
      if (text(d, "kind") == "FunctionDecl" &&
          d.getBoolean("hasBody").value_or(false))
        byLink[link(d)] = &d;
    }
    std::vector<const Obj *> pending;
    std::set<const Obj *> seen;
    auto add = [&](const Obj &r) {
      if (dump) keep.insert(&r);
      auto d = byId.find(text(r, "declarationId"));
      if (d == byId.end())
        return;
      if (dump) retain(d->second);
      auto b = byLink.find(link(*d->second));
      if (b == byLink.end())
        return;
      auto &body = *b->second;
      if (dump) retain(&body);
      auto *where = origin(integer(body, "offset"));
      if ((where && where->reference) || !seen.insert(&body).second)
        return;
      std::string name = text(body, "name").str(), qualified;
      if (auto *scopes = body.getArray("scopeNames"))
        for (auto &s : *scopes)
          if (auto part = s.getAsString(); part && !part->empty())
            qualified += part->str() + "::";
      if (models.count(qualified + name) ||
          (body.getString("languageLinkage") == "C" && models.count(name)) ||
          body.getBoolean("template").value_or(false))
        return;
      pending.push_back(&body);
    };
    std::vector<std::pair<unsigned, const Obj *>> sorted;
    sorted.reserve(refs->size());
    for (auto &v : *refs) {
      auto &r = *v.getAsObject();
      unsigned off = integer(r, "offset");
      sorted.emplace_back(off, &r);
      if (auto *s = origin(off); s && s->reference)
        add(r);
    }
    if (!pending.empty())
      std::sort(sorted.begin(), sorted.end(),
                [](auto &a, auto &b) { return a.first < b.first; });
    for (size_t i = 0; i < pending.size(); ++i) {
      auto &range = *pending[i]->getObject("range");
      unsigned begin = integer(range, "begin"), end = integer(range, "end");
      wrappers.emplace_back(begin, end);
      auto it = std::lower_bound(
          sorted.begin(), sorted.end(), begin,
          [](const auto &a, unsigned val) { return a.first < val; });
      for (; it != sorted.end() && it->first < end; ++it)
        add(*it->second);
    }
    std::sort(wrappers.begin(), wrappers.end());
    size_t count = 0;
    for (auto range : wrappers) {
      if (count && range.first <= wrappers[count - 1].second)
        wrappers[count - 1].second =
            std::max(wrappers[count - 1].second, range.second);
      else
        wrappers[count++] = range;
    }
    wrappers.resize(count);
    if (dump) {
      for (auto *rows : {decls, refs}) {
        const auto end = std::remove_if(rows->begin(), rows->end(), [&](const auto &row) {
          return !keep.contains(row.getAsObject());
        });
        const auto size = static_cast<size_t>(end - rows->begin());
        while (rows->size() > size) rows->pop_back();
      }
    }
  }

public:
  Selection(ASTContext &c, const llvm::json::Array &map,
            const std::string &source, llvm::json::Object &meta,
            const std::set<std::string> &models, llvm::StringRef prefix, bool dump)
      : sm(c.getSourceManager()), prefixFile(prefix) {
    for (auto &v : map) {
      if (!v.getAsObject())
        throw std::runtime_error("invalid source map segment");
      const auto &segment = *v.getAsObject();
      auto *o = segment.getObject("origin");
      if (!o)
        throw std::runtime_error("missing source map origin");
      auto first = integer(segment, "generatedStartLine"),
           last = integer(segment, "generatedEndLine");
      if (last < first)
        continue;
      bool system = o->getBoolean("system").value_or(false),
           main = o->getString("physicalFile") == source;
      auto file = text(*o, "file");
      if (!segments.empty() && segments.back().last >= first)
        throw std::runtime_error("overlapping source map");
      segments.push_back(
          {first, last,
           main || (!system && !file.empty() && file.front() != '<'),
           main || !system});
    }
    selectWrappers(meta, models, dump);
  }
  bool owned(const Decl *d) const {
    auto l = d->getBeginLoc().isValid() ? d->getBeginLoc() : d->getLocation();
    if (l.isInvalid())
      return false;
    auto decomp = sm.getDecomposedExpansionLoc(l);
    if (decomp.first != sm.getMainFileID()) {
      auto file = sm.getFileEntryRefForID(decomp.first);
      if (prefixFile.empty() || !file || file->getName() != prefixFile) return false;
    }
    if (auto *s = origin(decomp.second); s && s->project)
      return true;
    auto it =
        std::upper_bound(wrappers.begin(), wrappers.end(), decomp.second,
                         [](unsigned v, const auto &r) { return v < r.first; });
    return it != wrappers.begin() && decomp.second < std::prev(it)->second;
  }
};

enum class Mode { full, shell, filter };
struct Node {
  const Decl *decl;
  Mode mode;
  std::vector<Node> inner;
};

bool isStdSequenceMethod(const CXXMethodDecl *m) {
  const auto *id = m->getIdentifier();
  if (!id)
    return false;
  llvm::StringRef name = id->getName();
  if (name != "at" && name != "assign" && name != "append" && name != "c_str" && name != "data")
    return false;
  const auto *spec =
      llvm::dyn_cast_or_null<ClassTemplateSpecializationDecl>(m->getParent());
  if (!spec || !spec->getIdentifier())
    return false;
  if (spec->getName() != "basic_string" &&
      !(name == "at" && (spec->getName() == "array" || spec->getName() == "vector")))
    return false;
  std::vector<llvm::StringRef> namespaces;
  for (const DeclContext *dc = spec->getDeclContext(); dc; dc = dc->getParent())
    if (const auto *ns = llvm::dyn_cast<NamespaceDecl>(dc))
      namespaces.push_back(ns->getName());
  if (namespaces.size() == 1)
    return namespaces[0] == "std";
  return namespaces.size() == 2 && namespaces[1] == "std" &&
         (namespaces[0] == "__1" || namespaces[0] == "__cxx11");
}

// System declarations outside the selected wrapper closure are only observed
// by ClangUastConverter::indexLibraryDeclarations. A constant method summary
// requires a single return of a literal, substitution or variable reference.
// Keep all possible matches, leaving the actual type/value decision to TS.
bool candidateConstantMethod(const CXXMethodDecl *method) {
  if (!method->isConstexpr() ||
      (method->getKind() != Decl::CXXMethod && method->getKind() != Decl::CXXConversion) ||
      !method->doesThisDeclarationHaveABody())
    return false;
  const auto *body = llvm::dyn_cast_or_null<CompoundStmt>(method->getBody());
  if (!body || body->size() != 1)
    return false;
  const auto *ret = llvm::dyn_cast<ReturnStmt>(*body->body_begin());
  const auto *expr = ret ? ret->getRetValue() : nullptr;
  return expr && llvm::isa<IntegerLiteral, CXXBoolLiteralExpr,
                            SubstNonTypeTemplateParmExpr, ImplicitCastExpr>(expr);
}

bool candidateConstantVariable(const VarDecl *v) {
  if (!v->isConstexpr() || !v->hasInit())
    return false;
  return llvm::isa<DeclRefExpr, TypeTraitExpr, CXXBoolLiteralExpr,
                   IntegerLiteral, SubstNonTypeTemplateParmExpr,
                   ImplicitCastExpr>(v->getInit());
}

std::optional<Node> select(const Decl *d, const Selection &s) {
  if (s.owned(d) || llvm::isa<UsingShadowDecl>(d))
    return Node{d, Mode::full, {}};
  if (auto *m = llvm::dyn_cast<CXXMethodDecl>(d)) {
    if (candidateConstantMethod(m))
      return Node{d, Mode::full, {}};
    if (m->getOverloadedOperator() == OO_Subscript ||
        isStdSequenceMethod(m))
      return Node{d, Mode::shell, {}};
  }
  if (auto *v = llvm::dyn_cast<VarDecl>(d);
      v && candidateConstantVariable(v))
    return Node{d, Mode::full, {}};
  std::vector<const Decl *> children;
  if (auto *t = llvm::dyn_cast<ClassTemplateDecl>(d))
    appendSpecializations(t, children, false);
  else if (auto *t = llvm::dyn_cast<VarTemplateDecl>(d))
    appendSpecializations(t, children, true);
  else if (llvm::isa<NamespaceDecl, LinkageSpecDecl, CXXRecordDecl>(d)) {
    for (const auto *c : llvm::cast<DeclContext>(d)->decls())
      children.push_back(c);
  } else
    return std::nullopt;
  Node n{d, Mode::filter, {}};
  for (const auto *c : children)
    if (auto k = select(c, s))
      n.inner.push_back(std::move(*k));
  if (n.inner.empty())
    return std::nullopt;
  return n;
}

void emit(CProjectDumper &dumper, const Node &n) {
  if (n.mode == Mode::full) {
    dumper.Visit(n.decl);
    return;
  }
  dumper.doGetNodeDelegate().AddChild([&dumper, &n] {
    dumper.doGetNodeDelegate().Visit(n.decl);
    if (n.mode == Mode::filter) {
      if (auto *spec = llvm::dyn_cast<ClassTemplateSpecializationDecl>(n.decl))
        for (auto &arg : spec->getTemplateArgs().asArray())
          dumper.Visit(arg);
      for (auto &child : n.inner)
        emit(dumper, child);
    }
  });
}
} // namespace

void writeSelectedTree(ASTContext &ctx, const llvm::json::Array &map,
                       const std::string &src, llvm::json::Object &meta,
                       const std::set<std::string> &models,
                       llvm::raw_ostream &out, llvm::StringRef prefixFile, MetadataUse use,
                       bool streamGraph) {
  Selection s(ctx, map, src, meta, models, prefixFile, use == MetadataUse::Dump);
  std::vector<Node> roots;
  auto *tu = ctx.getTranslationUnitDecl();
  for (const auto *d : tu->decls()) {
    // C prototypes would become Noop and be removed by projectCGraphUnit.
    // Their declaration metadata is still required for linkage. C++ defaults,
    // overloads, definitions and all ordinary AST exports keep the full tree.
    if (use == MetadataUse::Graph && !ctx.getLangOpts().CPlusPlus && d->getKind() == Decl::Function &&
        !cast<FunctionDecl>(d)->doesThisDeclarationHaveABody()) continue;
    if (auto n = select(d, s))
      roots.push_back(std::move(*n));
  }
  // Clang emits no "inner" key when a declaration has no children. Keep
  // an explicit empty list at the root of a successful project selection.
  if (roots.empty()) {
    out << R"({"kind":"TranslationUnitDecl","inner":[]})";
    return;
  }
  // Cache type spellings and token offsets within one ASTContext only.
  // Keep the C++ selection tree (including declaration shells, template
  // arguments and specializations) intact even for deserialized declarations.
  ProjectCache cache;
  cache.expandedPrefix = prefixFile;
  cache.compactCDeclarations = streamGraph && !ctx.getLangOpts().CPlusPlus && prefixFile.empty();
  // Both consumers use byte offsets and final token lengths. Only the
  // graph consumer may omit C prototypes above.
  cache.compactRanges = use != MetadataUse::Full;
  CProjectDumper dumper(out, ctx, cache);
  dumper.setDeserialize(!prefixFile.empty());
  dumper.doGetNodeDelegate().AddChild([&] {
    dumper.doGetNodeDelegate().Visit(tu);
    for (auto &r : roots) {
      if (r.mode == Mode::full && dumper.doGetNodeDelegate().emitGraphEnum(r.decl)) continue;
      emit(dumper, r);
    }
  });
}
} // namespace yasa
