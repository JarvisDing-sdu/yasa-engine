#include "metadata.h"
#include "selection.h"
#include "clang/AST/ASTConsumer.h"
#include "clang/AST/ASTContext.h"
#include "clang/Basic/FileManager.h"
#include "clang/Basic/SourceManager.h"
#include "clang/Basic/TargetInfo.h"
#include "clang/Basic/Version.h"
#include "clang/Frontend/CompilerInstance.h"
#include "clang/Frontend/FrontendActions.h"
#include "clang/Tooling/Tooling.h"
#include "llvm/ADT/StringExtras.h"
#include "llvm/Config/llvm-config.h"
#include "llvm/Support/FormatVariadic.h"
#include "llvm/Support/JSON.h"
#include "llvm/Support/MemoryBuffer.h"
#include "llvm/Support/SHA256.h"
#include "llvm/Support/raw_ostream.h"
#include <filesystem>
#include <fstream>
#include <iostream>
#include <set>
#include <stdexcept>
#include <string>
#include <vector>

namespace fs = std::filesystem;
namespace json = llvm::json;
namespace {
struct Options {
  fs::path input, output, context, map, models, driver;
  std::vector<std::string> flags;
};

json::Object capabilities() {
  return json::Object{{"schemaVersion", 1},
                      {"clangVersion", clang::getClangFullVersion()},
                      {"llvmVersion", LLVM_VERSION_STRING},
                      {"driverPath", YASA_DRIVER_REALPATH},
                      {"target", YASA_DEFAULT_TARGET},
                      {"resourceDir", YASA_RESOURCE_DIR}};
}

Options arguments(int argc, char **argv) {
  Options o;
  int i = 1;
  for (; i < argc; ++i) {
    std::string name = argv[i];
    if (name == "--") {
      ++i;
      break;
    }
    if (++i >= argc)
      throw std::runtime_error("missing value for " + name);
    fs::path v = argv[i];
    if (name == "--input")
      o.input = v;
    else if (name == "--output")
      o.output = v;
    else if (name == "--context")
      o.context = v;
    else if (name == "--source-map")
      o.map = v;
    else if (name == "--modeled")
      o.models = v;
    else if (name == "--driver")
      o.driver = v;
    else
      throw std::runtime_error("unknown option " + name);
  }
  if (o.input.empty() || o.output.empty() || o.context.empty() ||
      o.map.empty() || !o.driver.is_absolute())
    throw std::runtime_error(
        "required: --input FILE --output DIR --context FILE --source-map FILE "
        "--driver ABSOLUTE_CLANG -- [semantic flags] -x "
        "cpp-output|c++-cpp-output");
  for (; i < argc; ++i)
    o.flags.emplace_back(argv[i]);
  return o;
}

json::Value readJson(const fs::path &p) {
  auto buf = llvm::MemoryBuffer::getFile(p.string());
  if (!buf)
    throw std::runtime_error("cannot read " + p.string());
  auto value = json::parse((*buf)->getBuffer());
  if (!value)
    throw std::runtime_error("invalid JSON " + p.string() + ": " +
                             llvm::toString(value.takeError()));
  return std::move(*value);
}
std::string required(const json::Object &o, llvm::StringRef key) {
  if (auto s = o.getString(key); s && !s->empty())
    return s->str();
  throw std::runtime_error("missing field " + key.str());
}
void writeJson(const fs::path &p, json::Value v) {
  std::error_code ec;
  llvm::raw_fd_ostream f(p.string(), ec);
  if (ec)
    throw std::runtime_error(ec.message());
  f << llvm::formatv("{0}", std::move(v)) << '\n';
  f.close();
  if (f.has_error())
    throw std::runtime_error("write failed: " + p.string());
}
json::Object digestFile(const fs::path &p) {
  std::ifstream f(p, std::ios::binary);
  if (!f)
    throw std::runtime_error("cannot hash " + p.string());
  llvm::SHA256 hash;
  char block[65536];
  uint64_t bytes = 0;
  while (f) {
    f.read(block, sizeof(block));
    auto n = f.gcount();
    hash.update(llvm::StringRef(block, n));
    bytes += n;
  }
  if (!f.eof())
    throw std::runtime_error("cannot finish hash " + p.string());
  return json::Object{{"size", static_cast<int64_t>(bytes)},
                      {"sha256", llvm::toHex(hash.final(), true)}};
}

// Native JSONDumper supplies ABI-aware declaration identities and exact
// expression shapes. Drop only formatting whitespace; bytes inside strings pass
// unchanged.
class CompactOutput final : public llvm::raw_ostream {
  llvm::raw_ostream &out;
  bool inString = false, escaped = false;
  uint64_t consumed = 0;
  void write_impl(const char *p, size_t n) override {
    consumed += n;
    size_t begin = 0;
    for (size_t i = 0; i < n; ++i) {
      char c = p[i];
      if (inString) {
        if (escaped)
          escaped = false;
        else if (c == '\\')
          escaped = true;
        else if (c == '"')
          inString = false;
      } else if (c == '"')
        inString = true;
      else if (c == ' ' || c == '\t' || c == '\n' || c == '\r') {
        if (i > begin)
          out.write(p + begin, i - begin);
        while (i + 1 < n && (p[i + 1] == ' ' || p[i + 1] == '\n' ||
                             p[i + 1] == '\r' || p[i + 1] == '\t'))
          ++i;
        begin = i + 1;
      }
    }
    if (begin < n)
      out.write(p + begin, n - begin);
  }
  uint64_t current_pos() const override { return consumed; }

public:
  explicit CompactOutput(llvm::raw_ostream &o) : out(o) {
    SetBufferSize(64 * 1024);
  }
  ~CompactOutput() override { flush(); }
};

struct Extraction {
  const Options &options;
  const json::Array &sourceMap;
  std::set<std::string> models;
  std::string source, unit, language, error, target, resourceDir, inputDigest;
  uint64_t inputSize = 0;
  bool done = false;
  json::Object unsupportedConstants;

  void extract(clang::ASTContext &ctx, const std::string &resource) {
    auto &sm = ctx.getSourceManager();
    bool invalid = false;
    auto data = sm.getBufferData(sm.getMainFileID(), &invalid);
    if (invalid)
      throw std::runtime_error("unavailable preprocessed source bytes");
    inputSize = data.size();
    llvm::SHA256 digest;
    digest.update(data);
    inputDigest = llvm::toHex(digest.final(), true);
    target = ctx.getTargetInfo().getTriple().str();
    resourceDir = fs::canonical(resource).string();
    if (resourceDir != fs::canonical(YASA_RESOURCE_DIR).string())
      throw std::runtime_error("compiler resource directory mismatch: " +
                               resourceDir);
    auto collected = yasa::collectMetadata(ctx);
    const auto tree = options.output / "tree.json";
    std::error_code ec;
    llvm::raw_fd_ostream file(tree.string(), ec);
    if (ec)
      throw std::runtime_error(ec.message());
    {
      CompactOutput out(file);
      yasa::writeSelectedTree(ctx, sourceMap, source, collected.metadata,
                              models, out);
    }
    file << '\n';
    file.close();
    if (file.has_error())
      throw std::runtime_error("write failed: " + tree.string());
    writeJson(options.output / "metadata.json", std::move(collected.metadata));
    writeJson(options.output / "constants.json",
              std::move(collected.constants));
    unsupportedConstants = std::move(collected.unsupportedConstants);
    done = true;
  }
};

class Consumer final : public clang::ASTConsumer {
  Extraction &state;
  std::string resources;

public:
  Consumer(Extraction &s, std::string r) : state(s), resources(std::move(r)) {}
  void HandleTranslationUnit(clang::ASTContext &ctx) override {
    if (ctx.getDiagnostics().hasErrorOccurred()) {
      state.error = "Clang frontend diagnostics";
      return;
    }
    try {
      state.extract(ctx, resources);
    } catch (const std::exception &e) {
      state.error = e.what();
    }
  }
};
class Action final : public clang::ASTFrontendAction {
  Extraction &state;

public:
  explicit Action(Extraction &s) : state(s) {}
  std::unique_ptr<clang::ASTConsumer>
  CreateASTConsumer(clang::CompilerInstance &ci, llvm::StringRef) override {
    return std::make_unique<Consumer>(state,
                                      ci.getHeaderSearchOpts().ResourceDir);
  }
};

int run(const Options &o) {
  if (fs::canonical(o.driver) != fs::path(YASA_DRIVER_REALPATH))
    throw std::runtime_error(
        "compiler driver path differs from the build-time toolchain");

  auto cv = readJson(o.context), mv = readJson(o.map);
  auto *context = cv.getAsObject();
  auto *segments = mv.getAsArray();
  if (!context || !segments)
    throw std::runtime_error("invalid context or source map");
  Extraction state{o, *segments};
  state.source = required(*context, "sourceFile");
  state.unit = required(*context, "unitId");
  state.language = required(*context, "language");
  if (state.language != "c" && state.language != "cpp")
    throw std::runtime_error("unsupported source language");
  if (!o.models.empty()) {
    std::ifstream f(o.models);
    if (!f)
      throw std::runtime_error("missing modeled names");
    std::string line;
    while (std::getline(f, line))
      if (!line.empty())
        state.models.insert(line);
  }
  if (fs::is_symlink(o.output))
    throw std::runtime_error("output directory is a symlink");
  fs::create_directories(o.output);
  if (!fs::is_empty(o.output))
    throw std::runtime_error("output directory must be empty");
  auto flags = o.flags;
  const std::string expected =
      state.language == "c" ? "cpp-output" : "c++-cpp-output";
  bool correctLanguage = false;
  for (size_t i = 0; i < flags.size(); ++i) {
    if (flags[i] == "-x" && i + 1 < flags.size())
      correctLanguage = flags[++i] == expected;
    if (flags[i].empty() || flags[i][0] == '@')
      throw std::runtime_error("unsupported empty/response argument");
  }
  if (!correctLanguage)
    throw std::runtime_error(
        "explicit preprocessed language does not match build context");
  std::vector<std::string> command{o.driver.string()};
  command.insert(command.end(), flags.begin(), flags.end());
  command.insert(command.end(), {"-fsyntax-only", o.input.string()});
  llvm::IntrusiveRefCntPtr<clang::FileManager> files(
      new clang::FileManager(clang::FileSystemOptions()));
  clang::tooling::ToolInvocation invocation(
      command, std::make_unique<Action>(state), files.get());
  if (!invocation.run() || !state.done || !state.error.empty())
    throw std::runtime_error("extraction failed: " + state.error);
  auto manifest = capabilities();
  manifest["effectiveTarget"] = state.target;
  manifest["resourceDir"] = state.resourceDir;
  manifest["source"] = state.source;
  manifest["inputBytes"] = static_cast<int64_t>(state.inputSize);
  manifest["inputSha256"] = state.inputDigest;
  manifest["unitId"] = state.unit;
  manifest["language"] = state.language;
  manifest["status"] = "complete";
  manifest["complete"] = true;
  manifest["unsupportedReasons"] = json::Array{};
  manifest["unsupportedConstants"] = std::move(state.unsupportedConstants);
  json::Object outputs;
  for (const char *name : {"tree.json", "metadata.json", "constants.json"})
    outputs[name] = digestFile(o.output / name);
  manifest["files"] = std::move(outputs);
  writeJson(o.output / "manifest.tmp", std::move(manifest));
  fs::rename(o.output / "manifest.tmp", o.output / "manifest.json");
  return 0;
}
} // namespace

int main(int argc, char **argv) {
  try {
    if (argc == 2 && std::string(argv[1]) == "--capabilities") {
      llvm::outs() << llvm::formatv("{0}", json::Value(capabilities())) << '\n';
      return 0;
    }
    return run(arguments(argc, argv));
  } catch (const std::exception &e) {
    llvm::errs() << e.what() << '\n';
    return 2;
  }
}
