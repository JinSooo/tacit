import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DeviceClient, decodePairing } from "../src/devices/client.ts";
import { identityFromRaw, suite } from "../src/devices/envelope.ts";
import { DeviceService } from "../src/devices/service.ts";
import { exportHistory, previewHistoryExport } from "../src/history-export.ts";
import { fixture, setup } from "./helpers.ts";

function memoryKeys() {
  let stored: string | null = null;
  return { read: () => stored, write: (v: string) => { stored = v; }, delete: () => { stored = null; } };
}

test("Windows 设备可用管理邀请配对、分配 win-* 编号、写入 windows.* 记录并登记远端 Agent", async () => {
  const ctx = setup();
  let now = Date.now();
  const service = new DeviceService(ctx.db, 0, {
    keys: memoryKeys(),
    now: () => now,
    name: "Studio Mac",
    addresses: () => ["127.0.0.1"],
  });
  service.start();
  try {
    const invite = await service.createPairing({ role: "admin" });
    const pairing = decodePairing(invite.uri);
    const origin = `http://127.0.0.1:${service.lanPort}`;
    const client = await DeviceClient.fromInvite(pairing, origin);
    const paired = await client.pair(pairing, "windows");
    expect(paired.status).toBe(200);
    expect(paired.body.device_id).toMatch(/^win-[a-z2-7]{8}$/);
    expect(paired.body.role).toBe("admin");
    expect(paired.body.hub_name).toBe("Studio Mac");

    // Ingest Windows sources and AI sessions.
    const screen = fixture({ device: paired.body.device_id, source: "windows.screen", body: "示例编辑器窗口" });
    const browser = fixture({ device: paired.body.device_id, source: "windows.browser", source_ref: "https://example.test/page" });
    const wechat = fixture({ device: paired.body.device_id, source: "windows.wechat", source_ref: "fp:0123456789abcdef01234567" });
    const audio = fixture({ device: paired.body.device_id, source: "windows.audio", source_ref: "conv-win-1" });
    const session = fixture({ device: paired.body.device_id, source: "codex.session", source_ref: "codex:win-1" });
    const macDenied = fixture({ device: paired.body.device_id, source: "mac.screen" });
    const ingested = await client.send<{ accepted: number; duplicates: number; rejected: { index: number }[] }>("ingest", {
      records: [screen, browser, wechat, audio, session, macDenied],
    });
    expect(ingested.status).toBe(200);
    expect(ingested.body.accepted).toBe(5);
    expect(ingested.body.rejected.map(r => r.index)).toEqual([5]);

    // Windows admin edits send the expected version once the backend says it checks it.
    const page = await client.send<{ write_guard?: boolean }>("projection.pull", { cursor: 0 });
    expect(page.status).toBe(200);
    expect(page.body.write_guard).toBe(true);

    // Windows admin can enroll a remote agent identity.
    const agentKeys = await identityFromRaw("11".repeat(32));
    const enrolled = await client.send<{ device_id: string; hub_id: string }>("agent.enroll", {
      agent_pk: agentKeys.publicKey.toString("base64url"),
    });
    expect(enrolled.status).toBe(200);
    expect(enrolled.body.device_id).toMatch(/^agent-[a-z2-7]{8}$/);
    expect(enrolled.body.hub_id).toBe(pairing.hub_id);

    // Windows admin can report collector status and list devices.
    const reported = await client.send<{ ok: boolean }>("collector.status", {
      time: "2026-11-30T08:01:00+08:00",
      transcription: { pending: 1, failed: 0 },
      outbox_bytes: 1024,
      outbox_dropped: 0,
      outbox_degraded: false,
      hub_busy: 0,
      queue_peak: 3,
    });
    expect(reported.status).toBe(200);
    expect(reported.body.ok).toBe(true);

    // Windows device can be demoted to view and collect (once another admin exists).
    const secondInvite = await service.createPairing({ role: "admin" });
    const macClient = await DeviceClient.fromInvite(decodePairing(secondInvite.uri), origin);
    const macPaired = await macClient.pair(decodePairing(secondInvite.uri), "mac");
    expect(macPaired.status).toBe(200);

    const demoted = await macClient.send<{ id: string; role: string }>("devices.role.update", {
      id: paired.body.device_id,
      role: "view",
    });
    expect(demoted.status).toBe(200);
    expect(demoted.body.role).toBe("view");
  } finally {
    await service.stop(true);
    ctx.cleanup();
  }
});

test("Windows 本机历史库导出与远端 history.import 支持 win-* 身份与 windows.* 来源", async () => {
  const local = setup();
  const remote = setup();
  const now = Date.now();
  const service = new DeviceService(remote.db, 0, {
    keys: memoryKeys(),
    now: () => now,
    name: "Remote Hub",
    addresses: () => ["127.0.0.1"],
  });
  service.start();
  try {
    const winLocalId = "win-aaaaaaaa";
    writeFileSync(join(local.dir, "windows-device.json"), JSON.stringify({ device: winLocalId }) + "\n");
    const rec1 = fixture({ device: winLocalId, source: "windows.screen", body: "示例本地屏幕记录" });
    const rec2 = fixture({ device: winLocalId, source: "windows.wechat", source_ref: "fp:aaaaaaaaaaaaaaaaaaaaaaaa", body: "示例微信消息" });
    const priv = fixture({ device: winLocalId, source: "windows.screen", sensitivity: "private", body: "私密记录不导出" });
    local.db.ingest([rec1, rec2, priv]);
    local.db.close();

    const preview = previewHistoryExport(local.file, local.config.dbKey);
    expect(preview).toEqual({ total: 2, private_count: 1 });

    const exported = exportHistory(local.file, local.config.dbKey, undefined, 50);
    expect(exported.identities).toEqual([{
      device: winLocalId,
      kind: "windows",
      sources: ["windows.screen", "windows.wechat"],
    }]);
    expect(exported.records.map(r => r.id)).toEqual([rec1.id, rec2.id]);

    // Import exported Windows history into remote Hub via paired Windows admin client.
    const invite = await service.createPairing({ role: "admin" });
    const pairing = decodePairing(invite.uri);
    const client = await DeviceClient.fromInvite(pairing, `http://127.0.0.1:${service.lanPort}`);
    const paired = await client.pair(pairing, "windows");
    expect(paired.status).toBe(200);

    const begun = await client.send<{ session_id: string }>("history.import.begin", {
      hub_id: pairing.hub_id,
      snapshot_id: exported.snapshot_id,
      identities: exported.identities,
    });
    expect(begun.status).toBe(200);
    const session_id = begun.body.session_id;

    const batched = await client.send<{ counts: { added: number } }>("history.import.batch", {
      session_id,
      batch_number: 1,
      records: exported.records,
    });
    expect(batched.status).toBe(200);
    expect(batched.body.counts.added).toBe(2);

    const finished = await client.send<{ finished_at: string }>("history.import.finish", { session_id, distill_exclusions: true });
    expect(finished.status).toBe(200);
    expect(finished.body.finished_at).toBeTruthy();
    expect(remote.db.get(rec1.id)?.body).toBe("示例本地屏幕记录");
    expect(remote.db.get(priv.id)).toBeNull();
  } finally {
    await service.stop(true);
    local.cleanup();
    remote.cleanup();
  }
});
