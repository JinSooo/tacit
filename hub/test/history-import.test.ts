import { expect, test } from "bun:test";
import { versionReferences } from "../src/record-catalog.ts";
import { copyFileSync, existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { toLocalIso, validateRecord } from "../../packages/record/index.ts";
import { ANDROID_WECHAT_SOURCE, MAC_WECHAT_SOURCE } from "../../packages/record/desktop-sources.ts";
import { AgentReads } from "../src/agent.ts";
import { HubDB, openHistoryReadOnly } from "../src/db.ts";
import { historyImport, type HistoryChange } from "../src/devices/history-import.ts";
import { exportHistory, previewHistoryExport, runHistoryExport } from "../src/history-export.ts";
import { reconcileHistory } from "../src/history-reconcile.ts";
import { dayStep, distillRound, type LLM } from "../src/distill/run.ts";
import { excludedDistillRecord, excludeTimelineSegment } from "../src/distill/segment-exclusion.ts";
import type { ReviewItem } from "../src/distill/day-review.ts";
import { localDateString } from "../src/local-date.ts";
import { DistillStore } from "../src/distill/store.ts";
import { updateGeneral } from "../src/general-settings.ts";
import { expireScreenTextBatch } from "../src/screen-text-retention.ts";
import { emptyDayOutput, fixture, setup, weChatMessage } from "./helpers.ts";

const snapshot_id = "a".repeat(64), hub_id = "fixture", now = Date.parse("2026-11-24T00:00:00Z");
const identities = [{ device: "mac", kind: "mac", sources: ["mac.screen", "mac.audio", "manual.note", "manual.correction"] }];
const begin = { hub_id, snapshot_id, identities };

function importFixture(db: HubDB, scope = identities) {
  const send = (op: string, body: object, actor = "fixture-admin", at = now) =>
    historyImport(db, actor, hub_id, at, "history.import." + op, body as Record<string, unknown>);
  const started = send("begin", { ...begin, identities: scope });
  expect(started.status).toBe(200);
  const session_id = (started.body as { session_id: string }).session_id;
  const batch = (batch_number: number, records: object[]) => send("batch", { session_id, batch_number,
    records: records.map(record => ({ distill_excluded: false, ...record })) });
  return { send, batch, session_id };
}

test("v18 加密库迁移到 v19，保留原文、墓碑和完整性", () => {
  const ctx = setup();
  try {
    const live = fixture(), erased = fixture();
    ctx.db.ingest([live, erased]);
    ctx.db.delete(erased.id);
    ctx.db.db.exec(`
      DROP TRIGGER history_import_excluded; DROP TRIGGER history_import_mapped_exclusion;
      DROP TRIGGER history_import_deleted; DROP TRIGGER history_import_private_0; DROP TRIGGER history_import_private_1;
      DROP TABLE history_import_sessions; DROP TABLE history_import_batches; DROP TABLE history_import_ids;
      DROP TABLE history_import_changes; DROP TABLE history_import_days; PRAGMA user_version=18;
    `);
    ctx.db.close();
    const upgraded = new HubDB(ctx.file, ctx.config.dbKey);
    try {
      expect(upgraded.db.pragma("user_version", { simple: true })).toBe(19);
      expect(upgraded.db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(upgraded.get(live.id)?.body).toBe(live.body);
      expect(upgraded.db.prepare("SELECT id FROM tombstones").get()).toEqual({ id: erased.id });
      expect(existsSync(ctx.file + ".migration-v18.bak")).toBe(false);
      expect(importFixture(upgraded).batch(1, [fixture()]).status).toBe(200);
    } finally { upgraded.close(); }
  } finally { ctx.cleanup(); }
});

test("批次回执可重放，墓碑与冲突不覆盖，等价原记录映射后才接修正", () => {
  const ctx = setup();
  try {
    const erased = fixture({ source_ref: "gone-anchor" });
    const stored = fixture({ source_ref: "existing-anchor" });
    const conflict = fixture({ source_ref: "different-anchor" });
    ctx.db.ingest([erased, stored, conflict]);
    ctx.db.delete(erased.id);
    const imported = fixture({ body: "示例花园记录" });
    const alias = { ...stored, id: fixture().id };
    const byKey = { ...erased, id: fixture().id };
    const byID = { ...erased, source_ref: "changed-anchor" };
    const changed = { ...conflict, id: fixture().id, body: "不同内容" };
    const correction = fixture({ source: "manual.correction", corrects: alias.id, title: "示例花园更正" });
    const orphan = fixture({ source: "manual.correction", corrects: fixture().id });
    const records = [imported, alias, byKey, byID, changed, correction, orphan];
    const { batch, send, session_id } = importFixture(ctx.db);
    const first = batch(1, records);
    expect(first).toEqual({ status: 200, body: {
      session_id, batch_number: 1, counts: { added: 2, exists: 1, deleted: 2, conflict: 1, rejected: 1 },
      items: [
        { id: imported.id, status: "added", remote_id: imported.id },
        { id: alias.id, status: "exists", remote_id: stored.id },
        { id: byKey.id, status: "deleted" }, { id: byID.id, status: "deleted" },
        { id: changed.id, status: "conflict", code: "record_conflict" },
        { id: correction.id, status: "added", remote_id: correction.id },
        { id: orphan.id, status: "rejected", code: "correction_target" },
      ],
    } });
    expect(batch(1, records.map(r => Object.fromEntries(Object.entries(r).reverse())))).toEqual(first);
    expect(batch(1, [{ ...imported, body: "变了" }])).toEqual({ status: 409, body: { error: "batch_changed" } });
    expect(send("status", { session_id }, "another-admin")).toEqual({ status: 404, body: { error: "session_unknown" } });
    expect(ctx.db.get(imported.id)?.body).toBe(imported.body);
    expect(ctx.db.get(stored.id)?.corrections.map(r => r.id)).toEqual([correction.id]);
    expect(ctx.db.get(byKey.id)).toBeNull();
    expect(ctx.db.get(byID.id)).toBeNull();
    expect(ctx.db.get(conflict.id)?.body).toBe(conflict.body);
    expect(ctx.db.get(changed.id)).toBeNull();
    expect(JSON.stringify(ctx.db.db.prepare("SELECT receipt FROM history_import_batches").all())).not.toContain(imported.body);
    expect(send("status", { session_id }).body).toMatchObject({
      confirmed_batches: 1, confirmed_records: 7, next_batch_number: 2, finished_at: null,
    });
  } finally { ctx.cleanup(); }
});

test("history replay matches expired screen records without bringing the original text back", () => {
  const ctx = setup();
  try {
    const original = fixture({ body: "Synthetic seed shelf", source_ref: "seed-shelf" });
    const { batch } = importFixture(ctx.db);
    expect(batch(1, [original]).body).toMatchObject({ counts: { added: 1 } });
    expect(expireScreenTextBatch(ctx.db, now)).toBe(1);
    const expired = { ...original, body: "", content_hash: versionReferences(ctx.db.db, [original.id]).get(original.id)!.content_hash,
      context: { extra: { body_expired_at: new Date(now - 1000).toISOString() } } };
    expect(batch(2, [original]).body).toMatchObject({ counts: { exists: 1 } });
    expect(batch(3, [expired]).body).toMatchObject({ counts: { exists: 1 } });
    expect(batch(4, [{ ...original, body: "Different synthetic text" }]).body).toMatchObject({ counts: { conflict: 1 } });
    expect(ctx.db.stored(original.id)).toMatchObject({ body: "", body_expired: true });
  } finally { ctx.cleanup(); }
});

test("同批私密链不入库，已导入 ID 在真删与私密修正后可按水位和全量对账", () => {
  const ctx = setup();
  try {
    const { batch, session_id, send } = importFixture(ctx.db);
    const removed = fixture(), stored = fixture({ source_ref: "mapped" }), privateRoot = fixture();
    ctx.db.ingest([stored]);
    const alias = { ...stored, id: fixture().id };
    const fix = fixture({ source: "manual.correction", corrects: alias.id });
    const blocked = fixture({ source: "manual.correction", corrects: privateRoot.id, sensitivity: "private" });
    const accepted = batch(1, [removed, alias, privateRoot, fix, blocked]);
    expect(accepted.body).toMatchObject({ counts: { added: 2, exists: 1, rejected: 2 } });
    expect(ctx.db.get(privateRoot.id)).toBeNull();
    expect(ctx.db.get(blocked.id)).toBeNull();
    expect(send("changes", { session_id, after: 0 }).body).toEqual({ changes: [], cursor: 0, more: false });

    ctx.db.delete(removed.id);
    const first = send("changes", { session_id, after: 0 }).body as { changes: unknown[]; cursor: number; more: boolean };
    expect(first).toEqual({ changes: [{ id: removed.id, kind: "deleted" }], cursor: expect.any(Number), more: false });
    const privateEdit = fixture({ source: "manual.correction", corrects: stored.id, sensitivity: "private", body: "不返回的虚构正文" });
    expect(ctx.db.ingest([privateEdit]).accepted).toBe(1);
    const second = send("changes", { session_id, after: first.cursor }).body as typeof first;
    expect(second.changes).toHaveLength(2);
    expect(second.changes).toContainEqual({ id: alias.id, kind: "private" });
    expect(second.changes).toContainEqual({ id: fix.id, kind: "private" });
    expect(second.cursor).toBeGreaterThan(first.cursor);
    expect(send("verify", { session_id, ids: [alias.id, removed.id, fix.id, privateRoot.id] }).body).toEqual({
      items: [{ id: alias.id, status: "private" }, { id: removed.id, status: "deleted" }, { id: fix.id, status: "private" },
        { id: privateRoot.id, status: "unknown" }],
    });
    expect(send("changes", { session_id, after: second.cursor }).body).toEqual({ changes: [], cursor: second.cursor, more: false });
    expect(send("changes", { session_id, after: second.cursor + 1 }).status).toBe(409);
  } finally { ctx.cleanup(); }
});

test("旧 Hub 搬迁报告跨来源微信冲突，其余同批记录照常搬迁", () => {
  const ctx = setup();
  try {
    const phone = weChatMessage({ source: ANDROID_WECHAT_SOURCE, device: "android-demo" });
    const desktop = weChatMessage();
    const unrelated = weChatMessage({ body: "合成苗圃开始播种" });
    expect(ctx.db.ingest([phone]).accepted).toBe(1);
    const { batch } = importFixture(ctx.db, [{ device: "mac", kind: "mac", sources: [MAC_WECHAT_SOURCE] }]);
    const receipt = batch(1, [desktop, unrelated]);
    expect(receipt).toMatchObject({
      status: 200,
      body: {
        counts: { added: 1, exists: 0, deleted: 0, conflict: 1, rejected: 0 },
        items: [
          { id: desktop.id, status: "conflict", code: "record_conflict" },
          { id: unrelated.id, status: "added", remote_id: unrelated.id },
        ],
      },
    });
    expect(batch(1, [desktop, unrelated])).toEqual(receipt);
    expect(ctx.db.get(phone.id)?.body).toBe(phone.body);
    expect(ctx.db.get(desktop.id)).toBeNull();
  } finally { ctx.cleanup(); }
});

test("finish 幂等安排启用前日期，后台切片并尊重每日模型上限", async () => {
  const ctx = setup();
  try {
    const { batch, session_id, send } = importFixture(ctx.db);
    const store = new DistillStore(ctx.db);
    store.setState("enabled_ms", now);
    const imported = fixture();
    expect(batch(1, [imported]).status).toBe(200);
    const date = localDateString(Date.parse(imported.t_start));
    expect(ctx.db.db.prepare("SELECT * FROM history_import_days").all()).toEqual([]);
    const finished = send("finish", { session_id, distill_exclusions: true });
    expect(finished.body).toMatchObject({ queued_days: 1, finished_at: new Date(now).toISOString() });
    expect(send("finish", { session_id, distill_exclusions: true })).toEqual(finished);
    expect(ctx.db.db.prepare("SELECT date FROM history_import_days").all()).toEqual([{ date }]);
    expect(batch(2, [fixture()]).status).toBe(409);

    updateGeneral(ctx.db, { daily_token_limit: 1 });
    ctx.db.db.exec(`INSERT INTO llm_usage(id,at,tier,provider,model,input_tokens,output_tokens,ms,ok,error,task)
      VALUES('fixture','2026-11-24T00:00:00Z','day','mock','mock',1,1,0,1,NULL,'day')`);
    let calls = 0;
    const result = await distillRound({ db: ctx.db, now: () => now, llm: { async complete() { calls++; throw new Error("unexpected call"); } } },
      { slow: true, days: "all" });
    expect(result.stopped).toBe("budget");
    expect(calls).toBe(0);
    expect(ctx.db.db.prepare("SELECT record_id FROM frame_records").all()).toEqual([{ record_id: imported.id }]);
    expect(store.day(date)?.needs_regen).toBe(1);
    expect(ctx.db.db.prepare("SELECT * FROM history_import_days").all()).toEqual([]);
  } finally { ctx.cleanup(); }
});

test("冻结库只读分页，排除私密整链、孤儿修正和其它设备，不导媒体", () => {
  const ctx = setup();
  try {
    const local = "mac-aaaaaaaa", agent = "agent-bbbbbbbb", foreign = "mac-cccccccc";
    const ins = ctx.db.db.prepare("INSERT INTO devices(id,name,platform,public_key,paired_at,last_seen,role,local_only) VALUES(?,?,?,?,?,?,?,?)");
    ins.run(local, "fixture", "mac", Buffer.alloc(32, 1), "", "", "admin", 1);
    ins.run(agent, "fixture", "agent", Buffer.alloc(32, 2), "", "", "agent", 1);
    ins.run(foreign, "fixture", "mac", Buffer.alloc(32, 3), "", "", "admin", 0);
    const original = fixture({ source: "mac.audio", device: local, context: { url: "file:///example.wav" }, media: [{ kind: "audio", path: "/example.wav" }] });
    const fix = fixture({ source: "manual.correction", corrects: original.id });
    const note = fixture({ source: "manual.agent", device: agent, source_ref: "fixture-note" });
    const secret = fixture({ body: "私密样例原文不可导出" }), sibling = fixture({ source: "manual.correction", corrects: secret.id });
    const secretEdit = fixture({ source: "manual.correction", corrects: sibling.id, sensitivity: "private" });
    const orphan = fixture({ source: "manual.correction", corrects: fixture().id });
    ctx.db.ingest([original, fix, note, secret, sibling, secretEdit, orphan,
      fixture({ device: foreign }), fixture({ device: "android-aaaaaaaa", source: "android.audio" })]);
    ctx.db.close();

    const bytes = readFileSync(ctx.file), files = readdirSync(ctx.dir);
    const readOnly = openHistoryReadOnly(ctx.file, ctx.config.dbKey);
    try { expect(() => readOnly.exec("DELETE FROM records")).toThrow(); }
    finally { readOnly.close(); }
    const page = exportHistory(ctx.file, ctx.config.dbKey, undefined, 1);
    expect(page).toMatchObject({ total: 3, private_count: 3, records: [{ id: original.id, device: local }] });
    expect(page.records[0]).not.toHaveProperty("media");
    expect(page.records[0]?.context?.url).toBeUndefined();
    expect(page.next_cursor).not.toBeNull();
    const second = exportHistory(ctx.file, ctx.config.dbKey, page.next_cursor!, 1);
    const third = exportHistory(ctx.file, ctx.config.dbKey, second.next_cursor!, 1);
    expect(second).toMatchObject({ snapshot_id: page.snapshot_id, records: [{ id: note.id, device: agent }] });
    expect(third).toMatchObject({ snapshot_id: page.snapshot_id, records: [{ id: fix.id, corrects: original.id }], next_cursor: null });
    let output = "";
    runHistoryExport(["--data-dir", ctx.dir, "--limit", "1"], () => ctx.config.dbKey, line => { output = line; });
    expect(JSON.parse(output)).toEqual(page);
    expect(output).not.toContain(ctx.config.dbKey);
    expect(readdirSync(ctx.dir)).toEqual(files);
    expect(readFileSync(ctx.file)).toEqual(bytes);
    const writer = new HubDB(ctx.file, ctx.config.dbKey);
    try { writer.ingest([fixture()]); } finally { writer.close(); }
    expect(() => exportHistory(ctx.file, ctx.config.dbKey, page.next_cursor!)).toThrow("snapshot_changed");
    // A writer still in its transaction keeps the library unfrozen.
    const live = new HubDB(ctx.file, ctx.config.dbKey);
    const crashed = join(ctx.dir, "crashed.db");
    try {
      // Big enough to spill into the library file, so the journal is synced and really has to be rolled back.
      live.db.exec(`PRAGMA cache_size=10; BEGIN IMMEDIATE; CREATE TABLE crash_probe(x);
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<3000) INSERT INTO crash_probe SELECT randomblob(800) FROM n`);
      expect(() => exportHistory(ctx.file, ctx.config.dbKey)).toThrow("snapshot_not_frozen");
      // A power cut leaves the same two files with nobody holding them.
      copyFileSync(ctx.file, crashed);
      copyFileSync(ctx.file + "-journal", crashed + "-journal");
    } finally { live.db.exec("ROLLBACK"); live.close(); }
    expect(lstatSync(crashed + "-journal").size).toBeGreaterThan(0);
    // The first page rolls the unfinished change back, as the backend's next start would have.
    expect(exportHistory(crashed, ctx.config.dbKey, undefined, 1).total).toBe(page.total + 1);
    expect(lstatSync(crashed + "-journal", { throwIfNoEntry: false })?.size ?? 0).toBe(0);
    const settled = openHistoryReadOnly(crashed, ctx.config.dbKey);
    try { expect(settled.prepare("SELECT 1 FROM sqlite_schema WHERE name='crash_probe'").get()).toBeUndefined(); }
    finally { settled.close(); }
  } finally { ctx.cleanup(); }
});

test("在线历史预览只按导出口径计数，不需要冻结数据库", () => {
  const ctx = setup();
  try {
    const original = fixture();
    const privateRecord = fixture({ sensitivity: "private" });
    ctx.db.db.pragma("journal_mode=WAL");
    ctx.db.ingest([original, privateRecord, fixture({ source: "manual.correction", corrects: privateRecord.id }),
      fixture({ device: "android-aaaaaaaa", source: "android.audio" })]);
    const before = readFileSync(ctx.file);
    const result = { total: 1, private_count: 2 };
    expect(previewHistoryExport(ctx.file, ctx.config.dbKey)).toEqual(result);
    let output = "";
    runHistoryExport(["--preview", "--data-dir", ctx.dir], () => ctx.config.dbKey, line => { output = line; });
    expect(JSON.parse(output)).toEqual(result);
    expect(readFileSync(ctx.file)).toEqual(before);
    expect(() => exportHistory(ctx.file, ctx.config.dbKey)).toThrow("snapshot_not_frozen");
    expect(() => previewHistoryExport(ctx.file + ".missing", ctx.config.dbKey)).toThrow();
    expect(() => previewHistoryExport(ctx.file, "wrong-fixture-key")).toThrow();
    ctx.db.db.pragma("journal_mode=DELETE");
    ctx.db.close();
    expect(exportHistory(ctx.file, ctx.config.dbKey)).toMatchObject(result);
  } finally { ctx.cleanup(); }
});

// 2026-11-24 第 1 轮审查回归：未来结束时刻、非法日期、附件、审计与 WAL 边车。
test("过去导入日一次出队，非法日期不入队，附件与空 WAL 边车被拒，导入留安全审计", async () => {
  const ctx = setup();
  try {
    const { batch, session_id, send } = importFixture(ctx.db);
    new DistillStore(ctx.db).setState("enabled_ms", now);
    const lingering = fixture({ t_start: "2026-11-20T10:00:00Z", t_end: "2026-11-30T10:00:00Z" });
    const farFuture = fixture({ t_start: "9999-12-31T10:00:00Z", t_end: "9999-12-31T23:59:00Z" });
    const spaced = fixture({ context: { url: " file:///example.wav" } }), empty = fixture({ media: [] });
    const reply = batch(1, [lingering, farFuture, spaced, empty]).body as { items: { status: string; code?: string }[] };
    expect(reply.items.map(i => i.code ?? i.status)).toEqual(["added", "added", "media_not_allowed", "media_not_allowed"]);
    batch(2, [fixture({ device: "mac-zzzzzzzz" })]);
    send("finish", { session_id, distill_exclusions: true });
    const queued = (ctx.db.db.prepare("SELECT date FROM history_import_days").all() as { date: string }[]).map(r => r.date);
    expect(queued.every(d => /^\d{4}-\d{2}-\d{2}$/.test(d))).toBe(true);
    const ctxLlm = { db: ctx.db, now: () => now, llm: { async complete(): Promise<never> { throw new Error("offline"); } } };
    await distillRound(ctxLlm, { slow: true, days: "all" }).catch(() => {});
    const remaining = ctx.db.db.prepare("SELECT date FROM history_import_days WHERE date<=?").all(localDateString(now));
    expect(remaining).toEqual([]);
    const audit = (ctx.db.db.prepare("SELECT detail_code, ok FROM security_audit WHERE action='history.import' ORDER BY rowid").all() as { detail_code: string; ok: number }[]);
    expect(audit.map(a => a.detail_code)).toEqual(expect.arrayContaining(["begin", "batch:out_of_scope:1", "finish"]));
    ctx.db.close();
    writeFileSync(ctx.file + "-wal", Buffer.alloc(0));
    expect(() => exportHistory(ctx.file, ctx.config.dbKey)).toThrow("snapshot_not_frozen");
  } finally { ctx.cleanup(); }
});

// 2026-11-24 第 2 轮审查回归：旧代码留下的非法队列日直接丢弃；WAL 模式库导出失败后目录保持原样。
test("非法队列日不进 days，WAL 库导出报错", async () => {
  const ctx = setup();
  try {
    ctx.db.db.prepare("INSERT INTO history_import_days VALUES(?)").run("10000-01-01");
    ctx.db.db.prepare("INSERT INTO history_import_days VALUES(?)").run("2026-02-30x");
    const llm = { async complete(): Promise<never> { throw new Error("offline"); } };
    await distillRound({ db: ctx.db, now: () => now, llm }, { slow: true, days: "all" }).catch(() => {});
    expect(ctx.db.db.prepare("SELECT * FROM history_import_days").all()).toEqual([]);
    expect(new DistillStore(ctx.db).day("10000-01-01")).toBeFalsy();
    ctx.db.db.pragma("journal_mode=WAL");
    ctx.db.close();
    expect(() => exportHistory(ctx.file, ctx.config.dbKey)).toThrow("snapshot_not_frozen");
  } finally { ctx.cleanup(); }
});

// 2026-11-24 第 3 轮审查回归：跨午夜的导入录音，两天都要排上整理。
test("跨午夜的导入录音在一个窗口里切片，两天都标重整并出队", async () => {
  const ctx = setup();
  try {
    const { batch, session_id, send } = importFixture(ctx.db);
    new DistillStore(ctx.db).setState("enabled_ms", now);
    const start = new Date(2026, 10, 20, 23, 58), end = new Date(2026, 10, 21, 0, 6);
    const audio = fixture({ source: "mac.audio", t_start: start.toISOString(), t_end: end.toISOString(), body: "合成跨午夜对话转写" });
    expect((batch(1, [audio]).body as { items: { status: string }[] }).items[0]?.status).toBe("added");
    send("finish", { session_id, distill_exclusions: true });
    const days = [localDateString(+start), localDateString(+end)];
    expect((ctx.db.db.prepare("SELECT date FROM history_import_days ORDER BY date").all() as { date: string }[]).map(r => r.date)).toEqual(days);
    const llm = { async complete(): Promise<never> { throw new Error("offline"); } };
    await distillRound({ db: ctx.db, now: () => now, llm }, { slow: false }).catch(() => {});
    const store = new DistillStore(ctx.db);
    for (const day of days) expect(store.day(day)?.needs_regen).toBe(1);
    expect(ctx.db.db.prepare("SELECT * FROM history_import_days").all()).toEqual([]);
  } finally { ctx.cleanup(); }
});

test("a closed WAL preview does not create a shared-memory sidecar", () => {
  const ctx = setup();
  try {
    ctx.db.db.pragma("journal_mode=WAL");
    ctx.db.ingest([fixture()]);
    ctx.db.close();
    const before = readdirSync(ctx.dir);
    expect(before).not.toContain("history.db-shm");
    expect(previewHistoryExport(ctx.file, ctx.config.dbKey)).toEqual({ total: 1, private_count: 0 });
    expect(readdirSync(ctx.dir)).toEqual(before);
  } finally { ctx.cleanup(); }
});

test("replacement Mac can read an old session's private and deletion mappings without acquiring its write authority", () => {
  const ctx = setup();
  try {
    const { send, batch, session_id } = importFixture(ctx.db);
    const record = fixture();
    expect(batch(1, [record]).status).toBe(200);
    const actor = "fixture-new-admin", body = { session_id, ids: [record.id] };
    expect(send("verify", body, actor).status).toBe(404);
    expect(ctx.db.ingest([fixture({ source: "manual.correction", corrects: record.id, sensitivity: "private" })]).accepted).toBe(1);
    const withdrawal = { ...body, withdrawal_only: true };
    expect(send("verify", withdrawal, actor).body).toEqual({ items: [{ id: record.id, status: "private" }] });
    expect(send("batch", { ...withdrawal, batch_number: 2, records: [fixture()] }, actor).status).toBe(404);
    expect(send("finish", withdrawal, actor).status).toBe(404);
    expect(ctx.db.delete(record.id)).toBe(true);
    expect(send("verify", withdrawal, actor).body).toEqual({ items: [{ id: record.id, status: "deleted" }] });
    expect(send("changes", { ...withdrawal, after: 0 }, actor).body).toMatchObject({
      changes: [{ id: record.id, kind: "private" }, { id: record.id, kind: "deleted" }],
    });
  } finally { ctx.cleanup(); }
});

test("an empty batch fence makes an unconfirmed larger upload ineligible to commit later", () => {
  const ctx = setup();
  try {
    const { send, batch, session_id } = importFixture(ctx.db);
    const record = fixture();
    expect(batch(1, []).status).toBe(400);
    const fence = { session_id, batch_number: 1, records: [], seal_empty: true };
    expect(send("batch", fence).body).toMatchObject({ items: [], counts: {
      added: 0, exists: 0, deleted: 0, conflict: 0, rejected: 0,
    } });
    expect(send("batch", fence).status).toBe(200);
    expect(batch(1, [record])).toEqual({ status: 409, body: { error: "batch_changed" } });
    expect(ctx.db.get(record.id)).toBeNull();
  } finally { ctx.cleanup(); }
});

test("two encrypted Hubs keep exclusions through real export, import and frozen reconciliation", async () => {
  const local = setup(), remote = setup();
  const localStore = new DistillStore(local.db), remoteStore = new DistillStore(remote.db);
  const start = Date.parse("2026-11-20T08:00:00");
  const at = start + 8 * 3_600_000;
  const date = localDateString(start);
  const note = (body: string, offset: number) => fixture({
    body, title: body, source: "manual.note", t_start: toLocalIso(start + offset * 60_000), capture: { method: "manual" },
  });
  const before = { ...note("Synthetic cobalt lantern", 0), source_ref: "fixture-lantern" };
  const alias = { ...before, id: fixture().id };
  const revised = { ...note("Synthetic revised lantern", 1), source: "manual.correction", corrects: before.id };
  const after = note("Synthetic paper compass", 90);
  const afterEdit = { ...note("Synthetic revised compass", 91), source: "manual.correction", corrects: after.id };
  const keep = { ...note("Synthetic glass carousel", 180), source: "mac.audio", kind: "span" as const,
    t_end: toLocalIso(start + 182 * 60_000), capture: { method: "asr" as const },
    body: "[11:00:30] 我：Synthetic glass carousel needs a shelf near the window." };
  const privateNote = { ...note("Synthetic private note", 240), sensitivity: "private" as const };
  const foreign = { ...note("Synthetic foreign note", 300), device: "win-aaaaaaaa", t_start: toLocalIso(at + 86_400_000) };
  function seedDay(store: DistillStore, ...records: ReturnType<typeof note>[]) {
    const items: ReviewItem[] = records.map(record => ({
      id: `fixture-${record.id}`, title: record.title, description: record.body, t_start: record.t_start,
      t_end: record.t_start, active_seconds: 0, sources: [record.source], apps: [], project_id: null,
      record_ids: [record.id], evidence: [{ id: record.id, at: record.t_start, source: record.source, title: record.title }],
    }));
    store.upsertDay({ date, detail: { cutoff: toLocalIso(at), summary: items[0]?.title ?? null, timeline: [],
      items, record_ids: records.map(r => r.id), omitted_record_ids: [] } });
    return items;
  }
  function exclude(store: DistillStore, item: ReviewItem) {
    return excludeTimelineSegment(store, date, item.id, { record_ids: item.record_ids, t_start: item.t_start }, at);
  }
  try {
    expect(local.db.ingest([before, revised, after, afterEdit, keep, privateNote, foreign]).accepted).toBe(7);
    const original = seedDay(localStore, before)[0]!;
    expect(exclude(localStore, original).excluded).toBe(1);
    seedDay(localStore, after);
    // This is a frozen v19 file made before these derived-cache indexes existed.
    local.db.db.exec(`
      DROP TRIGGER history_import_excluded; DROP TRIGGER history_import_mapped_exclusion;
      DROP TRIGGER chat_alias_insert; DROP TRIGGER chat_alias_update; DROP TRIGGER chat_alias_delete;
      DROP TRIGGER chat_alias_correction_delete;
      DROP TABLE chat_alias_state; DROP TRIGGER pending_frame_record_delete; DROP TABLE pending_frame_records;
    `);
    local.db.close();

    expect(remote.db.ingest([alias]).accepted).toBe(1);
    seedDay(remoteStore, alias);
    const staleFrame = { id: "fixture-stale", key: "fixture", record_ids: [alias.id],
      t_start_ms: start, t_end_ms: start, chars: alias.body.length, private: 0, status: "new" as const };
    remoteStore.createFrame(staleFrame);
    const first = exportHistory(local.file, local.config.dbKey, undefined, 1);
    expect(first.records).toMatchObject([{ id: before.id, distill_excluded: true }]);
    expect(first).toMatchObject({ total: 5, private_count: 1 });
    expect(validateRecord(first.records[0]).ok).toBe(false); // Older Hubs reject the extension under Record v1.
    const send = (op: string, body: object) => historyImport(remote.db, "fixture-manager", hub_id, at,
      "history.import." + op, body as Record<string, unknown>);
    const opened = send("begin", { hub_id, snapshot_id: first.snapshot_id, identities: first.identities });
    const { session_id } = opened.body as { session_id: string };
    expect(opened.body).toMatchObject({ distill_exclusions: true });
    const { distill_excluded: _, ...legacyRecord } = first.records[0]!;
    expect(send("batch", { session_id, batch_number: 1, records: [legacyRecord] }))
      .toEqual({ status: 409, body: { error: "history_exclusions_required" } });
    expect(send("finish", { session_id }).status).toBe(409);
    expect(remoteStore.frames()).toHaveLength(1);

    const batch = { session_id, batch_number: 1, records: first.records };
    remote.db.db.exec(`CREATE TEMP TRIGGER fixture_fail_receipt BEFORE INSERT ON history_import_batches
      BEGIN SELECT RAISE(ABORT, 'synthetic receipt failure'); END;`);
    expect(() => send("batch", batch)).toThrow("synthetic receipt failure");
    expect(excludedDistillRecord(remote.db, alias.id)).toBe(false);
    expect(remoteStore.day(date)?.detail?.items).toMatchObject([{ id: `fixture-${alias.id}` }]);
    expect(remoteStore.frames()).toHaveLength(1);
    expect(send("changes", { session_id, after: 0 }).body).toEqual({ changes: [], cursor: 0, more: false });
    remote.db.db.exec("DROP TRIGGER fixture_fail_receipt");
    const receipt = send("batch", batch);
    expect(receipt.body).toMatchObject({ items: [{ id: before.id, status: "exists", remote_id: alias.id }] });
    expect(send("batch", batch)).toEqual(receipt);
    expect(send("batch", { ...batch, records: [{ ...first.records[0], distill_excluded: false }] }).status).toBe(409);
    expect(remoteStore.frames()).toHaveLength(0);
    expect(remoteStore.day(date)?.detail).toBeNull();

    let page = first;
    for (let number = 2; page.next_cursor; number++) {
      page = exportHistory(local.file, local.config.dbKey, page.next_cursor, 1);
      expect(page.records[0]?.distill_excluded).toBe(false);
      expect(send("batch", { session_id, batch_number: number, records: page.records }).status).toBe(200);
      // Exit after this root was mapped, before its correction page arrives.
      if (page.records[0]?.id === after.id) expect(exclude(remoteStore, seedDay(remoteStore, after)[0]!).excluded).toBe(1);
    }

    expect(remote.db.effective(alias.id)?.body).toBe(revised.body);
    expect(excludedDistillRecord(remote.db, revised.id)).toBe(true);
    expect(excludedDistillRecord(remote.db, afterEdit.id)).toBe(true);
    expect(remote.db.get(privateNote.id)).toBeNull();
    expect(remote.db.get(foreign.id)).toBeNull();
    expect(send("finish", { session_id, distill_exclusions: true }).body).toMatchObject({ queued_days: 1 });
    expect(send("changes", { session_id, after: 0 })).toEqual({ status: 409, body: { error: "history_exclusions_required" } });
    const withdrawal = { session_id, distill_exclusions: true };
    const result = send("changes", { ...withdrawal, after: 0 });
    const { changes, cursor } = result.body as { changes: HistoryChange[]; cursor: number };
    expect(changes).toEqual([{ id: before.id, kind: "excluded" }, { id: after.id, kind: "excluded" }]);
    expect(send("verify", { ...withdrawal, ids: [before.id, revised.id, after.id, foreign.id] }).body).toEqual({
      distill_exclusions: true, items: [{ id: before.id, status: "excluded" }, { id: revised.id, status: "present" },
        { id: after.id, status: "excluded" }, { id: foreign.id, status: "unknown" }],
    });
    expect(send("changes", { ...withdrawal, after: cursor }).body).toMatchObject({ changes: [], more: false });
    expect(reconcileHistory(local.file, local.config.dbKey, changes)).toEqual({
      items: [{ id: before.id, status: "already" }, { id: after.id, status: "applied" }],
    });
    expect(reconcileHistory(local.file, local.config.dbKey, changes).items.every(item => item.status === "already")).toBe(true);

    const returned = new HubDB(local.file, local.config.dbKey);
    try {
      for (const db of [remote.db, returned]) {
        const root = db === remote.db ? alias : before;
        expect(db.get(root.id)?.body).toBe(before.body);
        expect(db.effective(after.id)).toMatchObject({ body: afterEdit.body, sensitivity: "normal" });
        expect(db.list(new URLSearchParams({ q: "paper compass" })).records.map(record => record.id)).toContain(after.id);
        const query = new URLSearchParams({ id: after.id, version_id: afterEdit.id, level: "detail", tool: "codex" });
        expect(JSON.stringify(new AgentReads(db).read("get", query))).toContain(afterEdit.body);
        const store = new DistillStore(db), prompts: string[] = [];
        const llm: LLM = { async complete<T>(request: { prompt: string }) {
          prompts.push(request.prompt);
          const { activities } = JSON.parse(/<data>\n([\s\S]*)\n<\/data>/.exec(request.prompt)![1]!) as {
            activities: { key: string; evidence: { key: string; secondary?: boolean }[] }[];
          };
          return { ok: true, data: { ...emptyDayOutput, items: activities.map(a => ({
            activity: a.key, title: "Reviewed the markers", description: "Checked the markers at the orchard.",
            refs: [a.evidence.find(e => !e.secondary)!.key],
          })) } as T, ms: 1 };
        } };
        expect((await dayStep({ db, llm }, store, date, at)).ok).toBe(true);
        expect(prompts.join()).toContain("Synthetic glass carousel");
        expect(prompts.join()).not.toMatch(/lantern|compass/);
        const frames = store.persistFrames(0, at, at).frames.flatMap(frame => frame.record_ids);
        expect(frames).toContain(keep.id);
        expect(frames.some(id => [root.id, revised.id, after.id, afterEdit.id].includes(id))).toBe(false);
      }
    } finally { returned.close(); }
  } finally { local.cleanup(); remote.cleanup(); }
});

test("withdrawal cursor survives v19 upgrade and new exclusions behind the current page", () => {
  const ctx = setup();
  try {
    const { batch, send, session_id } = importFixture(ctx.db);
    const deleted = fixture();
    const roots = Array.from({ length: 201 }, () => fixture());
    expect(batch(1, [deleted, ...roots.slice(0, 199)]).status).toBe(200);
    expect(batch(2, roots.slice(199)).status).toBe(200);
    ctx.db.delete(deleted.id);
    const { cursor } = send("changes", { session_id, after: 0 }).body as { cursor: number };
    ctx.db.db.exec("DROP TRIGGER history_import_excluded; DROP TRIGGER history_import_mapped_exclusion");
    const mark = ctx.db.db.prepare("INSERT INTO distill_state(k,v) VALUES (?, 'true')");
    for (const root of roots.slice(0, 200)) mark.run(`distill_excluded:${root.id}`);
    ctx.db.close();

    const upgraded = new HubDB(ctx.file, ctx.config.dbKey);
    try {
      const changes = (after: number) => historyImport(upgraded, "fixture-admin", hub_id, now,
        "history.import.changes", { session_id, after, distill_exclusions: true }).body as { changes: HistoryChange[]; cursor: number; more: boolean };
      const first = changes(cursor);
      expect(first.changes).toHaveLength(200);
      expect(first.changes.every(change => change.kind === "excluded")).toBe(true);
      expect(first.more).toBe(false);
      const last = roots.at(-1)!;
      upgraded.db.prepare("INSERT INTO distill_state(k,v) VALUES (?, 'true')").run(`distill_excluded:${last.id}`);
      const tail = changes(first.cursor);
      expect(tail.changes).toEqual([{ id: last.id, kind: "excluded" }]);
      expect(changes(tail.cursor).changes).toEqual([]);
      expect(changes(first.cursor)).toEqual(tail);
    } finally { upgraded.close(); }
  } finally { ctx.cleanup(); }
});

test("expired screens with different original hashes never share a destination or corrections", () => {
  const ctx = setup(), source = setup();
  try {
    const a = fixture({ source_ref: "shared-window", body: "Original synthetic text A" });
    const b = { ...a, id: fixture().id, body: "Original synthetic text B" };
    const correction = fixture({ source: "manual.correction", corrects: a.id });
    expect(source.db.ingest([a, correction]).accepted).toBe(2);
    expect(ctx.db.ingest([b]).accepted).toBe(1);
    expect(expireScreenTextBatch(source.db, now)).toBe(1);
    expect(expireScreenTextBatch(ctx.db, now)).toBe(1);
    const originalHash = versionReferences(source.db.db, [a.id]).get(a.id)?.content_hash;
    source.db.close();
    const exported = exportHistory(source.file, source.config.dbKey).records;
    const { batch } = importFixture(ctx.db);
    expect(batch(1, exported).body).toMatchObject({ counts: { conflict: 1, rejected: 1 } });
    expect(ctx.db.get(b.id)?.corrections).toEqual([]);
    const empty = setup();
    try {
      expect(importFixture(empty.db).batch(1, exported).body).toMatchObject({ counts: { added: 2 } });
      expect(versionReferences(empty.db.db, [a.id]).get(a.id)?.content_hash).toBe(originalHash);
    } finally { empty.cleanup(); }
  } finally { ctx.cleanup(); source.cleanup(); }
});
