import { fileURLToPath } from "node:url";
import { expect, spyOn, test } from "bun:test";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { copyFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HubDB, openHistoryReadOnly } from "../src/db.ts";
import { createHandler } from "../src/server.ts";
import { AgentReads } from "../src/agent.ts";
import { enqueueAgentAudit } from "../src/agent-audit.ts";
import { Projection } from "../src/devices/projection.ts";
import { DistillStore } from "../src/distill/store.ts";
import { reconcileHistory } from "../src/history-reconcile.ts";
import { localDateString } from "../src/local-date.ts";
import { setup, fixture } from "./helpers.ts";
import { ulid } from "../../packages/record/index.ts";

test("重开数据库时丢弃坏审计暂存，恢复真实子进程的加密暂存且不重复入库", async () => {
  const ctx = setup(), original = fixture(); ctx.db.ingest([original]);
  const child = Bun.spawn([process.execPath, "-e", `
    import {HubDB} from './hub/src/db.ts'; import {AgentReads} from './hub/src/agent.ts';
    const db=new HubDB(process.env.PROBE_DB!,process.env.PROBE_KEY!);
    console.log('ready'); await Bun.stdin.text();
    const r=await new AgentReads(db).handle('search',new URLSearchParams({tool:'codex',source:'mac.screen'}));
    console.log(JSON.stringify({status:r.status,hasRecord:(await r.text()).includes(process.env.PROBE_RECORD!)}));
    process.exit(0);
  `], { cwd: fileURLToPath(new URL("../../", import.meta.url)), env: { ...process.env, PROBE_DB: ctx.file, PROBE_KEY: ctx.config.dbKey, PROBE_RECORD: original.id }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const reader = child.stdout.getReader();
  try {
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("ready");
    ctx.db.db.exec("BEGIN IMMEDIATE"); child.stdin.write("go"); child.stdin.end();
    let output = "";
    for (;;) { const r = await reader.read(); if (r.done) break; output += new TextDecoder().decode(r.value); }
    expect(await child.exited).toBe(0);
    expect(JSON.parse(output)).toEqual({ status: 200, hasRecord: true });
    ctx.db.db.exec("ROLLBACK");
    const pending = `${ctx.file}.audit-pending`;
    const files = readdirSync(pending).filter(f => f.endsWith(".enc"));
    expect(files).toHaveLength(1);
    expect(readFileSync(join(pending, files[0]!)).includes(Buffer.from(original.id))).toBe(false);
    writeFileSync(join(pending, `${ulid()}.enc`), Buffer.alloc(3));
    writeFileSync(join(pending, `${ulid()}.enc`), Buffer.alloc(100));
    const key = createHash("sha256").update("record-anything:agent-audit:v1\0").update(ctx.config.dbKey).digest();
    const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, iv);
    const invalid = Buffer.concat([cipher.update("{synthetic-invalid-json"), cipher.final()]);
    writeFileSync(join(pending, `${ulid()}.enc`), Buffer.concat([iv, cipher.getAuthTag(), invalid]));
    const diagnostics = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (let i = 0; i < 2; i++) {
        const recovered = new HubDB(ctx.file, ctx.config.dbKey);
        try { expect(recovered.db.prepare("SELECT COUNT(*) n FROM agent_reads").get()).toEqual({ n: 1 }); }
        finally { recovered.close(); }
      }
      expect(readdirSync(pending)).toEqual([]);
      expect(diagnostics.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
        { location: "audit.restore", name: "Error", code: "audit_pending_corrupt", count: 3 },
      ]);
    } finally { diagnostics.mockRestore(); }
  } finally {
    child.kill(); await child.exited; if (ctx.db.db.inTransaction) ctx.db.db.exec("ROLLBACK"); ctx.cleanup();
  }
});

test("加密审计也不能写入时，不向 Agent 返回未经审计的内容", async () => {
  const ctx = setup(), r = fixture(); ctx.db.ingest([r]);
  try {
    writeFileSync(`${ctx.file}.audit-pending`, "synthetic blocking file");
    const handler = createHandler({ db: ctx.db, token: ctx.config.token });
    const response = await handler(new Request("http://127.0.0.1:47823/v1/agent/search?tool=codex&source=mac.screen", { headers: { host: "127.0.0.1:47823", authorization: `Bearer ${ctx.config.token}` } }));
    expect(response.status).toBe(500); expect(await response.text()).not.toContain(r.body);
  } finally { ctx.cleanup(); }
});

test("检索词横跨审计长度边界时，落盘前应先识别完整凭据", async () => {
  const ctx = setup(), reads = new AgentReads(ctx.db);
  try {
    const syntheticToken = "A1b2".repeat(6);
    const prefix = "测".repeat(180) + " Bearer ";
    const q = prefix + syntheticToken + " 额外搜索文字";
    expect((await reads.handle("search", new URLSearchParams({ tool: "codex", q }))).status).toBe(200);
    const args = reads.audit(new URLSearchParams()).reads[0]!.args;
    expect(args).toMatchObject({ record_result_count: 0, q_length: q.length, q: prefix + "[已脱敏:Bearer]" });
  } finally { ctx.cleanup(); }
});

test("审计接口到期即隐藏检索词，保留参数和未到期的检索词", async () => {
  const ctx = setup(), reads = new AgentReads(ctx.db);
  try {
    for (const tool of ["old", "fresh"]) {
      const query = new URLSearchParams({ tool, q: "合成检索", session: "synthetic-session" });
      expect((await reads.handle("search", query)).status).toBe(200);
    }
    const now = Date.now();
    ctx.db.db.prepare("UPDATE agent_reads SET at=? WHERE tool='old'")
      .run(new Date(now - 7 * 86_400_000).toISOString());
    const time = spyOn(Date, "now").mockReturnValue(now);
    try {
      const handler = createHandler({ db: ctx.db, token: ctx.config.token });
      const response = await handler(new Request("http://127.0.0.1:47823/v1/audit", {
        headers: { host: "127.0.0.1:47823", authorization: `Bearer ${ctx.config.token}` },
      }));
      expect(response.status).toBe(200);
      const audit = (await response.json()).reads;
      expect(audit.find((row: { tool: string }) => row.tool === "old").args)
        .toEqual({ record_result_count: 0, q_length: 4, session: "synthetic-session", response_tokens_est: expect.any(Number) });
      expect(audit.find((row: { tool: string }) => row.tool === "fresh").args)
        .toEqual({ record_result_count: 0, q_length: 4, session: "synthetic-session", q: "合成检索", response_tokens_est: expect.any(Number) });
    } finally { time.mockRestore(); }
  } finally { ctx.cleanup(); }
});

test("另一个后台连接重放已缓存的待写审计时，不恢复真删前的检索词", async () => {
  const ctx = setup(), r = fixture(); ctx.db.ingest([r]);
  const output = spyOn(console, "error").mockImplementation(() => {});
  let other: HubDB | undefined;
  try {
    ctx.db.db.exec("CREATE TRIGGER reject_audit BEFORE INSERT ON agent_reads BEGIN SELECT RAISE(ABORT,'synthetic'); END");
    const reads = new AgentReads(ctx.db);
    const search = new URLSearchParams({ tool: "codex", q: "合成检索", session: "synthetic-session" });
    expect((await reads.handle("search", search)).status).toBe(200);
    expect(readdirSync(`${ctx.file}.audit-pending`).filter(f => f.endsWith(".enc"))).toHaveLength(1);
    other = new HubDB(ctx.file, ctx.config.dbKey);
    expect(ctx.db.delete(r.id)).toBe(true);
    ctx.db.db.exec("DROP TRIGGER reject_audit");
    const audit = new AgentReads(other).audit(new URLSearchParams()).reads;
    expect(audit).toHaveLength(1);
    expect(audit[0]!.args).toMatchObject({ record_result_count: 0, q_length: 4, session: "synthetic-session" });
    expect(audit[0]!.args).not.toHaveProperty("q");
  } finally {
    other?.close();
    ctx.cleanup();
    output.mockRestore();
  }
});

test("encrypted v19 audit upgrade and replay preserve pinned reads across alias deletion and rollback", async () => {
  const ctx = setup();
  const root = fixture({ source: "manual.note" });
  const alias = fixture({ source: "manual.correction", corrects: root.id });
  const nested = fixture({ source: "manual.correction", corrects: alias.id, sensitivity: "private" });
  const gone = fixture({ source: "manual.note" });
  let reader: HubDB | undefined;
  try {
    expect(ctx.db.ingest([root, alias, nested, gone]).accepted).toBe(4);
    const digest = (r: typeof root) => createHash("sha256").update(JSON.stringify([r.title, r.body])).digest("hex");
    expect(ctx.db.delete(gone.id)).toBe(true);
    ctx.db.db.exec(`
      DROP TRIGGER agent_read_version_insert;
      DROP TRIGGER agent_read_version_delete;
      DROP TABLE agent_read_versions;
      CREATE TABLE agent_read_versions(audit_id TEXT NOT NULL,result_id TEXT NOT NULL,version_id TEXT NOT NULL,
        content_hash TEXT NOT NULL,PRIMARY KEY(audit_id,result_id));
      CREATE TRIGGER agent_read_version_insert AFTER INSERT ON agent_reads
        WHEN json_type(new.args,'$.result_versions')='array' BEGIN
        INSERT INTO agent_read_versions
          SELECT new.id,v.value->>'result_id',r.id,v.value->>'content_hash'
          FROM json_each(new.args,'$.result_versions') v JOIN records r ON r.id=v.value->>'version_id';
        UPDATE agent_reads SET args=json_remove(args,'$.result_versions') WHERE id=new.id;
      END;
      CREATE TRIGGER agent_read_version_delete AFTER DELETE ON records BEGIN
        DELETE FROM agent_read_versions WHERE version_id=old.id OR result_id=old.id;
      END;
      DELETE FROM distill_state WHERE k='nested_correction_withdrawal';
    `);
    const store = new DistillStore(ctx.db);
    const date = localDateString(Date.parse(root.t_start));
    store.upsertDay({ date, brief: "Legacy synthetic stale brief", needs_regen: 0 });
    const pinned = ulid(), orphanResult = ulid(), orphanVersion = ulid();
    const add = ctx.db.db.prepare("INSERT INTO agent_reads VALUES(?,?,?,?,?,?,?,?)");
    const version = ctx.db.db.prepare("INSERT INTO agent_read_versions VALUES(?,?,?,?)");
    for (const [audit, requested, read] of [[pinned, alias, root], [orphanResult, gone, root], [orphanVersion, gone, gone]] as const) {
      add.run(audit, new Date().toISOString(), "legacy", "get",
        JSON.stringify({ level: "detail", target_kind: "record", versioned_results: true }), JSON.stringify([requested.id]), 100, 1);
      version.run(audit, requested.id, read.id, digest(read));
    }
    ctx.db.close();
    expect(readFileSync(ctx.file).subarray(0, 16).toString()).not.toBe("SQLite format 3\0");

    const frozen = join(ctx.dir, "frozen.db");
    copyFileSync(ctx.file, frozen);
    expect(reconcileHistory(frozen, ctx.config.dbKey, [{ id: alias.id, kind: "deleted" }]))
      .toEqual({ items: [{ id: alias.id, status: "applied" }] });
    const backup = openHistoryReadOnly(frozen, ctx.config.dbKey);
    try {
      expect(backup.prepare("SELECT result_id,version_id FROM agent_read_versions WHERE audit_id=?").get(pinned))
        .toEqual({ result_id: root.id, version_id: root.id });
      expect((backup.pragma("table_info(agent_read_versions)") as { name: string; pk: number }[])
        .find(c => c.name === "version_id")?.pk).toBe(0);
    } finally { backup.close(); }

    ctx.db = new HubDB(ctx.file, ctx.config.dbKey);
    const versions = () => ctx.db.db.prepare("SELECT * FROM agent_read_versions ORDER BY audit_id").all();
    expect(ctx.db.db.pragma("user_version", { simple: true })).toBe(19);
    expect(new DistillStore(ctx.db).day(date)).toMatchObject({ brief: null, needs_regen: 1 });
    expect(versions()).toEqual([pinned, orphanResult].sort().map(audit_id => ({
      audit_id, result_id: root.id, version_id: root.id, content_hash: digest(root),
    })));
    expect(() => ctx.db.db.transaction(() => {
      expect(ctx.db.deleteMany([alias.id])).toBe(2);
      throw new Error("synthetic rollback");
    })()).toThrow("synthetic rollback");
    expect(ctx.db.effective(root.id)?.id).toBe(nested.id);
    expect(versions()).toHaveLength(2);

    // An already-running old reader can still spool the request alias. Replay after the write lock drops.
    reader = new HubDB(ctx.file, ctx.config.dbKey);
    const survivingRead = ulid(), deletedRead = ulid();
    ctx.db.db.exec("BEGIN IMMEDIATE");
    for (const [audit, read] of [[survivingRead, root], [deletedRead, nested]] as const) {
      enqueueAgentAudit(reader, [audit, new Date().toISOString(), "queued", "get",
        JSON.stringify({ level: "detail", versioned_results: true,
          result_versions: [{ result_id: alias.id, version_id: read.id, content_hash: digest(read) }] }),
        JSON.stringify([alias.id, read.id]), 100, 1]);
    }
    expect(readdirSync(ctx.file + ".audit-pending")).toHaveLength(2);
    expect(ctx.db.deleteMany([alias.id])).toBe(2);
    expect(new AgentReads(ctx.db).audit(new URLSearchParams({ tool: "queued" })).reads).toEqual([]);
    expect(readdirSync(ctx.file + ".audit-pending")).toHaveLength(2);
    reader.close();
    ctx.db.db.exec("COMMIT");
    ctx.db.close();
    ctx.db = new HubDB(ctx.file, ctx.config.dbKey);
    expect(versions()).toEqual([pinned, orphanResult, survivingRead].sort().map(audit_id => ({
      audit_id, result_id: root.id, version_id: root.id, content_hash: digest(root),
    })));
    expect(readdirSync(ctx.file + ".audit-pending")).toEqual([]);
    expect(new Projection(ctx.db, Date.now()).recordAgentReads(root.id, {}).reads).toHaveLength(3);
    expect(ctx.db.db.prepare("SELECT count(*) AS count FROM agent_reads").get()).toEqual({ count: 5 });
    expect(ctx.db.db.prepare("SELECT count(*) AS count FROM tombstones").get()).toEqual({ count: 3 });
    expect(ctx.db.delete(root.id)).toBe(true);
    expect(versions()).toEqual([]);
    expect(ctx.db.db.pragma("integrity_check", { simple: true })).toBe("ok");
  } finally {
    if (ctx.db.db.open && ctx.db.db.inTransaction) ctx.db.db.exec("ROLLBACK");
    reader?.close();
    ctx.cleanup();
  }
});
