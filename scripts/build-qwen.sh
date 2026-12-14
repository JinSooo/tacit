#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
build=node_modules/.cache/tacit-qwen
run_cmake() {
  if command -v cmake >/dev/null; then cmake "$@"; else uvx --from cmake==3.31.6 cmake "$@"; fi
}
run_cmake -S native/qwen -B "$build" -DCMAKE_BUILD_TYPE=Release -DCMAKE_OSX_DEPLOYMENT_TARGET=14.0
run_cmake --build "$build" --parallel 4
mkdir -p collector/vendor/qwen
cp "$build/libtacit_qwen.dylib" collector/vendor/qwen/
