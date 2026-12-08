#include "clang/AST/ASTConsumer.h"
#include "clang/AST/ASTContext.h"
#include "clang/AST/Decl.h"
#include "clang/AST/Expr.h"
#include "clang/AST/JSONNodeDumper.h"
#include "clang/Basic/SourceManager.h"
#include "clang/Frontend/CompilerInstance.h"
#include "clang/Frontend/FrontendPluginRegistry.h"
#include "clang/Lex/Lexer.h"
#include "llvm/ADT/DenseMap.h"
#include "llvm/Support/SaveAndRestore.h"
#include "llvm/ADT/SmallString.h"
#include "llvm/ADT/StringExtras.h"
#include "llvm/ADT/StringSet.h"
#include "llvm/Support/FileSystem.h"
#include "llvm/Support/JSON.h"
#include "llvm/Support/MemoryBuffer.h"
#include "llvm/Support/raw_ostream.h"
#include <cstdlib>
#include <memory>
#include <new>
#include <optional>
#include <set>
#include <tuple>

namespace {
using DeclarationKey = std::tuple<std::string, std::optional<std::string>, int64_t, int64_t, int64_t>;
using SeenDeclarations = llvm::StringMap<std::set<DeclarationKey>>;

// The raw analyzer keeps one declaration per physical site.
bool supportedSite(llvm::StringRef kind) {
  return kind == "FunctionDecl" || kind == "VarDecl" || kind == "TypedefDecl" ||
         kind == "EnumDecl" || kind == "RecordDecl";
}

bool appendSeen(llvm::StringRef remaining, SeenDeclarations &seen) {
  while (!remaining.empty()) {
    auto line = remaining.split('\n');
    remaining = line.second;
    if (line.first.empty()) continue;
    auto parsed = llvm::json::parse(line.first);
    if (!parsed) {
      llvm::consumeError(parsed.takeError());
      return false;
    }
    auto *row = parsed->getAsArray();
    if (!row || row->size() != 6) return false;
    auto file = (*row)[0].getAsString();
    auto kind = (*row)[1].getAsString();
    auto name = (*row)[2].getAsString();
    auto location = (*row)[3].getAsInteger();
    auto begin = (*row)[4].getAsInteger();
    auto end = (*row)[5].getAsInteger();
    if (!file || !kind || !supportedSite(*kind) || !location || !begin || !end) continue;
    std::optional<std::string> identifier;
    if (name && !name->empty()) identifier = name->str();
    else if (!(*row)[2].getAsNull() || (*kind != "EnumDecl" && *kind != "RecordDecl")) continue;
    seen[*file].emplace(kind->str(), std::move(identifier), *location, *begin, *end);
  }
  return true;
}

// Each TU normally appends a few header sites to the same file. Reuse the
// parsed prefix within a worker, but verify its bytes: replacements, truncations
// and alternate inputs must have the same semantics as a fresh plugin process.
std::shared_ptr<const SeenDeclarations> readSeenFile(llvm::StringRef path) {
  auto data = llvm::MemoryBuffer::getFile(path);
  if (!data) return {};
  struct SeenFile {
    std::string bytes;
    std::shared_ptr<SeenDeclarations> declarations;
  };
  static thread_local SeenFile previous;
  auto contents = (*data)->getBuffer();
  if (previous.declarations && contents == previous.bytes) return previous.declarations;
  llvm::StringRef suffix = contents;
  if (previous.declarations && previous.declarations.use_count() == 1 &&
      llvm::StringRef(previous.bytes).ends_with("\n") && suffix.consume_front(previous.bytes)) {
    if (appendSeen(suffix, *previous.declarations)) {
      previous.bytes.append(suffix);
      return previous.declarations;
    }
    previous = {};
    return {};
  }
  auto fresh = std::make_shared<SeenDeclarations>();
  if (!appendSeen(contents, *fresh)) return {};
  previous = {contents.str(), fresh};
  return fresh;
}

// The regular Clang JSON dumper indents by AST depth. Remove formatting as
// it is written, preserving UTF-8 bytes, escapes, and whitespace in strings.
class CompactJsonStream final : public llvm::raw_ostream {
  llvm::raw_ostream &output;
  uint64_t inputPosition = 0;
  bool inString = false;
  bool escaped = false;

  uint64_t current_pos() const override { return inputPosition; }

  void write_impl(const char *data, size_t size) override {
    char kept[8192];
    size_t length = 0;
    for (size_t i = 0; i < size; ++i) {
      const char ch = data[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch == '\\') escaped = true;
        else if (ch == '"') inString = false;
      } else {
        if (ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n') continue;
        if (ch == '"') inString = true;
      }
      kept[length++] = ch;
      if (length == sizeof(kept)) {
        output.write(kept, length);
        length = 0;
      }
    }
    output.write(kept, length);
    inputPosition += size;
  }

public:
  explicit CompactJsonStream(llvm::raw_ostream &output) : output(output) {}
  ~CompactJsonStream() override { flush(); }
};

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

void fullDump(llvm::raw_ostream &out, const clang::Decl *decl, ProjectCache *shared = nullptr) {
  auto &ctx = decl->getASTContext();
  if (ctx.getLangOpts().CPlusPlus) {
    CompactJsonStream compact(out);
    decl->dump(compact, decl->isFromASTFile(), clang::ADOF_JSON);
    return;
  }
  ProjectCache local;
  CProjectDumper dumper(out, ctx, shared ? *shared : local);
  dumper.setDeserialize(decl->isFromASTFile());
  dumper.Visit(decl);
}

std::string declId(const clang::Decl *decl) {
  return "0x" + llvm::utohexstr(reinterpret_cast<uintptr_t>(decl), true);
}

llvm::json::Object sourcePoint(clang::ASTContext &ctx, clang::SourceLocation loc) {
  const auto &sm = ctx.getSourceManager();
  if (loc.isInvalid()) return {};
  auto physical = sm.getExpansionLoc(loc);
  return llvm::json::Object{{"offset", sm.getFileOffset(physical)},
                            {"tokLen", clang::Lexer::MeasureTokenLength(physical, sm, ctx.getLangOpts())}};
}

void declarationFields(llvm::json::OStream &json, clang::ASTContext &ctx, const clang::NamedDecl *decl) {
  json.attribute("kind", std::string(decl->getDeclKindName()) + "Decl");
  json.attribute("id", declId(decl));
  if (auto *id = decl->getIdentifier()) json.attribute("name", id->getName());
  json.attribute("loc", sourcePoint(ctx, decl->getLocation()));
  json.attribute("range", llvm::json::Object{{"begin", sourcePoint(ctx, decl->getBeginLoc())},
                                            {"end", sourcePoint(ctx, decl->getEndLoc())}});
}

void enumValue(llvm::json::OStream &json, clang::ASTContext &ctx, const clang::EnumConstantDecl *item) {
  const auto *expr = item->getInitExpr();
  const auto *constant = llvm::dyn_cast_or_null<clang::ConstantExpr>(expr);
  // Without an initializer the raw converter reads inner[0], which can be a
  // comment or an attribute. Preserve those cases and nontrivial implicit casts.
  if ((expr && (!constant || constant->getResultAPValueKind() != clang::APValue::Int)) ||
      (!expr && (item->hasAttrs() || ctx.getLocalCommentForDeclUncached(item)))) {
    json.rawValue([&](llvm::raw_ostream &out) { fullDump(out, item); });
    return;
  }
  json.object([&] {
    declarationFields(json, ctx, item);
    json.attribute("type", llvm::json::Object{{"qualType", item->getType().getAsString(ctx.getPrintingPolicy())}});
    if (constant) {
      llvm::SmallString<32> value;
      constant->getResultAsAPSInt().toString(value);
      json.attribute("inner", llvm::json::Array{llvm::json::Object{{"kind","ConstantExpr"},{"value",value.str()}}});
    }
  });
}

// Repeated C layouts supply TU-local IDs for enum folding and field order for
// positional struct initializers. The consumer already owns the complete UAST
// declaration from its first occurrence. Records with unsupported fields or
// attributes still use the full dumper to retain their converter diagnostics.
bool canSendEnumValues(clang::ASTContext &ctx, const clang::EnumDecl *enumeration) {
  auto next = llvm::APSInt::get(0);
  for (const auto *item : enumeration->enumerators()) {
    const auto &value = item->getInitVal();
    if (const auto *expr = item->getInitExpr()) {
      const auto *constant = llvm::dyn_cast<clang::ConstantExpr>(expr);
      if (!constant || constant->getResultAPValueKind() != clang::APValue::Int ||
          llvm::APSInt::compareValues(value, constant->getResultAsAPSInt())) return false;
    } else if (item->hasAttrs() || ctx.getLocalCommentForDeclUncached(item) ||
               llvm::APSInt::compareValues(next, value)) {
      return false;
    }
    next = value.extend(value.getBitWidth() + 1);
    ++next;
  }
  return true;
}

void writeEnumValues(llvm::json::OStream &json, const clang::EnumDecl *enumeration) {
  json.attributeArray("cEnumValues", [&] {
    for (const auto *item : enumeration->enumerators()) {
      llvm::SmallString<32> decimal;
      item->getInitVal().toString(decimal);
      json.array([&] { json.value(declId(item)); json.value(decimal.str()); });
    }
  });
}

bool canSendRecord(clang::ASTContext &ctx, const clang::RecordDecl *record, bool layoutState, bool nestedState) {
  if (record->hasAttrs() || ctx.getLocalCommentForDeclUncached(record)) return false;
  for (auto *member : record->decls()) {
    if (layoutState) {
      if (auto *nested = llvm::dyn_cast<clang::RecordDecl>(member)) {
        if (nested->isCompleteDefinition() && (!nestedState || !canSendRecord(ctx, nested, true, true))) return false;
        continue;  // A forward declaration has no member state.
      }
      if (auto *nested = llvm::dyn_cast<clang::EnumDecl>(member)) {
        if (!nestedState || !canSendEnumValues(ctx, nested)) return false;
        continue;
      }
    }
    auto *field = llvm::dyn_cast<clang::FieldDecl>(member);
    if (!field || field->hasInClassInitializer() || field->hasAttrs() ||
        field->isAnonymousStructOrUnion() || ctx.getLocalCommentForDeclUncached(field)) return false;
    if (field->isBitField()) {
      const clang::Expr *width = field->getBitWidth();
      if (const auto *constant = llvm::dyn_cast<clang::ConstantExpr>(width)) width = constant->getSubExpr();
      if (!layoutState || !llvm::isa<clang::IntegerLiteral>(width)) return false;
    }
  }
  return true;
}

void writeRecordState(llvm::json::OStream &json, const clang::RecordDecl *record) {
  json.attributeArray("cRecordFields", [&] {
    for (const auto *field : record->fields())
      if (const auto *name = field->getIdentifier()) json.value(name->getName());
  });
  bool started = false;
  for (const auto *member : record->decls()) {
    if (member->isImplicit()) continue;
    const auto *nested = llvm::dyn_cast<clang::RecordDecl>(member);
    const auto *enumeration = llvm::dyn_cast<clang::EnumDecl>(member);
    if ((!nested || !nested->isCompleteDefinition()) && !enumeration) continue;
    if (!started) {
      json.attributeBegin("cNestedLayouts");
      json.arrayBegin();
      started = true;
    }
    json.object([&] {
      if (nested) {
        json.attribute("kind", "RecordDecl");
        if (auto *name = nested->getIdentifier()) json.attribute("name", name->getName());
        writeRecordState(json, nested);
      } else {
        json.attribute("kind", "EnumDecl");
        writeEnumValues(json, enumeration);
      }
    });
  }
  if (started) {
    json.arrayEnd();
    json.attributeEnd();
  }
}

bool compactLayout(llvm::raw_ostream &out, clang::ASTContext &ctx, const clang::Decl *decl, bool layoutState, bool nestedState) {
  if (ctx.getLangOpts().CPlusPlus) return false;
  if (auto *enumeration = llvm::dyn_cast<clang::EnumDecl>(decl)) {
    llvm::json::OStream json(out);
    json.object([&] {
      declarationFields(json, ctx, enumeration);
      if (layoutState && canSendEnumValues(ctx, enumeration)) {
        writeEnumValues(json, enumeration);
        return;
      }
      json.attributeArray("inner", [&] {
        for (auto *item : enumeration->enumerators()) enumValue(json, ctx, item);
      });
    });
    return true;
  }
  auto *record = llvm::dyn_cast<clang::RecordDecl>(decl);
  if (!record || !canSendRecord(ctx, record, layoutState, nestedState)) return false;
  llvm::json::OStream json(out);
  json.object([&] {
    declarationFields(json, ctx, record);
    if (auto *previous = record->getPreviousDecl()) json.attribute("previousDecl", declId(previous));
    if (record->isCompleteDefinition()) json.attribute("completeDefinition", true);
    json.attribute("tagUsed", record->getKindName());
    if (layoutState && record->isCompleteDefinition()) {
      writeRecordState(json, record);
      return;
    }
    json.attributeArray("inner", [&] {
      for (auto *member : record->decls()) {
        const auto *field = llvm::cast<clang::FieldDecl>(member);
        json.object([&] {
          declarationFields(json, ctx, field);
          json.attribute("type", llvm::json::Object{{"qualType", field->getType().getAsString(ctx.getPrintingPolicy())}});
        });
      }
    });
  });
  return true;
}

class ProjectConsumer final : public clang::ASTConsumer {
  llvm::StringSet<> files;
  llvm::DenseMap<clang::FileID, llvm::StringRef> projectFiles;
  std::shared_ptr<const SeenDeclarations> seen;
  bool reportSkipped;

  llvm::StringRef projectFile(const clang::SourceManager &sm, clang::SourceLocation loc) {
    if (loc.isInvalid()) return {};
    const auto id = sm.getFileID(sm.getExpansionLoc(loc));
    const auto known = projectFiles.find(id);
    if (known != projectFiles.end()) return known->second;
    llvm::StringRef selected;
    if (auto entry = sm.getFileEntryRefForID(id)) {
      auto name = entry->getFileEntry().tryGetRealPathName();
      llvm::SmallString<256> resolved;
      if (name.empty() && !llvm::sys::fs::real_path(entry->getName(), resolved)) name = resolved;
      auto file = files.find(name);
      if (file != files.end()) selected = file->getKey();
    }
    projectFiles[id] = selected;
    return selected;
  }

  bool alreadyEmitted(const clang::SourceManager &sm, llvm::StringRef file, const clang::Decl *decl) {
    if (!seen) return false;
    auto known = seen->find(file);
    if (known == seen->end()) return false;
    if (!llvm::isa<clang::FunctionDecl, clang::VarDecl, clang::TypedefDecl, clang::RecordDecl, clang::EnumDecl>(decl)) return false;
    const auto *id = llvm::cast<clang::NamedDecl>(decl)->getIdentifier();
    if ((!id && !llvm::isa<clang::TagDecl>(decl)) || decl->getLocation().isInvalid() || decl->getSourceRange().isInvalid()) return false;
    auto offset = [&](clang::SourceLocation loc) { return sm.getFileOffset(sm.getExpansionLoc(loc)); };
    DeclarationKey key(std::string(decl->getDeclKindName()) + "Decl", id ? std::optional(id->getName().str()) : std::nullopt,
                       offset(decl->getLocation()), offset(decl->getBeginLoc()), offset(decl->getEndLoc()));
    return known->second.count(key);
  }

public:
  ProjectConsumer(llvm::StringSet<> files, std::shared_ptr<const SeenDeclarations> seen, bool reportSkipped)
      : files(std::move(files)), seen(std::move(seen)), reportSkipped(reportSkipped) {}

  void HandleTranslationUnit(clang::ASTContext &context) override {
    ProjectCache cache;
    const char *mode = std::getenv("YASA_CLANG_LAYOUT_STATE");
    const bool layoutState = mode && llvm::StringRef(mode) == "1";
    const char *nested = std::getenv("YASA_CLANG_NESTED_LAYOUTS");
    const bool nestedState = layoutState && nested && llvm::StringRef(nested) == "1";
    const char *ranges = std::getenv("YASA_CLANG_COMPACT_RANGES");
    cache.compactRanges = nestedState && ranges && llvm::StringRef(ranges) == "1";
    llvm::outs() << "{\"format\":\"yasa-project-ast\",\"version\":"
                 << (cache.compactRanges ? 4 : (nestedState ? 3 : (layoutState ? 2 : 1))) << "}\n";
    size_t count = 0;
    size_t skipped = 0;
    size_t layouts = 0;
    for (const auto *decl : context.getTranslationUnitDecl()->decls()) {
      auto loc = decl->getLocation();
      if (loc.isInvalid()) loc = decl->getBeginLoc();
      if (decl->isImplicit()) continue;
      auto file = projectFile(context.getSourceManager(), loc);
      if (file.empty()) continue;
      bool repeated = alreadyEmitted(context.getSourceManager(), file, decl);
      if (repeated && !llvm::isa<clang::RecordDecl,clang::EnumDecl>(decl)) {
        ++skipped;
        continue;
      }
      llvm::outs() << '[' << llvm::json::Value(file) << ',';
      // Each dump starts with explicit source coordinates, even if skipped
      // declarations between this one and its predecessor changed files.
      if (repeated && compactLayout(llvm::outs(), context, decl, layoutState, nestedState)) ++layouts;
      else fullDump(llvm::outs(), decl, &cache);
      llvm::outs() << "]\n";
      ++count;
    }
    llvm::outs() << "{\"end\":" << count;
    if (reportSkipped) llvm::outs() << ",\"skipped\":" << skipped << ",\"compactLayouts\":" << layouts;
    llvm::outs() << "}\n";
  }
};

class ProjectAction final : public clang::PluginASTAction {
  llvm::StringSet<> files;
  std::shared_ptr<const SeenDeclarations> seen;
  bool reportSkipped = false;

  bool ParseArgs(const clang::CompilerInstance &compiler,
                 const std::vector<std::string> &args) override {
    if (args.size() == 1 || args.size() == 2) {
      auto buffer = llvm::MemoryBuffer::getFile(args.front());
      if (buffer) {
        llvm::StringRef remaining = (*buffer)->getBuffer();
        while (!remaining.empty()) {
          auto item = remaining.split('\0');
          if (!item.first.empty()) files.insert(item.first);
          remaining = item.second;
        }
        reportSkipped = args.size() == 2;
        if (reportSkipped) seen = readSeenFile(args[1]);
        if (!reportSkipped || seen) return true;
      }
    }
    auto &diagnostics = compiler.getDiagnostics();
    diagnostics.Report(diagnostics.getCustomDiagID(clang::DiagnosticsEngine::Error,
        "yasa-project-ast requires a NUL-delimited file list and optionally a JSONL list of seen declaration sites"));
    return false;
  }

  std::unique_ptr<clang::ASTConsumer> CreateASTConsumer(clang::CompilerInstance &,
                                                        llvm::StringRef) override {
    return std::make_unique<ProjectConsumer>(std::move(files), std::move(seen), reportSkipped);
  }
};

clang::FrontendPluginRegistry::Add<ProjectAction>
    registration("yasa-project-ast", "Emit project declarations for YASA");
} // namespace
