import { expect, test } from "bun:test";
import { decisionEvidenceReader } from "../src/distill/decision-evidence.ts";
import { AgentReads } from "../src/agent.ts";
import { updateGeneral } from "../src/general-settings.ts";
import { digestStep, projectStep, type LLM } from "../src/distill/run.ts";
import { DistillStore, type Fact } from "../src/distill/store.ts";
import type { RecordV1 } from "../../packages/record/index.ts";
import type { LLMRequest } from "../src/llm/index.ts";
import { fixture, setup } from "./helpers.ts";

const base = Date.parse("2026-11-13T10:00:00Z");
const iso = (minute: number) => new Date(base + minute * 60_000).toISOString();
const oldText = "展板 v1 定在周五九点出库。";
const newText = "取消展板 v1 的出库安排。";
const detail = { goal: "出库检查", progress: oldText, artifacts: { files: [], urls: [], commands: [], people: [] }, quotes: [] };
const projectOutput = { goal: "展板交付", status: newText, people: [], resolutions: [] };

function seed() {
  const ctx = setup(), store = new DistillStore(ctx.db);
  updateGeneral(ctx.db, { language: "zh" });
  store.upsertProject({ id: "p", name: "展板项目", keys: { repos: [], hosts: [], chats: [] }, brief: oldText, detail, needs_regen: 0 });
  function attach(thread: string, r: RecordV1) {
    const start = Date.parse(r.t_start), end = Date.parse(r.t_end ?? r.t_start);
    expect(ctx.db.ingest([r]).accepted).toBe(1);
    store.createFrame({ id: r.id, key: "fixture", record_ids: [r.id], t_start_ms: start, t_end_ms: end,
      chars: r.body.length, private: Number(r.sensitivity === "private"), status: "new" });
    store.assign(r.id, thread, "user", 1);
  }
  function add(id: string, thread: string, text: string, kind: Fact["kind"], r: RecordV1, origin: Fact["origin"] = "llm") {
    store.upsertThread({ id: thread, title: `展板 ${thread}`, project_id: "p", project_hint: "p", domain: "work",
      status: "paused", detail: { ...detail, progress: text }, brief: text, last_ms: Date.parse(r.t_start), needs_regen: 0 });
    attach(thread, r);
    store.writeFact({ id, thread_id: thread, project_id: "p", kind, text, origin, evidence: [r.id],
      valid_at: r.t_start, created_at: r.t_start });
    store.setState(`digest:${thread}`, { frames: [r.id], records: 1,
      brief_frames: [r.id], fact_ids: [id], user_facts: origin === "user" ? [id] : [] });
  }
  return { ...ctx, store, add, attach };
}

const note = (minute: number, body: string) => fixture({ source: "manual.note", t_start: iso(minute), body });
function model(calls: LLMRequest[], decide: (req: LLMRequest) => object[], fail = false): LLM {
  return { async complete<T>(req: LLMRequest) {
    calls.push(req);
    if (fail) return { ok: false, error: "合成临时故障", ms: 1 };
    const data = req.task === "project" ? { ...projectOutput, decision_replacements: decide(req) }
      : req.task === "thread_digest" ? {
        title: "展板出库已取消", detail: { ...detail, progress: newText }, domain: "work", in_project: true,
        status_hint: "paused", new_facts: [], invalidate: [],
      } : { brief: newText };
    return { ok: true, data: data as T, ms: 1 };
  } };
}

function replacement(req: LLMRequest, old: RecordV1, newer: RecordV1, version: string | null = "v1", oldQuote = oldText, newQuote = newText) {
  const refs = Object.entries(req.refs ?? {});
  const ref = (prefix: string, id: string) => refs.find(([key, value]) => key.startsWith(prefix) && value === id)?.[0];
  return { old_fact_id: ref("d", "old"), new_fact_id: ref("d", "new"), scope: { object: "展板", version },
    old: { record_id: ref("q", old.id), quote: oldQuote }, newer: { record_id: ref("q", newer.id), quote: newQuote } };
}

test("存量跨事项改口保留旧事实与原文，撤下旧搜索摘要；按现有慢轮重试并在撤回新原文时重算依赖", async () => {
  const ctx = seed(), calls: LLMRequest[] = [];
  const older = note(0, oldText), newer = note(5, newText);
  try {
    ctx.add("old", "shipping", oldText, "decision", older);
    ctx.add("new", "cancel", newText, "rejected", newer);
    const failed = { db: ctx.db, llm: model(calls, () => [], true) };
    expect((await projectStep(failed, ctx.store, base + 6 * 60_000)).failed).toBe(1);
    expect(ctx.store.fact("old")?.invalid_at).toBeNull();
    expect(ctx.store.getState("project_decisions:p")).toBeNull();

    const deps = { db: ctx.db, llm: model(calls, req => req.prompt.includes("decision_facts") ? [replacement(req, older, newer)] : []) };
    await projectStep(deps, ctx.store, base + 7 * 60_000);
    expect(ctx.store.fact("old")).toMatchObject({ text: oldText, superseded_by: "new", invalid_at: iso(5), evidence: [older.id] });
    expect(ctx.store.facts("thread_id", "shipping")).toEqual([]);
    expect(ctx.store.view("threads", "shipping", "evidence")?.facts).toContainEqual(ctx.store.fact("old"));
    expect(ctx.store.thread("shipping")).toMatchObject({ brief: null, needs_regen: 1 });
    expect(ctx.store.project("p")).toMatchObject({ brief: null, detail: null, needs_regen: 1 });
    const agent = new AgentReads(ctx.db);
    ctx.store.upsertThread({ ...ctx.store.thread("shipping")!, status: "active" });
    const context = agent.projectContext(ctx.store.project("p")!).value.text;
    expect(context).not.toContain(older.id);
    const search = async () => (await agent.handle("search", new URLSearchParams({ tool: "codex", q: "周五九点" }))).json();
    const result = await search();
    expect(result.threads).toEqual([]);
    expect(result.projects).toEqual([]);
    expect(result.records.map((r: { id: string }) => r.id)).toContain(older.id);

    await digestStep(deps, ctx.store, base + 8 * 60_000);
    expect(calls.find(req => req.task === "thread_digest")?.prompt).toContain(JSON.stringify({ historical: oldText, current: newText }));
    expect(ctx.store.thread("shipping")).toMatchObject({ brief: newText, needs_regen: 0 });
    await projectStep(deps, ctx.store, base + 9 * 60_000);
    expect(ctx.store.project("p")?.brief).toBe(newText);
    expect(ctx.db.delete(newer.id)).toBe(true);
    expect(ctx.store.thread("shipping")).toMatchObject({ brief: null, detail: null, needs_regen: 1 });
    expect(ctx.store.project("p")).toMatchObject({ brief: null, detail: null, needs_regen: 1 });
    expect(ctx.store.threadSupersessions("shipping")).toEqual([]);
    expect(ctx.db.get(older.id)?.body).toBe(oldText);
  } finally { ctx.cleanup(); }
});

for (const failure of ["版本不一致", "漏报版本", "本人手写事实", "助手发言", "私密证据", "时间重叠", "伪造原话"] as const) {
  test(`拒绝替代：${failure}`, async () => {
    const ctx = seed(), calls: LLMRequest[] = [];
    const text = ["版本不一致","漏报版本"].includes(failure) ? newText.replace("v1", "v10") : newText;
    const older = failure === "时间重叠" ? fixture({
      source: "claude_code.session", source_ref: "old-session", kind: "span", t_start: iso(0), t_end: iso(10),
      capture: { method: "file" }, body: `[我] ${oldText}`,
    }) : note(0, oldText);
    const newer = failure === "助手发言" ? fixture({ source: "claude_code.session", source_ref: "assistant-session", kind: "span", t_start: iso(5), t_end: iso(6),
      capture: { method: "file" }, body: `[AI] ${text}` })
      : { ...note(5, text), ...(failure === "私密证据" ? { sensitivity: "private" as const } : {}) };
    try {
      ctx.add("old", "shipping", oldText, "next", older, failure === "本人手写事实" ? "user" : "llm");
      ctx.add("new", "cancel", text, "rejected", newer);
      const deps = { db: ctx.db, llm: model(calls, req => [replacement(req, older, newer,
        failure === "漏报版本" ? null : "v1", oldText, failure === "伪造原话" ? `${text} 已确认签字。` : text)]) };
      await projectStep(deps, ctx.store, base + 15 * 60_000);
      expect(ctx.store.fact("old")).toMatchObject({ invalid_at: null, superseded_by: null });
      expect(ctx.store.thread("shipping")?.brief).toBe(oldText);
      if (failure === "私密证据" || failure === "助手发言") expect(calls.some(req => req.prompt.includes("decision_evidence"))).toBe(false);
      if (failure === "版本不一致" || failure === "时间重叠" || failure === "伪造原话") {
        expect(calls.some(req => req.prompt.includes("decision_evidence"))).toBe(true);
      }
    } finally { ctx.cleanup(); }
  });
}

test("迟到的旧录音不能在同一事项重开已取消排期，仍可通过依据和搜索找到原记录", async () => {
  const ctx = seed(), calls: LLMRequest[] = [];
  try {
    const cancellation = note(10, newText);
    ctx.add("new", "shipping", newText, "rejected", cancellation);
    const late = fixture({ source: "android.audio", kind: "span", t_start: iso(0), t_end: iso(5), body: `[10:01:00] 我：${oldText}同一场会议还确认了改用木箱包装。` });
    ctx.attach("shipping", late);
    ctx.db.db.prepare("UPDATE records SET t_received=? WHERE id=?").run(iso(11), cancellation.id);
    ctx.db.db.prepare("UPDATE records SET t_received=? WHERE id=?").run(iso(19), late.id);
    // 上次已经保存取消决定和详细版，但简略版生成失败，仍留着早期排期。
    ctx.store.upsertThread({ ...ctx.store.thread("shipping")!, brief: oldText, needs_regen: 1 });
    await digestStep({ db: ctx.db, llm: model(calls, () => []) }, ctx.store, base + 20 * 60_000);
    expect(calls.map(req => req.task)).toEqual(["thread_digest", "thread_brief"]);
    expect(calls[0]?.prompt).toContain("改用木箱包装");
    expect(calls[0]?.prompt).toContain(newText);
    expect(ctx.store.thread("shipping")).toMatchObject({ brief: newText, needs_regen: 0 });
    expect(ctx.store.facts("thread_id", "shipping").map(f => f.id)).toEqual(["new"]);
    expect(ctx.store.getState<{ frames: string[] }>("digest:shipping")?.frames).toContain(late.id);
    expect(ctx.store.view("threads", "shipping", "evidence")?.records).toContainEqual(expect.objectContaining({ id: late.id }));
    const found = await (await new AgentReads(ctx.db).handle("search", new URLSearchParams({ q: "周五九点", tool: "codex" }))).json();
    expect(found.records).toContainEqual(expect.objectContaining({ id: late.id }));

    const unrelated = note(12, "检查货架编号。");
    ctx.attach("shipping", unrelated);
    expect(ctx.db.delete(unrelated.id)).toBe(true);
    expect(ctx.store.getState("digest:shipping")).toBeNull();
    await digestStep({ db: ctx.db, llm: model(calls, () => []) }, ctx.store, base + 21 * 60_000);
    const rebuilt = calls.find(req => req.task === "thread_digest");
    expect(rebuilt?.prompt).toContain(newText);
    expect(rebuilt?.prompt).toContain("改用木箱包装");
    expect(ctx.store.thread("shipping")?.brief).toBe(newText);
  } finally { ctx.cleanup(); }
});

test("UTC 记录中的本地转写钟点不能落在片段外，核对时使用整个片段的边界", () => {
  const ctx = seed();
  try {
    const record = fixture({ source: "mac.audio", kind: "span", t_start: iso(0), t_end: iso(5),
      body: "[18:01:00] 我：取消展板 v1 的出库安排。" });
    ctx.add("decision", "meeting", newText, "rejected", record);
    expect(decisionEvidenceReader(ctx.store)(ctx.store.fact("decision")!)[0]?.turns)
      .toEqual([{ text: newText, start: base, end: base + 5 * 60_000 }]);
  } finally { ctx.cleanup(); }
});

test("Android 毫秒起点保留首秒的本人发言", () => {
  const ctx = seed();
  try {
    const start = base + 450;
    const r = fixture({ source: "android.audio", kind: "span", t_start: new Date(start).toISOString(),
      t_end: iso(5), body: "[10:00:00] 我：取消展板 v1 的出库安排。" });
    ctx.add("new", "meeting", newText, "rejected", r);
    expect(decisionEvidenceReader(ctx.store)(ctx.store.fact("new")!)[0]?.turns)
      .toEqual([{ text: newText, start, end: start }]);
  } finally { ctx.cleanup(); }
});

test.each(["detachFact", "detachRecord", "correct", "reclassify"])("后续决定发生 %s 时，依赖它的旧摘要立即撤下", async change => {
  const ctx = seed(), older = note(0, oldText), newer = note(5, newText);
  try {
    ctx.add("old", "shipping", oldText, "decision", older);
    ctx.add("new", "cancel", newText, "rejected", newer);
    ctx.store.invalidateFact("old", "new", "llm", iso(5));
    ctx.store.upsertThread({ ...ctx.store.thread("shipping")!, brief: newText });
    if (change === "detachFact") ctx.store.detachFact("new");
    if (change === "detachRecord") ctx.store.detachRecord(newer.id);
    if (change === "correct") ctx.store.writeFact({ ...ctx.store.fact("new")!, id: "edited", text: "只取消部分计划", origin: "user" }, "new");
    if (change === "reclassify") {
      const { classifyStep } = await import("../src/distill/run.ts");
      ctx.store.upsertThread({ ...ctx.store.thread("cancel")!, domain: null });
      const llm: LLM = { async complete<T>() { return { ok: true, data: { domain: "life", in_project: false } as T, ms: 1 }; } };
      await classifyStep({ db: ctx.db, llm }, ctx.store);
    }
    expect(ctx.store.thread("shipping")).toMatchObject({ brief: null, needs_regen: 1 });
    expect(ctx.store.project("p")?.brief).toBeNull();
  } finally { ctx.cleanup(); }
});

test("同批混入旧记录时按替代依据消解；没有替代事实时考虑长记录结束时间", async () => {
  const ctx = seed();
  try {
    ctx.add("open", "t", "等待核对", "open", note(30, "等待核对"));
    ctx.add("second", "t", "等待答复", "open", note(65, "等待答复"));
    ctx.attach("t", note(0, "先查看资料"));
    ctx.attach("t", { ...note(5, "下午已经完成答复。"), kind: "span", t_end: iso(69) });
    const confirmed = note(60, "电话记录已核对完成。");
    ctx.attach("t", confirmed);
    ctx.store.upsertThread({ ...ctx.store.thread("t")!, needs_regen: 1 });
    const llm: LLM = { async complete<T>(req: LLMRequest) {
      if(req.task !== "thread_digest") return {ok:true, data:{brief:"已核对"} as T, ms:1};
      const ref = (id:string) => Object.entries(req.refs!).find(([, value]) => value===id)![0];
      const record_id=ref(confirmed.id);
      return {ok:true,ms:1,data:{title:"核对",domain:"work",in_project:true,status_hint:"active",detail,
        new_facts:[{kind:"inference", text:"电话记录已核对",reason:null,confidence:0.7,evidence:[record_id],supports:[{record_id,text:confirmed.body}]}],
        invalidate:[{fact_id:ref("open"),replaced_by:0},{fact_id:ref("second"),replaced_by:null}]} as T};
    }};
    await digestStep({db:ctx.db,llm},ctx.store,base+70*60_000);
    expect(ctx.store.fact("open")?.superseded_by).toBeTruthy();
    expect(ctx.store.fact("second")?.invalid_at).toBeTruthy();
  } finally {ctx.cleanup();}
});
