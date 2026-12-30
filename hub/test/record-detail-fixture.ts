import { writeFileSync } from "node:fs";
import { ulid } from "../../packages/record/index.ts";
import { DeviceClient, decodePairing } from "../src/devices/client.ts";
import type { PairingRole } from "../src/devices/permissions.ts";
import { DistillStore } from "../src/distill/store.ts";
import { startServer } from "../src/server.ts";
import { fixture, setup } from "./helpers.ts";

export const sentence = "🪴 [我] Checked the violet rack.";
export const originalBody = "First draft.\r\n" + sentence + "\nMore notes.";

export async function recordDetailFixture() {
  const ctx = setup();
  let key: string | null = null;
  const server = startServer({
    // Let the pairing listener claim its port atomically. A released probe port can be reused during seeding.
    db: ctx.db, mode: "mac", port: 0, lanPort: 0,
    token: ctx.config.token, agentToken: ctx.config.agentToken,
    settings: { dataDir: ctx.dir, env: {} },
    deviceDeps: { name: "Synthetic hub", addresses: () => ["127.0.0.1"],
      keys: { read: () => key, write: value => { key = value; } } },
  });
  const stop = async () => { await server.stop(true); ctx.cleanup(); };
  const origin = server.url!.origin;
  const call = (path: string, token = ctx.config.token, method = "GET", body?: object) =>
    fetch(origin + path, { method, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body) });
  const write = async (record: object) => {
    const response = await call("/v1/records", undefined, "POST", record);
    if (!response.ok || (await response.json()).accepted !== 1) throw new Error("Synthetic record was not stored");
  };
  const agent = async (kind: string, params: Record<string, string>, body?: object) => {
    const response = await call("/v1/agent/" + kind + "?" + new URLSearchParams(params), ctx.config.agentToken,
      body ? "POST" : "GET", body);
    if (!response.ok) throw new Error("Synthetic agent request failed: " + response.status);
    return await response.json();
  };
  const original = fixture({ source: "manual.note", body: originalBody, title: "Synthetic Garden Log" });
  const old = fixture({ source: "manual.correction", corrects: original.id, t_start: "2026-11-08T10:05:00+08:00",
    body: "\uFEFF🪴 Older draft. " + sentence + " Leave the yellow tray alone." });
  const latest = fixture({ source: "manual.correction", corrects: original.id, t_start: "2026-11-08T10:10:00+08:00",
    body: "Move the cobalt tray to the greenhouse." });
  const unrelated = fixture({ source: "manual.note", body: "Potted a jade cutting." });
  try {
    for (const record of [original, old, latest, unrelated]) await write(record);
    const store = new DistillStore(ctx.db);
    const at = Date.parse(original.t_start);
    store.upsertThread({ id: "synthetic-thread", title: "Summary-only heading", brief: "Abstracted result", status: "active", last_ms: at });
    const frame = ulid();
    store.createFrame({ id: frame, key: "manual:fixture", record_ids: [original.id], t_start_ms: at, t_end_ms: at,
      chars: original.body.length, private: 0, status: "new" });
    store.assign(frame, "synthetic-thread", "rule", 1);
    const summary = await agent("get", { tool: "summary-reference", id: "synthetic-thread", level: "evidence" });
    if (!summary.item.records.some((row: { id: string }) => row.id === original.id)) throw new Error("Missing synthetic evidence");
    await agent("search", { tool: "summary-only", q: "Summary-only heading" });
    await agent("get", { tool: "brief-only", id: original.id, level: "brief" });
    const found = await agent("search", { tool: "codex", q: "violet rack" });
    if (!found.records.some((row: { id: string }) => [`v:${old.id}`, `v:${original.id}`].includes(row.id))) {
      throw new Error("Missing synthetic search result");
    }
    await agent("get", { tool: "claude-code", id: old.id, level: "detail" });
    await agent("get", { tool: "current-read", id: original.id, level: "evidence" });
    ctx.db.db.prepare("UPDATE agent_reads SET args=json_remove(args, '$.target_kind') WHERE tool='current-read'").run();
    const failed = await call("/v1/agent/get?" + new URLSearchParams({ tool: "failed-read", id: original.id, level: "detail",
      cursor: Buffer.from(JSON.stringify([original.id, old.id, 0])).toString("base64url") }), ctx.config.agentToken);
    if (failed.status !== 409) throw new Error("Synthetic failed read did not fail");
    const appended = await agent("append", { tool: "append-only" }, { title: "Synthetic append", body: "Replaced the pencil." });
    // Deliberately collide a summary ID with a raw record ID. Even after the summary is
    // gone, these accesses must not attach to the raw record with that ID.
    store.upsertThread({ id: unrelated.id, title: "Summary collision", brief: "Shared identifier", status: "active", last_ms: at });
    const collision = await agent("get", { tool: "collision-get", id: unrelated.id, level: "detail" });
    if (collision.kind !== "thread") throw new Error("Missing synthetic summary collision");
    await agent("search", { tool: "collision-search", q: "Summary collision" });
    ctx.db.db.prepare("DELETE FROM threads WHERE id=?").run(unrelated.id);
    async function invite(role: PairingRole) {
      const response = await call("/v1/settings/devices/pairing", undefined, "POST", { role });
      if (!response.ok) throw new Error(`Synthetic invitation failed (HTTP ${response.status})`);
      return (await response.json()).uri as string;
    }
    async function pair(role: PairingRole) {
      const invitation = decodePairing(await invite(role));
      const address = invitation.addrs.find(value => value.startsWith("127.0.0.1:"));
      if (!address) throw new Error("Missing loopback address in synthetic invitation");
      const device = await DeviceClient.fromInvite(invitation, "http://" + address);
      if ((await device.pair(invitation, role === "collect" ? "android" : "mac")).status !== 200) throw new Error("Synthetic pairing failed");
      return device;
    }
    const makePrivate = () => write(fixture({ source: "manual.correction", corrects: original.id,
      t_start: "2026-11-08T10:20:00+08:00", sensitivity: "private", body: "Synthetic private correction." }));
    return { origin, token: ctx.config.token, agentToken: ctx.config.agentToken,
      original, old, latest, unrelated, appended: appended.id as string, call, write, agent, invite, pair, makePrivate, stop };
  } catch (error) { await stop(); throw error; }
}

if (import.meta.main) {
  const fixture = await recordDetailFixture();
  const finish = async () => { await fixture.stop(); process.exit(0); };
  process.on("SIGTERM", finish);
  process.on("SIGINT", finish);
  writeFileSync(process.argv[2]!, JSON.stringify({
    origin: fixture.origin, token: fixture.token, agentToken: fixture.agentToken,
    id: fixture.original.id, version: fixture.old.id, unrelated: fixture.unrelated.id, sentence,
  }), { mode: 0o600, flag: "wx" });
}
