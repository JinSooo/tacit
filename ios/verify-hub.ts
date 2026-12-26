// Run after build-for-testing. Only the ephemeral loopback broker's port enters
// the test configuration. The invitation and test credentials stay in memory.
import { setup } from "../hub/test/helpers.ts";
import { startServer } from "../hub/src/server.ts";
import { dirname, join, resolve } from "node:path";
import { copyFileSync, rmSync, writeFileSync } from "node:fs";

const [suite, simulator] = process.argv.slice(2);
if (!suite?.endsWith(".xctestrun") || !/^[A-Fa-f0-9-]{36}$/.test(simulator ?? "")) {
  throw new Error("Usage: bun ios/verify-hub.ts <built.xctestrun> <simulator-id>");
}
const ctx = setup();
const portProbe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
const devicePort = portProbe.port!;
await portProbe.stop(true);
writeFileSync(join(ctx.dir, "hub.json"), JSON.stringify({ lan_port: devicePort }));
let key: string | null = null;
const hub = startServer({
  db: ctx.db, token: ctx.config.token, agentToken: ctx.config.agentToken, port: 0, localStatusPort: 0,
  settings: { dataDir: ctx.dir, env: {}, keychain: {
    async has() { return false; }, async set() { throw new Error("no models in test"); }, async remove() { return false; },
  }, probePort: async () => {}, llm: { readKey: () => "" } },
  deviceDeps: {
    now: () => Date.now(), addresses: () => ["127.0.0.1"], name: "Fixture desktop",
    keys: { read: () => key, write: value => { key = value; } },
  },
});
const broker = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(request) {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const path = new URL(request.url).pathname;
    if (path === "/invite") {
      const response = await fetch(new URL("/v1/settings/devices/pairing", hub.url), {
        method: "POST", headers: { Authorization: "Bearer " + ctx.config.token, "Content-Type": "application/json" },
        body: JSON.stringify({ role: "view" }),
      });
      if (!response.ok) return new Response(null, { status: 503 });
      const { uri } = await response.json() as { uri: string };
      return Response.json({ uri, origin: "http://127.0.0.1:" + devicePort });
    }
    const mode = /^\/(manage|collect)\/(android-[a-zA-Z0-9_-]+)$/.exec(path);
    if (mode) {
      const response = await fetch(new URL("/v1/settings/devices/" + mode[2] + "/role", hub.url), {
        method: "PUT", headers: { Authorization: "Bearer " + ctx.config.token, "Content-Type": "application/json" },
        body: JSON.stringify(mode[1] === "manage" ? { role: "view", manage_shared: true } : { role: "collect" }),
      });
      return Response.json({ changed: response.ok }, { status: response.status });
    }
    if (path === "/counts") {
      const count = (source: string) =>
        (ctx.db.db.prepare("SELECT count(*) AS n FROM records WHERE source=?").get(source) as { n: number }).n;
      return Response.json({ roots: count("android.audio"), corrections: count("manual.correction"), chats: count("android.wechat"),
        recordingEvents: (ctx.db.db.prepare("SELECT count(*) AS n FROM operation_events WHERE operation='audio.recording.state'").get() as { n: number }).n,
        names: (ctx.db.db.prepare("SELECT count(*) AS n FROM conversation_participant_aliases WHERE name IS NOT NULL").get() as { n: number }).n,
        summaries: (ctx.db.db.prepare("SELECT count(*) AS n FROM conversation_summaries").get() as { n: number }).n,
        sources: (ctx.db.db.prepare("SELECT count(*) AS n FROM conversation_point_sources").get() as { n: number }).n,
      });
    }
    return new Response(null, { status: 404 });
  },
});
const copy = resolve(dirname(suite), "TacitFixture-" + process.pid + ".xctestrun");
try {
  copyFileSync(suite, copy);
  const patch = Bun.spawnSync(["plutil", "-insert", "TacitTests.EnvironmentVariables.TACIT_ISOLATED_HUB_PORT",
    "-string", String(broker.port), copy]);
  if (patch.exitCode !== 0) throw new Error("Unable to configure isolated hub run");
  const run = Bun.spawn(["xcodebuild", "test-without-building", "-xctestrun", copy,
    "-destination", "platform=iOS Simulator,id=" + simulator, "-parallel-testing-enabled", "NO",
    "-only-testing:TacitTests/PhoneHubTests/testLiveFixture"], { stdout: "inherit", stderr: "inherit" });
  process.exitCode = await run.exited;
} finally {
  rmSync(copy, { force: true });
  await broker.stop(true);
  await hub.stop(true);
  ctx.cleanup();
}
