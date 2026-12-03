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
