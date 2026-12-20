#!/usr/bin/env bash
set -euo pipefail
# After ./gradlew :app:testDebugUnitTest in android/, run this on the host only.
# Synthetic samples, with no microphone, Android Keystore or real recordings.
# bash run.sh -Xmx256m journal 120      # torn last write after one simulated hour
# bash run.sh -Xmx128m steady 960       # eight hours of checkpoint writes
# bash run.sh -Xmx128m queue 240 true   # simulate two hours of pressure, then drain and resume
artifact="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$artifact/../../.." && pwd)"
cache="${GRADLE_USER_HOME:-$HOME/.gradle}/caches/modules-2/files-2.1"
stdlib="$(find "$cache/org.jetbrains.kotlin/kotlin-stdlib/2.1.20" -name 'kotlin-stdlib-2.1.20.jar' -print -quit)"
json="$(find "$cache/org.json/json/20240303" -name 'json-20240303.jar' -print -quit)"
classes="$root/android/app/build/intermediates/runtime_app_classes_jar/debug/bundleDebugClassesToRuntimeJar/classes.jar"
classpath="$classes:$stdlib:$json"
compiler="${JAVA_HOME:-$(/usr/libexec/java_home -v 17)}/bin"
build="$(mktemp -d)"
trap 'rm -r "$build"' EXIT
"$compiler/javac" -cp "$classpath" -d "$build" "$artifact/AudioPressureProbe.java"
"$compiler/java" "$1" -cp "$build:$classpath" top.jinso.tacit.audio.AudioPressureProbe "${@:2}"
