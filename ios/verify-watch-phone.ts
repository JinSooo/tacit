// Exercise the two actual XCTest hosts with independent storage and keys.
// Simulator cannot deliver WCSession file/user-info transfers. Only replace
// that boundary, with a bounded memory-only mailbox on this Mac's loopback.
import { constants, copyFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

const [ios, phone, watchOS, watch] = process.argv.slice(2);
if (process.argv.length !== 6 || !ios?.endsWith(".xctestrun") || !watchOS?.endsWith(".xctestrun") ||
    ![phone, watch].every(id => /^[a-f0-9-]{36}$/i.test(id)) || phone === watch) {
  throw new Error("Usage: bun ios/verify-watch-phone.ts <iOS.xctestrun> <iPhone-id> <watchOS.xctestrun> <watch-id>");
}

const paths = ["recipient", "readback", "phone-finished", "watch-finished",
  "reserve", "permit", "take", "verify", "proof", "accepted", "phone-continues", "return-hint",
  ...["-lost", ""].flatMap(suffix => ["resolve" + suffix, "resolved" + suffix]),
  ...["missing", "initial", "cancelled", "returned"].flatMap(stage => ["inspect-" + stage, "reply-" + stage]),
  ...["envelope", "file", "inquiry", "receipt"].flatMap(type => [type + "-0", type + "-1"])];
const slots = new Map(paths.map(name => ["/" + name, Promise.withResolvers<ArrayBuffer>()]));
const written = new Set<string>();
const fixture = Bun.serve({
  hostname: "127.0.0.1", port: 0, maxRequestBodySize: 16_384,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    const slot = slots.get(path);
    if (!slot) return new Response(null, { status: 404 });
    if (request.method === "POST") {
      const bytes = await request.arrayBuffer();
      if (written.has(path) || !bytes.byteLength) return new Response(null, { status: 409 });
      written.add(path);
      slot.resolve(bytes);
      return new Response(null);
    }
    if (request.method !== "GET") return new Response(null, { status: 405 });
    const data = await Promise.race([slot.promise, Bun.sleep(4_000)]);
    return new Response(data ?? null, { headers: { "Cache-Control": "no-store" } });
  },
});

async function run(suite: string, platform: string, id: string, target: string, method: string) {
  const copy = join(dirname(suite), "PeerFixture-" + crypto.randomUUID() + ".xctestrun");
  copyFileSync(suite, copy, constants.COPYFILE_EXCL);
  try {
    const patch = Bun.spawnSync(["plutil", "-insert", target + ".EnvironmentVariables.TACIT_PEER_FIXTURE",
      "-string", String(fixture.port), copy]);
    if (patch.exitCode !== 0) throw new Error("Cannot set up " + target);
    const result = await Bun.spawn(["xcodebuild", "test-without-building", "-xctestrun", copy,
      "-destination", "platform=" + platform + " Simulator,id=" + id,
      "-parallel-testing-enabled", "NO", "-only-testing:" + target + "/" + method],
    { stdout: "inherit", stderr: "inherit" }).exited;
    if (result !== 0) throw new Error(platform + " peer exited with status " + result);
  } finally {
    rmSync(copy, { force: true });
  }
}

try {
  const results = await Promise.allSettled([
    run(ios, "iOS", phone, "TacitTests", "WatchTransferTests/testWatchPeer"),
    run(watchOS, "watchOS", watch, "TacitWatchTests", "WristRecipientTests/testPhonePeer"),
  ]);
  for (const result of results) if (result.status === "rejected") throw result.reason;
  if (written.size !== slots.size) throw new Error("Incomplete peer exchange. Build both simulator test hosts first.");
  console.log("[watch-phone] Two sealed files, one matching readback, one staged erase. Lost replies recovered by inquiry.");
  console.log("[watch-phone] Recovered lost status, handoff and resolution replies with one reservation and one takeover. Phone continued through cancellation and stopped after watch return. Verified frames: watch 4000 + 4000, phone 28000.");
} finally {
  await fixture.stop(true);
}
