// Pair a watchOS XCTest host to a temporary computer. The broker compares
// the two displays without copying any credentials into xctestrun or logs.
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setup } from "../hub/test/helpers.ts";
import { startServer } from "../hub/src/server.ts";
import { runWatchWorker } from "../hub/src/devices/watch-worker.ts";
import { watchAddresses } from "../hub/src/devices/watch-pairing.ts";

const [suite, simulator, executable] = process.argv.slice(2);
if (!suite?.endsWith(".xctestrun") || !/^[A-Fa-f0-9-]{36}$/.test(simulator ?? "") ||
    !executable || !existsSync(executable) || process.argv.slice(5).some(flag => !["--lan", "--long"].includes(flag))) {
  throw new Error("Usage: bun ios/verify-watch.ts <watch.xctestrun> <simulator-id> <local-worker> [--lan] [--long]");
}
const lan = process.argv.includes("--lan");
const long = process.argv.includes("--long");
if (lan && !watchAddresses().length) throw new Error("No Wi-Fi or Ethernet address available to the fixture");
const folder = join(import.meta.dir, ".build");
const wave = readFileSync(join(folder, "test-voice.wav"));
const offset = wave.indexOf("data");
if (offset < 36 || wave.readUInt32LE(24) !== 16_000 || wave.readUInt16LE(22) !== 1 || wave.readUInt16LE(34) !== 16) {
  throw new Error("Prepare the synthetic voice with ios/prepare.sh");
}
const voice = wave.subarray(offset + 8, offset + 8 + wave.readUInt32LE(offset + 4));
// A lab-only 30-minute payload keeps the speech itself identical, including
// one excerpt near each edge. This measures data handling, not battery life.
const pcm = long ? Buffer.alloc(1800 * 32_000) :
  Buffer.concat(Array.from({ length: 4 }, () => Buffer.concat([voice, Buffer.alloc(32000)])));
if (long) for (const at of [0, 600 * 32_000, 1200 * 32_000, pcm.length - voice.length - 32_000]) voice.copy(pcm, at);
const ctx = setup();
// SwiftPM's test products use the app-relative Frameworks runpath. Stage
// the source build in an isolated app layout, without editing the binary,
// installing it or changing Xcode's dynamic loader environment.
let worker = realpathSync(executable);
try {
  const collector = resolve(import.meta.dir, "../collector");
  if (worker.startsWith(realpathSync(collector) + "/.build/") && worker.endsWith("/ra-audio-worker")) {
    const bin = join(ctx.dir, "Contents/MacOS");
    mkdirSync(bin, { recursive: true });
    symlinkSync(join(collector, "vendor/sherpa-onnx-v2.0.1-osx-arm64-shared-no-tts-lib/lib"),
      join(ctx.dir, "Contents/Frameworks"));
    copyFileSync(worker, join(bin, "ra-audio-worker"));
    worker = join(bin, "ra-audio-worker");
  }
  // Broken hosts should fail here instead of leaving the watch in a long
  // retry loop. An unconfirmed silent sample must never reach recognition.
  const probe = await runWatchWorker(worker, join(folder, "Speech"),
    { frames: 1, chunks: [Buffer.alloc(2)], manual: false, owner: null }, AbortSignal.timeout(15_000));
  if ((probe as { state?: string }).state !== "needs_consent") throw new Error("Worker failed the consent check");
} catch (error) {
  ctx.cleanup();
  throw new Error("Check the local watch worker and the libraries prepared by scripts/fetch-audio-lib.sh", { cause: error });
}
let key: string | null = null;
let calls = 0;
let verified = false;
let expected = 0;
const hub = startServer({
  mode: "mac", db: ctx.db, token: ctx.config.token, port: 0, lanPort: 0, settings: { dataDir: ctx.dir, env: {} },
  deviceDeps: {
    addresses: lan ? undefined : () => ["127.0.0.1"], name: "Fixture desktop",
    keys: { read: () => key, write: value => { key = value; } },
    watchWorker: async (task, signal) => {
      if (++calls !== 1 || !task.manual || !Buffer.concat(task.chunks).equals(pcm)) {
        throw new Error("Duplicate, unauthorized or changed samples");
      }
      const result = await runWatchWorker(worker, join(folder, "Speech"), task, signal);
      expected = (result as { lines: unknown[] }).lines.length;
      return result;
    },
  },
});
async function settings(suffix: string, body?: object) {
  const r = await fetch(new URL("/v1/settings/devices/watch" + suffix, hub.url!), {
    method: body ? "POST" : "GET", body: body && JSON.stringify(body),
    headers: { Authorization: "Bearer " + ctx.config.token, "Content-Type": "application/json" },
  });
  if (!r.ok) throw new Error("Fixture desktop refused pairing");
  return await r.json() as { session: string; state: string; code: string; addrs: string[] };
}
const broker = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/start" && request.method === "GET") return new Response((await settings("", {})).addrs[0]);
    if (path === "/approve" && request.method === "POST") {
      const preview = await settings("");
      if (preview.state !== "verify" || preview.code !== await request.text()) return new Response(null, { status: 409 });
      await settings("/approve", { session: preview.session, code: preview.code });
      return new Response("ok");
    }
    if (path === "/voice") return new Response(pcm, { headers: { "Cache-Control": "no-store" } });
    if (path === "/verify") {
      const lines = ctx.db.db.prepare<[], { body: string }>("SELECT body FROM records WHERE source='watch.audio'").all();
      const complete = ctx.db.db.prepare("SELECT ticket FROM watch_receipts WHERE state='ready'").all();
      // VAD may split a single sentence at a pause. Compare the complete
      // worker result and count actual phrases, not assumed sentence breaks.
      verified = calls === 1 && complete.length === 1 && lines.length === expected &&
        lines.filter(s => s.body.includes("会议室")).length === 4;
      console.log("watchOS simulator:", { lan, frames: pcm.length / 2, calls, lines: lines.length,
        receipts: complete.length, verified });
      return new Response(null, { status: verified ? 200 : 409 });
    }
    return new Response(null, { status: 404 });
  }
});
const copy = resolve(dirname(suite), "WatchFixture-" + process.pid + ".xctestrun");
try {
  copyFileSync(suite, copy);
  const patch = Bun.spawnSync(["plutil", "-insert", "TacitWatchTests.EnvironmentVariables.TACIT_WATCH_FIXTURE",
    "-string", String(broker.port), copy]);
  if (patch.exitCode !== 0) throw new Error("Cannot configure watchOS test host");
  const runner = Bun.spawn(["xcodebuild", "test-without-building", "-xctestrun", copy,
    "-destination", "platform=watchOS Simulator,id=" + simulator, "-parallel-testing-enabled", "NO",
    "-only-testing:TacitWatchTests/WristDirectTests"], { stdout: "inherit", stderr: "inherit" });
  const result = await runner.exited;
  process.exitCode = result || (verified ? 0 : 1);
} finally {
  rmSync(copy, { force: true });
  await broker.stop(true);
  await hub.stop(true);
  ctx.cleanup();
}
