#!/bin/sh
# Link the untracked build inputs a fresh worktree lacks from the main checkout, or remove those links.
#   scripts/worktree-links.sh          link (run inside the worktree)
#   scripts/worktree-links.sh release  link only what release builds can share (after `bun install --frozen-lockfile`)
#   scripts/worktree-links.sh unlink   remove the links before `git worktree remove`
# Release builds keep their own node_modules and web/dist: the whisper CMake cache under node_modules/.cache
# records the main checkout's paths, and release-dmg writes web/dist, which a link would redirect into main.
set -eu

here="$(git rev-parse --show-toplevel)"
main="$(cd "$(git rev-parse --git-common-dir)/.." && pwd -P)"
if [ "$(cd "$here" && pwd -P)" = "$main" ]; then
  echo "worktree-links: run this inside a worktree, not the main checkout" >&2
  exit 1
fi

# Paths relative to the repository root. Each one is ignored by git and absent from a fresh worktree.
items="node_modules web/dist collector/vendor .claude/skills .agents"
for aar in "$main"/android/app/libs/*.aar; do
  [ -e "$aar" ] && items="$items android/app/libs/$(basename "$aar")"
done

mode="${1:-link}"
[ "$mode" = release ] && items="$(echo "$items" | tr ' ' '\n' | grep -vx -e node_modules -e web/dist | tr '\n' ' ')"

case "$mode" in
  link|release)
    for item in $items; do
      [ -e "$main/$item" ] || continue
      if [ -L "$here/$item" ] || [ -e "$here/$item" ]; then continue; fi
      mkdir -p "$(dirname "$here/$item")"
      ln -s "$main/$item" "$here/$item"
      echo "linked $item"
    done
    ;;
  unlink)
    for item in $items; do
      if [ -L "$here/$item" ]; then rm "$here/$item"; echo "removed $item"; fi
    done
    ;;
  *)
    echo "usage: scripts/worktree-links.sh [link|release|unlink]" >&2
    exit 2
    ;;
esac
