import { afterEach, beforeEach, expect, test } from "bun:test";
import { AgentReads } from "../src/agent.ts";
import { assignStep, distillTick, sliceStep, type LoopState, type LLM } from "../src/distill/run.ts";
import { DistillStore } from "../src/distill/store.ts";
import { markDistillExclusions } from "../src/distill/segment-exclusion.ts";
import { DistillRequests } from "../src/distill/requests.ts";
import { updateGeneral } from "../src/general-settings.ts";
import type { LLMRequest } from "../src/llm/types.ts";
import { fixture, setup } from "./helpers.ts";

const minute = 60_000, now = Date.parse("2026-11-27T14:05:00+08:00");
const cwd = "/synthetic/stage";
let ctx: ReturnType<typeof setup>, store: DistillStore, state: LoopState;
beforeEach(() => {
  ctx = setup();
  store = new DistillStore(ctx.db);
  state = { lastRound: now - 2 * minute, enabledDefault: now - 60 * minute };
  store.upsertProject({ id: "stage", name: "纸桥", keys: { repos: [cwd], hosts: [], chats: [] } });
  store.upsertThread({ id: "sign", project_id: "stage", domain: "work", title: "展板", status: "active",
    last_ms: now - 20 * minute, brief: "使用白色展板", needs_regen: 0 });
  store.setState("digest:sign", { brief_frames: [] });
  store.setState("first_distill_model_success", true);
  sliceStep(ctx.db, false, state.lastRound, state.enabledDefault);
});
afterEach(() => ctx.cleanup());

function session(ref: string, body: string, end = now - 10 * minute) {
  return fixture({ source: "codex.session", kind: "span", source_ref: ref, context: { cwd },
    t_start: new Date(end - minute).toISOString(), t_end: new Date(end).toISOString(), body: "[我] " + body });
}

function tick(llm: LLM, at = now, loop = state) {
  return distillTick({ db: ctx.db, llm, now: () => at, log() {} }, loop);
}

const read = async (kind: string, params: Record<string, string>) => {
  const response = await new AgentReads(ctx.db).handle(kind, new URLSearchParams({ tool: "codex", ...params }));
  expect(response.status).toBe(200);
  return response.json();
};

test("新会话只在归入已有工作事项后可见，打开原文不用等常规轮，重复查询不重派", async () => {
  const recent = session("poster#1", "展板最后改为蓝色");
  const note = fixture({ source: "manual.note", body: "待核对的清单", t_start: recent.t_start });
  const hidden = { ...session("home", "家里用红色"), sensitivity: "private" as const };
  const excluded = session("other", "不用整理这段");
  expect(ctx.db.ingest([recent, note, hidden, excluded]).accepted).toBe(4);
  markDistillExclusions(store, new Set([excluded.id]), now);
  const prompts: string[] = [];
  const llm: LLM = { async complete<T>(req: LLMRequest) {
    prompts.push(req.task + " " + req.prompt);
    return { ok: true, ms: 1, data: { items: [{ frame_id: "s1", thread_id: "t1", new_thread_title: null, ignore: false, confidence: 1 }] } as T };
  } };
  const progress = async () => (await read("context", { cwd })).text;
  expect(await progress()).not.toContain(recent.id);
  expect((await read("search", { cwd, q: "蓝色" })).records).toEqual([]);
  const last = store.getState("last_ingest_seq");
  expect(await tick(llm)).toBe("round");
  expect(prompts).toEqual([expect.stringMatching(/^assign [\s\S]*展板最后改为蓝色/)]);
  expect(prompts.join("")).not.toMatch(/家里用红色|不用整理这段|待核对的清单/);
  expect(store.getState("last_ingest_seq")).toBe(last);
  expect(state.lastRound).toBe(now - 2 * minute);
  expect(store.getState("slow_ms")).toBeNull();
  expect(await progress()).toContain(recent.id);
  const [hit] = (await read("search", { cwd, q: "蓝色" })).records;
  expect((await read("get", { id: hit.id, level: "detail" })).item.body).toBe(recent.body);
  expect(await tick(llm, now + 6 * minute)).toBe("idle");
  expect(prompts).toHaveLength(1);
  sliceStep(ctx.db, false, now + 16 * minute);
  expect(store.frames().flatMap(f => f.record_ids).sort()).toEqual([recent.id, note.id, hidden.id].sort());
});

test("提前归属遵守冷却和手动队列，模型忽略的同目录生活消息不进项目", async () => {
  const home = session("cook", "今晚南瓜汤");
  ctx.db.ingest([home]);
  let calls = 0;
  const llm: LLM = { async complete<T>() {
    calls++;
    return { ok: true, ms: 1, data: { items: [{ frame_id: "s1", thread_id: null, new_thread_title: null, ignore: true, confidence: 1 }] } as T };
  } };
  store.setState("llm_cooldown", { kind: "rate_limited", until: new Date(now + minute).toISOString() });
  const requests = new DistillRequests(ctx.db);
  const { request } = requests.create({ kind: "regen_days", from: "2026-11-20", to: "2026-11-20" }, now);
  expect(await tick(llm)).toBe("idle");
  expect(requests.get(request.id)?.status).toBe("queued");
  expect(await tick(llm, now + minute)).toBe("request");
  expect(calls).toBe(0);
  expect(await tick(llm, now + minute)).toBe("round");
  expect(calls).toBe(1);
  expect((await read("search", { cwd, q: "南瓜汤" })).records).toEqual([]);
  expect((await read("context", { cwd })).text).not.toContain(home.id);
});

test("提前归属失败留给常规轮，重启后既不漏掉也不重切，未完成的普通活动继续等", async () => {
  const first = session("sign#1", "先换底色"), second = session("sign#2", "改用蓝色", now - 9 * minute);
  const other = fixture({ t_start: new Date(now).toISOString(), t_end: new Date(now).toISOString(), body: "另一个窗口" });
  ctx.db.ingest([first, other, second]);
  let calls = 0;
  const llm: LLM = { async complete() { calls++; return { ok: false, ms: 1, error: "unknown" }; } };
  expect(await tick(llm, now + minute)).toBe("round");
  expect(store.frames()).toMatchObject([{ record_ids: [first.id, second.id], status: "new" }]);
  expect(await tick(llm, now + 7 * minute)).toBe("idle");
  expect(calls).toBe(1);
  store.setState("slow_ms", now);
  await tick(llm, now + 8 * minute, { ...state, lastRound: 0 });
  expect(calls).toBe(2);
  expect(store.frames()).toHaveLength(1);
  sliceStep(ctx.db, false, now + 11 * minute);
  expect(store.frames().flatMap(f => f.record_ids).sort()).toEqual([first.id, other.id, second.id].sort());
});

test("额度用完和模型未配置时不提前送会话，恢复后同批撤回的内容不能写回", async () => {
  const recent = session("new", "换成紫色");
  ctx.db.ingest([recent]);
  updateGeneral(ctx.db, { daily_token_limit: 10 });
  store.writeUsage({ at: new Date(now - minute).toISOString(), task: "assign", tier: "minute", provider: "claude-cli",
    model: "synthetic", input_tokens: 10, output_tokens: 1, ms: 1, ok: 1 });
  let calls = 0;
  const llm: LLM = { async complete<T>() {
    calls++;
    ctx.db.delete(recent.id);
    return { ok: true, ms: 1, data: { items: [{ frame_id: "s1", thread_id: "t1", new_thread_title: null, ignore: false, confidence: 1 }] } as T };
  } };
  expect(await tick(llm)).toBe("idle");
  updateGeneral(ctx.db, { daily_token_limit: null });
  expect(await distillTick({ db: ctx.db, llm, checkModelConfig: () => "missing" }, state, now)).toBe("idle");
  expect(calls).toBe(0);
  expect(await tick(llm, now + minute)).toBe("round");
  expect(calls).toBe(1);
  expect(store.frames()).toEqual([]);
  expect((await read("context", { cwd })).text).not.toContain(recent.id);
  expect(store.thread("sign")?.last_ms).toBe(now - 20 * minute);
});

test("突发的大批会话留给常规轮，不拆散或推进游标；连续小批每五分钟至多提前派一次", async () => {
  const sent: string[] = [];
  const llm: LLM = { async complete(req) { sent.push(req.prompt); return { ok: false, ms: 1, error: "unknown" }; } };
  ctx.db.ingest([session("part#1", "更换展牌")]);
  expect(await tick(llm)).toBe("round");
  ctx.db.ingest([session("second#1", "调整展牌", now - 5 * minute)]);
  expect(await tick(llm, now + 4 * minute)).toBe("idle");
  expect(await tick(llm, now + 5 * minute)).toBe("round");
  expect(sent).toHaveLength(2);
  expect(sent[1]).not.toContain("更换展牌");
  const burst = Array.from({ length: 21 }, (_, i) => session("burst#" + i, "合成通知" + i, now));
  ctx.db.ingest(burst);
  expect(await tick(llm, now + 10 * minute)).toBe("idle");
  expect(sent).toHaveLength(2);
  expect(store.frames()).toHaveLength(2);
  sliceStep(ctx.db, false, now + 13 * minute);
  expect(store.frames().find(f => f.key.endsWith(":burst"))?.record_ids.sort()).toEqual(burst.map(r => r.id).sort());
});

test("两次短问答跨过常规轮仍等足十分钟，合并成一次派单且不把候选升级成事项", async () => {
  const first = session("s#1", "核对展牌", now), second = session("s#2", "核对门牌", now + 6 * minute);
  const prompts: string[] = [];
  const llm: LLM = { async complete<T>(req: LLMRequest) {
    prompts.push(req.prompt);
    return { ok: true, ms: 1, data: { items: [{ frame_id: "s1", thread_id: null, new_thread_title: "看展", ignore: false, confidence: 1 }] } as T };
  } };
  ctx.db.ingest([first]);
  expect(await tick(llm, now + minute)).toBe("idle");
  ctx.db.ingest([second]);
  expect(await tick(llm, now + 10 * minute)).toBe("idle");
  // The regular pass advanced the ingest cursor beyond BOTH records while still open.
  state.lastRound = now + 13 * minute;
  sliceStep(ctx.db, false, state.lastRound);
  expect(store.frames()).toEqual([]);
  expect(await tick(llm, now + 15 * minute)).toBe("idle");
  expect(await tick(llm, now + 16 * minute)).toBe("round");
  expect(prompts).toEqual([expect.stringMatching(/核对展牌[\s\S]*核对门牌/)]);
  expect(store.frames()).toMatchObject([{ record_ids: [first.id, second.id], status: "candidate" }]);
  expect((ctx.db.db.prepare("SELECT count(*) AS n FROM pending_frame_records").get() as {n:number}).n).toBe(0);
  expect(await tick(llm, now + 22 * minute)).toBe("idle");
  expect(prompts).toHaveLength(1);
});

test("常规切片和历史片段派单都跳过跨小时的旧审批会话，不发空请求", async () => {
  const first = session("machine#09", "The following is the Codex agent history whose request action you are assessing.", now - 20 * minute);
  const last = { ...session("machine#10#2", "ignored"), body: '[AI] {"outcome":"allow","rationale":"改成蓝色"}' };
  ctx.db.ingest([first, last]);
  sliceStep(ctx.db, false, now);
  expect(store.frames()).toEqual([]);
  store.createFrame({ id: "legacy", key: "session:codex.session:machine", record_ids: [last.id],
    t_start_ms: Date.parse(last.t_start), t_end_ms: Date.parse(last.t_end!), private: 0, chars: last.body.length, status: "new" });
  const sent: string[] = [];
  await assignStep({ db: ctx.db, llm: { async complete(req) {
    sent.push(req.prompt); return { ok: false, ms: 1, error: "unknown" };
  } }, now: () => now, log() {} }, store, now);
  expect(sent).toEqual([]);
  expect(store.frames()[0]?.status).toBe("ignored");
});

test.each(["older", "private"] as const)("同会话含不宜提前派单的批次 %s，整组交给常规轮，其他会话照常提前处理", async variant => {
  const old = variant === "older";
  const span = (part: number, start: number, end: number) => ({
    ...session("sign#" + part, "同一条登记 " + part, now + end * minute), t_start: new Date(now + start * minute).toISOString(),
  });
  state.enabledDefault = now - 3 * 60 * minute;
  store.setState("enabled_ms", state.enabledDefault);
  const batch = old ? [span(1, -126, -122), span(2, -116, -12)]
    : [span(1, -37, -32), { ...span(2, -32, -17), sensitivity: "private" as const }, span(3, -17, -12)];
  expect(ctx.db.ingest(batch).accepted).toBe(batch.length);
  state.lastRound = now - 7 * minute;
  sliceStep(ctx.db, false, state.lastRound);
  expect(store.frames()).toEqual([]);
  const other = session("sign-a#1", "正常活动");
  ctx.db.ingest([other]);
  const sent: string[] = [];
  const llm: LLM = { async complete(req) { sent.push(req.prompt); return { ok: false, ms: 1, error: "unknown" }; } };
  expect(await tick(llm)).toBe("round");
  expect(sent).toEqual([expect.stringContaining("正常活动")]);
  expect(sent[0]).not.toContain("同一条登记");
  expect(store.frames().map(f => f.record_ids)).toEqual([[other.id]]);
  sliceStep(ctx.db, false, now + 8 * minute);
  expect(store.frames().filter(f => f.key.endsWith(":sign")).map(f => f.record_ids)).toEqual([batch.map(r => r.id)]);
});
