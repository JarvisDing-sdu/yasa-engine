#include "clang/Driver/CreateInvocationFromArgs.h"
#include "clang/Frontend/CompilerInstance.h"
#include "clang/Frontend/CompilerInvocation.h"
#include "clang/Frontend/FrontendOptions.h"
#include "clang/FrontendTool/Utils.h"
#include "llvm/Support/FileSystem.h"
#include "llvm/Support/JSON.h"
#include "llvm/Support/Path.h"
#include "llvm/Support/Program.h"
#include "llvm/Support/TargetSelect.h"
#include "llvm/Support/raw_ostream.h"
#include <cstdlib>
#include <iostream>
#include <string>
#include <vector>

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
  clang::CompilerInstance compiler(std::move(invocation));
  compiler.createDiagnostics();
  return clang::ExecuteCompilerInvocation(&compiler);
}

int main(int argc, char **argv) {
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
