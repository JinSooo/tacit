#!/usr/bin/env bash
# Load fictional conversations into the installed debug app for docs screenshots.
# Use an unpaired Android emulator and prepare the speech AARs in app/libs first.
# Rerunning replaces the sample. Run with --clear to remove it before pairing.
set -euo pipefail

usage() {
    printf 'Usage: %s <emulator-serial> [zh|en] [--clear]\n' "${0##*/}" >&2
    exit 2
}

[[ $# -ge 1 && -n $1 && $1 != -* ]] || usage
serial=$1
shift

lang=en
if [[ ${1:-} == en || ${1:-} == zh ]]; then
    lang=$1
    shift
fi
clear=false
if [[ ${1:-} == --clear ]]; then
    clear=true
    shift
fi
[[ $# == 0 ]] || usage

sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}
if [[ -n $sdk && -x $sdk/platform-tools/adb ]]; then
    adb="$sdk/platform-tools/adb"
else
    adb=$(command -v adb) || { printf 'Android platform-tools/adb is required.\n' >&2; exit 1; }
fi

require_emulator() {
    local qemu
    if ! qemu=$("$adb" -s "$serial" shell getprop ro.kernel.qemu) || [[ ${qemu%$'\r'} != 1 ]]; then
        printf 'Refusing to install: %s is not a reachable Android emulator.\n' "$serial" >&2
        exit 1
    fi
}
require_emulator

cd -- "$(dirname -- "$0")/.."
./gradlew --offline assembleDebug assembleDebugAndroidTest

require_emulator
"$adb" -s "$serial" install -r app/build/outputs/apk/debug/app-debug.apk
"$adb" -s "$serial" install -r app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk

if ! result=$("$adb" -s "$serial" shell am instrument -w \
    -e class top.jinso.tacit.ui.DocsDemoSeed -e docsDemo true -e lang "$lang" -e clear "$clear" \
    top.jinso.tacit.test/androidx.test.runner.AndroidJUnitRunner 2>&1); then
    printf '%s\n' "$result" >&2
    exit 1
fi
printf '%s\n' "$result"
if ! grep -Eq '^OK \(1 test\)[[:space:]]*$' <<< "$result"; then
    printf 'Docs demo instrumentation did not complete successfully.\n' >&2
    exit 1
fi
