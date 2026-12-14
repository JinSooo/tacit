cmake_minimum_required(VERSION 3.22)
project(tacit_qwen LANGUAGES C)

# Only the inference library is bundled. The app fetches weights on explicit selection.
set(rev 924694251d9e0f18e5d86bbd06aa3ab5f870002d)
set(src "${CMAKE_CURRENT_BINARY_DIR}/qwen-${rev}")
if(NOT EXISTS "${src}/qwen_asr.c")
  find_package(Git REQUIRED)
  execute_process(COMMAND "${GIT_EXECUTABLE}" init -q "${src}" COMMAND_ERROR_IS_FATAL ANY)
  execute_process(COMMAND "${GIT_EXECUTABLE}" -C "${src}" fetch -q --depth=1
    https://github.com/antirez/qwen-asr.git ${rev} COMMAND_ERROR_IS_FATAL ANY)
  execute_process(COMMAND "${GIT_EXECUTABLE}" -C "${src}" checkout -q --detach ${rev} COMMAND_ERROR_IS_FATAL ANY)
endif()
set(sources qwen_asr.c qwen_asr_kernels.c qwen_asr_kernels_generic.c qwen_asr_kernels_neon.c
  qwen_asr_kernels_avx.c qwen_asr_audio.c qwen_asr_encoder.c qwen_asr_decoder.c
  qwen_asr_tokenizer.c qwen_asr_safetensors.c)
list(TRANSFORM sources PREPEND "${src}/")
add_library(tacit_qwen SHARED ${sources} binding.c)
target_include_directories(tacit_qwen PRIVATE "${src}")
target_compile_options(tacit_qwen PRIVATE -O3 -ffast-math -fvisibility=hidden)
if(APPLE)
  target_compile_definitions(tacit_qwen PRIVATE USE_BLAS ACCELERATE_NEW_LAPACK)
  target_link_libraries(tacit_qwen PRIVATE "-framework Accelerate")
elseif(ANDROID)
  # Android has no system CBLAS. Pack small column blocks for the ARM64 NEON kernel.
  target_include_directories(tacit_qwen PRIVATE arm64)
  target_compile_definitions(tacit_qwen PRIVATE USE_BLAS)
  target_compile_options(tacit_qwen PRIVATE -fopenmp)
  target_link_options(tacit_qwen PRIVATE -fopenmp -static-openmp)
  target_link_libraries(tacit_qwen PRIVATE m)
endif()
