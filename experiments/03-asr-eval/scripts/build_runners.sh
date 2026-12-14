#!/bin/sh
# Native offline runners for an Apple Silicon Mac with a macOS 26+ SDK.
set -eu
cd "$(dirname "$0")/.."
command -v cmake >/dev/null
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/bin" out/bin

checkout() {
    git init -q "$1"
    git -C "$1" fetch -q --depth 1 "https://github.com/$2.git" "$3"
    git -C "$1" checkout -q --detach FETCH_HEAD
}

vendor="$(pwd)/../02-audio/vendor"
library=sherpa-onnx-v2.0.1-osx-arm64-shared-no-tts-lib
if [ ! -f "$vendor/$library/lib/libsherpa-onnx-c-api.dylib" ]; then
    vendor="$(pwd)/../../collector/vendor"
    sh ../../scripts/fetch-audio-lib.sh
fi
cc -O2 -I "$vendor/include" scripts/sensevoice.c -L "$vendor/$library/lib" \
    -lsherpa-onnx-c-api -Wl,-rpath,"$vendor/$library/lib" -o "$stage/bin/sensevoice-int8"
swiftc -O scripts/apple.swift -o "$stage/bin/apple"
swiftc -O scripts/vision_probe.swift -o "$stage/bin/vision-probe"

checkout "$stage/qwen" antirez/qwen-asr 924694251d9e0f18e5d86bbd06aa3ab5f870002d
make -C "$stage/qwen" blas
cp "$stage/qwen/qwen_asr" "$stage/bin/qwen-asr"
cc -O3 -I "$stage/qwen" scripts/qwen_batch.c "$stage/qwen"/qwen_asr*.o \
    -lpthread -lm -framework Accelerate -o "$stage/bin/qwen-batch"

checkout "$stage/whisper" ggml-org/whisper.cpp 2eeeba56e9edd762b4b38467bab96c2517163158
cmake -S "$stage/whisper" -B "$stage/build" -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF \
    -DWHISPER_BUILD_TESTS=OFF -DGGML_METAL_EMBED_LIBRARY=ON
cmake --build "$stage/build" --target whisper-cli --parallel 6
cp "$stage/build/bin/whisper-cli" "$stage/bin/"
mv "$stage"/bin/* out/bin/
