#!/bin/bash
# Prepare the app's native libraries and the test target's offline speech fixtures.
set -euo pipefail
cd "$(dirname "$0")"
if [[ $# -gt 1 || ( $# -eq 1 && "$1" != "--app-only" ) ]]; then
  echo "Usage: ios/prepare.sh [--app-only]" >&2
  exit 2
fi
mkdir -p .build
(cd .. && bun scripts/mobile-ui.ts ios ios/.build/nsh)
temp=$(mktemp -d .build/prepare.XXXXXXXX)
trap 'rm -rf "$temp"' EXIT

verified() {
  test -f "$1" && [[ "$(shasum -a 256 "$1" | cut -d ' ' -f 1)" == "$2" ]]
}

fetch() {
  local file=$1 digest=$2 url
  shift 2
  if verified "$file" "$digest"; then return; fi
  echo "Preparing $file"
  for url in "$@"; do
    if [[ "$url" == https://* ]]; then
      curl --proto '=https' --proto-redir '=https' -fLsS --retry 1 --connect-timeout 12 --max-time 600 "$url" -o "$temp/download" || continue
    else
      test -f "$url" && cp "$url" "$temp/download" || continue
    fi
    if verified "$temp/download" "$digest"; then
      mv "$temp/download" "$file"
      return
    fi
  done
  echo "No verified copy of $file" >&2
  exit 1
}

github=https://github.com
fetch .build/sherpa.zip 88aa569f71b7903e0bbdfbe6e2e114b3b95862b1ef0759eea3024f82926d7374 \
  "$github/k2-fsa/sherpa-onnx/releases/download/xcframework/sherpa-onnx-v2.0.1-ios-static.xcframework.zip"
fetch .build/onnx.zip 2c2299acbb461d26d4bac4bc85985d40e7c7177ed6072703ae0846d88b0b4599 \
  "$github/csukuangfj/onnxruntime-libs/releases/download/v1.28.2/onnxruntime-ios-static-xcframework-1.28.2.xcframework.zip"
for archive in .build/{sherpa,onnx}.zip; do
  unzip -oq "$archive" -d .build
done
if [[ $# -eq 1 ]]; then exit 0; fi

mkdir -p .build/Speech/{sense-voice,audio-tagging}
scope=https://www.modelscope.cn/models
sense="$scope/pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue/resolve/73eca476"
mirror="$github/JinSooo/tacit/releases/download/models-v1"
speaker=3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx
tagger="$scope/k2-fsa/sherpa-onnx-ced-tiny-audio-tagging-2024-04-19/resolve/34887f24"
cache=../experiments/02-audio/vendor
localSense="$cache/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17"
fetch .build/Speech/sense-voice/model.int8.onnx c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51 \
  "$localSense/model.int8.onnx" "$sense/model.int8.onnx" "$mirror/sense-voice-model.int8.onnx"
fetch .build/Speech/sense-voice/tokens.txt f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc \
  "$localSense/tokens.txt" "$sense/tokens.txt" "$mirror/sense-voice-tokens.txt"
fetch .build/Speech/silero_vad.onnx 9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6 \
  "$cache/silero_vad.onnx" "$scope/xnnehang/k2-fsa-silero-vad/resolve/e64bab14/silero_vad.onnx" "$mirror/silero_vad.onnx"
fetch ".build/Speech/$speaker" 1a331345f04805badbb495c775a6ddffcdd1a732567d5ec8b3d5749e3c7a5e4b \
  "$cache/$speaker" "$scope/zyaztec/sherpa-onnx-3dspeaker-eres2net-base-sv-zh-cn/resolve/5766f8a5/$speaker" "$mirror/$speaker"
fetch .build/Speech/audio-tagging/model.int8.onnx 73aa22e783115f6a4ae169b36089907e07d0fd44795595eddea9c1bfc74cc945 "$tagger/model.int8.onnx"
fetch .build/Speech/audio-tagging/class_labels_indices.csv cdd1049833c4b86127c2773ac0d14a2754b6a6d0d1798002ed5c66e699708429 "$tagger/class_labels_indices.csv"

# Test target only. Synthesize locally instead of checking in a person's voice.
say -v Tingting -o "$temp/test-voice.wav" --file-format=WAVE --data-format=LEI16@16000 \
  "明天下午三点，我们在蓝色会议室讨论春天的旅行计划。"
mv "$temp/test-voice.wav" .build/test-voice.wav
# Short enough to miss the half-second voice detector.
say -v Tingting -o "$temp/test-reply.wav" --file-format=WAVE --data-format=LEI16@16000 "好。"
mv "$temp/test-reply.wav" .build/test-reply.wav
# Reproduce the 48 kHz capture path that delayed detection of the second sentence.
say -v Tingting -o "$temp/onset.wav" --file-format=WAVE --data-format=LEI16@16000 \
  "午饭以后去植物园看看，那里有一大片盛开的向日葵。"
afconvert -f WAVE -d LEI16@48000 -c 1 "$temp/onset.wav" "$temp/test-onset.wav"
mv "$temp/test-onset.wav" .build/test-onset.wav
