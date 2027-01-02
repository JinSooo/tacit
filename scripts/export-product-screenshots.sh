#!/bin/sh
# Run on a logged-in Retina Mac with screen recording access for this terminal.
# The scene list is also the inventory for a future --check mode (same-host pixel comparison).
set -eu

root="$(cd "$(dirname "$0")/.." && pwd)"
scenes="$root/scripts/fixtures/docs-screenshot-scenes.json"
out="$root/site/src/assets/product"
usage() {
  printf 'Usage: %s [--out <directory>]\n' "$0"
}

case "$#" in
  0) ;;
  1) if [ "$1" = "--help" ]; then usage; exit 0; else usage >&2; exit 2; fi ;;
  2) if [ "$1" = "--out" ] && [ -n "$2" ]; then out="$2"; else usage >&2; exit 2; fi ;;
  *) usage >&2; exit 2 ;;
esac

mkdir -p -- "$out"
out="$(cd -- "$out" && pwd -P)"
work="$(mktemp -d "${TMPDIR:-/tmp}/tacit-product-shots.XXXXXXXX")"
hub_pid=
stop_hub() {
  if [ -n "$hub_pid" ]; then
    kill "$hub_pid" 2>/dev/null || :
    wait "$hub_pid" 2>/dev/null || :
    hub_pid=
  fi
}
cleanup() {
  stop_hub
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' HUP TERM

mkdir "$work/shots" "$work/home"
mkdir -p "$work/home/Library/Preferences"

# Keep the staging directory empty on every run so an old PNG can never count as captured.
# Preserve old output files if a fresh capture fails, and identify missing scenes in the manifest.
report() {
  bun -e '
    import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    const [planPath, work, out] = process.argv.slice(1);
    const plan = JSON.parse(readFileSync(planPath, "utf8"));
    let failed = false;
    const reports = plan.scenes.map(scene => {
      const staged = join(work, "shots", scene.file), destination = join(out, scene.file);
      if (!/^mac-[a-z0-9-]+\.png$/.test(scene.file)) throw new Error("Invalid screenshot filename");
      // The suite can fail after the last image was written. Only promote a
      // completed batch, so a failed run never replaces a known good capture.
      const batch = scene.language + "-" + (scene.page === "setup" ? "setup" : "ready");
      const failure = [staged + ".failure", join(work, batch + ".failure"), join(work, "build.failure")].find(existsSync);
      if (!failure && existsSync(staged)) {
        const next = destination + "." + process.pid + ".tmp";
        copyFileSync(staged, next);
        renameSync(next, destination);
        console.log(`OK      ${scene.id} ${scene.file}`);
        return { ...scene, status: "captured" };
      }
      failed = true;
      const reason = failure ? readFileSync(failure, "utf8").trim() : "No capture was reported.";
      console.log(`MISSING ${scene.id} ${scene.file}: ${reason}`);
      return { ...scene, status: "missing", reason };
    });
    writeFileSync(join(out, "manifest.json"), JSON.stringify({ window: plan.window, scenes: reports }, null, 2) + "\n");
    console.log(`Manifest: ${join(out, "manifest.json")}`);
    process.exitCode = failed ? 1 : 0;
  ' "$scenes" "$work" "$out"
}

if ! (cd "$root/collector" && ./swift.sh build --build-tests) > "$work/build.log" 2>&1; then
  cat "$work/build.log" >&2
  printf 'The Swift test target failed to build.\n' > "$work/build.failure"
  report
  exit 1
fi
tail -n 1 "$work/build.log"

batches="$(bun -e '
  const plan = await Bun.file(process.argv[1]).json();
  console.log([...new Set(plan.scenes.map(scene => scene.language + "-" + (scene.page === "setup" ? "setup" : "ready")))].join("\n"));
' "$scenes")"

for batch in $batches; do
  language="${batch%-*}"
  profile="${batch#*-}"
  rm -f -- "$work/hub.json"
  printf 'Starting isolated demo Hub (%s)...\n' "$batch"
  bun "$root/scripts/docs-demo-seed.ts" --serve "$work/hub.json" "$language" "$profile" > "$work/hub.log" 2>&1 &
  hub_pid=$!

  attempt=0
  while [ ! -s "$work/hub.json" ] && kill -0 "$hub_pid" 2>/dev/null && [ "$attempt" -lt 100 ]; do
    sleep 0.1
    attempt=$((attempt + 1))
  done
  if [ ! -s "$work/hub.json" ] || ! kill -0 "$hub_pid" 2>/dev/null; then
    cat "$work/hub.log" >&2
    printf 'The isolated Hub failed to start on port 48231.\n' > "$work/$batch.failure"
  elif ! (cd "$root/collector" && env CFFIXED_USER_HOME="$work/home" RA_PORT=48231 \
      TACIT_DOCS_SHOTS=1 TACIT_DOCS_SHOTS_WORK="$work" TACIT_DOCS_SHOTS_LANGUAGE="$language" \
      ./swift.sh test --skip-build --filter DocsScreenshot); then
    printf 'The opt-in Swift screenshot suite failed.\n' > "$work/$batch.failure"
  elif [ ! -s "$work/$batch.complete" ]; then
    printf 'The window capture test did not finish the batch.\n' > "$work/$batch.failure"
  fi
  stop_hub
done

report
