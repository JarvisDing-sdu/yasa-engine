#include "clang/Driver/CreateInvocationFromArgs.h"
#include "clang/Frontend/CompilerInstance.h"
#include "clang/Frontend/CompilerInvocation.h"
#include "clang/Frontend/FrontendOptions.h"
#include "clang/FrontendTool/Utils.h"
#include "llvm/ADT/StringExtras.h"
#include "llvm/ADT/StringMap.h"
#include "llvm/Support/FileSystem.h"
#include "llvm/Support/JSON.h"
#include "llvm/Support/Path.h"
#include "llvm/Support/Program.h"
#include "llvm/Support/SHA256.h"
#include "llvm/Support/TargetSelect.h"
#include "llvm/Support/raw_ostream.h"
#ifdef __APPLE__
#include <CommonCrypto/CommonDigest.h>
#endif
#include <cstdlib>
#include <iostream>
#include <limits>
#include <string>
#include <vector>

namespace {
std::string inputDigest(llvm::StringRef data) {
#ifdef __APPLE__
  // CommonCrypto uses hardware SHA instructions where available.
  if (data.size() <= std::numeric_limits<CC_LONG>::max()) {
    unsigned char digest[CC_SHA256_DIGEST_LENGTH];
    if (CC_SHA256(data.data(), static_cast<CC_LONG>(data.size()), digest))
      return llvm::toHex(llvm::ArrayRef<uint8_t>(digest), true);
  }
#endif
  llvm::SHA256 hash;
  hash.update(data);
  return llvm::toHex(hash.final(), true);
}

// Keep the bytes Clang actually tokenizes stable until the snapshot is
// complete. In particular, a mapped system header could otherwise change
// between lexing and hashing. Do not cache these buffers across requests.
struct Snapshot {
  llvm::StringMap<std::string> hashes;
  bool valid = true;
  bool inputChanged = false;
};

class SnapshotFile final : public llvm::vfs::File {
  std::unique_ptr<llvm::vfs::File> file;
  Snapshot &snapshot;
  bool unreadProbe;

  void captureProbe() {
    if (!unreadProbe) return;
    unreadProbe = false;
    // __has_include can open a header and put it in -MD without ever
    // lexing it. Read from that same handle only. For special files and
    // oversized probes, leave the entry missing to force normal replay.
    const auto info = file->status();
    if (info && info->isRegularFile() && info->getSize() <= 16 * 1024 * 1024)
      (void)getBuffer(info->getName(), info->getSize(), true, true);
  }

public:
  SnapshotFile(std::unique_ptr<llvm::vfs::File> f, Snapshot &snapshot, bool frontend)
      : file(std::move(f)), snapshot(snapshot), unreadProbe(frontend) {}
  ~SnapshotFile() override { captureProbe(); }
  llvm::ErrorOr<llvm::vfs::Status> status() override { return file->status(); }
  llvm::ErrorOr<std::string> getName() override { return file->getName(); }
  std::error_code close() override {
    captureProbe();
    return file->close();
  }
  llvm::ErrorOr<std::unique_ptr<llvm::MemoryBuffer>>
  getBuffer(const llvm::Twine &name, int64_t size, bool terminate, bool) override {
    unreadProbe = false;
    auto buffer = file->getBuffer(name, size, terminate, /*IsVolatile=*/true);
    if (!buffer) return buffer.getError();
    auto key = name.str();
    if (!llvm::json::isUTF8(key) || (*buffer)->getBufferKind() != llvm::MemoryBuffer::MemoryBuffer_Malloc) {
      snapshot.valid = false;
      return buffer;
    }
    auto digest = inputDigest((*buffer)->getBuffer());
    auto row = snapshot.hashes.try_emplace(key, digest);
    if (!row.second && row.first->second != digest) snapshot.inputChanged = true;
    return buffer;
  }
};

class SnapshotFS final : public llvm::vfs::ProxyFileSystem {
public:
  Snapshot captured;
  bool frontend = false;
  using ProxyFileSystem::ProxyFileSystem;
  llvm::ErrorOr<std::unique_ptr<llvm::vfs::File>>
  openFileForRead(const llvm::Twine &path) override {
    auto file = ProxyFileSystem::openFileForRead(path);
    if (!file) return file.getError();
    return std::make_unique<SnapshotFile>(std::move(*file), captured, frontend);
  }
};

// Missing snapshots opt out. The caller must still match the full set to
// the -MD output and compare the digests against the files on disk.
void snapshotInputs(const Snapshot &snapshot) {
  if (snapshot.inputChanged) {
    llvm::outs() << "{\"inputChanged\":true}";
    return;
  }
  if (!snapshot.valid || snapshot.hashes.empty()) return;
  llvm::json::Array rows;
  for (const auto &row : snapshot.hashes)
    rows.push_back(llvm::json::Array{row.getKey(), row.getValue()});
  llvm::outs() << llvm::json::Value(std::move(rows));
}
} // namespace

// A few features belong to clang's executable entry point or mutate LLVM's
// global option registry. Use the original executable when they are requested.
static bool needsExecutable(const std::vector<std::string> &argv) {
  for (const char *name : {"CCC_OVERRIDE_OPTIONS", "CC_LOG_DIAGNOSTICS", "CC_PRINT_OPTIONS",
                           "CC_PRINT_HEADERS", "CC_PRINT_INTERNAL_STAT", "CC_PRINT_PROC_STAT",
                           "FORCE_CLANG_DIAGNOSTICS_CRASH"})
    if (std::getenv(name)) return true;
  unsigned architectures = 0;
  for (llvm::StringRef arg : argv) {
    if (arg.starts_with("@") || arg == "-mllvm" || arg.starts_with("-mllvm=") ||
        (arg == "-arch" && ++architectures > 1))
      return true;
  }
  return false;
}

static bool runExecutable(const std::vector<std::string> &argv) {
  std::vector<llvm::StringRef> args(argv.begin(), argv.end());
  std::string error;
  auto status = llvm::sys::ExecuteAndWait(args.front(), args, std::nullopt,
      {llvm::StringRef(), std::nullopt, std::nullopt}, 0, 0, &error);
  if (!error.empty()) llvm::errs() << error << '\n';
  return status == 0;
}

// Each request runs the same Clang frontend and plugin as a single driver
// process. Only the loaded executable and libraries persist between TUs.
static bool compileRequest(const llvm::json::Object &request, llvm::StringRef virtualInput = {},
                           llvm::StringRef pchOutput = {}) {
  const auto directory = request.getString("directory");
  const auto *argv = request.getArray("argv");
  if (!directory || directory->contains('\0') || !llvm::sys::path::is_absolute(*directory) ||
      !argv || argv->empty()) {
    llvm::errs() << "Expected a directory and a Clang argument vector\n";
    return false;
  }
  std::vector<std::string> storage;
  storage.reserve(argv->size());
  for (const auto &argument : *argv) {
    const auto text = argument.getAsString();
    if (!text || text->contains('\0')) {
      llvm::errs() << "Invalid Clang argument\n";
      return false;
    }
    storage.push_back(text->str());
  }
  if (!llvm::sys::path::is_absolute(storage.front()) ||
      !llvm::sys::fs::equivalent(storage.front(), YASA_CLANG_EXECUTABLE)) {
    llvm::errs() << "Compiler does not match this driver build: " << storage.front() << '\n';
    return false;
  }
  if (auto error = llvm::sys::fs::set_current_path(*directory)) {
    llvm::errs() << "Cannot change to compilation directory: " << error.message() << '\n';
    return false;
  }
  if (needsExecutable(storage)) return virtualInput.empty() && runExecutable(storage);
  std::vector<const char *> arguments;
  arguments.reserve(storage.size());
  for (const auto &argument : storage) arguments.push_back(argument.c_str());
  clang::CreateInvocationOptions options;
  options.ProbePrecompiled = true;
  llvm::IntrusiveRefCntPtr<SnapshotFS> fs;
  if (request.getBoolean("snapshot").value_or(false)) {
    fs = llvm::makeIntrusiveRefCnt<SnapshotFS>(llvm::vfs::getRealFileSystem());
    options.VFS = fs;
  }
  auto invocation = clang::createInvocation(arguments, options);
  // Offload and other multi-job commands may have no single frontend
  // invocation. Let the real driver execute its original job sequence.
  if (!invocation) return virtualInput.empty() && runExecutable(storage);
  if (!virtualInput.empty()) {
    // The driver checks that its input exists before cc1 opens its VFS. Put
    // the synthetic source beside the real TU only in that overlay, so quoted
    // includes and include_next use precisely the same search order.
    auto &inputs = invocation->getFrontendOpts().Inputs;
    if (inputs.size() != 1 || !llvm::sys::path::is_absolute(virtualInput) ||
        !llvm::sys::path::is_absolute(pchOutput)) return false;
    inputs[0] = clang::FrontendInputFile(virtualInput, inputs[0].getKind(), inputs[0].isSystem());
    invocation->getFrontendOpts().ProgramAction = clang::frontend::GeneratePCH;
    invocation->getFrontendOpts().OutputFile = pchOutput.str();
  }
  // A standalone cc1 may let the OS release its AST on exit. This process
  // handles more inputs and must destroy each compiler's AST as the TU ends.
  invocation->getFrontendOpts().DisableFree = false;
  invocation->getCodeGenOpts().DisableFree = false;
  const bool capture = fs &&
      invocation->getFrontendOpts().ProgramAction == clang::frontend::PrintPreprocessedInput &&
      !invocation->getFrontendOpts().OutputFile.empty() && invocation->getFrontendOpts().OutputFile != "-" &&
      !invocation->getDependencyOutputOpts().OutputFile.empty() && invocation->getDependencyOutputOpts().OutputFile != "-" &&
      invocation->getFrontendOpts().Inputs.size() == 1;
  if (capture) {
    // The driver may read config files as well as declared dependencies
    // (for example SDKSettings.json). Keep only explicit dependencies here,
    // then capture all buffers consumed by the frontend itself.
    auto driverReads = std::move(fs->captured.hashes);
    fs->captured.hashes.clear();
    for (const auto &extra : invocation->getDependencyOutputOpts().ExtraDeps) {
      auto it = driverReads.find(extra.first);
      if (it != driverReads.end()) fs->captured.hashes[extra.first] = it->second;
    }
    fs->frontend = true;
  }
  {
    // Release the frontend's remaining open probes before publishing.
    clang::CompilerInstance compiler(std::move(invocation));
    if (capture) compiler.createVirtualFileSystem(fs);
    compiler.createDiagnostics();
    if (!clang::ExecuteCompilerInvocation(&compiler)) return false;
  }
  if (capture) snapshotInputs(fs->captured);
  return true;
}

int main(int argc, char **argv) {
  if (argc == 2 && llvm::StringRef(argv[1]) == "--snapshot-version") {
    llvm::outs() << "1\n";
    return 0;
  }
  if (argc == 2 && llvm::StringRef(argv[1]) == "--compiler-path") {
    llvm::outs() << YASA_CLANG_EXECUTABLE << '\n';
    return 0;
  }
  const bool buildPreamble = argc >= 6 && llvm::StringRef(argv[1]) == "--build-pch";
  if (argc != 1 && !buildPreamble) return 1;
  llvm::InitializeAllTargetInfos();
  llvm::InitializeAllTargets();
  llvm::InitializeAllTargetMCs();
  llvm::InitializeAllAsmParsers();
  llvm::InitializeAllAsmPrinters();
  if (buildPreamble) {
    llvm::SmallString<256> directory;
    if (llvm::sys::fs::current_path(directory)) return 1;
    llvm::json::Array args;
    for (int i = 4; i < argc; ++i) args.push_back(argv[i]);
    return compileRequest(llvm::json::Object{{"directory", directory.str()}, {"argv", std::move(args)}}, argv[2], argv[3]) ? 0 : 1;
  }
  std::string line;
  while (std::getline(std::cin, line)) {
    auto record = llvm::json::parse(line);
    if (!record) {
      llvm::errs() << "Invalid Clang request: " << llvm::toString(record.takeError()) << '\n';
      return 1;
    }
    const auto *request = record->getAsObject();
    if (!request) {
      llvm::errs() << "Expected a Clang request object\n";
      return 1;
    }
    if (!compileRequest(*request)) return 1;
    llvm::outs().flush();
    llvm::outs() << '\0';
    llvm::outs().flush();
  }
  return std::cin.bad() ? 1 : 0;
}
