cmake_minimum_required(VERSION 3.20)
project(yasa_clang_extractor LANGUAGES C CXX)
find_package(LLVM REQUIRED CONFIG)
if(NOT LLVM_VERSION_MAJOR EQUAL 23)
  message(FATAL_ERROR "This extractor contract currently supports LLVM 23.x")
endif()
find_package(Clang ${LLVM_PACKAGE_VERSION} EXACT REQUIRED CONFIG HINTS "${LLVM_DIR}/../clang")
if(NOT TARGET clang-cpp OR NOT TARGET LLVM)
  message(FATAL_ERROR "Install matching Clang and LLVM shared development libraries")
endif()
set(YASA_DRIVER "${LLVM_TOOLS_BINARY_DIR}/clang" CACHE FILEPATH "Compiler paired with the Clang development libraries")
execute_process(COMMAND "${YASA_DRIVER}" -print-resource-dir OUTPUT_VARIABLE YASA_RESOURCE_DIR OUTPUT_STRIP_TRAILING_WHITESPACE COMMAND_ERROR_IS_FATAL ANY)
execute_process(COMMAND "${YASA_DRIVER}" -dumpmachine OUTPUT_VARIABLE YASA_DEFAULT_TARGET OUTPUT_STRIP_TRAILING_WHITESPACE COMMAND_ERROR_IS_FATAL ANY)
get_filename_component(YASA_DRIVER_REALPATH "${YASA_DRIVER}" REALPATH)
get_filename_component(YASA_RESOURCE_DIR "${YASA_RESOURCE_DIR}" REALPATH)
add_executable(yasa-clang-extractor main.cpp selection.cpp metadata.cpp)
target_compile_features(yasa-clang-extractor PRIVATE cxx_std_17)
target_include_directories(yasa-clang-extractor SYSTEM PRIVATE ${LLVM_INCLUDE_DIRS} ${CLANG_INCLUDE_DIRS})
target_compile_definitions(yasa-clang-extractor PRIVATE
  YASA_RESOURCE_DIR="${YASA_RESOURCE_DIR}" YASA_DEFAULT_TARGET="${YASA_DEFAULT_TARGET}"
  YASA_DRIVER_REALPATH="${YASA_DRIVER_REALPATH}")
target_link_libraries(yasa-clang-extractor PRIVATE clang-cpp LLVM)
add_custom_command(TARGET yasa-clang-extractor POST_BUILD
  COMMAND "${CMAKE_COMMAND}" "-DDRIVER=${YASA_DRIVER}" "-DHELPER=$<TARGET_FILE:yasa-clang-extractor>"
    -P "${CMAKE_CURRENT_SOURCE_DIR}/VerifyToolchain.cmake"
  VERBATIM)
# Share the existing long-lived Clang driver for -M and -E in both languages.
add_executable(yasa-clang-driver ../clang-project-ast/clang-driver.cpp)
target_compile_features(yasa-clang-driver PRIVATE cxx_std_17)
target_include_directories(yasa-clang-driver SYSTEM PRIVATE ${LLVM_INCLUDE_DIRS} ${CLANG_INCLUDE_DIRS})
target_compile_definitions(yasa-clang-driver PRIVATE YASA_CLANG_EXECUTABLE="${YASA_DRIVER_REALPATH}")
target_link_libraries(yasa-clang-driver PRIVATE clang-cpp LLVM)
install(TARGETS yasa-clang-extractor yasa-clang-driver RUNTIME DESTINATION bin)

include(CTest)
if(BUILD_TESTING)
  find_package(Python3 COMPONENTS Interpreter QUIET)
  if(Python3_Interpreter_FOUND)
    add_test(NAME native-metadata-contract COMMAND "${Python3_EXECUTABLE}"
      "${CMAKE_CURRENT_SOURCE_DIR}/test-metadata.py" $<TARGET_FILE:yasa-clang-extractor> "${YASA_DRIVER}")
  endif()
endif()
