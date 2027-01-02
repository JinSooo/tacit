#!/bin/sh
# Called by collector/swift.sh. Only the signed library is shipped; the
# bytecode is an include_bytes! input, never evaluated from a user's files.
set -eu
cd "$(dirname "$0")/.."
profile="${1:-debug}"
mkdir -p .build/nsh/ui
if [ ! -d ../windows/node_modules/@phosphor-icons/core ] ||
   [ ! -d ../windows/node_modules/unicode-segmenter ] || [ ! -d ../windows/node_modules/uqr ] ||
   ! cmp -s ../windows/bun.lock .build/nsh/ui/bun.lock; then
  (cd ../windows && bun install --frozen-lockfile)
  cp ../windows/bun.lock .build/nsh/ui/bun.lock
fi
(cd ../windows && bun scripts/nsh.ts mac)
set -- --manifest-path NSH/Cargo.toml --target-dir .build/nsh --locked
if [ "$profile" = release ]; then set -- "$@" --release; fi
MACOSX_DEPLOYMENT_TARGET=14.0 cargo build "$@"
