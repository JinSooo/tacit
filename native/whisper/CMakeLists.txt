cmake_minimum_required(VERSION 3.24)
project(tacit_whisper LANGUAGES C CXX)
include(FetchContent)

# All dependencies are static inside the one library loaded by the recovery worker.
set(BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)
set(GGML_NATIVE OFF CACHE BOOL "")
set(GGML_OPENMP OFF CACHE BOOL "")
set(GGML_METAL_EMBED_LIBRARY ON CACHE BOOL "")
if(WIN32)
  option(TACIT_WHISPER_AVX2 "Use AVX2 kernels in the Windows recovery runtime" OFF)
  foreach(feature SSE42 AVX AVX2 BMI2 FMA F16C)
    set(GGML_${feature} ${TACIT_WHISPER_AVX2} CACHE BOOL "" FORCE)
  endforeach()
endif()
FetchContent_Declare(whisper_cpp
  URL https://codeload.github.com/ggml-org/whisper.cpp/tar.gz/2eeeba56e9edd762b4b38467bab96c2517163158
  URL_HASH SHA256=089b898aa83b24a8321e0fd554eeb0967fb03dd687e27f6374c72d3363b5b429
  TLS_VERIFY ON
  DOWNLOAD_EXTRACT_TIMESTAMP TRUE
)
FetchContent_MakeAvailable(whisper_cpp)

# Only patch a build-local copy. Both Windows CPU variants share the pinned source tree.
find_package(Git REQUIRED)
set(adapted "${CMAKE_CURRENT_BINARY_DIR}/recovery-src")
configure_file("${whisper_cpp_SOURCE_DIR}/src/whisper.cpp" "${adapted}/whisper.cpp" COPYONLY)
configure_file(reuse-encoder.patch "${adapted}/reuse-encoder.patch" @ONLY NEWLINE_STYLE UNIX)
execute_process(COMMAND "${CMAKE_COMMAND}" -E env "GIT_CEILING_DIRECTORIES=${CMAKE_CURRENT_BINARY_DIR}"
  "${GIT_EXECUTABLE}" apply reuse-encoder.patch
  WORKING_DIRECTORY "${adapted}" COMMAND_ERROR_IS_FATAL ANY)
get_target_property(whisper_sources whisper SOURCES)
list(REMOVE_ITEM whisper_sources whisper.cpp)
set_property(TARGET whisper PROPERTY SOURCES ${whisper_sources} "${adapted}/whisper.cpp")

add_library(tacit_whisper SHARED recovery.cpp)
if(TACIT_WHISPER_AVX2)
  set_target_properties(tacit_whisper PROPERTIES OUTPUT_NAME tacit_whisper_avx2)
endif()
target_compile_features(tacit_whisper PRIVATE cxx_std_17)
target_link_libraries(tacit_whisper PRIVATE whisper)
install(TARGETS tacit_whisper
  RUNTIME DESTINATION . COMPONENT recovery
  LIBRARY DESTINATION . COMPONENT recovery)
install(FILES "${whisper_cpp_SOURCE_DIR}/LICENSE" DESTINATION .
  RENAME whisper-cpp-LICENSE.txt COMPONENT recovery)

# cmake --build <build directory> --config Release --target check_whisper
add_executable(whisper_encoder_test EXCLUDE_FROM_ALL encoder_test.cpp recovery.cpp)
target_compile_features(whisper_encoder_test PRIVATE cxx_std_17)
target_link_libraries(whisper_encoder_test PRIVATE whisper)
add_custom_target(check_whisper
  COMMAND whisper_encoder_test "${whisper_cpp_SOURCE_DIR}/models/for-tests-ggml-tiny.bin"
  DEPENDS whisper_encoder_test VERBATIM)

# Q5_0 otherwise takes the scalar path on the Windows x64 compatibility build.
# Keep ggml's generic kernel for exact comparisons and its AVX2 sources intact.
if(WIN32 AND CMAKE_C_COMPILER_ARCHITECTURE_ID STREQUAL "x64" AND NOT TACIT_WHISPER_AVX2)
  set(cpu "${whisper_cpp_SOURCE_DIR}/ggml/src/ggml-cpu")
  configure_file("${cpu}/arch/x86/quants.c" "${adapted}/quants.c" COPYONLY)
  configure_file(q5-dot.patch "${adapted}/q5-dot.patch" @ONLY NEWLINE_STYLE UNIX)
  configure_file(q5_dot.h "${adapted}/q5_dot.h" COPYONLY)
  execute_process(COMMAND "${CMAKE_COMMAND}" -E env "GIT_CEILING_DIRECTORIES=${CMAKE_CURRENT_BINARY_DIR}"
    "${GIT_EXECUTABLE}" apply q5-dot.patch
    WORKING_DIRECTORY "${adapted}" COMMAND_ERROR_IS_FATAL ANY)
  set_source_files_properties("${cpu}/arch/x86/quants.c" TARGET_DIRECTORY ggml-cpu
    PROPERTIES HEADER_FILE_ONLY TRUE)
  target_sources(ggml-cpu PRIVATE "${adapted}/quants.c")

  add_executable(whisper_dot_test EXCLUDE_FROM_ALL q5_dot_test.c)
  target_include_directories(whisper_dot_test PRIVATE "${cpu}" "${cpu}/.." "${whisper_cpp_SOURCE_DIR}/ggml/include")
  target_link_libraries(whisper_dot_test PRIVATE ggml-cpu)
  add_custom_target(check_whisper_dot COMMAND whisper_dot_test DEPENDS whisper_dot_test VERBATIM)
  add_dependencies(check_whisper check_whisper_dot)
endif()
