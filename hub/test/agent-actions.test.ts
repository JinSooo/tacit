import { afterEach, beforeEach, expect, test } from "bun:test";
import { ulid } from "../../packages/record/index.ts";
import { agentAction } from "../src/agent-actions.ts";
import { agentOperation } from "../src/agent-device.ts";
import { agentActions, agentReads, type AgentAction } from "../src/agent-operations.ts";
import { AgentReads } from "../src/agent.ts";
import { fitsResponse } from "../src/agent-response.ts";
import { expireAuditQueries } from "../src/agent-audit.ts";
import { operationAccess } from "../src/devices/permissions.ts";
import { createHandler } from "../src/server.ts";
import { hubStatus } from "../src/status.ts";
import { fixture, setup } from "./helpers.ts";

const device = "agent-aaaaaaaa";
let ctx: ReturnType<typeof setup>, reads: AgentReads;
beforeEach(() => { ctx = setup(); reads = new AgentReads(ctx.db); });
afterEach(() => ctx.cleanup());

const act = (kind: AgentAction, input: object, now?: number) =>
  agentAction(reads, kind, new URLSearchParams({ tool: "codex", cwd: "/synthetic/ledger" }), input, device, now).body as Record<string, any>;
const audit = () => reads.audit(new URLSearchParams({ limit: "100" })).reads;

/** A task whose one source is public or private. */
function task(id: string, title: string, sensitivity: "normal" | "private" = "normal", project = "ledger") {
  const record = fixture({ source: "manual.note", title, body: `${title}的合成依据`, sensitivity });
  ctx.db.ingest([record]);
  reads.store.upsertProject({ id: project, name: "枫叶账本", keys: { repos: ["/synthetic/" + project], hosts: [], chats: [] } });
  reads.store.upsertThread({ id, project_id: project, title, brief: `${title}进行中`, domain: "work", status: "active" });
  const frame = ulid(), at = Date.parse(record.t_start);
  reads.store.createFrame({ id: frame, key: "manual:fixture", record_ids: [record.id], t_start_ms: at, t_end_ms: at,
    chars: record.body.length, private: Number(sensitivity === "private"), status: "new" });
  reads.store.assign(frame, id, "user", 1);
  return record;
}

test("an AI tool identity reaches its own operations and nothing that deletes, shares or configures", () => {
  for (const kind of [...agentReads, ...agentActions, "append", "audit_sync"]) {
    expect([kind, operationAccess("agent", "agent." + kind)]).toEqual([kind, "allow"]);
    expect([kind, operationAccess("view", "agent." + kind)]).toEqual([kind, "deny"]);
  }
  for (const op of ["delete", "ingest", "privacy.forget", "privacy.forget.preview", "segment.correct", "segment.delete", "segment.exclude",
    "project.merge", "project.remove", "project.rename", "thread.status", "facts.create", "facts.detach", "pending.resolve", "records.create",
    "settings.general.put", "settings.models.put", "settings.keys.put", "devices.remove", "devices.role.update", "audio.purge", "distill.request"]) {
    expect([op, operationAccess("agent", op)]).toEqual([op, "deny"]);
  }
});

test("the local AI token changes a task over HTTP and is refused everywhere else", async () => {
  task("t", "核对九月流水");
  const handler = createHandler({ db: ctx.db, token: "admin-secret", agentToken: "agent-secret", port: 47900, settings: { dataDir: ctx.dir, env: {} } });
  const send = async (method: string, path: string, body?: object) => {
    const response = await handler(new Request(`http://127.0.0.1:47900${path}`, { method,
      headers: { host: "127.0.0.1:47900", Authorization: "Bearer agent-secret" }, ...(body ? { body: JSON.stringify(body) } : {}) }));
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  expect(await send("POST", "/v1/agent/task_status?tool=codex", { id: "t", status: "done" }))
    .toMatchObject({ status: 200, body: { result: "changed", before: "active", after: "done" } });
  expect((await send("GET", "/v1/agent/status?tool=codex")).status).toBe(200);
  expect((await send("POST", "/v1/agent/task_status?tool=codex", { id: "t", status: "deleted" })).status).toBe(400);
  for (const [method, path] of [["PATCH", "/v1/threads/t"], ["DELETE", "/v1/projects/ledger"], ["PATCH", "/v1/projects/ledger"], ["DELETE", "/v1/records"],
    ["POST", "/v1/privacy/forget"], ["GET", "/v1/status"], ["PUT", "/v1/settings/general"], ["GET", "/v1/agent/task_status"], ["POST", "/v1/agent/search"]] as const) {
    expect([path, (await send(method, path, method === "GET" ? undefined : { status: "active" })).status]).toEqual([path, 403]);
  }
  expect(reads.store.thread("t")!.status).toBe("done");
});

test("finishing a task can be taken back, and both changes leave a trace with the result", () => {
  task("t", "核对九月流水");
  const before = reads.store.thread("t");
  expect(act("task_status", { id: "t", status: "done" })).toEqual({ result: "changed", task: { id: "t", title: "核对九月流水" }, before: "active", after: "done" });
  expect(act("task_status", { id: "t", status: "done" })).toMatchObject({ result: "unchanged", before: "done" });
  expect(act("task_status", { id: "t", status: "active" })).toMatchObject({ result: "changed", before: "done", after: "active" });
  expect(reads.store.thread("t")).toEqual({ ...before!, needs_regen: 1 });
  expect(audit().map(({ kind, tool, ok, args, result_ids }) => ({ kind, tool, ok, result: args.result, before: args.before, cwd: args.cwd, result_ids }))).toEqual([
    { kind: "task_status", tool: "codex", ok: 1, result: "changed", before: "done", cwd: "/synthetic/ledger", result_ids: ["t"] },
    { kind: "task_status", tool: "codex", ok: 1, result: "unchanged", before: "done", cwd: "/synthetic/ledger", result_ids: ["t"] },
    { kind: "task_status", tool: "codex", ok: 1, result: "changed", before: "active", cwd: "/synthetic/ledger", result_ids: ["t"] },
  ]);
  // Changing something is not a query. The app counts these separately from "AI looked things up N times today".
  expect(hubStatus(ctx.db, { port: null }).agent_reads_today).toBe(0);
});

test("what an AI tool cannot read it cannot change, and the refusal names nothing", () => {
  task("secret", "筹备惊喜聚会", "private", "party");
  for (const [kind, input] of [["task_status", { id: "secret", status: "done" }], ["project_rename", { id: "party", name: "公开的名字" }]] as const) {
    expect(act(kind, input)).toEqual({ result: "private" });
  }
  expect(act("task_status", { id: "missing", status: "done" })).toEqual({ result: "not_found" });
  expect(act("project_rename", { id: "missing", name: "新名字" })).toEqual({ result: "not_found" });
  expect(reads.store.thread("secret")!.status).toBe("active");
  expect(reads.store.project("party")!.name).toBe("枫叶账本");
  const rows = audit();
  expect(rows.map(row => row.ok)).toEqual([0, 0, 0, 0]);
  expect(JSON.stringify(rows)).not.toContain("惊喜");
  expect(JSON.stringify(rows)).not.toContain("枫叶账本");
});

test("the unfinished list leaves out private, finished and archived tasks, and names only projects AI tools may see", () => {
  const list = (input: object = {}) => {
    const result = agentOperation(reads, device, "tasks", { tool: "codex", session: "s", cwd: "/synthetic/ledger", ...input });
    expect(result.status).toBe(200);
    return result.body as { tasks: { id: string; project?: { id: string; name: string } }[]; total: number; notice: string };
  };
  const ids = (input?: object) => list(input).tasks.map(task => task.id).sort();
  for (const id of ["open", "done", "old", "home"]) task(id, `合成事项${id}`);
  reads.store.setThreadStatus("done", "done");
  reads.store.upsertThread({ ...reads.store.thread("old")!, status: "archived" });
  reads.store.upsertThread({ ...reads.store.thread("home")!, domain: "life" });
  // Neither get nor project would name this project: it holds a private task, and the public one has been quiet for days.
  task("secret", "筹备惊喜聚会", "private", "party");
  task("shared", "订蛋糕", "normal", "party");
  reads.store.upsertThread({ ...reads.store.thread("shared")!, status: "paused", last_ms: Date.now() - 5 * 86_400_000 });
  expect(ids({ scope: "project" })).toEqual(["open"]);
  expect(ids()).toEqual(["home", "open", "shared"]);
  const all = list();
  expect(all.total).toBe(3);
  expect(all.tasks.find(task => task.id === "open")!.project).toEqual({ id: "ledger", name: "枫叶账本" });
  expect(all.tasks.find(task => task.id === "shared")).not.toHaveProperty("project");
  expect(JSON.stringify(all)).not.toContain("惊喜");
  expect(list({ cwd: "/synthetic/elsewhere", scope: "project" })).toMatchObject({ tasks: [], total: 0, notice: expect.stringContaining("No Tacit project matches") });
  for (const input of [{ limit: 0 }, { cursor: "bogus" }]) expect(() => list(input)).toThrow();
  expect(audit()[0]).toMatchObject({ kind: "tasks", tool: "codex", ok: 1, result_ids: [], args: { cwd: "/synthetic/elsewhere" } });
  // Unlike a change, this reads what the user did.
  expect(hubStatus(ctx.db, { port: null }).agent_reads_today).toBeGreaterThan(0);
});

test("a task page reads titles only for that page and counts all visible entries past the last cursor", () => {
  const sql = ctx.db.db;
  sql.transaction(() => {
    for (let i = 0; i < 30; i++) {
      reads.store.upsertThread({ id: "item-" + String(i).padStart(2, "0"), title: "合成展览 " + i,
        status: i % 2 ? "paused" : "active", last_ms: i > 20 ? 10 : undefined });
    }
  })();
  let materialized = 0;
  sql.function("read_title", title => { materialized++; return title; });
  sql.exec("CREATE TEMP VIEW threads AS SELECT read_title(title) AS title,* FROM main.threads");
  const page = (cursor?: string) => agentOperation(reads, device, "tasks", {
    tool: "codex", limit: "2", ...(cursor && { cursor }),
  }).body as { total: number; tasks: { id: string }[]; next_cursor: string | null };
  const first = page(), second = page(first.next_cursor!);
  expect(first.tasks.map(t => t.id)).toEqual(["item-29", "item-28"]);
  expect(second.tasks.map(t => t.id)).toEqual(["item-27", "item-26"]);
  expect(page(Buffer.from(JSON.stringify([0, "item-00"])).toString("base64url")))
    .toMatchObject({ tasks: [], total: 30, next_cursor: null });
  expect(materialized).toBe(4);
});

test("a long list of unfinished tasks comes in pages that fit, without losing or repeating one", () => {
  task("first", "合成事项");
  const { title: _, ...base } = reads.store.thread("first")!;
  ctx.db.db.transaction(() => {
    const now = Date.now();
    for (let n = 0; n < 120; n++) reads.store.upsertThread({ ...base, id: `t${n}`, title: `第${n}件 ${"长标题".repeat(40)}`,
      brief: "进展很长。".repeat(80), last_ms: now - Math.floor(n / 3) * 60_000 });
  })();
  const seen: string[] = [];
  let cursor: string | null = null, pages = 0;
  do {
    const { body } = agentOperation(reads, device, "tasks", { tool: "codex", limit: "100", ...(cursor && { cursor }) });
    const page = body as { tasks: { id: string }[]; total: number; next_cursor: string | null };
    expect(fitsResponse(page)).toBe(true);
    expect(page.total).toBe(121);
    seen.push(...page.tasks.map(task => task.id));
    cursor = page.next_cursor;
    pages++;
  } while (cursor);
  expect(pages).toBeGreaterThan(1);
  expect(seen).toHaveLength(121);
  expect(new Set(seen).size).toBe(121);
});

test("a renamed project keeps its old name in the trace for a week, or until a record is deleted", () => {
  const source = task("t", "核对九月流水"), now = Date.now();
  const rename = (name: string, at = now) => act("project_rename", { id: "ledger", name }, at);
  expect(rename("  秋季对账 ")).toEqual({ result: "changed", project: { id: "ledger", name: "秋季对账" }, before: "枫叶账本", after: "秋季对账" });
  expect(rename("秋季对账")).toMatchObject({ result: "unchanged" });
  expect(rename("枫叶账本")).toMatchObject({ result: "changed", before: "秋季对账" });
  expect(reads.store.project("ledger")!.name).toBe("枫叶账本");
  expect(() => rename("名".repeat(61))).toThrow("项目名须为 1–60 字");
  const names = () => audit().filter(row => row.kind === "project_rename" && row.args.result === "changed").map(row => row.args.before_name ?? null);
  expect(names()).toEqual(["秋季对账", "枫叶账本"]);
  expireAuditQueries(ctx.db, now + 8 * 86_400_000);
  expect(names()).toEqual([null, null]);
  rename("秋季对账");
  expect(names()).toEqual(["枫叶账本", null, null]);
  ctx.db.deleteMany([source.id]);
  expect(names()).toEqual([null, null, null]);
});

test("a runaway tool stops after twenty changes in ten minutes, and repeats do not use them up", () => {
  task("t", "核对九月流水");
  const start = Date.now() - 60_000, flip = (n: number, at: number) => act("task_status", { id: "t", status: n % 2 ? "active" : "done" }, at);
  for (let n = 0; n < 20; n++) {
    expect(flip(n, start + n * 1000)).toMatchObject({ result: "changed" });
    expect(flip(n, start + n * 1000)).toMatchObject({ result: "unchanged" });
  }
  expect(flip(0, start + 30_000)).toEqual({ result: "limited", retry_after_s: 570 });
  expect(act("project_rename", { id: "ledger", name: "秋季对账" }, start + 30_000)).toMatchObject({ result: "limited" });
  expect(reads.store.thread("t")!.status).toBe("active");
  // Stopping the recording must still work then.
  expect(act("pause", { until: "hour" }, start + 30_000)).toEqual({ result: "requested" });
  expect(() => act("pause", { until: "next year" }, start + 30_000)).toThrow("until 无效");
  expect(flip(0, start + 601_000)).toMatchObject({ result: "changed" });
});

test("summarizing on request joins a request that is already there", () => {
  const now = Date.now();
  expect(act("summarize", {}, now)).toMatchObject({ result: "started", status: "queued" });
  expect(act("summarize", {}, now + 60_000)).toMatchObject({ result: "already_requested", status: "queued" });
  expect(ctx.db.db.prepare("SELECT count(*) AS n FROM distill_requests").get()).toEqual({ n: 1 });
  expect(() => act("summarize", { from: "2026-01-01" })).toThrow("不支持的字段");
});

test("status answers with times and fixed words, never device names, paths or private activity", () => {
  task("t", "核对九月流水");
  const shown = ctx.db.db.prepare("SELECT t_received FROM records").get() as { t_received: string };
  ctx.db.ingest([fixture({ source: "manual.note", title: "私密合成条目", sensitivity: "private" })]);
  ctx.db.db.prepare("UPDATE records SET t_received='2030-01-01T00:00:00Z' WHERE sensitivity='private'").run();
  ctx.db.db.prepare("INSERT INTO devices(id,name,platform,public_key,paired_at,last_seen,role) VALUES('phone-aaaaaaaa','合成的手机名','android',x'00','2026-01-01','2026-01-01','view')").run();
  const result = agentOperation(reads, device, "status", { tool: "codex" });
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({ last_record_received_at: shown.t_received, summaries: { days_waiting: 0, last_error: null } });
  const text = JSON.stringify(result.body);
  for (const hidden of ["合成的手机名", ctx.dir, "history.db", "2030-01-01"]) expect(text).not.toContain(hidden);
});
