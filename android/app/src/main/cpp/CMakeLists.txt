cmake_minimum_required(VERSION 3.22)
project(tacit_audio C)

if(ANDROID)
    add_subdirectory("${CMAKE_CURRENT_SOURCE_DIR}/../../../../../native/qwen" qwen)
endif()

# Same encoder and decoder on every phone, including when offline. Build only
# libFLAC and link it privately. No Ogg, command line tools or codec service.
include(FetchContent)
FetchContent_Declare(flac
    URL https://downloads.xiph.org/releases/flac/flac-1.5.0.tar.xz
        https://ftp.osuosl.org/pub/xiph/releases/flac/flac-1.5.0.tar.xz
    URL_HASH SHA256=f2c1c76592a82ffff8413ba3c4a1299b6c7ab06c734dee03fd88630485c2b920)
foreach(flag BUILD_SHARED_LIBS BUILD_CXXLIBS BUILD_PROGRAMS BUILD_EXAMPLES BUILD_TESTING BUILD_DOCS
             WITH_OGG ENABLE_MULTITHREADING INSTALL_MANPAGES INSTALL_PKGCONFIG_MODULES INSTALL_CMAKE_CONFIG_MODULE)
    set(${flag} OFF)
endforeach()
set(CMAKE_POSITION_INDEPENDENT_CODE ON)
FetchContent_MakeAvailable(flac)
set_target_properties(FLAC PROPERTIES C_VISIBILITY_PRESET hidden)
add_library(tacit_flac SHARED pcm_flac.c pcm_archive.c)
target_link_libraries(tacit_flac PRIVATE FLAC::FLAC m)
target_compile_options(tacit_flac PRIVATE -Wall -Wextra -Werror -fvisibility=hidden)
if(NOT ANDROID)
    # Reuse the exact JNI implementation for the desktop corpus check.
    find_package(JNI REQUIRED)
    target_include_directories(tacit_flac PRIVATE ${JNI_INCLUDE_DIRS})
endif()
