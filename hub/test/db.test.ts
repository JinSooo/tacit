import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AudioStore } from "../src/audio.ts";
import { HubDB } from "../src/db.ts";
import { readModelUsage } from "../src/model-usage.ts";
import { GENERAL_DEFAULTS, readGeneral, updateGeneral } from "../src/general-settings.ts";
import { fixture, setup, removeProjectionSchema } from "./helpers.ts";
import { ulid } from "../../packages/record/index.ts";

let ctx: ReturnType<typeof setup>;
beforeEach(() => { ctx = setup(); });
afterEach(() => ctx.cleanup());

test("Fresh databases use the default after reopening, even if records arrived before setting a language", () => {
  expect(readGeneral(ctx.db).language).toBe(GENERAL_DEFAULTS.language);
  expect(ctx.db.db.prepare("SELECT v FROM distill_state WHERE k='general_settings'").get()).toBeUndefined();
  expect(ctx.db.ingest([fixture()]).accepted).toBe(1);
  updateGeneral(ctx.db, { inject_tokens: 900 });
  const reopened = new HubDB(ctx.file, ctx.config.dbKey);
  try {
    expect(readGeneral(reopened).language).toBe(GENERAL_DEFAULTS.language);
    expect(readGeneral(reopened).inject_tokens).toBe(900);
    const row = reopened.db.prepare<[], { v: string }>("SELECT v FROM distill_state WHERE k='general_settings'").get();
    expect(JSON.parse(row!.v)).not.toHaveProperty("language");
  } finally { reopened.close(); }
});

test.each([
  [null, { language: "zh" }],
  [{ inject_tokens: 900, legacy: true }, { inject_tokens: 900, legacy: true, language: "zh" }],
  [{ language: "en", legacy: true }, { language: "en", legacy: true }],
] as const)("Existing database upgrades language while retaining stored settings (%j)", (old, expected) => {
  const record = fixture();
  if (!old) expect(ctx.db.ingest([record]).accepted).toBe(1);
  // Simulate a database created before the language migration was introduced.
  ctx.db.db.prepare("DELETE FROM distill_state WHERE k='general_language_initialized'").run();
  if (old) ctx.db.db.prepare("INSERT INTO distill_state(k,v) VALUES('general_settings',?)").run(JSON.stringify(old));
  ctx.db.close();
  const reopened = new HubDB(ctx.file, ctx.config.dbKey);
  try {
    expect(readGeneral(reopened).language).toBe(expected.language);
    const row = reopened.db.prepare<[], { v: string }>("SELECT v FROM distill_state WHERE k='general_settings'").get();
    expect(JSON.parse(row!.v)).toEqual(expected);
    if (!old) expect(reopened.get(record.id)?.body).toBe(record.body);
    updateGeneral(reopened, { language: "en" });
  } finally { reopened.close(); }
  const restarted = new HubDB(ctx.file, ctx.config.dbKey);
  try { expect(readGeneral(restarted).language).toBe("en"); }
  finally { restarted.close(); }
});

test("Fresh database language defaults to English and honors only valid TACIT_LANGUAGE overrides", () => {
  const modulePath = fileURLToPath(new URL("../src/general-settings.ts", import.meta.url));
  const databasePath = fileURLToPath(new URL("../src/db.ts", import.meta.url));
  for (const [override, expected] of [["", "en"], ["auto", "en"], ["en", "en"], ["zh", "zh"]]) {
    const result = spawnSync(process.execPath, ["-e", `
      import { HubDB } from ${JSON.stringify(databasePath)};
      import { readGeneral } from ${JSON.stringify(modulePath)};
      const hub = new HubDB(${JSON.stringify(join(ctx.dir, `language-${override || "empty"}.db`))}, "synthetic-test-db-key");
      console.log(readGeneral(hub).language);
      hub.close();
    `], { env: { ...process.env, TACIT_LANGUAGE: override }, encoding: "utf8" });
    expect({ code: result.status, error: result.stderr, output: result.stdout.trim() })
      .toEqual({ code: 0, error: "", output: expected });
  }
});

test("迁移失败重试时，截断或等长但损坏的备份会被完整副本替换", () => {
  // 模拟一份有结构冲突的旧库，迁移失败后可以立即检验留下的副本。
  removeProjectionSchema(ctx.db.db);
  ctx.db.db.exec("CREATE TABLE distill_requests_v11 (id TEXT); PRAGMA user_version=11;");
  ctx.db.close();
  const source = readFileSync(ctx.file), backup = `${ctx.file}.migration-v11.bak`;
  for (const bytes of [source.subarray(0, 100), Buffer.alloc(source.length)]) {
    writeFileSync(backup, bytes);
    writeFileSync(`${backup}.tmp`, source.subarray(0, 50));
    expect(() => new HubDB(ctx.file, ctx.config.dbKey)).toThrow(expect.objectContaining({ code: "db_migration_failed" }));
    expect(readFileSync(backup)).toEqual(source);
    expect(existsSync(`${backup}.tmp`)).toBe(false);
  }
});

test("v19 之后没改版本号的升级也先留一份，成功后清掉，失败时留着并报升级失败", () => {
  const record = fixture({ source: "manual.note", body: "展柜明天搬到二楼" });
  ctx.db.ingest([record]);
  const backup = `${ctx.file}.migration-v19.bak`;
  // A 0.4.0 library for Windows: already v19, without the tables that segment deletion added later.
  const age = (db: HubDB["db"]) => {
    const names = (type: string, where: string) => db.prepare<[], { name: string }>(
      `SELECT name FROM sqlite_schema WHERE type='${type}' AND ${where}`).all().map(row => row.name);
    db.pragma("foreign_keys=OFF");
    for (const name of names("trigger", "sql LIKE '%cut_%'")) db.exec(`DROP TRIGGER "${name}"`);
    for (const name of names("table", "name GLOB 'cut_*'")) db.exec(`DROP TABLE "${name}"`);
    expect(names("table", "name='cut_keys'")).toEqual([]);
  };
  age(ctx.db.db);
  ctx.db.close();
  const upgraded = new HubDB(ctx.file, ctx.config.dbKey);
  expect(existsSync(backup)).toBe(false);
  expect(upgraded.get(record.id)?.body).toBe(record.body);

  age(upgraded.db);
  upgraded.db.exec("CREATE INDEX cut_ops ON records(device)"); // Stops the upgrade halfway.
  upgraded.close();
  const source = readFileSync(ctx.file);
  expect(() => new HubDB(ctx.file, ctx.config.dbKey)).toThrow(expect.objectContaining({ code: "db_migration_failed" }));
  expect(readFileSync(backup)).toEqual(source);
});

test("已有 v19 库重开后用量和最近结果走索引，跨时区的用量不变", () => {
  const sql = ctx.db.db;
  sql.exec("DROP INDEX IF EXISTS llm_usage_at; DROP INDEX IF EXISTS llm_usage_outcome");
  const insert = sql.prepare("INSERT INTO llm_usage(id,at,ok,task,tier,input_tokens) VALUES(?, ?, ?, 'day', 'hour', ?)");
  insert.run("01", "2026-01-02T10:00:00Z", 1, 100);
  insert.run("02", "2026-11-03T21:00:00+09:00", 1, 5);
  insert.run("03", "2026-11-03T04:00:00-08:00", 0, 7);
  const now = Date.parse("2026-11-03T12:00:00Z");
  const usage = readModelUsage(ctx.db, now);
  expect(usage.today_tokens).toBe(12);
  ctx.db.close();
  const reopened = new HubDB(ctx.file, ctx.config.dbKey);
  try {
    expect(readModelUsage(reopened, now)).toEqual(usage);
    const plan = (query: string) => reopened.db.prepare<[], { detail: string }>("EXPLAIN QUERY PLAN " + query)
      .all().map(row => row.detail).join(" ");
    for (const query of [
      "SELECT at,task FROM llm_usage WHERE at>='2026-10-27' AND task IS NOT 'connection_test'",
      "SELECT at FROM llm_usage WHERE ok=1 AND tier='hour' ORDER BY id DESC LIMIT 1",
    ]) {
      expect(plan(query)).toContain("SEARCH llm_usage");
      expect(plan(query)).not.toContain("TEMP B-TREE");
    }
  } finally { reopened.close(); }
});

test("SQLCipher 实际文件加密，错误密钥拒绝，正确密钥重开及迁移版本保留", () => {
  const record = fixture();
  ctx.db.ingest([record]);
  expect(readFileSync(ctx.file).subarray(0, 16).toString()).not.toStartWith("SQLite format 3");
  expect(() => new HubDB(ctx.file, "wrong-key")).toThrow();
  const reopened = new HubDB(ctx.file, ctx.config.dbKey);
  try {
    expect(reopened.get(record.id)?.body).toBe(record.body);
    expect(reopened.db.pragma("user_version", { simple: true })).toBe(19);
  } finally { reopened.close(); }
});

test("逐条校验、id 和来源键幂等，不影响批内其他记录", () => {
  const a = fixture({ source: "mac.browser", source_ref: "visit-1" });
  const b = fixture();
  const result = ctx.db.ingest([a, a, fixture({ source: a.source, source_ref: a.source_ref }), { ...fixture(), kind: "span" }, b]);
  expect(result.accepted).toBe(2);
  expect(result.duplicates).toBe(2);
  expect(result.rejected).toHaveLength(1);
  expect(result.rejected[0]?.index).toBe(3);
  expect(ctx.db.get(b.id)?.t_received).toBeString();
  expect(ctx.db.ingest([a]).duplicates).toBe(1);
});

test("真实删除记录和全文索引，仅留无内容墓碑，双重身份不能重放", () => {
  const a = fixture({ title: "唯一删除标题", body: "删除秘密正文", source_ref: "synthetic-ref" });
  ctx.db.ingest([a]);
  expect(ctx.db.list(new URLSearchParams({ q: "删除" })).records).toHaveLength(1);
  expect(ctx.db.delete(a.id)).toBe(true);
  expect(ctx.db.get(a.id)).toBeNull();
  const decrypted = ctx.db.db.serialize();
  expect(decrypted.includes(Buffer.from(a.title))).toBe(false);
  expect(decrypted.includes(Buffer.from(a.body))).toBe(false);
  expect(ctx.db.list(new URLSearchParams({ q: "删除" })).records).toHaveLength(0);
  expect(ctx.db.db.prepare("SELECT count(*) n FROM records_fts").get()).toEqual({ n: 0 });
  const tombstone = ctx.db.db.prepare("SELECT * FROM tombstones").get() as Record<string, unknown>;
  expect(Object.keys(tombstone).sort()).toEqual(["content_hash", "deleted_at", "id", "source", "source_ref"]);
  expect(tombstone.content_hash).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.stringify(tombstone)).not.toContain(a.title);
  expect(ctx.db.ingest([{ ...a, source_ref: "new-ref" }, { ...a, id: ulid() }])).toEqual({ accepted: 0, duplicates: 2, rejected: [] });
  expect(ctx.db.delete(a.id)).toBe(false);
});

test("修正挂在原记录上，原文保持不变", () => {
  const original = fixture();
  const correction = fixture({ source: "manual.correction", corrects: original.id, body: "合成修正内容", capture: { method: "manual" } });
  ctx.db.ingest([original, correction]);
  expect(ctx.db.get(original.id)?.body).toBe(original.body);
  expect(ctx.db.get(original.id)?.corrections.map(r => r.id)).toEqual([correction.id]);
});

// 回归：删除原记录后修正记录曾残留（2026-11-08 验收发现）；修正是关于原记录的内容，必须一起真删。
test("删除原记录时连带删除其修正，修正也留墓碑且搜不到", () => {
  const original = fixture();
  const correction = fixture({ source: "manual.correction", corrects: original.id, body: "合成修正独有词汇", capture: { method: "manual" } });
  ctx.db.ingest([original, correction]);
  expect(ctx.db.delete(original.id)).toBe(true);
  expect(ctx.db.get(correction.id)).toBeNull();
  expect(ctx.db.list(new URLSearchParams({ q: "独有词汇" })).records).toHaveLength(0);
  expect(ctx.db.ingest([correction]).duplicates).toBe(1);
});

test("跨时区时间排序、同时间分页、所有过滤条件和默认正文隐藏", () => {
  const records = [
    fixture({ t_start: "2026-11-08T09:00:00+08:00", source: "mac.browser", source_ref: "filter-1" }),
    fixture({ t_start: "2026-11-08T02:00:00Z", source: "mac.browser", source_ref: "filter-2" }),
    fixture({ t_start: "2026-11-08T02:00:00Z", device: "tablet" }),
    fixture({ t_start: "2026-11-08T02:30:00Z" }),
  ];
  ctx.db.ingest(records);
  const ids: string[] = [];
  let cursor: string | null = null;
  do {
    const params = new URLSearchParams({ limit: "1", ...(cursor ? { cursor } : {}) });
    const page = ctx.db.list(params);
    expect(page.records[0]).not.toHaveProperty("body");
    ids.push(page.records[0]!.id!); cursor = page.next_cursor;
  } while (cursor);
  expect(ids).toEqual([...records].sort((a, b) => Date.parse(b.t_start) - Date.parse(a.t_start) || b.id.localeCompare(a.id)).map(r => r.id));
  const filtered = ctx.db.list(new URLSearchParams({ device: "mac", source: "mac.browser", from: "2026-11-08T10:00:00+08:00", to: "2026-11-08T02:15:00Z", body: "1" }));
  expect(filtered.records.map(r => r.id)).toEqual([records[1]!.id]);
  expect(filtered.records[0]?.body).toBe(records[1]?.body);
  const invalidParams: Record<string, string>[] = [{ limit: "0" }, { limit: "501" }, { cursor: "invalid" }, { from: "invalid" }];
  for (const params of invalidParams) expect(() => ctx.db.list(new URLSearchParams(params))).toThrow();
});

// 保留 00-storage 实验的全部 11 个查询，正文为合成 fixture。
const docs = [
  "下午和张三讨论晨港大屏的 mock 数据，决定换节点",
  "在 Cursor 里修改 harbor-mock 的 mock.ts，提交了 3 个文件",
  "微信项目群：明天上午十点开会，记得带上设计稿",
  "浏览 Graphiti 文档，了解双时态知识图谱",
];
const queries = ["节点", "大屏", "开会", "设计稿", "双时态", "mock", "harbor", "张三", "晨港大屏", "大屏的mock", "十点开会"];
for (const q of queries) test(`实验 bigram 查询：${q}`, () => {
  const records = docs.map(body => fixture({ body }));
  ctx.db.ingest(records);
  const actual = ctx.db.list(new URLSearchParams({ q })).records.map(r => r.id).sort();
  const expected = records.filter(r => r.body.replace(/\s/g, "").includes(q)).map(r => r.id).sort();
  expect(actual).toEqual(expected);
});

test("索引标题、单字 LIKE 回退、搜索引号和语法不报错", () => {
  const r = fixture({ title: "宇宙探测", body: "其他正文" });
  ctx.db.ingest([r]);
  for (const q of ["宇宙", "宇"]) expect(ctx.db.list(new URLSearchParams({ q })).records.map(r => r.id)).toEqual([r.id]);
  for (const q of ['"', "OR NOT", "*", "NEAR(宇宙)"]) expect(() => ctx.db.list(new URLSearchParams({ q }))).not.toThrow();
});

test("来源稳定键、修正目标和不可排序的日期逐条拒绝", () => {
  const invalid = [
    fixture({ source: "mac.browser" }), fixture({ source: "manual.correction" }),
    fixture({ t_start: "2016-12-31T23:59:60Z" }),
  ];
  const result = ctx.db.ingest([...invalid, fixture()]);
  expect(result.accepted).toBe(1);
  expect(result.rejected.map(r => r.index)).toEqual([0, 1, 2]);
});

// 两个进程都先读到旧版本，再同时继续，稳定覆盖旧版本快照竞争。
test("两个子进程并发迁移 v2，等锁后复读版本并跳过已完成迁移（10 次）", async () => {
  const script = fileURLToPath(new URL("./fixtures/migrate-worker.ts", import.meta.url));
  for (let round = 0; round < 10; round++) {
    removeProjectionSchema(ctx.db.db);
    ctx.db.db.exec("DROP TABLE speakers; DROP TABLE voice_embeddings; DROP TABLE voice_samples; DROP TABLE sample_requests; DROP TABLE audio_settings; DROP TABLE agent_reads; DROP TABLE distill_requests; ALTER TABLE threads DROP COLUMN domain; ALTER TABLE threads DROP COLUMN project_hint; DROP TABLE runtime_calls; PRAGMA user_version=2;");
    const gate = `${ctx.dir}/gate-${round}`;
    const children = [0, 1].map(index => Bun.spawn([process.execPath, script, ctx.file, ctx.config.dbKey, gate, String(index)], { stdout: "pipe", stderr: "pipe" }));
    try {
      const deadline = Date.now() + 10000;
      while (![0, 1].every(i => { try { return readFileSync(`${gate}-${i}`, "utf8") === "ready"; } catch { return false; } })) {
        if (Date.now() > deadline) throw new Error("迁移子进程未就绪");
        await Bun.sleep(10);
      }
      writeFileSync(gate, "go");
      const results = await Promise.all(children.map(async child => ({ code: await child.exited, error: await new Response(child.stderr).text(), output: await new Response(child.stdout).text() })));
      expect(results).toEqual([{ code: 0, error: "", output: "19\n" }, { code: 0, error: "", output: "19\n" }]);
      expect(ctx.db.db.pragma("user_version", { simple: true })).toBe(19);
      expect(ctx.db.db.pragma("table_info(threads)")).toEqual(expect.arrayContaining([expect.objectContaining({ name: "domain" }), expect.objectContaining({ name: "project_hint" })]));
      expect(ctx.db.db.pragma("table_info(agent_reads)")).toHaveLength(8);
      expect(ctx.db.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'agent_reads_%'").all()).toHaveLength(2);
    } finally {
      for (const child of children) child.kill();
      await Promise.all(children.map(child => child.exited));
    }
  }
}, 30000);

test("v8 用量升级到 v9：task 列可空，旧行不变，重开幂等", () => {
  removeProjectionSchema(ctx.db.db);
  ctx.db.db.exec("DROP INDEX llm_usage_last_digest; ALTER TABLE llm_usage DROP COLUMN task; DROP TABLE runtime_calls; PRAGMA user_version=8;");
  ctx.db.db.prepare("INSERT INTO llm_usage(id, tier, input_tokens, ok) VALUES(?,?,?,?)").run("legacy-usage", "hour", 123, 1);
  for (let i = 0; i < 2; i++) {
    const upgraded = new HubDB(ctx.file, ctx.config.dbKey);
    try {
      expect(upgraded.db.pragma("user_version", { simple: true })).toBe(19);
      expect((upgraded.db.pragma("table_info(llm_usage)") as { name: string; type: string }[]).filter(c => c.name === "task")).toMatchObject([{ name: "task", type: "TEXT" }]);
      expect(upgraded.db.prepare("SELECT id,tier,input_tokens,ok,task FROM llm_usage WHERE id=?").get("legacy-usage")).toEqual({ id: "legacy-usage", tier: "hour", input_tokens: 123, ok: 1, task: null });
    } finally { upgraded.close(); }
  }
});

test("v9 声纹升级 v10：mic 列按现有声纹回填，重开及已有列幂等", () => {
  const audio = new AudioStore(ctx.db);
  const add = (ref: string, track: string, axis: number) => {
    const centroid = Array<number>(512).fill(0); centroid[axis] = 1;
    return audio.embeddings({ device: "mac", conversation_ref: ref,
      t_start: "2026-11-12T01:00:00Z", t_end: "2026-11-12T01:03:00Z",
      speakers: [{ local: "S1", track, seconds: 10, centroid }] }).speakers[0]!.speaker_id;
  };
  const mic = add("legacy-mic", "mic", 0), sys = add("legacy-sys", "sys", 2);
  add("legacy-mixed", "sys", 0);
  // 还原 v9 结构，保留真实声纹行供升级回填。
  if ((ctx.db.db.pragma("table_info(speakers)") as { name: string }[]).some(c => c.name === "mic")) {
    ctx.db.db.exec("ALTER TABLE speakers DROP COLUMN mic;");
  }
  removeProjectionSchema(ctx.db.db);
  ctx.db.db.exec("DROP TABLE runtime_calls; PRAGMA user_version=9;");
  for (let i = 0; i < 3; i++) {
    const upgraded = new HubDB(ctx.file, ctx.config.dbKey);
    try {
      expect(upgraded.db.pragma("user_version", { simple: true })).toBe(19);
      expect((upgraded.db.pragma("table_info(speakers)") as { name: string }[]).filter(c => c.name === "mic"))
        .toMatchObject([{ name: "mic", type: "INTEGER", notnull: 1, dflt_value: "0" }]);
      expect(upgraded.db.prepare("SELECT mic FROM speakers WHERE id=?").get(mic)).toEqual({ mic: 1 });
      expect(upgraded.db.prepare("SELECT mic FROM speakers WHERE id=?").get(sys)).toEqual({ mic: 0 });
      // 已有列但版本号尚旧时也能迁移；声纹清理后重开不能丢掉 mic。
      upgraded.db.prepare("DELETE FROM voice_embeddings WHERE track='mic'").run();
      if (i === 0) { removeProjectionSchema(upgraded.db); upgraded.db.exec("DROP TABLE runtime_calls; PRAGMA user_version=9;"); }
    } finally { upgraded.close(); }
  }
});

test("设备先删了还没送到的记录，之后那条记录再到达也不会入库", () => {
  const record = fixture({ device: "android-abcd2345", source: "android.audio", source_ref: "audio:fixture-late" });
  expect(ctx.db.deleteMany([record.id], "android-abcd2345")).toBe(0);
  expect(ctx.db.ingest([record], "android-abcd2345")).toMatchObject({ accepted: 0, duplicates: 1 });
  expect(ctx.db.get(record.id)).toBeFalsy();
  // 本机删除（不带设备）不留这种墓碑，只删已有记录。
  const other = fixture({ source: "manual.note" });
  expect(ctx.db.deleteMany([other.id])).toBe(0);
  expect(ctx.db.ingest([other])).toMatchObject({ accepted: 1 });
});

test("v14 迁移保留 Android 身份并索引已有整理，投影写入失败时原文删除一并回滚", () => {
  const ctx = setup();
  try {
    const record = fixture();
    const date = record.t_start.slice(0, 10);
    ctx.db.ingest([record]);
    ctx.db.db.prepare("INSERT INTO days(date,brief) VALUES(?,?)").run(date, "合成日历");
    ctx.db.db.exec("INSERT INTO devices(id,name,platform,public_key,paired_at,last_seen) VALUES ('android-abcd2345','测试手机','android',X'00','2026-11-23','2026-11-23');");
    removeProjectionSchema(ctx.db.db);
    ctx.db.db.pragma("user_version=14");
    ctx.db.close();

    const upgraded = new HubDB(ctx.file, ctx.config.dbKey);
    try {
      expect(upgraded.db.pragma("user_version", { simple: true })).toBe(19);
      expect(existsSync(ctx.file + ".migration-v14.bak")).toBe(false);
      expect(upgraded.db.prepare("SELECT role,projection_cursor,projection_epoch FROM devices").get())
        .toEqual({ role: "collect", projection_cursor: 0, projection_epoch: 0 });
      const index = upgraded.db.prepare("SELECT seq,kind,entity_id,rev FROM projection_changes ORDER BY seq");
      const before = index.all();
      expect(before).toContainEqual(expect.objectContaining({ kind: "day", entity_id: date }));
      upgraded.db.exec(`CREATE TRIGGER fail_projection_withdrawal BEFORE INSERT ON projection_changes
        WHEN NEW.kind='record_gone' BEGIN SELECT RAISE(ABORT,'test rollback'); END;`);
      expect(() => upgraded.delete(record.id)).toThrow("test rollback");
      expect(upgraded.get(record.id)?.body).toBe(record.body);
      expect(index.all()).toEqual(before);
    } finally { upgraded.close(); }
  } finally { ctx.cleanup(); }
});

test("v16 → v17 保留已配对设备和历史 Mac 记录，默认仍是远程设备", () => {
  const ctx = setup();
  try {
    const row = fixture();
    ctx.db.ingest([row]);
    ctx.db.db.exec(`
      ALTER TABLE devices DROP COLUMN bootstrap_agent_id;
      ALTER TABLE devices DROP COLUMN local_only;
      INSERT INTO devices(id,name,platform,public_key,paired_at,last_seen,role)
      VALUES ('mac-abcd2345','测试 Mac','mac',X'00','2026-11-23','2026-11-23','admin');
      DROP TABLE security_event_acknowledgements;
      ALTER TABLE security_audit DROP COLUMN remote_actor;
      PRAGMA user_version=16;
    `);
    ctx.db.close();
    const migrated = new HubDB(ctx.file, ctx.config.dbKey);
    try {
      expect(migrated.db.pragma("user_version", { simple: true })).toBe(19);
      expect(migrated.db.prepare("SELECT id,role,local_only,bootstrap_agent_id FROM devices").get()).toEqual({
        id: "mac-abcd2345", role: "admin", local_only: 0, bootstrap_agent_id: null,
      });
      expect(migrated.get(row.id)?.device).toBe("mac");
    } finally { migrated.close(); }
  } finally { ctx.cleanup(); }
});

test("历史设备筛选 mac 同时匹配新旧 Mac ID，完整 ID 仍精确匹配", () => {
  const records = ["mac", "mac-abcd2345", "mac-bcde3456", "android-abcd2345", "mac-abcd0123"].map(device => fixture({ device }));
  expect(ctx.db.ingest(records).accepted).toBe(records.length);
  const ids = (device: string) => ctx.db.list(new URLSearchParams({ device })).records.map(row => row.id).sort();
  expect(ids("mac")).toEqual(records.slice(0, 3).map(row => row.id).sort());
  expect(ids("mac-abcd2345")).toEqual([records[1]!.id]);
  expect(ids("android-abcd2345")).toEqual([records[3]!.id]);
});

test("v17 安全审计迁移后只提示可识别的远程事件", () => {
  const ctx = setup();
  try {
    const at = new Date().toISOString();
    ctx.db.db.exec(`
      DROP TABLE security_event_acknowledgements;
      ALTER TABLE security_audit DROP COLUMN remote_actor;
      PRAGMA user_version=17;
    `);
    const device = ctx.db.db.prepare(`INSERT INTO devices(id,name,platform,public_key,paired_at,last_seen,role,local_only)
      VALUES (?, '测试设备', 'mac', X'00', ?, ?, 'admin', ?)`);
    device.run("mac-local", at, at, 1);
    device.run("mac-remote", at, at, 0);
    const event = ctx.db.db.prepare("INSERT INTO security_audit(id,at,actor_device,action,target,ok,detail_code) VALUES (?,?,?,?,?,1,?)");
    event.run("paired", at, null, "pair.complete", "mac-remote", "admin");
    event.run("remote", at, "mac-remote", "key.set", null, null);
    event.run("local", at, "mac-local", "key.set", null, null);
    event.run("cli", at, null, "device.role_change", null, null);
    ctx.db.close();

    const upgraded = new HubDB(ctx.file, ctx.config.dbKey);
    try {
      expect(upgraded.db.pragma("user_version", { simple: true })).toBe(19);
      expect(upgraded.db.prepare("SELECT id, actor_device FROM security_audit WHERE remote_actor=1 ORDER BY id").all()).toEqual([
        { id: "paired", actor_device: "mac-remote" }, { id: "remote", actor_device: "mac-remote" },
      ]);
      expect(upgraded.db.prepare("SELECT * FROM security_event_acknowledgements").all()).toEqual([]);
    } finally { upgraded.close(); }
  } finally { ctx.cleanup(); }
});
