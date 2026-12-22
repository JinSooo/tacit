import { fileURLToPath } from "node:url";
import { updateGeneral } from "../src/general-settings.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import type { DayOutput } from "../src/distill/prompts.ts";
import { DistillStore } from "../src/distill/store.ts";
import { requestsSchema, DistillRequests, defaultBackfillRange } from "../src/distill/requests.ts";
import { localDayStart } from "../src/local-date.ts";
import { backfillRange, distillTick, sliceStep, tickSafely, type LLM, type LoopState } from "../src/distill/run.ts";
import { HubDB } from "../src/db.ts";
import { createHandler } from "../src/server.ts";
import { fixture, setup, removeProjectionSchema } from "./helpers.ts";

// 合成数据与本地假模型。
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
let ctx: ReturnType<typeof setup>, store: DistillStore, requests: DistillRequests;
beforeEach(() => { ctx = setup(); updateGeneral(ctx.db, { language: "zh" }); store = new DistillStore(ctx.db); requests = new DistillRequests(ctx.db); });
afterEach(() => ctx.cleanup());

const HOUR = 3_600_000, DAY = 24 * HOUR;
const day = (date: string, hour = 10) => localDayStart(date)! + hour * HOUR;
const rec = (ms: number) => fixture({ t_start: new Date(ms).toISOString(), context: { app: "synthetic.app" } });
const failingLLM: LLM = { async complete() { return { ok: false as const, error: "合成失败", ms: 1 }; } };
const deps = (now: number) => ({ db: ctx.db, llm: failingLLM, now: () => now, log: () => {} });

function dayResult(prompt: string): DayOutput {
  const { activities } = JSON.parse(/<data>\n([\s\S]*)\n<\/data>/.exec(prompt)![1]!) as {
    activities: { key: string; evidence: { key: string; secondary?: boolean }[] }[];
  };
  return { highlight: null, omissions: [], items: activities.map(activity => ({
    activity: activity.key, title: "核对合成展板", description: "确认了展板尺寸。", content: "result",
    refs: [activity.evidence.find(e => !e.secondary)!.key],
  })) };
}

test("当天回顾失败不推进慢速检查点，十五分钟重试且不在轮询时连发", async () => {
  const now = day("2026-11-09", 12);
  const r = fixture({ source: "codex.session", source_ref: "review-retry", t_start: new Date(now - HOUR).toISOString(),
    body: "[我] 确认展板尺寸。" });
  ctx.db.ingest([r]);
  store.createFrame({ id: "retry", key: "app:synthetic.app", record_ids: [r.id], t_start_ms: now - HOUR, t_end_ms: now - HOUR, chars: r.body.length, private: 0, status: "ignored" });
  store.upsertDay({ date: "2026-11-09", needs_regen: 1 });
  let calls = 0;
  const llm: LLM = { async complete(req) { if (req.task === "day_polish") calls++; return { ok: false, error: "合成路由失败", ms: 1 }; } };
  const state: LoopState = { lastRound: 0, enabledDefault: now - 2 * HOUR };
  await distillTick({ ...deps(now), llm }, state, now);
  expect(calls).toBe(1);
  expect(store.getState("slow_ms")).toBeNull();
  await distillTick({ ...deps(now + 5000), llm }, state, now + 5000);
  expect(calls).toBe(1);
  await distillTick({ ...deps(now + HOUR / 4), llm }, state, now + HOUR / 4);
  expect(calls).toBe(2);
});

function api() {
  const handler = createHandler({ db: ctx.db, token: "synthetic-token" });
  return (method: string, body?: unknown, token = "synthetic-token") => handler(new Request("http://127.0.0.1:47823/v1/distill/requests", {
    method, headers: { host: "127.0.0.1:47823", authorization: `Bearer ${token}` }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }));
}

test("请求接口：入队 202，同类排队中返回原请求 200，非法参数 400，列表倒序", async () => {
  const call = api();
  expect((await call("GET", undefined, "wrong")).status).toBe(401);
  const first = await call("POST", { kind: "round" });
  expect(first.status).toBe(202);
  const round = await first.json();
  expect(round).toMatchObject({ kind: "round", status: "queued" });
  const again = await call("POST", { kind: "round" });
  expect(again.status).toBe(200);
  expect((await again.json()).id).toBe(round.id);
  const backfill = await (await call("POST", { kind: "backfill" })).json();
  expect({ from: backfill.from, to: backfill.to }).toEqual(defaultBackfillRange());
  for (const bad of [{ kind: "other" }, { kind: "backfill", from: "2026-11-01" }, { kind: "backfill", from: "2026-11-09", to: "2026-11-01" },
    { kind: "backfill", from: "2026-02-30", to: "2026-03-01" }, { kind: "round", from: "2026-11-01", to: "2026-11-02" }, []]) {
    const r = await call("POST", bad);
    expect(r.status).toBe(400);
    expect((await r.json()).error).toBeString();
  }
  const list = await (await call("GET")).json();
  expect(list.requests.map((r: { id: string }) => r.id)).toEqual([backfill.id, round.id]);
});

test("默认范围是含今天的最近 30 天", () => {
  const r = defaultBackfillRange(day("2026-11-09"));
  expect(r).toEqual({ from: "2026-10-11", to: "2026-11-09" });
});

test("按范围整理：只切范围内、启用前的天，可重复执行且不依赖 backfill_done", () => {
  store.setState("enabled_ms", localDayStart("2026-11-08")!);
  const outside = rec(day("2026-11-01")), a = rec(day("2026-11-03")), b = rec(day("2026-11-05", 23)), afterEnabled = rec(day("2026-11-08", 9));
  ctx.db.ingest([outside, a, b, afterEnabled]);
  store.setState("backfill_done", true);
  const progress: [number, number][] = [];
  const r = backfillRange(ctx.db, "2026-11-02", "2026-11-09", { onProgress: (done, total) => progress.push([done, total]) });
  expect(r).toEqual({ days: 2, frames: 2 });
  expect(progress).toEqual([[0, 2], [1, 2], [2, 2]]);
  const sliced = store.frames().flatMap(f => f.record_ids);
  expect(sliced.sort()).toEqual([a.id, b.id].sort());
  expect(store.day("2026-11-03")).not.toBeNull();
  // 同一范围再跑一次：已进片段的记录被排除。
  expect(backfillRange(ctx.db, "2026-11-02", "2026-11-09")).toEqual({ days: 2, frames: 0 });
  // 扩大范围能补上之前范围外的那天。
  expect(backfillRange(ctx.db, "2026-11-01", "2026-11-01").frames).toBe(1);
  expect(() => backfillRange(ctx.db, "2026-11-09", "2026-11-01")).toThrow();
});

test("常驻循环领取 backfill 请求，写进度和心跳，执行完置 done；没请求且未到 15 分钟时空闲", async () => {
  const now = day("2026-11-09", 12);
  store.setState("enabled_ms", localDayStart("2026-11-08")!);
  store.setState("cursor_ms", localDayStart("2026-11-08")!);
  ctx.db.ingest([rec(day("2026-11-03")), rec(day("2026-11-04"))]);
  const { request } = requests.create({ kind: "backfill", from: "2026-11-01", to: "2026-11-07" }, now);
  const state: LoopState = { lastRound: now, enabledDefault: localDayStart("2026-11-09")! };
  expect(await distillTick(deps(now), state, now)).toBe("request");
  const done = requests.get(request.id)!;
  expect(done).toMatchObject({ status: "done", progress: { done: 2, total: 2 } });
  expect(done.started_at).toBeString(); expect(done.finished_at).toBeString();
  expect(store.frames()).toHaveLength(2);
  expect(store.getState<string>("heartbeat_at")).toBeString();
  expect(await distillTick(deps(now + 60_000), state, now + 60_000)).toBe("idle");
  expect(await distillTick(deps(now + 16 * 60_000), state, now + 16 * 60_000)).toBe("round");
  expect(state.lastRound).toBe(now + 16 * 60_000);
});

test("round 请求立即跑一轮；执行出错置 failed；进程中断留下的 running 标为失败", async () => {
  const now = day("2026-11-09", 12);
  const state: LoopState = { lastRound: now, enabledDefault: localDayStart("2026-11-09")! };
  const { request: round } = requests.create({ kind: "round" }, now);
  expect(await distillTick(deps(now), state, now)).toBe("request");
  expect(requests.get(round.id)!.status).toBe("done");
  expect(store.getState("cursor_ms")).not.toBeNull();
  // 范围在库里被改坏时，执行失败要如实标出，不影响后续请求。
  const { request: bad } = requests.create({ kind: "backfill", from: "2026-11-01", to: "2026-11-02" }, now);
  ctx.db.db.prepare("UPDATE distill_requests SET date_from='bad' WHERE id=?").run(bad.id);
  expect(await distillTick(deps(now), state, now)).toBe("request");
  expect(requests.get(bad.id)).toMatchObject({ status: "failed", error: "bad_request" });
  const { request: stuck } = requests.create({ kind: "round" }, now);
  requests.claim(now);
  expect(requests.recoverInterrupted(now)).toBe(1);
  expect(requests.get(stuck.id)).toMatchObject({ status: "failed", error: "unknown" });
  // 失败后同类可以重新入队。
  expect(requests.create({ kind: "round" }, now).created).toBe(true);
});

test("一次性 --backfill 不受按范围整理影响，仍只跑一次", () => {
  store.setState("enabled_ms", localDayStart("2026-11-08")!);
  ctx.db.ingest([rec(day("2026-11-03")), rec(day("2026-11-05"))]);
  backfillRange(ctx.db, "2026-11-03", "2026-11-03");
  const now = day("2026-11-09", 12);
  expect(sliceStep(ctx.db, true, now).frames).toBe(1);
  expect(store.getState("backfill_done")).toBe(true);
  expect(sliceStep(ctx.db, true, now + DAY).frames).toBe(0);
});

test("CLI distill --slice-only --backfill --from --to 按范围切片，参数不全拒绝", () => {
  store.setState("enabled_ms", localDayStart("2026-11-08")!);
  ctx.db.ingest([rec(day("2026-11-03")), rec(day("2026-11-05"))]);
  const env = { ...process.env, RA_DATA_DIR: ctx.dir, RA_DB_KEY: ctx.config.dbKey };
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, "distill", ...args], { env, encoding: "utf8", timeout: 10000 });
  const ok = run("--slice-only", "--backfill", "--from", "2026-11-05", "--to", "2026-11-06");
  expect(ok.status).toBe(0);
  expect(JSON.parse(ok.stdout).backfill).toEqual({ days: 1, frames: 1 });
  expect(store.getState("backfill_done")).toBeNull();
  expect(run("--slice-only", "--backfill", "--from", "2026-11-05").status).toBe(1);
  expect(run("--slice-only", "--from", "2026-11-05", "--to", "2026-11-06").status).toBe(1);
  expect(run("--slice-only", "--backfill", "--from", "2026-13-01", "--to", "2026-11-06").status).toBe(1);
});

test("补整理午夜跳时的日期时，不切入次日凌晨的记录", () => {
  const included = rec(Date.parse("2018-11-05T01:59:59Z"));
  const excluded = rec(Date.parse("2018-11-05T02:00:00Z"));
  expect(ctx.db.ingest([included, excluded]).accepted).toBe(2);
  store.setState("enabled_ms", Date.parse("2018-11-06T02:00:00Z"));
  store.setState("last_rowid", (ctx.db.db.prepare("SELECT MAX(rowid) AS n FROM records").get() as { n: number }).n);
  const env = { ...process.env, RA_DATA_DIR: ctx.dir, RA_DB_KEY: ctx.config.dbKey, TZ: "America/Sao_Paulo" };
  const result = spawnSync(process.execPath, [cli, "distill", "--slice-only", "--backfill",
    "--from", "2018-11-04", "--to", "2018-11-04"], { env, encoding: "utf8", timeout: 10000 });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).backfill).toEqual({ days: 1, frames: 1 });
  expect(store.frames().flatMap(frame => frame.record_ids)).toEqual([included.id]);
});

// 2026-11-12：导入全部历史时 hub 连续写入，心跳写入等锁超过 5 秒抛 SQLITE_BUSY，常驻提炼进程整个退出。
test("库被另一连接占着写锁时这一次跳过，锁放开后照常领取请求；其他错误照旧抛出", async () => {
  const now = day("2026-11-09", 12);
  const state: LoopState = { lastRound: now, enabledDefault: localDayStart("2026-11-09")! };
  const { request } = requests.create({ kind: "round" }, now);
  const hub = new HubDB(ctx.file, ctx.config.dbKey);
  ctx.db.db.pragma("busy_timeout=50");
  hub.db.exec("BEGIN IMMEDIATE");
  await expect(distillTick(deps(now), state, now)).rejects.toMatchObject({ code: "SQLITE_BUSY" });
  expect(await tickSafely(deps(now), state, now)).toBe("busy");
  expect(requests.get(request.id)!.status).toBe("queued");
  hub.db.exec("COMMIT"); hub.close();
  expect(await tickSafely(deps(now), state, now)).toBe("request");
  expect(requests.get(request.id)!.status).toBe("done");
  const closed = new HubDB(ctx.file, ctx.config.dbKey); closed.close();
  await expect(tickSafely({ ...deps(now), db: closed }, state, now)).rejects.toThrow();
});

// 结束状态撞上库忙时不能把做完的请求标成失败，也不能一直留在 running 挡住新请求。
test("请求做完后写结束状态时库忙，下一次补写原来的结果", async () => {
  const now = day("2026-11-09", 12);
  store.setState("slow_ms", now);
  const state: LoopState = { lastRound: now, enabledDefault: localDayStart("2026-11-09")! };
  const { request } = requests.create({ kind: "round" }, now);
  const hub = new HubDB(ctx.file, ctx.config.dbKey);
  ctx.db.db.pragma("busy_timeout=50");
  // 这一轮整理写完日志后，另一个连接占住写锁，结束状态写不进去。
  let locked = false;
  const log = () => { if (!locked) { hub.db.exec("BEGIN IMMEDIATE"); locked = true; } };
  expect(await tickSafely({ ...deps(now), log }, state, now)).toBe("busy");
  expect(requests.get(request.id)!.status).toBe("running");
  expect(state.unfinished).toMatchObject({ id: request.id, error: undefined });
  hub.db.exec("COMMIT"); hub.close();
  expect(await tickSafely(deps(now + 5000), state, now + 5000)).toBe("idle");
  const done = requests.get(request.id)!;
  expect(done.status).toBe("done"); expect(done.error).toBeUndefined();
  expect(state.unfinished).toBeUndefined();
  expect(requests.create({ kind: "round" }, now + 6000).created).toBe(true);
});

test("regen_days 范围必填、合法且至多 31 个日历日", async () => {
  const call = api();
  for (const range of [{}, { from: "2026-11-01" }, { from: "2026-02-30", to: "2026-03-01" },
    { from: "2026-11-02", to: "2026-11-01" }, { from: "2026-10-01", to: "2026-11-01" }]) {
    expect((await call("POST", { kind: "regen_days", ...range })).status).toBe(400);
  }
  expect((await call("POST", { kind: "regen_days", from: "2026-10-01", to: "2026-10-31" })).status).toBe(202);
});

test("regen_days 只写范围内有记录的 days，失败继续、进度完成并保留重试标记", async () => {
  const now = day("2026-11-09", 12);
  for (const date of ["2026-11-01", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-08"]) {
    ctx.db.ingest([fixture({ source: "codex.session", source_ref: date, t_start: new Date(day(date)).toISOString(), body: "[我] 确认虚构展板尺寸为两米。" })]);
  }
  store.upsertDay({ date: "2026-11-01", brief: "范围外", needs_regen: 1 });
  store.upsertDay({ date: "2026-11-03", brief: "旧摘要", needs_regen: 0 });
  store.upsertDay({ date: "2026-11-06", brief: "无记录", needs_regen: 0 });
  const snapshot = () => ["records", "frames", "threads", "projects"].map(table => ctx.db.db.prepare(`SELECT * FROM ${table} ORDER BY id`).all());
  const before = snapshot(), outside = store.day("2026-11-01"), empty = store.day("2026-11-06");
  ctx.db.db.exec(`CREATE TRIGGER synthetic_day_error BEFORE INSERT ON distill_state WHEN NEW.k='day_failed:2026-11-03'
    BEGIN SELECT RAISE(ABORT, '合成异常'); END`);
  let calls = 0;
  const llm: LLM = { async complete(req) {
    expect(req.task).toBe("day");
    calls++;
    if (calls === 1) throw new Error("合成异常");
    if (calls === 2) return { ok: false, error: "合成失败", ms: 1 };
    return { ok: true, data: dayResult(req.prompt) as any, ms: 1 };
  } };
  const { request } = requests.create({ kind: "regen_days", from: "2026-11-03", to: "2026-11-07" }, now);
  const logs: string[] = [];
  await distillTick({ ...deps(now), llm, log: line => logs.push(line) }, { lastRound: now, enabledDefault: now }, now);
  expect(calls).toBe(3);
  expect(requests.get(request.id)).toMatchObject({ status: "failed", progress: { done: 3, total: 3 }, error: "unknown" });
  expect(store.day("2026-11-03")!.needs_regen).toBe(1);
  expect(store.day("2026-11-04")!.needs_regen).toBe(1);
  expect(store.day("2026-11-05")!.needs_regen).toBe(0);
  expect(store.day("2026-11-01")).toEqual(outside);
  expect(store.day("2026-11-06")).toEqual(empty);
  expect(store.day("2026-11-08")).toBeNull();
  expect(snapshot()).toEqual(before);
  expect(store.getState("cursor_ms")).toBeNull();
  expect(store.getState("last_round_at")).toBeNull();
  expect(logs.map(line => JSON.parse(line)).filter(line => line.request === request.id)).toEqual([
    { request: request.id, error: "unknown", step: "day", name: "SqliteError", code: "SQLITE_CONSTRAINT_TRIGGER",
      frame: expect.stringMatching(/^distill\/store\.ts:\d+$/) },
    { request: request.id, regen_days: { days: 3, calls: 2, error: "unknown" } },
  ]);
  expect(logs.join("\n")).not.toContain("合成异常");
});

test("regen_days 保存当天进度失败时记为 day，而非 day_polish", async () => {
  const date = "2026-11-09", now = day(date, 12);
  updateGeneral(ctx.db, { timeline_overview: "nightly" });
  ctx.db.ingest([fixture({ source: "codex.session", source_ref: "synthetic-polish", t_start: new Date(now - HOUR).toISOString(),
    body: "[我] 确认虚构展板尺寸为两米。" })]);
  const { request } = requests.create({ kind: "regen_days", from: date, to: date }, now);
  ctx.db.db.exec(`CREATE TRIGGER synthetic_checkpoint_error BEFORE UPDATE OF progress_done ON distill_requests
    WHEN NEW.progress_done = 1 BEGIN SELECT RAISE(ABORT, 'synthetic checkpoint error'); END`);
  const tasks: (string | undefined)[] = [], logs: string[] = [];
  const llm: LLM = { async complete(req) { tasks.push(req.task); return { ok: false, error: "合成失败", ms: 1 }; } };
  await distillTick({ ...deps(now), llm, log: line => logs.push(line) }, { lastRound: now, enabledDefault: now }, now);
  expect(tasks).toEqual(["day_polish"]);
  expect(requests.get(request.id)).toMatchObject({ status: "failed", progress: { done: 0, total: 1 } });
  expect(logs.map(line => JSON.parse(line))).toEqual([
    { request: request.id, error: "unknown", step: "day", name: "SqliteError", code: "SQLITE_CONSTRAINT_TRIGGER",
      frame: expect.stringMatching(/^distill\/requests\.ts:\d+$/) },
  ]);
});

test("v11 请求队列迁移保留状态、日期和进度", () => {
  const { request } = requests.create({ kind: "backfill", from: "2026-11-01", to: "2026-11-02" });
  requests.claim(); requests.progress(request.id, 1, 2);
  const before = requests.get(request.id);
  ctx.db.db.exec("ALTER TABLE distill_requests RENAME TO requests_saved; DROP INDEX distill_requests_status;");
  ctx.db.db.exec(requestsSchema);
  removeProjectionSchema(ctx.db.db);
  ctx.db.db.exec("INSERT INTO distill_requests SELECT * FROM requests_saved; DROP TABLE requests_saved; PRAGMA user_version=11"); ctx.db.close();
  ctx.db = new HubDB(ctx.file, ctx.config.dbKey);
  expect(new DistillRequests(ctx.db).get(request.id)).toEqual(before);
  expect(new DistillRequests(ctx.db).create({ kind: "regen_days", from: "2026-11-01", to: "2026-11-01" }).created).toBe(true);
});

test("regen_days 空范围成功结束且无模型调用", async () => {
  const now = day("2026-11-09", 12);
  const { request } = requests.create({ kind: "regen_days", from: "2026-11-03", to: "2026-11-03" }, now);
  const llm: LLM = { async complete() { throw new Error("不应调用模型"); } };
  await distillTick({ ...deps(now), llm }, { lastRound: now, enabledDefault: now }, now);
  expect(requests.get(request.id)).toMatchObject({ status: "done", progress: { done: 0, total: 0 } });
  expect(store.day("2026-11-03")).toBeNull();
});

test("手动三天重整遇到 HTTP 429 只发送一次，冷却结束后继续", async () => {
  const now = day("2026-11-09", 12);
  for (const date of ["2026-11-03", "2026-11-04", "2026-11-05"]) {
    ctx.db.ingest([fixture({ source: "codex.session", source_ref: date, t_start: new Date(day(date)).toISOString(), body: "[我] 确认合成展板尺寸。" })]);
  }
  let calls = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (++calls === 1) return new Response(null, { status: 429 });
    const body = await req.json() as { messages: { content: string }[] };
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(dayResult(body.messages[1]!.content)) } }] });
  } });
  try {
    const { createLLM } = await import("../src/llm/index.ts");
    const config = { provider: "openai-compatible" as const, model: "synthetic", base_url: `http://127.0.0.1:${server.port}` };
    const llm = createLLM({ dataDir: ctx.dir, recordUsage: () => {}, configs: async () => ({ minute: config, hour: config, day: config }) });
    const { request } = requests.create({ kind: "regen_days", from: "2026-11-03", to: "2026-11-05" }, now);
    const state: LoopState = { lastRound: now, enabledDefault: now };
    const tick = (at: number) => distillTick({ ...deps(at), llm }, state, at);

    await tick(now);
    expect(calls).toBe(1);
    expect(requests.get(request.id)).toMatchObject({ status: "queued", progress: { done: 0, total: 3 } });
    const cooldown = store.getState<{ until: string; kind: string }>("llm_cooldown")!;
    expect(cooldown.kind).toBe("rate_limited");
    expect(Date.parse(cooldown.until)).toBe(now + HOUR / 2);
    await tick(now + HOUR / 4);
    expect(calls).toBe(1);
    expect(requests.get(request.id)?.status).toBe("queued");

    await tick(now + HOUR / 2);
    expect(calls).toBe(4);
    expect(requests.get(request.id)).toMatchObject({ status: "done", progress: { done: 3, total: 3 } });
    expect(ctx.db.db.prepare("SELECT v FROM distill_state WHERE k='llm_cooldown'").get()).toBeUndefined();
  } finally { server.stop(true); }
});

test("常规轮次连续两次超时后停止，下一轮仍遵守冷却", async () => {
  const now = day("2026-11-09", 12);
  for (const date of ["2026-11-03", "2026-11-04", "2026-11-05"]) {
    ctx.db.ingest([fixture({ source: "codex.session", source_ref: date, t_start: new Date(day(date)).toISOString(), body: "[我] 核对合成图例。" })]);
    store.upsertDay({ date, needs_regen: 1 });
  }
  store.setState("cursor_ms", now);
  let calls = 0;
  const llm: LLM = { async complete() { calls++; return { ok: false, error: "模型 HTTP 调用超时（5ms）", ms: 5 }; } };
  const state: LoopState = { lastRound: 0, enabledDefault: now };
  const tick = (at: number) => distillTick({ ...deps(at), llm }, state, at);
  await tick(now);
  expect(calls).toBe(2);
  const cooldown = store.getState<{ until: string; kind: string }>("llm_cooldown")!;
  expect(cooldown.kind).toBe("timeout");
  expect(Date.parse(cooldown.until)).toBe(now + HOUR / 4);
  await tick(now + HOUR / 4 - 1000);
  expect(calls).toBe(2);
});

// 2026-12-14 用户报告：MiniMax 过载的一小时里每轮还把剩下的请求一个个发出去，失败数堆到 43 次。
test("常规轮次遇到 529 过载只发一次就暂停 15 分钟", async () => {
  const now = day("2026-11-09", 12);
  for (const date of ["2026-11-03", "2026-11-04", "2026-11-05"]) {
    ctx.db.ingest([fixture({ source: "codex.session", source_ref: date, t_start: new Date(day(date)).toISOString(), body: "[我] 核对合成图例。" })]);
    store.upsertDay({ date, needs_regen: 1 });
  }
  store.setState("cursor_ms", now);
  let calls = 0;
  const llm: LLM = { async complete() { calls++; return { ok: false, error: "HTTP 529: overloaded", ms: 5 }; } };
  const state: LoopState = { lastRound: 0, enabledDefault: now };
  const tick = (at: number) => distillTick({ ...deps(at), llm }, state, at);
  await tick(now);
  expect(calls).toBe(1);
  const cooldown = store.getState<{ until: string; kind: string }>("llm_cooldown")!;
  expect(cooldown.kind).toBe("server_error");
  expect(Date.parse(cooldown.until)).toBe(now + HOUR / 4);
  await tick(now + HOUR / 4 - 1000);
  expect(calls).toBe(1);
});

test("过载冷却晚于下轮开始时，照常做本地整理，冷却结束立即接回模型任务", async () => {
  const start = day("2026-11-09", 12);
  const date = "2026-11-05";
  ctx.db.ingest([fixture({ source: "codex.session", source_ref: date, t_start: new Date(day(date)).toISOString(),
    body: "[我] 核对合成说明书。" })]);
  store.upsertDay({ date, needs_regen: 1 });
  store.setState("cursor_ms", start);
  const state: LoopState = { lastRound: 0, enabledDefault: start };
  let clock = start, calls = 0;
  const llm: LLM = { async complete() {
    calls++;
    clock += 5000;
    return { ok: false, error: "HTTP 529: overloaded", ms: 5000 };
  } };
  const tick = (seconds: number) => {
    clock = start + seconds * 1000;
    return distillTick({ ...deps(clock), llm, now: () => clock }, state, clock);
  };
  expect(await tick(0)).toBe("round");
  expect(calls).toBe(1);
  expect(await tick(901)).toBe("round");
  expect(Date.parse(store.getState<string>("last_round_at")!)).toBe(start + 901_000);
  expect(await tick(904)).toBe("idle");
  expect(calls).toBe(1);
  expect(await tick(906)).toBe("round");
  expect(calls).toBe(2);
  expect(await tick(916)).toBe("idle");
  expect(calls).toBe(2);
});

test("已有一天完成时额度冷却保留进度，进程恢复后只重跑剩余日期", async () => {
  const now = day("2026-11-09", 12);
  const dates = ["2026-11-03", "2026-11-04", "2026-11-05"];
  for (const date of dates) {
    ctx.db.ingest([fixture({ source: "codex.session", source_ref: date, t_start: new Date(day(date)).toISOString(), body: "[我] 核对合成展板。" })]);
  }
  const sent: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const body = await req.json() as { messages: { content: string }[] };
    const prompt = body.messages[1]!.content;
    sent.push(dates.find(date => prompt.includes(date))!);
    if (sent.length === 2) return new Response('{"error":{"code":"insufficient_quota"}}', { status: 429, headers: { "retry-after": "28800" } });
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(dayResult(prompt)) } }] });
  } });
  try {
    const { createLLM } = await import("../src/llm/index.ts");
    const config = { provider: "openai-compatible" as const, model: "synthetic", base_url: `http://127.0.0.1:${server.port}` };
    const llm = createLLM({ dataDir: ctx.dir, recordUsage: () => {}, configs: async () => ({ minute: config, hour: config, day: config }) });
    const { request } = requests.create({ kind: "regen_days", from: dates[0], to: dates[2] }, now);
    const tick = (at: number) => distillTick({ ...deps(at), llm }, { lastRound: at, enabledDefault: now }, at);

    await tick(now);
    expect(sent).toEqual(dates.slice(0, 2));
    expect(requests.get(request.id)).toMatchObject({ status: "queued", progress: { done: 1, total: 3 } });
    const cooldown = store.getState<{ until: string; kind: string }>("llm_cooldown")!;
    expect(cooldown.kind).toBe("quota");
    expect(Date.parse(cooldown.until)).toBe(now + 6 * HOUR);
    // 模拟进程在写入冷却之后、写回排队状态之前退出。仍须恢复原请求和进度。
    expect(requests.claim(now)?.id).toBe(request.id);
    ctx.db.close();
    ctx.db = new HubDB(ctx.file, ctx.config.dbKey);
    requests = new DistillRequests(ctx.db);
    expect(requests.recoverInterrupted(now + HOUR)).toBe(1);
    await tick(now + 2 * HOUR);
    expect(sent).toHaveLength(2);
    await tick(now + 6 * HOUR);
    expect(sent).toEqual([dates[0]!, dates[1]!, dates[1]!, dates[2]!]);
    expect(requests.get(request.id)).toMatchObject({ status: "done", progress: { done: 3, total: 3 } });
  } finally { server.stop(true); }
});

test("整理异常含虚构原文时，落盘错误和运行日志只记录类别", async () => {
  const now = day("2026-11-09", 12), logs: string[] = [];
  const { request } = requests.create({ kind: "backfill", from: "2026-11-03", to: "2026-11-05" }, now);
  const secret = "合成内部正文 sk-SyntheticExample0123456789abcdef";
  ctx.db.db.exec(`CREATE TRIGGER synthetic_distill_error BEFORE INSERT ON distill_state WHEN NEW.k='enabled_ms'
    BEGIN SELECT RAISE(ABORT, '${secret}'); END`);
  await distillTick({ ...deps(now), log: line => logs.push(line) }, { lastRound: now, enabledDefault: now }, now);
  expect(requests.get(request.id)).toMatchObject({ status: "failed", error: "unknown" });
  const [line, ...rest] = logs.map(line => JSON.parse(line));
  expect(rest).toEqual([]);
  expect(line).toMatchObject({ request: request.id, error: "unknown", step: "slice" });
  expect(Object.keys(line).every(key => ["request", "error", "step", "name", "code", "frame"].includes(key))).toBe(true);
  expect(logs.join("\n")).not.toContain("合成内部正文");
  expect(logs.join("\n")).not.toContain("sk-Synthetic");
});
