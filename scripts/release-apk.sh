#!/bin/sh
# 构建发布用的 Android 安装包 dist/Tacit-<版本>.apk。版本号取 android/app/build.gradle.kts 的 versionName，和 Mac 各自独立；
# 只在干净工作区、打了 android-v<版本> tag 的提交上运行，
# 用固定的正式签名钥匙（~/.config/tacit/android-release.p12，密码在登录钥匙串）签名：换钥匙会让已安装的手机
# 无法覆盖升级、只能卸载重装并丢掉手机上的数据，所以钥匙缺失或指纹不对时直接失败，不新建。
set -eu
REPO="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO"
CERT_SHA256=419917729837ebd0e4a24633cd7ed21b75a861f55a1718b95b5d897a8efa1b4f
VERSION="$(sed -n 's/^ *versionName = "\([^"]*\)".*/\1/p' android/app/build.gradle.kts)"
[ -n "$VERSION" ] || { echo "读不到 android/app/build.gradle.kts 的 versionName" >&2; exit 1; }
CODE="$(sed -n 's/^ *versionCode = \([0-9][0-9]*\) *$/\1/p' android/app/build.gradle.kts)"
[ -n "$CODE" ] || { echo "读不到 android/app/build.gradle.kts 的 versionCode" >&2; exit 1; }
[ -z "$(git status --porcelain)" ] || { echo "工作区有未提交的改动，先提交再构建安装包" >&2; exit 1; }
git tag --points-at HEAD | grep -Fqx "android-v$VERSION" || { echo "当前提交没有 android-v$VERSION 这个 tag" >&2; exit 1; }
PUBLISHED="$(bun -e 'console.log(require("./site/src/latest.json").android.version)')"
if [ "$PUBLISHED" != "$VERSION" ]; then
  OLD_CODE="$(git show "refs/tags/android-v$PUBLISHED:android/app/build.gradle.kts" | sed -n 's/^ *versionCode = \([0-9][0-9]*\) *$/\1/p')"
  [ -n "$OLD_CODE" ] || { echo "找不到已发布的 android-v$PUBLISHED，请先获取该版本的标签" >&2; exit 1; }
  [ "$CODE" -gt "$OLD_CODE" ] || { echo "versionCode 必须大于 android-v$PUBLISHED 的 $OLD_CODE" >&2; exit 1; }
fi
[ -f "$HOME/.config/tacit/android-release.p12" ] || { echo "缺少 Android 正式签名钥匙 ~/.config/tacit/android-release.p12" >&2; exit 1; }

export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
APKSIGNER="$(ls -d "$ANDROID_HOME"/build-tools/*/apksigner | sort -V | tail -1)"
android/gradlew -p android --offline -q assembleRelease

APK=android/app/build/outputs/apk/release/app-release.apk
# Verify the packaged manifest, including the number Android actually compares on upgrade.
BADGING="$("$(dirname "$APKSIGNER")/aapt" dump badging "$APK")"
printf '%s\n' "$BADGING" | grep -Fq "package: name='top.jinso.tacit' versionCode='$CODE' versionName='$VERSION'" \
  || { echo "安装包中的应用 ID 或版本与 Tacit $VERSION ($CODE) 不一致" >&2; exit 1; }
if printf '%s\n' "$BADGING" | grep -q '^application-debuggable'; then
  echo "安装包可调试，已停止发布" >&2; exit 1
fi
python3 android/scripts/speech_abi.py android/app/libs/sherpa-onnx-2.0.1-qnn-arm64.aar "$APK"
CERTS="$("$APKSIGNER" verify --print-certs "$APK")"
[ "$(printf '%s\n' "$CERTS" | grep -c 'certificate SHA-256 digest')" = 1 ] \
  && printf '%s\n' "$CERTS" | grep -q "certificate SHA-256 digest: $CERT_SHA256" \
  || { echo "$APK 不是用 Tacit 正式钥匙签的" >&2; printf '%s\n' "$CERTS" >&2; exit 1; }

OUT="$REPO/dist"; DEST="$OUT/Tacit-$VERSION.apk"
mkdir -p "$OUT"; rm -f "$DEST" "$DEST.sha256"
cp "$APK" "$DEST"
(cd "$OUT" && shasum -a 256 "Tacit-$VERSION.apk" > "Tacit-$VERSION.apk.sha256")
printf '%s\n%s\n' "$DEST" "$(cat "$DEST.sha256")"
