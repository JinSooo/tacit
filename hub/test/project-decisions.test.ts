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
    ctx.store.setState("digest:shipping", { frames: [older.id], records: 1, fact_ids: ["old"] });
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

    const followUp = note(7, "需另行核对展板的包装。");
    ctx.attach("shipping", followUp);
    const failBrief: LLM = { async complete<T>(req: LLMRequest) {
      if (req.task === "thread_brief") return { ok: false, error: "合成简略版失败", ms: 1 };
      return deps.llm.complete<T>(req);
    } };
    expect((await digestStep({ db: ctx.db, llm: failBrief }, ctx.store, base + 8 * 60_000)).failed).toBe(1);
    const waiting = agent.projectContext(ctx.store.project("p")!).value.text;
    expect(waiting).not.toContain(older.id);
    expect(waiting).toContain(followUp.id);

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

test.each([
  { name: "同一发言谈到换版，引用明确取消旧版的那句", old: oldText, newer: "展板 v1 改成 v2，" + newText, cite: newText, version: "v1", accepted: true },
  { name: "大小写与预算小数", old: "预算 3.5 万，展板 V1 定在周五九点出库。", newer: newText, version: "v1", accepted: true },
  { name: "点分日期没有版本含义", old: "11.13 展板定在周五九点出库。", newer: "11.15 取消展板出库安排。", version: null, accepted: true },
  { name: "预发布后缀不同", old: "展板 v1-alpha 定在周五出库。", newer: "取消展板 v1-beta 的出库。", version: "v1", accepted: false },
  { name: "引用在后缀前截断", old: "周五发出展板 v1-alpha。", oldCite: "周五发出展板 v1", newer: "取消展板 v1_beta。", cite: "取消展板 v1", version: "v1", accepted: false },
  { name: "混在引用里的取消针对另一版", old: oldText, newer: "保留展板 v1 的出库安排，取消展板 v2 的出库安排。", version: "v1", accepted: false },
  { name: "遗漏无 v 前缀的候选版本", old: "展板 1.0-rc1 定在周五出库。", newer: "取消展板 1.0-rc2 的出库。", version: null, accepted: false },
  { name: "遗漏对象后的裸版本号", old: "展板 1.0 定在周五出库。", newer: "取消展板 2.0 的出库。", version: null, accepted: false },
  { name: "相同完整预发布版本", old: "展板 v1.0-rc1 定在周五出库。", newer: "取消展板 V1.0-rc1 的出库。", version: "v1.0-rc1", accepted: true },
])("按引用的对象核对版本：$name", async example => {
  const ctx = seed(), older = note(0, example.old), newer = note(5, example.newer);
  try {
    ctx.add("old", "shipping", example.old, "decision", older);
    ctx.add("new", "cancel", example.newer, "rejected", newer);
    const llm = model([], req => [replacement(req, older, newer, example.version, example.oldCite ?? example.old, example.cite ?? example.newer)]);
    await projectStep({ db: ctx.db, llm }, ctx.store, base + 6 * 60_000);
    expect(ctx.store.fact("old")?.superseded_by).toBe(example.accepted ? "new" : null);
  } finally { ctx.cleanup(); }
});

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

test.each(["detachFact", "detachRecord", "correct", "reclassify", "digestReclassify", "merge"])("后续决定发生 %s 时，依赖它的旧摘要立即撤下", async change => {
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
    if (change === "digestReclassify") {
      ctx.attach("cancel", note(7, "这场讨论属于私人事务。"));
      ctx.store.upsertThread({ ...ctx.store.thread("cancel")!, needs_regen: 1 });
      const llm: LLM = { async complete<T>(req: LLMRequest) {
        const data = req.task === "thread_digest" ? { title: "私人事务", detail, domain: "life", in_project: false,
          status_hint: "paused", new_facts: [], invalidate: [] } : { brief: "已归入私人事务。" };
        return { ok: true, data: data as T, ms: 1 };
      } };
      expect(await digestStep({ db: ctx.db, llm }, ctx.store, base + 8 * 60_000)).toMatchObject({ updated: 1, failed: 0 });
      expect(ctx.store.thread("cancel")).toMatchObject({ project_id: null, brief: "已归入私人事务。", needs_regen: 0 });
    }
    if (change === "merge") {
      ctx.store.upsertThread({ id: "other", title: "其他事项", status: "active", needs_regen: 0 });
      ctx.db.db.transaction(() => ctx.store.mergeThreads("cancel", "other"))();
      expect(ctx.store.fact("new")).toMatchObject({ thread_id: "other", project_id: null });
    }
    expect(ctx.store.thread("shipping")).toMatchObject({ brief: null, needs_regen: 1 });
    expect(ctx.store.project("p")?.brief).toBeNull();
  } finally { ctx.cleanup(); }
});

test("同批混入旧记录时按替代依据消解；没有替代事实或具体原话时保留未决", async () => {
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
    expect(ctx.store.fact("second")?.invalid_at).toBeNull();
  } finally {ctx.cleanup();}
});

test.each([null, "p"].flatMap(projectId => ([
  ["open", "展柜用哪种颜色还没定。", "展柜就用红色。"],
  ["next", "给供应商打电话。", "不打电话了，改发邮件。"],
  ["decision", "发布包版本定为 v2.0。", "改为 v2.1，原来的不发了。"],
  ["decision", "目录工具只支持 Android。", "目录工具改为同时支持 Android 和 Mac。"],
  ["decision", "货架清单用 Redis7。", "货架清单改用内存实现。"],
] as const).map(([kind, old, change]) => ({ projectId, kind, old, change }))))(
  "同一事项的明确改口可替换旧事实 %#", async ({ projectId, kind, old, change }) => {
    const ctx = seed();
    try {
      ctx.add("old", "t", old, kind, note(0, old));
      if (!projectId) {
        ctx.store.upsertThread({ ...ctx.store.thread("t")!, project_id: null, project_hint: null });
        ctx.store.moveThreadFacts("t", "t", null);
      }
      const newer = note(5, change);
      ctx.attach("t", newer);
      ctx.store.upsertThread({ ...ctx.store.thread("t")!, needs_regen: 1 });
      const llm: LLM = { async complete<T>(req: LLMRequest) {
        if (req.task !== "thread_digest") return { ok: true, ms: 1, data: { brief: change } as T };
        const ref = (id: string) => Object.keys(req.refs!).find(key => req.refs![key] === id)!;
        const record_id = ref(newer.id);
        return { ok: true, ms: 1, data: { title: "展柜准备", detail, domain: "work", in_project: !!projectId, status_hint: "active",
          new_facts: [{ kind: "decision", text: change, reason: "确认改口", confidence: 1, evidence: [record_id], supports: [{ record_id, text: change }] }],
          invalidate: [{ fact_id: ref("old"), replaced_by: 0, support: null }] } as T };
      } };
      expect(await digestStep({ db: ctx.db, llm }, ctx.store, base + 10 * 60_000)).toMatchObject({ updated: 1, failed: 0 });
      const oldFact = ctx.store.fact("old")!;
      expect(oldFact.invalid_at).toBe(newer.t_start);
      expect(ctx.store.facts("thread_id", "t")).toMatchObject([{ id: oldFact.superseded_by, kind: "decision", text: change, project_id: projectId }]);
      expect(ctx.store.decisionCitations(oldFact.id, oldFact.superseded_by!)?.current?.record_id).toBe(newer.id);
    } finally { ctx.cleanup(); }
  },
);

test.each(["verified", "conditional", "forged", "failed"] as const)("只有核对通过的结果推测允许钳低过高置信度：%s", async mode => {
  const ctx = seed();
  try {
    const waiting = "展柜灯具等待到货。", delivered = "展柜灯具已经到货并签收。";
    ctx.add("wait", "t", waiting, "open", note(0, waiting));
    const evidence = note(5, mode === "conditional" ? "如果展柜灯具已经到货并签收。"
      : mode === "failed" ? "展柜灯具已经到货并签收后，验收结果已撤销。" : delivered);
    ctx.attach("t", evidence);
    ctx.store.upsertThread({ ...ctx.store.thread("t")!, needs_regen: 1 });
    const llm: LLM = { async complete<T>(req: LLMRequest) {
      if (req.task !== "thread_digest") return { ok: true, ms: 1, data: { brief: delivered } as T };
      const ref = (id: string) => Object.keys(req.refs!).find(key => req.refs![key] === id)!;
      const record_id = ref(evidence.id);
      return { ok: true, ms: 1, data: { title: "展柜签收", detail, domain: "work", in_project: true, status_hint: "active",
        new_facts: [{ kind: "inference", text: delivered, reason: null, confidence: mode === "failed" ? 0.7 : 0.95, evidence: [record_id],
          supports: [{ record_id, text: mode === "forged" ? "展柜灯具今天中午到货了。" : delivered.replace(/。$/u, "") }] }],
        invalidate: [{ fact_id: ref("wait"), replaced_by: 0, support: null }] } as T };
    } };
    const result = await digestStep({ db: ctx.db, llm }, ctx.store, base + 10 * 60_000);
    expect(result.dropped_invalid_inference).toBe(mode === "conditional" ? 1 : 0);
    expect(result.dropped_ungrounded).toBe(mode === "forged" ? 1 : 0);
    const old = ctx.store.fact("wait")!;
    expect(old.invalid_at).toBe(mode === "verified" ? evidence.t_start : null);
    if (mode === "verified") expect(ctx.store.fact(old.superseded_by!)!).toMatchObject({ kind: "inference", confidence: 0.79, evidence: [evidence.id] });
  } finally { ctx.cleanup(); }
});

test.each(["within", "adjacent", "gap", "different session", "different device", "conditional", "continue", "choice", "completed", "wrong assent", "private", "intervening", "corrected"])(
  "只有紧接明确提议的完整确认才支持改口：%s", async scenario => {
    const ctx = seed();
    try {
      const ref = "exhibit#" + iso(0);
      const approval = "可以，按你说的改一下吧";
      const statement = scenario === "conditional" ? approval + "，但先等报价" : scenario === "continue" ? "继续" : approval;
      const proposal = (scenario === "completed" ? "已记录：" : "我建议") + oldText + (scenario === "choice" ? "还是改到周日？" : "");
      const session = (minute: number, body: string, source_ref: string) => fixture({
        source: "codex.session", kind: "span", source_ref, body, t_start: iso(minute), t_end: iso(minute),
      });
      const first = session(0, "[AI] " + proposal, ref);
      const second = session(2, (scenario === "within" ? "[AI] " + proposal + "\n\n" : "")
        + (scenario === "intervening" ? "[我] 先看看费用。\n\n" : "") + "[我] " + statement,
        (scenario === "different session" ? "other#" + iso(0) : ref) + (scenario === "gap" ? "#3" : "#2"));
      if (scenario === "different device") first.device = "another-mac";
      if (scenario === "private") first.sensitivity = "private";
      ctx.add("old", "shipping", oldText, "decision", second);
      if (scenario !== "within") {
        ctx.attach("shipping", first);
        ctx.db.db.prepare("UPDATE facts SET evidence=? WHERE id='old'").run(JSON.stringify([first.id, second.id]));
      }
      const newer = note(5, newText);
      ctx.add("new", "cancel", newText, "rejected", newer);
      ctx.store.setState("project_decisions:p", JSON.stringify(["new","old"]));
      const calls: LLMRequest[] = [];
      const llm = model(calls, req => {
        const link = replacement(req, second, newer);
        if (scenario === "corrected") ctx.db.ingest([fixture({ source: "manual.correction", corrects: first.id, body: "撤回这条建议", capture: { method: "manual" } })]);
        return [{...link, old: {...link.old, quote: scenario === "wrong assent" ? "同意" : approval}}];
      });
      await projectStep({ db: ctx.db, llm }, ctx.store, base + 10 * 60_000);
      expect(ctx.store.fact("old")?.superseded_by).toBe(["within","adjacent"].includes(scenario) ? "new" : null);
      if (scenario === "adjacent") expect(calls[0]?.prompt).toContain('"confirmed_proposal":');
      if (scenario === "private") expect(calls.some(c => c.prompt.includes(proposal))).toBe(false);
    } finally {ctx.cleanup();}
  });

test("同事项换了称呼，仍能按两侧原文共同提到的安排核对撤回", async () => {
  const ctx = seed();
  try {
    const proposal = "我建议把每批花盆都放到北门再交接。", assent = "同意";
    const old = fixture({ source: "codex.session", source_ref: "garden#" + iso(0), t_start: iso(0),
      body: "[AI] " + proposal + "\n\n[我] " + assent });
    const newer = note(5, "之前说从北门取货的，取消吧，还是送到温室。");
    ctx.add("old", "plants", "花盆改在北门交接。", "decision", old);
    ctx.add("new", "plants", "取消北门取货。", "rejected", newer);
    const calls: LLMRequest[] = [];
    await projectStep({ db: ctx.db, llm: model(calls, req => {
      const data = JSON.parse(req.prompt.split("<data>\n")[1]!.split("\n</data>")[0]!);
      const pair = data.shared_scope_phrases.find((p: { phrases: string[] }) => p.phrases.includes("北门"));
      expect(pair).toBeDefined();
      return [{ ...replacement(req, old, newer, null, assent, newer.body), scope: { object: "北门", version: null } }];
    }) }, ctx.store, base + 10*60_000);
    expect(ctx.store.fact("old")?.superseded_by).toBe("new");
    expect(ctx.store.thread("plants")?.brief).toBeNull();
    expect(ctx.db.get(old.id)?.body).toContain(proposal);
  } finally { ctx.cleanup(); }
});

test.each(["exact", "forged", "too early", "wrong version", "test only", "conditional", "user"] as const)(
  "同事项无替代事实只接受较晚且范围相符的真实结果原话：%s", async mode => {
    const ctx = seed();
    try {
      const topic = "合成面板 v1 macOS 等待上线。";
      ctx.add("wait", "t", topic, "open", note(30, topic), mode === "user" ? "user" : "llm");
      const body = mode === "wrong version" ? "合成面板 v1.1 macOS 已上线。"
        : mode === "test only" ? "合成面板 v1 macOS 测试通过，明天上线。"
        : mode === "conditional" ? "如果审批通过，合成面板 v1 macOS 已上线。"
        : "合成面板 v1 macOS 已上线。";
      const outcome = note(mode === "too early" ? 10 : 60, body);
      ctx.attach("t", outcome);
      ctx.store.upsertThread({ ...ctx.store.thread("t")!, needs_regen: 1 });
      const llm: LLM = { async complete<T>(req: LLMRequest) {
        if (req.task !== "thread_digest") return { ok: true, data: { brief: "更新合成面板状态" } as T, ms: 1 };
        const ref = (id: string) => Object.keys(req.refs!).find(key => req.refs![key] === id)!;
        const text = mode === "forged" ? "合成面板 v1 macOS 已正式上线。"
          : mode === "conditional" ? "合成面板 v1 macOS 已上线。" : body;
        return { ok: true, ms: 1, data: { title: "合成面板", detail, domain: "work", in_project: true, status_hint: "active",
          new_facts: [], invalidate: [{ fact_id: ref("wait"), replaced_by: null, support: { record_id: ref(outcome.id), text } }] } as T };
      } };
      await digestStep({ db: ctx.db, llm }, ctx.store, base + 61 * 60_000);
      expect(ctx.store.fact("wait")?.invalid_at).toBe(mode === "exact" ? outcome.t_start : null);
      const saved = ctx.store.decisionCitations("wait", null);
      if (mode === "exact") {
        expect(saved?.current?.record_id).toBe(outcome.id);
        expect(ctx.db.stored(outcome.id)!.body.slice(saved!.current!.offset, saved!.current!.offset + saved!.current!.length)).toBe(body);
      } else expect(saved).toBeNull();
    } finally { ctx.cleanup(); }
  },
);
