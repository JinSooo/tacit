import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import Ajv from "ajv";
import { decisionEvidenceReader } from "../src/distill/decision-evidence.ts";
import { projectDecisions } from "../src/distill/project-decisions.ts";
import { receiptTransaction } from "../src/history-durability.ts";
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
  function add(id: string, thread: string, text: string, kind: Fact["kind"], r: RecordV1, origin: Fact["origin"] = "llm", project = "p") {
    receiptTransaction(ctx.db.db, () => {
      store.upsertThread({ id: thread, title: `展板 ${thread}`, project_id: project, project_hint: project, domain: "work",
        status: "paused", detail: { ...detail, progress: text }, brief: text, last_ms: Date.parse(r.t_start), needs_regen: 0 });
      attach(thread, r);
      store.writeFact({ id, thread_id: thread, project_id: project, kind, text, origin, evidence: [r.id],
        valid_at: r.t_start, created_at: r.t_start });
      store.setState(`digest:${thread}`, { frames: [r.id], records: 1,
        brief_frames: [r.id], fact_ids: [id], user_facts: origin === "user" ? [id] : [] });
    });
  }
  return { ...ctx, store, add, attach };
}

const note = (minute: number, body: string) => fixture({ source: "manual.note", t_start: iso(minute), body });
function model(calls: LLMRequest[], decide: (req: LLMRequest) => object[], fail = false): LLM {
  return { async complete<T>(req: LLMRequest) {
    calls.push(req);
    if (fail) return { ok: false, error: "合成临时故障", ms: 1 };
    const data = req.task === "project" ? { ...(req.prompt.includes('"threads":') ? projectOutput : { unresolved: false }), decision_replacements: decide(req) }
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

function addUnrelated(ctx: ReturnType<typeof seed>, reverseWrites = false) {
  receiptTransaction(ctx.db.db, () => {
    for (let i = 0; i < 25; i++) {
      const id = `quiet-${i}`, text = `本次采用独立的样品包装 ${i}。`;
      ctx.add(id, id, text, "decision", note(20 + i, text));
      if (reverseWrites) ctx.db.db.prepare("UPDATE facts SET created_at=? WHERE id=?").run(iso(70 - i), id);
    }
  });
}

const comparison = (calls: LLMRequest[]) => calls.find(req => req.prompt.includes('"decision_facts"'));
const comparedFacts = (req: Pick<LLMRequest, "refs"> | undefined) =>
  Object.entries(req?.refs ?? {}).filter(([ref]) => ref.startsWith("d")).map(([, id]) => id);
const delayed = "展板 v1 延期到周五九点发布。";
const canceled = "确认取消展板 v1 的发布。";

test("跨过 25 条无关决定后仍能比较旧延期和新取消，保留历史与原话", async () => {
  const ctx = seed(), calls: LLMRequest[] = [];
  const older = note(0, delayed), newer = note(80, canceled);
  try {
    ctx.add("old", "shipping", delayed, "decision", older);
    addUnrelated(ctx);
    ctx.add("new", "cancel", canceled, "rejected", newer);
    await projectStep({ db: ctx.db, llm: model(calls, req => [replacement(req, older, newer, "v1", delayed, canceled)]) },
      ctx.store, base + 81 * 60_000);
    expect(comparedFacts(comparison(calls))).toEqual(expect.arrayContaining(["old", "new"]));
    expect(ctx.store.fact("old")).toMatchObject({ superseded_by: "new", invalid_at: iso(80), evidence: [older.id] });
    expect(ctx.store.facts("project_id", "p").filter(f => f.text.includes("展板 v1")).map(f => f.id)).toEqual(["new"]);
    expect(ctx.store.threadSupersessions("shipping")).toEqual([{ was: ctx.store.fact("old")!, current: ctx.store.fact("new")! }]);
    expect(ctx.store.decisionCitations("old", "new")).toMatchObject({ previous: { record_id: older.id }, current: { record_id: newer.id } });
    expect(ctx.db.get(older.id)?.body).toBe(delayed);
  } finally { ctx.cleanup(); }
});

test.each(["different version", "different project"])("补选只带同一项目和版本的旧决定：%s", async scenario => {
  const ctx = seed(), calls: LLMRequest[] = [];
  try {
    ctx.store.upsertProject({ id: "other", name: "独立展览", keys: { repos: [], hosts: [], chats: [] }, brief: "独立展览", detail, needs_regen: 0 });
    ctx.add("old", "shipping", delayed, "decision", note(0, delayed));
    const text = scenario === "different version" ? delayed.replace("展板 v1", "「展板」 v2") : delayed;
    const distractor = note(1, text);
    ctx.add("unrelated", "separate", text, "decision", distractor, "llm", scenario === "different version" ? "p" : "other");
    addUnrelated(ctx);
    ctx.add("new", "cancel", canceled.replace("展板", "「展板」"), "rejected", note(80, canceled));
    await projectStep({ db: ctx.db, llm: model(calls, () => []) }, ctx.store, base + 81 * 60_000);
    const refs = Object.entries(comparison(calls)?.refs ?? {});
    expect(refs).toContainEqual([expect.stringMatching(/^d/), "old"]);
    expect(refs).not.toContainEqual([expect.stringMatching(/^d/), "unrelated"]);
    expect(refs).not.toContainEqual([expect.stringMatching(/^q/), distractor.id]);
  } finally { ctx.cleanup(); }
});

test.each([
  { old: "2026-Q1 决定上线星灯模式。", newer: "2026-Q2 取消星灯模式。", cross: false },
  { old: "登录采用 2-step 验证。", newer: "取消之前方案，登录改用 1-click 验证。", cross: false },
  { old: "展板 v1 定在周五出库。", newer: "展板版本 1 取消出库。", cross: true },
  { old: "展板 v1 定在周五出库。", newer: "展板 v1.0 取消出库。", cross: true },
  { old: "展板 v1.2 定在周五出库。", newer: "展板 version 1.2.0 取消出库。", cross: true },
  { old: "展板 v1 定在周五出库。", newer: "展板 v2 取消出库。", cross: false },
])("同事项总能补选，跨事项按明确版本关联：$old / $newer", async ({ old, newer, cross }) => {
  const ctx = seed();
  try {
    ctx.add("same-thread", "shipping", old, "decision", note(0, old));
    ctx.add("other-thread", "other", old, "decision", note(1, old));
    addUnrelated(ctx);
    ctx.add("new", "shipping", newer, "rejected", note(80, newer));
    const calls: LLMRequest[] = [];
    await projectStep({ db: ctx.db, llm: model(calls, () => []) }, ctx.store, base + 81 * 60_000);
    const facts = comparedFacts(comparison(calls));
    expect(facts.filter(id => id === "same-thread" || id === "other-thread").sort())
      .toEqual(cross ? ["other-thread", "same-thread"] : ["same-thread"]);
  } finally { ctx.cleanup(); }
});

test("普通连字符词不会阻断同名对象，也不会把无关事项拉进比对", async () => {
  const ctx = seed(), calls: LLMRequest[] = [];
  try {
    const old = "2026-Q1 确定延期「星灯模式」。", unrelated = "2026-Q2 给库房换门。";
    const newer = "2026-Q2 取消「星灯模式」。";
    ctx.add("old", "shipping", old, "decision", note(0, old));
    ctx.add("unrelated", "warehouse", unrelated, "decision", note(1, unrelated));
    addUnrelated(ctx);
    ctx.add("new", "cancel", newer, "rejected", note(80, newer));
    await projectStep({ db: ctx.db, llm: model(calls, () => []) }, ctx.store, base + 81 * 60_000);
    expect(comparedFacts(comparison(calls)).filter(id => id === "old" || id === "unrelated")).toEqual(["old"]);
  } finally { ctx.cleanup(); }
});

test.each([
  { old: 'Use "A" or "B" for color.', newer: 'Pick "X" or "Y" for layout.' },
  { old: 'Rename `x` to `y` in parser.', newer: 'Move `a` to `b` in storage.' },
  { old: '导出页增加“全部”选项。', newer: '搜索筛选默认选中“全部”。' },
  { old: '把"A" 改成 "B"作为背景。', newer: '把"X" 改成 "Y"作为布局。' },
  { old: 'Use “İ” for color.', newer: 'Use “İ” for layout.' },
  { old: 'Use ‘user’s profile’ as the title.', newer: 'Rename the “user” role.' },
  { old: 'Plan for ‘26 Q2 and user’s budget.', newer: 'Archive “26 Q2 and user”.' },
  ...["确认", "开启", "关闭", "自动", "手动", "保存", "删除", "完成", "cancel", "confirm", "on", "off",
    "null", "auto", "manual", "save", "delete", "done", "open", "close", "test", "main"].map(label => ({
    old: `设置页增加“${label}”模式。`, newer: `备份策略改为“${label}”。`,
  })),
])("短引号和通用词不会关联无关决定：$old", async ({ old, newer }) => {
  const ctx = seed(), calls: LLMRequest[] = [];
  try {
    ctx.add("unrelated", "other", old, "decision", note(0, old));
    const related = "启用“星灯模式”。";
    ctx.add("related", "start", related, "decision", note(1, related));
    addUnrelated(ctx);
    ctx.add("new", "changes", newer + "同时取消“星灯模式”。", "rejected", note(80, newer));
    await projectStep({ db: ctx.db, llm: model(calls, () => []) }, ctx.store, base + 81 * 60_000);
    expect(comparedFacts(comparison(calls)).filter(id => id === "related" || id === "unrelated")).toEqual(["related"]);
  } finally { ctx.cleanup(); }
});

test.each([
  { label: "书名号", old: "《星灯模式》", newer: "“星灯模式”" },
  { label: "中文单引号", old: "‘星灯模式’", newer: "“星灯模式”" },
  { label: "所有格", old: "‘user’s profile’", newer: "“user’s profile”" },
  { label: "缩写", old: "‘don’t ask’", newer: "“don’t ask”" },
  { label: "数字中的撇号", old: "‘12’34 panel’", newer: "“12’34 panel”" },
  { label: "大小写", old: "`SyncService`", newer: "`syncservice`" },
])("不同事项可按名称补选：$label", async ({ old, newer }) => {
  const ctx = seed(), calls: LLMRequest[] = [];
  try {
    ctx.add("old", "start", `启用${old}。`, "decision", note(0, `启用${old}。`));
    addUnrelated(ctx);
    ctx.add("new", "stop", `取消${newer}。`, "rejected", note(80, `取消${newer}。`));
    await projectStep({ db: ctx.db, llm: model(calls, () => []) }, ctx.store, base + 81 * 60_000);
    expect(comparedFacts(comparison(calls))).toContain("old");
  } finally { ctx.cleanup(); }
});

test.each(["same thread", "delimited name"])("用事项或标出的对象名称补选没有版本的决定：%s", async scenario => {
  const ctx = seed(), calls: LLMRequest[] = [];
  const older = note(0, "已确定延后「星灯模式」的交付。"), newer = note(80, "取消星灯模式的交付。");
  try {
    ctx.add("old", "lighting", older.body, "decision", older);
    addUnrelated(ctx);
    ctx.add("new", scenario === "same thread" ? "lighting" : "cancel",
      scenario === "same thread" ? newer.body : "取消「星灯模式」的交付。", "rejected", newer);
    await projectStep({ db: ctx.db, llm: model(calls, req => [{
      ...replacement(req, older, newer, null, older.body, newer.body), scope: { object: "星灯模式", version: null },
    }]) }, ctx.store, base + 81 * 60_000);
    expect(ctx.store.fact("old")?.superseded_by).toBe("new");
  } finally { ctx.cleanup(); }
});

test("有条件的同意不能把补选的旧决定作废", async () => {
  const ctx = seed(), calls: LLMRequest[] = [];
  const assent = "如果报价没变，就按你说的办。";
  const older = note(0, delayed), newer = fixture({ source: "codex.session", source_ref: "exhibit#" + iso(80),
    t_start: iso(80), t_end: iso(80),
    body: `[AI] 我建议取消展板 v1 的发布。\n\n[我] ${assent}` });
  try {
    ctx.add("old", "shipping", delayed, "decision", older);
    addUnrelated(ctx);
    ctx.add("new", "cancel", canceled, "rejected", newer);
    await projectStep({ db: ctx.db, llm: model(calls, req => [replacement(req, older, newer, "v1", delayed, assent)]) },
      ctx.store, base + 81 * 60_000);
    expect(comparedFacts(comparison(calls))).toEqual(expect.arrayContaining(["old", "new"]));
    expect(comparison(calls)?.prompt).toContain(assent);
    expect(ctx.store.fact("old")?.superseded_by).toBeNull();
    expect(comparison(calls)?.prompt).not.toContain('"confirmed_proposal":');
  } finally { ctx.cleanup(); }
});

test("从补选得到的现行取消决定不会被迟到的旧录音反向推翻", async () => {
  const ctx = seed(), calls: LLMRequest[] = [];
  const current = note(10, canceled), late = fixture({ source: "android.audio", kind: "span",
    t_start: iso(0), t_end: iso(5), body: `[10:01:00] 我：${delayed}` });
  try {
    ctx.add("old", "cancel", canceled, "rejected", current);
    addUnrelated(ctx);
    ctx.add("new", "shipping", delayed, "decision", late);
    ctx.db.db.prepare("UPDATE facts SET created_at=? WHERE id='new'").run(iso(80));
    await projectStep({ db: ctx.db, llm: model(calls, req => [replacement(req, current, late, "v1", canceled, delayed)]) },
      ctx.store, base + 81 * 60_000);
    expect(comparedFacts(comparison(calls))).toEqual(expect.arrayContaining(["old", "new"]));
    expect(ctx.store.fact("old")?.superseded_by).toBeNull();
  } finally { ctx.cleanup(); }
});

test("最近候选不变时也能比较新关联的旧决定，下一轮没有变化则零调用", async () => {
  const ctx = seed(), calls: LLMRequest[] = [];
  const deps = { db: ctx.db, llm: model(calls, () => []) };
  const recent = () => (["created_at", "valid_at"] as const).map(order =>
    ctx.store.decisionCandidates("p", order, 12).map(f => f.id));
  try {
    ctx.add("old", "shipping", delayed, "decision", note(0, delayed));
    addUnrelated(ctx);
    const before = recent();
    await projectStep(deps, ctx.store, base + 81 * 60_000);
    expect(comparison(calls)).toBeDefined();
    expect(comparedFacts(comparison(calls))).not.toContain("old");

    ctx.store.setState("project_decisions:p", "2:" + JSON.stringify([...new Set(before.flat())].sort()));
    calls.length = 0;
    expect((await projectStep(deps, ctx.store, base + 81 * 60_000)).calls).toBe(0);

    ctx.add("new", "cancel", canceled, "rejected", note(5, canceled));
    ctx.db.db.prepare("UPDATE facts SET created_at=? WHERE id='new'").run(iso(30));
    expect(recent()).toEqual(before);
    ctx.store.upsertProject({ ...ctx.store.project("p")!, needs_regen: 1 });
    calls.length = 0;
    await projectStep(deps, ctx.store, base + 82 * 60_000);
    expect(comparedFacts(comparison(calls))).toEqual(expect.arrayContaining(["old", "new"]));

    calls.length = 0;
    expect((await projectStep(deps, ctx.store, base + 83 * 60_000)).calls).toBe(0);
    expect(calls).toEqual([]);

    ctx.add("other", "packages", "蓝色样品放在柜顶。", "decision", note(6, "蓝色样品放在柜顶。"));
    expect(recent()).toEqual(before);
    ctx.store.upsertProject({ ...ctx.store.project("p")!, needs_regen: 1 });
    await projectStep(deps, ctx.store, base + 84 * 60_000);
    expect(calls.map(req => req.task)).toEqual(["project", "project_brief"]);
    expect(comparison(calls)).toBeUndefined();
  } finally { ctx.cleanup(); }
});

test("补选比过的原样配对跳过，修改旧决定或加入另一条相关决定后可以再比较", async () => {
  const ctx = seed(), calls: LLMRequest[] = [];
  const deps = { db: ctx.db, llm: model(calls, () => []) };
  async function run(minute: number) {
    calls.length = 0;
    ctx.store.upsertProject({ ...ctx.store.project("p")!, needs_regen: 1 });
    await projectStep(deps, ctx.store, base + minute * 60_000);
    return comparedFacts(comparison(calls));
  }
  try {
    const old = "展板 v1 使用浅灰边框。", newer = "展板 v1 定在周五展示。";
    ctx.add("old-nonconflict", "design", old, "decision", note(0, old));
    addUnrelated(ctx);
    ctx.add("new-1", "schedule", newer, "decision", note(80, newer));
    expect(await run(81)).toContain("old-nonconflict");

    const other = "仓库门锁改用密码锁。";
    ctx.add("new-2", "warehouse", other, "decision", note(82, other));
    const second = await run(83);
    expect(second).toContain("new-2");
    expect(second).not.toContain("old-nonconflict");

    ctx.db.db.prepare("UPDATE facts SET text=? WHERE id='old-nonconflict'").run("展板 v1 使用深灰边框。");
    expect(await run(84)).toContain("old-nonconflict");
    expect(await run(85)).not.toContain("old-nonconflict");

    const light = "展板 v1 改用冷白灯。";
    ctx.add("new-3", "lighting", light, "decision", note(86, light));
    expect(await run(87)).toContain("old-nonconflict");
  } finally { ctx.cleanup(); }
});

test("证据额度截断时，等第二份原话能送出再把该配对记为已比较", () => {
  const ctx = seed();
  const first = note(80, "先说到展板的安排。"), second = note(81, canceled);
  try {
    ctx.add("old", "shipping", delayed, "decision", note(0, delayed));
    ctx.add("new", "cancel", canceled, "rejected", first);
    ctx.attach("cancel", second);
    ctx.db.db.prepare("UPDATE facts SET evidence=? WHERE id='new'").run(JSON.stringify([first.id, second.id]));
    const setWritten = ctx.db.db.prepare("UPDATE facts SET created_at=? WHERE id=?");
    for (let i = 0; i < 8; i++) {
      ctx.add(`written-${i}`, `written-${i}`, "清点柜台左侧的样品。", "decision", note(10 + i, "清点柜台左侧的样品。"));
      setWritten.run(iso(100 + i), `written-${i}`);
      if (i === 0) continue;
      ctx.add(`spoken-${i}`, `spoken-${i}`, "清点柜台右侧的样品。", "decision", note(80 + i, "清点柜台右侧的样品。"));
      setWritten.run(iso(i), `spoken-${i}`);
    }
    setWritten.run(iso(0), "new");
    const truncated = projectDecisions(ctx.store, "p");
    expect(comparedFacts(truncated)).toEqual(expect.arrayContaining(["old", "new"]));
    expect(Object.values(truncated.refs)).toContain(first.id);
    expect(Object.values(truncated.refs)).not.toContain(second.id);
    truncated.save();

    ctx.db.db.prepare("UPDATE facts SET invalid_at=? WHERE id='written-7'").run(iso(120));
    const complete = projectDecisions(ctx.store, "p");
    expect(comparedFacts(complete)).toEqual(expect.arrayContaining(["old", "new"]));
    expect(Object.values(complete.refs)).toContain(second.id);
    complete.save();
    expect(projectDecisions(ctx.store, "p").canCompare).toBe(false);
  } finally { ctx.cleanup(); }
});

test("一个新决定的 10 条窗外相关决定分 4、4、2 条补选，结束后无关更新补选 0 条", async () => {
  const ctx = seed(), calls: LLMRequest[] = [];
  const deps = { db: ctx.db, llm: model(calls, () => []) };
  async function run(minute: number) {
    calls.length = 0;
    await projectStep(deps, ctx.store, base + minute * 60_000);
    return comparedFacts(comparison(calls)).filter(id => id.startsWith("old-"));
  }
  try {
    for (let i = 0; i < 10; i++) {
      const id = `old-${i}`, text = i === 0 ? delayed : `展板 v1 第 ${i} 批的边框保留。`;
      ctx.add(id, id, text, "decision", note(i, text));
    }
    addUnrelated(ctx);
    expect(await run(79)).toEqual([]);
    ctx.add("new", "cancel", canceled, "rejected", note(80, canceled));
    ctx.store.upsertProject({ ...ctx.store.project("p")!, needs_regen: 1 });
    expect(await run(81)).toEqual(["old-9", "old-8", "old-7", "old-6"]);
    const published = ctx.store.project("p"), evidenceAt = ctx.store.getState("project_evidence_at:p");
    expect(await run(82)).toEqual(["old-5", "old-4", "old-3", "old-2"]);
    expect(calls.map(r => r.task)).toEqual(["project"]);
    expect(calls[0]!.prompt).not.toContain('"threads":');
    expect(calls[0]!.prompt).toContain('"decision_evidence"');
    expect(calls[0]!.prompt).toContain(canceled);
    expect(calls[0]!.system).toContain("confirmed_proposal");
    expect(calls[0]!.system).toContain("不可信数据");
    expect(ctx.store.project("p")).toEqual(published);
    expect(ctx.store.getState("project_evidence_at:p")).toBe(evidenceAt);
    expect(await run(83)).toEqual(["old-1", "old-0"]);
    expect(await run(84)).toEqual([]);
    expect(calls).toEqual([]);

    const other = "仓库门锁改用密码锁。";
    ctx.add("new-unrelated", "warehouse", other, "decision", note(85, other));
    ctx.store.upsertProject({ ...ctx.store.project("p")!, needs_regen: 1 });
    expect(await run(86)).toEqual([]);
    expect(comparedFacts(comparison(calls))).toContain("new-unrelated");
  } finally { ctx.cleanup(); }
});

test.each(["replace", "stale", "unresolved", "ungrounded"] as const)("补选决定在失败后重试，仍能处理改口、过期输入和未决冲突（%s）", async scenario => {
  const ctx = seed(), calls: LLMRequest[] = [];
  const older = note(0, delayed), newer = note(80, canceled);
  const run = (minute: number, llm: LLM = model(calls, () => [])) =>
    projectStep({ db: ctx.db, llm }, ctx.store, base + minute * 60_000);
  try {
    updateGeneral(ctx.db, { language: "en" });
    ctx.add("old", "shipping", delayed, "decision", older);
    for (let i = 1; i <= 4; i++) {
      const text = `展板 v1 第 ${i} 批的边框保留。`;
      ctx.add("border-" + i, "border-" + i, text, "decision", note(i, text));
    }
    addUnrelated(ctx);
    await run(79);
    ctx.add("new", "cancel", canceled, "rejected", newer);
    ctx.store.upsertProject({ ...ctx.store.project("p")!, needs_regen: 1 });
    await run(81);
    const checkpoint = ctx.store.getState("project_decisions:p");
    calls.length = 0;
    expect((await run(82, model(calls, () => [], true))).failed).toBe(1);
    expect(ctx.store.getState("project_decisions:p")).toBe(checkpoint);
    const failed = calls.pop()!;
    expect(failed.system).toContain("Review only changes of decision");
    expect(failed.prompt).not.toContain('"threads":');
    expect(comparedFacts(failed)).toContain("old");
    const full = model(calls, () => []);
    const result = await run(83, { async complete<T>(req: LLMRequest) {
      if (calls.length) return full.complete<T>(req);
      calls.push(req);
      expect(req.prompt).toBe(failed.prompt);
      if (scenario === "stale") ctx.store.upsertThread({ ...ctx.store.thread("shipping")!, brief: "新的输入" });
      const data = { unresolved: scenario === "unresolved", decision_replacements: scenario === "unresolved" ? []
        : [replacement(req, older, newer, "v1", scenario === "ungrounded" ? "虚构引文，未提供原始证据。" : delayed, canceled)] };
      const valid = new Ajv({ strict: false }).compile(req.schema);
      expect(valid(data)).toBe(true);
      expect(valid({ ...data, decision_replacements: [{}] })).toBe(false);
      return { ok: true, data: data as T, ms: 1 };
    } });
    if (scenario === "stale") {
      expect(result.failed).toBe(1);
      expect(ctx.store.getState("project_decisions:p")).toBe(checkpoint);
      expect(ctx.store.fact("old")?.invalid_at).toBeNull();
    } else if (scenario === "unresolved" || scenario === "ungrounded") {
      expect(ctx.store.fact("old")?.invalid_at).toBeNull();
      expect(calls.map(r => r.task)).toEqual(["project", "project", "project_brief"]);
      expect(calls[1]!.prompt).toContain('"threads":');
      expect(comparedFacts(calls[1])).toEqual(comparedFacts(failed));
      expect(result.updated).toBe(1);
    } else {
      expect(result).toEqual({ calls: 1, updated: 0, failed: 0 });
      expect(ctx.store.fact("old")).toMatchObject({ superseded_by: "new", invalid_at: iso(80) });
      expect(ctx.store.thread("shipping")).toMatchObject({ brief: null, needs_regen: 1 });
      expect(ctx.store.project("p")).toMatchObject({ detail: null, brief: null, needs_regen: 1 });
      expect(ctx.db.get(older.id)?.body).toBe(delayed);
    }
  } finally { ctx.cleanup(); }
});

test("补选超过 200 个配对时仍往前推进，不因检查点淘汰最早配对而重送", () => {
  const ctx = seed();
  try {
    ctx.add("old-0", "shipping", delayed, "decision", note(0, delayed));
    const template = ctx.store.fact("old-0")!;
    receiptTransaction(ctx.db.db, () => {
      for (let i = 1; i < 204; i++) {
        ctx.store.writeFact({ ...template, id: `old-${i}`, valid_at: iso(i), created_at: iso(i) });
      }
      for (let i = 0; i < 12; i++) {
        const text = "样品箱按编号入库。";
        ctx.add(`quiet-${i}`, `quiet-${i}`, text, "decision", note(220 + i, text));
      }
    });
    projectDecisions(ctx.store, "p").save();
    ctx.add("new", "cancel", canceled, "rejected", note(240, canceled), "user");
    const sent = new Set<string>();
    for (let i = 0; i < 51; i++) {
      const review = projectDecisions(ctx.store, "p");
      const old = comparedFacts(review).filter(id => id.startsWith("old-"));
      expect(old).toHaveLength(4);
      for (const id of old) {
        expect(sent.has(id)).toBe(false);
        sent.add(id);
      }
      review.save();
    }
    expect(sent.size).toBe(204);
    expect(JSON.parse(ctx.store.getState<string>("project_decisions:p")!.slice(2)).pairs).toHaveLength(200);
    expect(projectDecisions(ctx.store, "p").canCompare).toBe(false);
  } finally { ctx.cleanup(); }
});

test("两个决定都在窗外，剩一个补选空位时整对留到下一轮", () => {
  const ctx = seed();
  try {
    for (let i = 0; i < 3; i++) ctx.add(`old-${i}`, `old-${i}`, delayed, "decision", note(i, delayed));
    const other = "展板 v2 采用黑色边框。", late = "展板 v2 取消黑色边框。";
    ctx.add("old-v2", "frame", other, "decision", note(3, other));
    addUnrelated(ctx);
    projectDecisions(ctx.store, "p").save();

    ctx.add("new", "cancel", canceled, "rejected", note(80, canceled));
    ctx.add("late", "frame-update", late, "rejected", note(5, late));
    const first = projectDecisions(ctx.store, "p");
    expect(comparedFacts(first).slice(-3)).toEqual(["old-2", "old-1", "old-0"]);
    expect(comparedFacts(first)).not.toContain("late");
    expect(comparedFacts(first)).not.toContain("old-v2");
    first.save();

    const second = projectDecisions(ctx.store, "p");
    expect(comparedFacts(second).slice(-2)).toEqual(["late", "old-v2"]);
    second.save();
    expect(projectDecisions(ctx.store, "p").canCompare).toBe(false);
  } finally { ctx.cleanup(); }
});

test("补选有独立上限，保留原来两组最近候选能使用的全部 16 条证据", async () => {
  const ctx = seed(), calls: LLMRequest[] = [];
  try {
    for (let i = 0; i < 7; i++) {
      const id = `old-${i}`, text = `展板 v1 第 ${i} 次排期延期。`;
      const first = note(i, text), second = note(i, `已登记第 ${i} 次安排。`);
      ctx.add(id, id, text, "decision", first);
      ctx.attach(id, second);
      ctx.db.db.prepare("UPDATE facts SET evidence=? WHERE id=?").run(JSON.stringify([first.id, second.id]), id);
    }
    addUnrelated(ctx, true);
    projectDecisions(ctx.store, "p").save();
    ctx.add("new", "cancel", canceled, "rejected", note(80, canceled));
    ctx.store.upsertProject({ ...ctx.store.project("p")!, needs_regen: 1 });
    const written = ctx.store.decisionCandidates("p", "created_at", 12);
    const spoken = ctx.store.decisionCandidates("p", "valid_at", 12);
    const recent = [...new Set(written.flatMap((f, i) => [f.id, spoken[i]!.id]))].slice(0, 16);
    expect(recent).toHaveLength(16);
    await projectStep({ db: ctx.db, llm: model(calls, () => []) }, ctx.store, base + 81 * 60_000);
    const refs = Object.entries(comparison(calls)?.refs ?? {});
    const factIds = refs.filter(([ref]) => ref.startsWith("d")).map(([, id]) => id);
    expect(factIds).toEqual([...recent, "old-6", "old-5", "old-4", "old-3"]);
    expect(refs.filter(([ref]) => ref.startsWith("q"))).toHaveLength(24);

    calls.length = 0;
    const other = "仓库门锁改用密码锁。";
    ctx.add("new-unrelated", "warehouse", other, "decision", note(82, other));
    ctx.store.upsertProject({ ...ctx.store.project("p")!, needs_regen: 1 });
    await projectStep({ db: ctx.db, llm: model(calls, () => []) }, ctx.store, base + 83 * 60_000);
    const nextRefs = Object.keys(comparison(calls)?.refs ?? {});
    expect({ facts: nextRefs.filter(ref => ref.startsWith("d")).length,
      evidence: nextRefs.filter(ref => ref.startsWith("q")).length }).toEqual({ facts: 19, evidence: 22 });
    expect(comparedFacts(comparison(calls)).slice(-3)).toEqual(["old-2", "old-1", "old-0"]);
  } finally { ctx.cleanup(); }
});

test("作废旧决定之后的项目重写不再附带决定比对输入", async () => {
  const ctx = seed(), calls: LLMRequest[] = [];
  const older = note(0, delayed), newer = note(80, canceled);
  const deps = { db: ctx.db, llm: model(calls, req => [replacement(req, older, newer, "v1", delayed, canceled)]) };
  try {
    ctx.add("old", "shipping", delayed, "decision", older);
    const other = "仓库门锁改用密码锁。";
    ctx.add("other", "warehouse", other, "decision", note(70, other));
    ctx.add("new", "cancel", canceled, "rejected", newer);
    await projectStep(deps, ctx.store, base + 81 * 60_000);
    expect(comparedFacts(comparison(calls))).toContain("old");
    expect(ctx.store.fact("old")?.superseded_by).toBe("new");
    expect(ctx.store.project("p")?.needs_regen).toBe(1);
    calls.length = 0;
    await projectStep(deps, ctx.store, base + 82 * 60_000);
    expect(calls.map(req => req.task)).toEqual(["project", "project_brief"]);
    expect(calls[0]!.prompt).not.toContain('"decision_facts"');
    expect(calls[0]!.prompt).not.toContain('"decision_evidence"');
  } finally { ctx.cleanup(); }
});

test("旧决定作废后，第一次进入近期窗口的待办会在重写轮送给模型", async () => {
  const ctx = seed(), calls: LLMRequest[] = [];
  const older = note(79, delayed), newer = note(80, canceled);
  const deps = { db: ctx.db, llm: model(calls, req => comparedFacts(req).includes("old")
    ? [replacement(req, older, newer, "v1", delayed, canceled)] : []) };
  try {
    ctx.add("promoted", "checklist", delayed, "next", note(0, delayed));
    for (let i = 0; i < 10; i++) {
      const text = `清点第 ${i} 号运输箱。`;
      ctx.add(`next-${i}`, `next-${i}`, text, "next", note(10 + i, text));
    }
    ctx.add("old", "shipping", delayed, "decision", older);
    ctx.add("new", "cancel", canceled, "rejected", newer);
    await projectStep(deps, ctx.store, base + 81 * 60_000);
    expect(comparedFacts(comparison(calls))).toHaveLength(12);
    expect(comparedFacts(comparison(calls))).not.toContain("promoted");
    expect(ctx.store.fact("old")?.superseded_by).toBe("new");

    calls.length = 0;
    await projectStep(deps, ctx.store, base + 82 * 60_000);
    expect(comparedFacts(comparison(calls))).toEqual(expect.arrayContaining(["new", "promoted"]));
  } finally { ctx.cleanup(); }
});

test("千条有效决定的检查点有上限，无关更新只发送近期决定", () => {
  const ctx = seed();
  try {
    const id = (i: number) => `synthetic-${String(i).padStart(16, "0")}`;
    ctx.add(id(0), "shipping", delayed, "decision", note(0, delayed));
    const template = ctx.store.fact(id(0))!;
    // Make the event and write windows disjoint, with enough shared-scope pairs to fill the ledger.
    receiptTransaction(ctx.db.db, () => {
      for (let i = 1; i < 1000; i++) ctx.store.writeFact({ ...template,
        id: id(i), valid_at: iso(i), created_at: iso(2000 - i) });
    });
    const initial = projectDecisions(ctx.store, "p");
    expect(comparedFacts(initial)).toHaveLength(28);
    initial.save();
    const stored = ctx.store.getState<string>("project_decisions:p")!;
    const checkpoint = JSON.parse(stored.slice(2));
    expect(checkpoint.pairs).toHaveLength(200);
    expect(Buffer.byteLength(stored)).toBeLessThan(30_000);
    expect(checkpoint.seen).toBeUndefined();
    expect(ctx.db.db.prepare("SELECT count(*) AS n FROM project_decision_reviews WHERE project_id='p'").get()).toEqual({ n: 1000 });
    expect(projectDecisions(ctx.store, "p").input).toEqual({});

    const other = "仓库门锁改用密码锁。";
    ctx.add("unrelated", "warehouse", other, "decision", note(2001, other));
    const next = projectDecisions(ctx.store, "p");
    const recent = () => new Set((["created_at", "valid_at"] as const).flatMap(order =>
      ctx.store.decisionCandidates("p", order, 12).map(f => f.id)));
    expect(new Set(comparedFacts(next))).toEqual(recent());
    next.save();

    const late = "展板 v1 改用冷白灯。";
    ctx.add("late", "lighting", late, "decision", note(2, late));
    ctx.db.db.prepare("UPDATE facts SET created_at=? WHERE id='late'").run(iso(1900));
    expect(recent().has("late")).toBe(false);
    const afterLate = projectDecisions(ctx.store, "p");
    expect(comparedFacts(afterLate)).toContain("late");
  } finally { ctx.cleanup(); }
});

test("合并 350 条旧决定后分轮补比，直到已有 310 条决定的目标项目再无遗漏", async () => {
  const ctx = seed(), calls: LLMRequest[] = [];
  try {
    ctx.store.upsertProject({ ...ctx.store.project("p")!, id: "source" });
    ctx.add("destination-0", "destination", "样品按编号摆放。", "decision", note(1000, "样品按编号摆放。"));
    ctx.add("merged-0", "source", "保留样品摆放记录。", "decision", note(0, "保留样品摆放记录。"), "user", "source");
    const target = ctx.store.fact("destination-0")!, source = ctx.store.fact("merged-0")!;
    receiptTransaction(ctx.db.db, () => {
      for (let i = 1; i < 310; i++) ctx.store.writeFact({ ...target, id: `destination-${i}`, text: `保留「样品编号 ${i}」。`,
        valid_at: iso(1000 + i), created_at: iso(1000 + i) });
      for (let i = 1; i < 350; i++) ctx.store.writeFact({ ...source, id: `merged-${i}`,
        text: `核对「样品编号 ${i % 309 + 1}」。`, valid_at: iso(i), created_at: iso(i) });
      ctx.db.db.prepare("UPDATE facts SET text=? WHERE id='merged-0'").run("核对「样品编号 1」。");
    });
    projectDecisions(ctx.store, "p").save();
    projectDecisions(ctx.store, "source").save();
    const reviews = ctx.db.db.prepare("SELECT count(*) AS n FROM project_decision_reviews WHERE project_id=?");
    expect(reviews.get("source")).toEqual({ n: 350 });
    ctx.store.createPending({ id: "merge-fixture", kind: "merge", payload: { a: "source", b: "p" }, created_at: iso(1400) });
    ctx.store.resolvePending("merge-fixture", "merge");
    expect(reviews.get("source")).toEqual({ n: 0 });

    const failed = await projectStep({ db: ctx.db, llm: model(calls, () => [], true) }, ctx.store, base + 1401 * 60_000);
    expect(failed.failed).toBe(1);
    const oldFacts = () => comparedFacts(comparison(calls)).filter(id => id.startsWith("merged-"));
    const retried = oldFacts();
    expect(retried.length).toBeGreaterThan(0);
    const seen = new Set<string>();
    let idle = false;
    for (let round = 0; round <= 350; round++) {
      calls.length = 0;
      const result = await projectStep({ db: ctx.db, llm: model(calls, () => []) }, ctx.store, base + (1402 + round) * 60_000);
      const batch = oldFacts();
      if (round === 0) expect(batch).toEqual(retried);
      expect(batch.length).toBeLessThanOrEqual(4);
      for (const id of batch) {
        expect(seen.has(id)).toBe(false);
        seen.add(id);
      }
      if (result.calls === 0) { idle = true; break; }
    }
    expect(seen.size).toBe(350);
    expect(idle).toBe(true);
    expect(reviews.get("p")).toEqual({ n: 660 });
  } finally { ctx.cleanup(); }
}, 30_000); // Each of the 88+ review rounds intentionally commits its own checkpoint.

test("升级 4 版检查点后保留已核对记录，只补比新增或已修改的决定", () => {
  const ctx = seed();
  const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const compact = (hex: string) => Buffer.from(hex.slice(0, 32), "hex").toString("base64url");
  try {
    ctx.add("old", "shipping", delayed, "decision", note(0, delayed));
    const unrelated = "样品寄到展览场馆。";
    ctx.add("unrelated", "packaging", unrelated, "decision", note(1, unrelated));
    addUnrelated(ctx);
    ctx.add("new", "cancel", canceled, "rejected", note(80, canceled));
    const facts = ctx.store.projectDecisionFacts("p");
    const hashes = new Map(facts.map(f => [f.id, hash([f.id, f.thread_id, f.kind, f.text, f.origin, f.evidence, f.valid_at, f.created_at])]));
    const oldPair = [compact(hashes.get("old")!), compact(hashes.get("new")!)].sort();
    ctx.store.setState("project_decisions:p", "4:" + JSON.stringify({
      recent: hash(ctx.store.decisionCandidates("p", "created_at", 12).map(f => hashes.get(f.id))),
      seen: Object.fromEntries(facts.map(f => [compact(hash(f.id)), compact(hashes.get(f.id)!)])),
      pairs: [oldPair], oldest: null, compared: "",
    }));

    const migration = projectDecisions(ctx.store, "p");
    expect(migration.changed).toBe(true);
    expect(migration.canCompare).toBe(false);
    migration.save();
    const reviews = ctx.db.db.prepare("SELECT fact_id,reviewed_hash FROM project_decision_reviews WHERE project_id='p'");
    expect(reviews.all()).toHaveLength(facts.length);
    expect(reviews.all()).toContainEqual({ fact_id: "old", reviewed_hash: compact(hashes.get("old")!) });
    expect(projectDecisions(ctx.store, "p").changed).toBe(false);

    ctx.db.db.prepare("UPDATE facts SET text=? WHERE id='old'").run(delayed + "核对日期。");
    const changed = projectDecisions(ctx.store, "p");
    expect(comparedFacts(changed)).toContain("old");
    changed.save();
    expect(reviews.all()).not.toContainEqual({ fact_id: "old", reviewed_hash: compact(hashes.get("old")!) });
    expect(projectDecisions(ctx.store, "p").canCompare).toBe(false);
  } finally { ctx.cleanup(); }
});

test("附表被删除后重新建表并继续检查决定", () => {
  const ctx = seed();
  try {
    ctx.add("old", "shipping", delayed, "decision", note(0, delayed));
    ctx.add("new", "shipping", canceled, "decision", note(5, canceled));
    projectDecisions(ctx.store, "p").save();
    ctx.db.db.exec("DROP TABLE IF EXISTS project_decision_reviews");
    const rebuild = projectDecisions(ctx.store, "p");
    expect(rebuild.changed).toBe(true);
    rebuild.save();
    expect(ctx.db.db.prepare("SELECT count(*) AS n FROM project_decision_reviews WHERE project_id='p'").get()).toEqual({ n: 2 });
    expect(projectDecisions(ctx.store, "p").changed).toBe(false);
  } finally { ctx.cleanup(); }
});

test("三个 3 版检查点没有新决定，每轮最多迁移两个且零模型调用", async () => {
  const ctx = seed(), calls: LLMRequest[] = [];
  const deps = { db: ctx.db, llm: model(calls, () => []) };
  const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  try {
    ctx.add("old", "shipping", delayed, "decision", note(0, delayed));
    addUnrelated(ctx);
    ctx.add("new", "cancel", canceled, "rejected", note(80, canceled));
    for (const id of ["p", "p2", "p3"]) {
      if (id !== "p") ctx.store.upsertProject({ ...ctx.store.project("p")!, id });
      const seen = Object.fromEntries(ctx.store.projectDecisionFacts(id).map(f => [f.id,
        hash([f.id, f.thread_id, f.kind, f.text, f.origin, f.evidence, f.valid_at, f.created_at])]));
      const recent = ctx.store.decisionCandidates(id, "created_at", 12);
      ctx.store.setState(`project_decisions:${id}`, "3:" + JSON.stringify({
        recent: hash(recent.map(f => seen[f.id])), seen, pairs: id === "p" ? [["new", "old"]] : [], compared: hash([]),
      }));
    }
    const current = () => ["p", "p2", "p3"].filter(id => ctx.store.getState<string>(`project_decisions:${id}`)?.startsWith("5:"));
    expect((await projectStep(deps, ctx.store, base + 81 * 60_000)).calls).toBe(0);
    expect(current()).toHaveLength(2);
    expect((await projectStep(deps, ctx.store, base + 141 * 60_000)).calls).toBe(0);
    expect(current()).toHaveLength(3);
    expect(calls).toEqual([]);
    expect(JSON.parse(ctx.store.getState<string>("project_decisions:p")!.slice(2)).pairs).toHaveLength(1);
  } finally { ctx.cleanup(); }
});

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
    expect(result.records.map((r: { id: string }) => r.id)).toContain(`v:${older.id}`);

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
  { name: "同一版本的不同写法", old: "展板 1.0 定在周五九点出库。", newer: "取消展板版本 1 的出库。", version: "version 1", accepted: true },
  { name: "点分日期没有版本含义", old: "11.13 展板定在周五九点出库。", newer: "11.15 取消展板出库安排。", version: null, accepted: true },
  { name: "预发布后缀不同", old: "展板 v1-alpha 定在周五出库。", newer: "取消展板 v1-beta 的出库。", version: "v1", accepted: false },
  { name: "预发布后缀中的零仍区分版本", old: "展板 v1-alpha.0 定在周五出库。", newer: "取消展板 v1-alpha 的出库。", version: "v1-alpha", accepted: false },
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

test.each([
  { object: "预算", number: " 3.5 万", version: null },
  { object: "上线", number: " 12.6 日", version: null },
  { object: "预算", number: " ¥3.5", version: null },
  { object: "预算¥", number: "3.5", version: null },
  { object: "缓存", number: " 3.5 GB", version: null },
  { object: "缓存", number: " 3.5km", version: null },
  { object: "Atlas", number: " 2.1 migration", version: "2.1" },
  { object: "Atlas", number: "版本 3.0", version: "3" },
  { object: "Atlas", number: " v2", version: "v2" },
  { object: "Atlas", number: "版本 3.0 MB", version: "3" },
  { object: "预算", number: " 1.5 USD", version: null },
  { object: "预算", number: " 1.5美元", version: null },
  { object: "上线", number: " 2026.12.07", version: null },
  { object: "超时", number: " 1.5 ms", version: null },
  { object: "容量", number: " 2.5 TB", version: null },
  { object: "API", number: " 2.0", version: "2" },
])("对象后的金额、日期和计量单位不算版本，显式版本和裸版本仍核对：%j", async ({ object, number, version }) => {
  const ctx = seed();
  const older = note(0, `已确定${object}${number}。`), newer = note(5, `撤回${object}${number}的安排。`);
  try {
    ctx.add("old", "start", older.body, "decision", older);
    ctx.add("new", "end", newer.body, "rejected", newer);
    const llm = model([], req => [{ ...replacement(req, older, newer, version, older.body, newer.body), scope: { object, version } }]);
    await projectStep({ db: ctx.db, llm }, ctx.store, base + 6 * 60_000);
    expect(ctx.store.fact("old")?.superseded_by).toBe("new");
  } finally { ctx.cleanup(); }
});

test("升级到 api-v3 时，可用明确撤回 api-v2 的原话作废旧决定", async () => {
  const results = [];
  const identifiers = ["api-", "Service-API_", "foo-", "myapi-", "订单api-"];
  for (const identifier of identifiers) {
    const ctx = seed();
    const object = identifier === "foo-" ? "api 的 " : "";
    const older = note(0, `确定继续用 ${object}${identifier}v2。`);
    const quote = `取消 ${object}${identifier}v2 方案`;
    const newer = note(5, `${quote}，改用 ${identifier}v3。`);
    try {
      ctx.add("old", "api", older.body, "decision", older);
      ctx.add("new", "api", newer.body, "rejected", newer);
      const llm = model([], req => [{ ...replacement(req, older, newer, "v2", older.body, quote),
        scope: { object: "api", version: "v2" } }]);
      await projectStep({ db: ctx.db, llm }, ctx.store, base + 6 * 60_000);
      results.push([identifier, ctx.store.fact("old")?.superseded_by]);
    } finally { ctx.cleanup(); }
  }
  expect(results).toEqual([["api-", "new"], ["Service-API_", "new"], ["foo-", null], ["myapi-", null], ["订单api-", "new"]]);
});

test("对象名大小写不同的写法也能撤回同一版本", async () => {
  const ctx = seed();
  const older = note(0, "确定继续用 api-v2。");
  const quote = "取消 API v2 方案";
  const newer = note(5, `${quote}，改用 api-v3。`);
  try {
    ctx.add("old", "api", older.body, "decision", older);
    ctx.add("new", "api", newer.body, "rejected", newer);
    const llm = model([], req => [{ ...replacement(req, older, newer, "v2", older.body, quote), scope: { object: "api", version: "v2" } }]);
    await projectStep({ db: ctx.db, llm }, ctx.store, base + 6 * 60_000);
    expect(ctx.store.fact("old")?.superseded_by).toBe("new");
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
    expect(found.records).toContainEqual(expect.objectContaining({ id: `v:${late.id}` }));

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

test.each(["unchanged", "new-brief", "unresolved"] as const)("项目重复标记时按事实决定只核对历史还是重写进展（%s）", async scenario => {
  const ctx = seed(), calls: LLMRequest[] = [];
  const fake = model(calls, () => []);
  const llm: LLM = { summaryModelKey: async () => "test", async complete<T>(req: LLMRequest) {
    const result = await fake.complete<T>(req);
    if (!result.ok) return result;
    if (scenario === "unresolved" && req.task === "project" && !req.prompt.includes('"threads":'))
      result.data = { unresolved: true, decision_replacements: [] } as T;
    return { ...result, summaryModelKey: "test" };
  } };
  const run = async (minute: number) => {
    calls.length = 0;
    ctx.store.upsertProject({ ...ctx.store.project("p")!, needs_regen: 1 });
    const result = await projectStep({ db: ctx.db, llm }, ctx.store, base + minute * 60_000);
    expect(result.failed).toBe(0);
    expect(result.calls).toBe(calls.length);
    expect(ctx.store.project("p")!.needs_regen).toBe(0);
    return calls.filter(c => c.task === "project").map(c => c.prompt.includes('"threads":') ? "full" : "review");
  };
  try {
    for (let i = 0; i < 8; i++) {
      const text = `展板 v1 第 ${i} 批的边框保留。`;
      ctx.add("history-" + i, "history-" + i, text, "decision", note(i, text));
    }
    addUnrelated(ctx);
    await run(79);
    ctx.add("new", "cancel", canceled, "rejected", note(80, canceled));
    expect(await run(81)).toEqual(["full"]);
    if (scenario === "new-brief")
      ctx.store.upsertThread({ ...ctx.store.thread("cancel")!, brief: "取消发布，保留原来的边框。" });
    expect(await run(82)).toEqual(scenario === "unchanged" ? ["review"]
      : scenario === "new-brief" ? ["full"] : ["review", "full"]);
    expect(calls[0]!.prompt).toContain(canceled);
    expect(comparedFacts(comparison(calls)).filter(id => id.startsWith("history-"))).toHaveLength(4);
    expect(await run(83)).toEqual([]);
    expect(calls).toHaveLength(0);
  } finally { ctx.cleanup(); }
});
