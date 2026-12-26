#!/bin/bash
# Opt-in network test. Keep the copy beside the original so __TESTROOT__ resolves.
set -euo pipefail
if [[ $# != 2 || ! -f "$1" || "$1" != *.xctestrun || ! "$2" =~ ^[0-9a-fA-F-]{36}$ ]]; then
  echo "Usage: bash ios/verify-download.sh <built.xctestrun> <simulator-id>" >&2
  exit 2
fi
tmp=$(mktemp -d "$(dirname "$1")/.download-check.XXXXXXXX")
suite="$tmp.xctestrun"
trap 'rm -f "$suite" "$tmp/test.log"; rmdir "$tmp"' EXIT
cp "$1" "$suite"
plutil -insert TacitTests.EnvironmentVariables.TACIT_VERIFY_SPEECH_DOWNLOAD -string 1 "$suite"
xcodebuild test-without-building -xctestrun "$suite" -destination "platform=iOS Simulator,id=$2" \
  -parallel-testing-enabled NO -only-testing:TacitTests/LibraryTests/testFirstInstallFromPublishedModels \
  2>&1 | tee "$tmp/test.log"
grep -q 'testFirstInstallFromPublishedModels.* passed (' "$tmp/test.log" || {
  echo "The first-install download test did not run to completion." >&2
  exit 1
}
