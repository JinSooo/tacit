import { AgentReads } from "../src/agent.ts";
import { updateGeneral } from "../src/general-settings.ts";
import { expect, test } from "bun:test";
import { fixture, setup } from "./helpers.ts";
import { DistillStore } from "../src/distill/store.ts";
import { projectStep, digestStep, type LLM } from "../src/distill/run.ts";
import { type LLMRequest } from "../src/llm/index.ts";
import { projectRequest } from "../src/distill/project-request.ts";
import { isReportedResult, resultQuoteBounds } from "../src/distill/decision-evidence.ts";
import { ModelCooldown, withModelCooldown } from "../src/distill/cooldown.ts";
import { localDateString, localDayStartAt } from "../src/local-date.ts";

const at = Date.parse("2026-11-13T12:00:00Z");
const detail = { goal: "固定目录安装", progress: "尚未安装", artifacts: { files: [], urls: [], commands: [], people: [] }, quotes: [] };
function seed(origin: "user" | "llm" = "llm") {
  const ctx = setup(), store = new DistillStore(ctx.db);
  updateGeneral(ctx.db, { language: "zh" });
  store.upsertProject({ id: "p", name: "合成项目", keys: { repos: [], hosts: [], chats: [] }, needs_regen: 1 });
  const old = fixture({ body: "固定目录安装尚未完成。" }), fresh = fixture({ t_start: new Date(at).toISOString(), body: "应用包内固定目录安装已经完成，重启后验证服务不再依赖源码。" });
  ctx.db.ingest([old, fresh]);
  for (const [id, r] of [["old", old], ["new", fresh]] as const) {
    store.upsertThread({ id, title: id === "old" ? "安装准备" : "安装验收", project_id: "p", project_hint: "p", domain: "work", status: "paused", brief: id === "old" ? "尚未安装" : fresh.body, detail, last_ms: Date.parse(r.t_start), needs_regen: 0 });
    store.createFrame({ id: `frame-${id}`, key: `app:${id}`, record_ids: [r.id], t_start_ms: Date.parse(r.t_start), t_end_ms: Date.parse(r.t_start), chars: r.body.length, private: 0, status: "new" });
    store.assign(`frame-${id}`, id, "llm", 1);
    store.setState(`digest:${id}`, { frames: [`frame-${id}`], records: 1, user_facts: [] });
  }
  store.writeFact({ id: "open", thread_id: "old", project_id: "p", kind: "open", text: old.body, origin, evidence: [old.id], valid_at: old.t_start, created_at: old.t_start });
  store.writeFact({ id: "completed", thread_id: "new", project_id: "p", kind: "decision", text: fresh.body, origin: "llm", evidence: [fresh.id], valid_at: fresh.t_start, created_at: fresh.t_start });
  return { ...ctx, store, old, fresh };
}
function model(ctx: ReturnType<typeof seed>, tamper?: (resolution: any) => void) {
  const calls: LLMRequest[] = [];
  const llm: LLM = { async complete<T>(req: LLMRequest) {
    calls.push(req);
    if (req.task === "project") {
      const input = JSON.parse(/<data>\n([\s\S]*)\n<\/data>/.exec(req.prompt)![1]!);
      if (!input.resolution_pairs.length) return { ok: true, data: { goal: "固定目录安装", status: "固定目录安装尚未完成", people: [], resolutions: [] } as T, ms: 1 };
      const resolution = { open_fact_id: input.facts.find((f: any) => f.kind === "open" && f.origin === "llm").id,
        by_fact_id: input.facts.find((f: any) => f.kind === "decision").id,
        record_id: input.completion_evidence?.[0]?.id ?? ctx.fresh.id, quote: ctx.fresh.body, reason: "相同的固定目录安装，后续提供了重启后的实际运行验收。" };
      tamper?.(resolution);
      return { ok: true, data: { goal: "固定目录安装", status: "固定目录安装已经完成", people: [], resolutions: [resolution] } as T, ms: 1 };
    }
    if (req.task === "thread_digest") return { ok: true, data: { title: "安装已验收", detail: { ...detail, progress: req.prompt.includes("后续进展") ? ctx.fresh.body : "尚未安装" }, new_facts: [], invalidate: [], domain: "work", in_project: true, status_hint: "active" } as T, ms: 1 };
    return { ok: true, data: { brief: req.prompt.includes(ctx.fresh.body) ? "安装已完成并重启验收" : "合成项目已更新" } as T, ms: 1 };
  } };
  return { calls, llm };
}

test("a resolution that withdraws a dependent thread still completes the project brief in the same round", async () => {
  const ctx = seed();
  try {
    ctx.store.upsertThread({ id: "dependent", title: "合成旧计划", project_id: "p", domain: "work", status: "paused", brief: "等待固定目录安装" });
    ctx.store.writeFact({ id: "earlier", thread_id: "dependent", project_id: "p", kind: "open", text: "等待安装", origin: "llm",
      evidence: [ctx.old.id], valid_at: ctx.old.t_start, created_at: ctx.old.t_start });
    ctx.store.invalidateFact("earlier", "open", "llm", ctx.old.t_start);
    const m = model(ctx);
    expect(await projectStep({ db: ctx.db, llm: m.llm }, ctx.store, at + 1)).toEqual({ calls: 2, updated: 1, failed: 0 });
    expect(ctx.store.thread("dependent")).toMatchObject({ brief: null, needs_regen: 1 });
    expect(ctx.store.project("p")!.brief).toBeTruthy();
    expect(ctx.store.getState("project_brief:p")).toBeNull();
  } finally { ctx.cleanup(); }
});

test("跨事项后续证据替代自动未决事实，无新片段仍先更新详细版再写摘要，归属不变", async () => {
  const ctx = seed();
  try {
    const m = model(ctx);
    await projectStep({ db: ctx.db, llm: m.llm }, ctx.store, at + 1);
    expect(ctx.store.facts("thread_id", "old").some(f => f.id === "open")).toBe(false);
    const replacement = ctx.store.facts("thread_id", "old")[0]!;
    expect(replacement.kind).toBe("inference");
    expect(replacement.text).toContain("后续进展");
    expect(replacement.evidence).toContain(ctx.fresh.id);
    expect(ctx.store.thread("old")).toMatchObject({ brief: null, needs_regen: 1, status: "paused" });
    await digestStep({ db: ctx.db, llm: m.llm }, ctx.store, at + 2);
    expect(m.calls.some(c => c.task === "thread_digest")).toBe(true);
    expect(ctx.store.thread("old")!.brief).toBe("安装已完成并重启验收");
    expect(ctx.db.db.prepare("SELECT thread_id FROM assignments WHERE frame_id='frame-new'").get()).toEqual({ thread_id: "new" });
    // 删除真实引用的后续原文，跨事项派生内容也必须同事务撤下。
    expect(ctx.db.delete(ctx.fresh.id)).toBe(true);
    expect(ctx.store.thread("old")!.brief).toBeNull();
    expect(ctx.store.thread("old")!.detail).toBeNull();
    expect(ctx.store.facts("thread_id", "old")).toHaveLength(0);
  } finally { ctx.cleanup(); }
});

test("用户事实、伪造引文、错误引用和没有同项目来源的结果不能被自动替换", async () => {
  for (const mode of ["user", "quote", "record", "project"] as const) {
    const ctx = seed(mode === "user" ? "user" : "llm");
    try {
      const m = model(ctx, r => {
        if (mode === "quote") r.quote = "这是原文没有提供的假完成证据，需要拒绝。";
        if (mode === "record") r.record_id = "outside";
        if (mode === "project") ctx.store.upsertThread({ ...ctx.store.thread("new")!, project_id: "other" });
      });
      await projectStep({ db: ctx.db, llm: m.llm }, ctx.store, at + 1);
      expect(ctx.store.facts("thread_id", "old").map(f => f.id)).toEqual(["open"]);
      expect(ctx.store.thread("old")!.brief).toBe("尚未安装");
    } finally { ctx.cleanup(); }
  }
});

test("项目调用失败不生成后续事实，保持旧检查点可重试", async () => {
  const ctx = seed();
  try {
    const llm: LLM = { async complete() { return { ok: false, error: "合成路由故障", ms: 1 }; } };
    expect((await projectStep({ db: ctx.db, llm }, ctx.store, at + 1)).failed).toBe(1);
    expect(ctx.store.facts("thread_id", "old").map(f => f.id)).toEqual(["open"]);
    expect(ctx.store.project("p")!.needs_regen).toBe(1);
  } finally { ctx.cleanup(); }
});

test("未决状态只写在旧摘要里也可补充后续依据，重复证据不再追加", () => {
  const ctx = seed();
  try {
    ctx.db.db.prepare("DELETE FROM facts WHERE id='open'").run();
    ctx.store.upsertThread({ ...ctx.store.thread("old")!, brief: "固定目录尚未安装" });
    const views = [{ id: "old", title: "安装准备", brief: "固定目录尚未安装", project: "合成项目", status: "paused", last: "" }];
    const request = projectRequest(ctx.store, "p", "合成项目", views);
    const input = JSON.parse(/<data>\n([\s\S]*)\n<\/data>/.exec(request.prompt)![1]!);
    const out = { goal: "安装", status: "已验收", people: [], resolutions: [{ open_fact_id: input.summary_targets[0].id,
      by_fact_id: input.facts.find((f: any) => f.kind === "decision").id, record_id: input.completion_evidence[0].id,
      quote: ctx.fresh.body, reason: "同一固定目录安装任务已有后续实际重启验收的直接证据。" }] };
    expect(request.apply(out, at + 1)).toBe(1);
    expect(ctx.store.thread("old")).toMatchObject({ brief: null, needs_regen: 1 });
    expect(ctx.store.facts("thread_id", "old")[0]!.evidence).toEqual([ctx.fresh.id]);
    expect(request.apply(out, at + 2)).toBe(0);
  } finally { ctx.cleanup(); }
});

test("跨时段会话按结束时间核对后续依据，多个独立引文都保留", () => {
  const ctx = seed();
  try {
    ctx.db.db.prepare("DELETE FROM facts WHERE id='open'").run();
    ctx.store.upsertThread({ ...ctx.store.thread("old")!, brief: "固定目录尚未安装", last_ms: at + 600_000 });
    const body = "应用包内固定目录安装已经完成，重启后验证服务不再依赖源码。固定目录安装已完成，使用合成数据通过第二次重启。";
    ctx.db.db.prepare("UPDATE records SET body=?,t_end=? WHERE id=?").run(body, new Date(at + 1200_000).toISOString(), ctx.fresh.id);
    const req = projectRequest(ctx.store, "p", "合成项目", [{ id: "old", title: "安装准备", brief: "固定目录尚未安装", project: "合成项目", status: "paused", last: "" }]);
    const input = JSON.parse(/<data>\n([\s\S]*)\n<\/data>/.exec(req.prompt)![1]!);
    const resolutions = body.split("。").filter(Boolean).map(quote => ({ open_fact_id: input.summary_targets[0].id,
      by_fact_id: input.facts.find((f: any) => f.kind === "decision").id, record_id: input.completion_evidence[0].id,
      quote, reason: "同一任务的实际安装及删除结果出现在这场对话后半段。" }));
    expect(req.apply({ goal: "安装", status: "完成", people: [], resolutions }, at + 1300_000)).toBe(2);
    expect(ctx.store.facts("thread_id", "old")).toHaveLength(2);
    expect(req.apply({ goal: "安装", status: "完成", people: [], resolutions }, at + 1400_000)).toBe(0);
  } finally { ctx.cleanup(); }
});

test("项目整理不重送已经明确核对的组合，也不送没有完成证据的猜测", async () => {
  const ctx = seed();
  try {
    const prompts: any[] = [];
    const llm: LLM = { async complete<T>(req: LLMRequest) {
      if (req.task === "project") {
        prompts.push(JSON.parse(/<data>\n([\s\S]*)\n<\/data>/.exec(req.prompt)![1]!));
        return { ok: true, data: { goal: "固定目录安装", status: "进行中", people: [], resolutions: [], unrelated_pairs: prompts.at(-1).resolution_pairs } as T, ms: 1 };
      }
      return { ok: true, data: { brief: "合成项目已更新" } as T, ms: 1 };
    } };
    ctx.store.writeFact({ id: "guess", thread_id: "new", project_id: "p", kind: "inference", text: "可能还要再装一次。", origin: "llm", evidence: [ctx.fresh.id], valid_at: ctx.fresh.t_start, created_at: ctx.fresh.t_start });
    await projectStep({ db: ctx.db, llm }, ctx.store, at + 1);
    expect(prompts[0].completion_evidence).toHaveLength(1);
    expect(prompts[0].facts.map((f: any) => f.kind).sort()).toEqual(["decision", "open"]);
    ctx.db.db.prepare("UPDATE projects SET needs_regen=1 WHERE id='p'").run();
    await projectStep({ db: ctx.db, llm }, ctx.store, at + 2);
    expect(prompts[1].completion_evidence).toHaveLength(0);
    // 没有新依据时不能消解，未决也不再送。
    expect(prompts[1].facts).toEqual([]);
  } finally { ctx.cleanup(); }
});

const waitForDelivery = "等供应商确认展柜灯具到货日期";
const delivery = "展柜灯具周三已到货并签收";
type ResolutionInput = {
  resolution_pairs: { open_fact_id: string; by_fact_id: string }[];
  completion_evidence: { id: string; excerpt: string }[];
};

function pairModel(answer: (input: ResolutionInput, request: LLMRequest) => object = () => ({})) {
  const requests: ResolutionInput[] = [];
  const llm: LLM = { async complete<T>(req: LLMRequest) {
    if (req.task === "project") {
      const input: ResolutionInput = JSON.parse(req.prompt.split("<data>\n")[1]!.split("\n</data>")[0]!);
      requests.push(input);
      return { ok: true, data: { goal: "合成供货", status: delivery, people: [], resolutions: [],
        unrelated_pairs: [], ...answer(input, req) } as T, ms: 1 };
    }
    if (req.task === "thread_digest") return { ok: true, ms: 1, data: {
      title: "合成供货", detail: { ...detail, progress: delivery }, new_facts: [], invalidate: [], domain: "work", in_project: true, status_hint: "active",
    } as T };
    return { ok: true, data: { brief: delivery } as T, ms: 1 };
  } };
  return { llm, requests };
}

function resultSeed(options: { waiting?: string; result?: string; body?: string; private?: boolean; user?: boolean; unassigned?: boolean; evaluation?: boolean; assistant?: boolean } = {}) {
  const ctx = setup(), store = new DistillStore(ctx.db);
  updateGeneral(ctx.db, { language: "zh" });
  store.upsertProject({ id: "p", name: "合成供货", keys: { repos: ["/synthetic/delivery"], hosts: [], chats: [] }, needs_regen: 1 });
  const add = (id: string, text: string, kind: "open" | "inference", time: number, body = text, origin: "llm" | "user" = "llm", sensitivity: "normal" | "private" = "normal") => {
    const evaluation = options.evaluation && id === "B";
    const assistant = options.assistant && id === "B";
    const record = fixture({ source: evaluation || assistant ? "codex.session" : "manual.note", t_start: new Date(time).toISOString(),
      body: evaluation ? `[我] ${body}` : assistant ? `[AI] ${body}` : body, sensitivity,
      ...(assistant ? { kind: "span", source_ref: "synthetic-install#" + new Date(time).toISOString(), t_end: new Date(time).toISOString() } : {}),
      ...(evaluation ? { source_ref: "synthetic-evaluation#test", context: { extra: { tool: "accuracy-eval" } } } : {}) });
    expect(ctx.db.ingest([record]).accepted).toBe(1);
    store.upsertThread({ id, title: "合成事项 " + id, project_id: "p", project_hint: "p", domain: "work",
      status: "active", brief: text, detail: { ...detail, progress: text }, last_ms: time, needs_regen: 0 });
    store.createFrame({ id: `frame-${id}`, key: id, record_ids: [record.id], t_start_ms: time, t_end_ms: time, chars: body.length,
      private: Number(sensitivity === "private"), status: "new" });
    if (id !== "B" || !options.unassigned) store.assign(`frame-${id}`, id, "user", 1);
    store.writeFact({ id: `fact-${id}`, thread_id: id, project_id: "p", kind, origin, text, evidence: [record.id],
      valid_at: record.t_start, created_at: record.t_start, confidence: 0.7 });
    store.setState(`digest:${id}`, { frames: [`frame-${id}`], records: 1, user_facts: origin === "user" ? [`fact-${id}`] : [],
      fact_ids: [`fact-${id}`], brief_frames: [`frame-${id}`] });
    return record;
  };
  const old = add("A", options.waiting ?? waitForDelivery, "open", at - 60_000, undefined, options.user ? "user" : "llm");
  const fresh = add("B", options.result ?? delivery, "inference", at, options.body, "llm", options.private ? "private" : "normal");
  return { ...ctx, store, add, old, fresh };
}

function answerWithQuote(input: ResolutionInput, quote: string) {
  return { resolutions: input.resolution_pairs.slice(0, 1).map(pair => ({ ...pair,
    record_id: input.completion_evidence[0]!.id, quote, reason: "同一批货物的供应商签收原话，明确答复了到货日期。" })) };
}

test("结果事实首次漏选，第二轮绑定原话，重写事项和项目，Agent 不再看到未决", async () => {
  const ctx = resultSeed();
  try {
    // Seed the clock written by an older Hub which already passed this evidence.
    ctx.store.setState("project_evidence_at:p", at + 60_000);
    const agent = new AgentReads(ctx.db);
    const read = async () => (await (await agent.handle("context", new URLSearchParams({ cwd: "/synthetic/delivery", tool: "codex" }))).json()).text;
    expect(await read()).toContain("未决：" + waitForDelivery);

    // Generate the non-decision fact through the ordinary thread digest, with a stubbed model.
    ctx.db.db.prepare("DELETE FROM facts WHERE id='fact-B'").run();
    ctx.store.setState("digest:B", null);
    ctx.store.upsertThread({ ...ctx.store.thread("B")!, needs_regen: 1 });
    const extract: LLM = { async complete<T>(req: LLMRequest) {
      if (req.task !== "thread_digest") return { ok: true, data: { brief: delivery } as T, ms: 1 };
      const ref = Object.keys(req.refs!).find(id => id.startsWith("r") && req.refs![id] === ctx.fresh.id)!;
      expect(req.prompt).toContain(delivery);
      return { ok: true, ms: 1, data: { title: "合成供货签收", detail: { ...detail, progress: delivery },
        new_facts: [{ kind: "inference", text: delivery, reason: null, evidence: [ref], supports: [{ record_id: ref, text: delivery }], confidence: 0.7 }],
        invalidate: [], status_hint: "active", domain: "work", in_project: true } as T };
    } };
    await digestStep({ db: ctx.db, llm: extract }, ctx.store, at);

    let review = 0;
    const m = pairModel(input => ++review === 2 ? answerWithQuote(input, delivery) : {});
    await projectStep({ db: ctx.db, llm: m.llm }, ctx.store, at + 1);
    expect(ctx.store.getState("project_evidence_at:p")).toBeNull();
    expect(ctx.store.fact("fact-A")?.invalid_at).toBeNull();
    expect(ctx.store.project("p")!.needs_regen).toBe(0);
    expect(m.requests[0]!.completion_evidence[0]!.excerpt).toBe(delivery);
    expect(ctx.store.facts("thread_id", "B").map(f => f.kind)).toEqual(["inference"]);

    // A fresh store instance reads the persisted attempt state.
    await projectStep({ db: ctx.db, llm: m.llm }, new DistillStore(ctx.db), at + 2);
    const old = ctx.store.fact("fact-A")!;
    expect(old).toMatchObject({ invalid_at: ctx.fresh.t_start, evidence: [ctx.old.id] });
    const replacement = ctx.store.fact(old.superseded_by!)!;
    expect(replacement).toMatchObject({ evidence: [ctx.old.id, ctx.fresh.id], valid_at: ctx.fresh.t_start });
    const citation = ctx.store.decisionCitations(old.id, replacement.id)?.current;
    expect(citation?.record_id).toBe(ctx.fresh.id);
    expect(ctx.db.stored(citation!.record_id)!.body.slice(citation!.offset, citation!.offset + citation!.length)).toBe(delivery);
    expect(ctx.store.getState("project_evidence_at:p")).toBe(at);
    expect(ctx.store.thread("A")).toMatchObject({ brief: null, needs_regen: 1 });

    await digestStep({ db: ctx.db, llm: m.llm }, ctx.store, at + 3);
    await projectStep({ db: ctx.db, llm: m.llm }, ctx.store, at + 4);
    expect(ctx.store.thread("A")!.brief).toBe(delivery);
    expect(ctx.store.project("p")!.brief).toBe(delivery);
    expect(await read()).toContain(delivery);
    expect(await read()).not.toContain("未决：" + waitForDelivery);
    expect(m.requests.filter(input => input.resolution_pairs.length)).toHaveLength(2);
  } finally { ctx.cleanup(); }
});

test.each(["omitted", "invalid_citation", "wrong_version"] as const)("组合在 %s 三次后停止，保留未决和原因", async mode => {
  const ctx = resultSeed(mode === "wrong_version"
    ? { waiting: "等 v1 合成货架到货并签收", result: "v1 合成货架已到货并签收", body: "v1.1 合成货架已到货并签收" } : {});
  try {
    const m = pairModel(input => mode === "omitted" ? {} : answerWithQuote(input, mode === "wrong_version" ? ctx.fresh.body : "没有出现在原文的签收记录"));
    for (let i = 1; i <= 5; i++) await projectStep({ db: ctx.db, llm: m.llm }, ctx.store, at + i);
    expect(m.requests).toHaveLength(3);
    expect(ctx.store.fact("fact-A")?.invalid_at).toBeNull();
    expect(ctx.store.getState("project_evidence_at:p")).toBeNull();
    expect(ctx.store.getState("project_resolution_pairs:p")).toEqual({
      version: 2, attempts: { [JSON.stringify(["fact-A", "fact-B"])]: { count: 3, verdict: mode === "omitted" ? mode : "invalid_citation" } },
    });
  } finally { ctx.cleanup(); }
});

test("连续三轮限流及冷却不扣配对机会，恢复后仍能关闭", async () => {
  const ctx = resultSeed();
  try {
    let clock = at, limited = 0;
    const model = pairModel(input => answerWithQuote(input, delivery));
    const fake: LLM = { async complete<T>(req: LLMRequest) {
      if (req.task === "project" && limited < 3) {
        const input: ResolutionInput = JSON.parse(req.prompt.split("<data>\n")[1]!.split("\n</data>")[0]!);
        expect(input.resolution_pairs).toHaveLength(1);
        limited++;
        return { ok: false, error: "rate_limited:429", ms: 1 };
      }
      return model.llm.complete<T>(req);
    } };
    const step = () => projectStep({ db: ctx.db, llm: withModelCooldown(fake, ctx.store, () => clock) }, ctx.store, clock);
    for (let i = 1; i <= 3; i++) {
      await expect(step()).rejects.toBeInstanceOf(ModelCooldown);
      await expect(step()).rejects.toBeInstanceOf(ModelCooldown);
      expect(limited).toBe(i);
      expect(ctx.store.getState("project_resolution_pairs:p")).toBeNull();
      clock += 31 * 60_000;
    }
    await step();
    expect(model.requests[0]!.resolution_pairs).toHaveLength(1);
    expect(ctx.store.fact("fact-A")?.invalid_at).toBe(ctx.fresh.t_start);
    expect(ctx.store.getState("project_resolution_pairs:p")).toMatchObject({ attempts: {
      [JSON.stringify(["fact-A", "fact-B"])]: { count: 1, verdict: "resolved" },
    } });
  } finally { ctx.cleanup(); }
});

test("旧打断计数可恢复，保留已有结论及有效回复后的新计数", async () => {
  const ctx = resultSeed();
  try {
    const pair = JSON.stringify(["fact-A", "fact-B"]);
    const checked = JSON.stringify(["other-fact", "fact-B"]);
    ctx.store.setState("project_resolution_pairs:p", {
      [pair]: { count: 3, verdict: "interrupted" }, [checked]: { count: 2, verdict: "unrelated" },
    });
    const fake = pairModel();
    await projectStep({ db: ctx.db, llm: fake.llm }, ctx.store, at);
    expect(fake.requests[0]!.resolution_pairs).toHaveLength(1);
    expect(ctx.store.getState("project_resolution_pairs:p")).toEqual({ version: 2, attempts: {
      [checked]: { count: 2, verdict: "unrelated" }, [pair]: { count: 1, verdict: "omitted" },
    } });
  } finally { ctx.cleanup(); }
});

test.each([
  ["展柜灯具到货了。", true], ["展柜闪烁的问题解决了。", true], ["展柜把手修好了。", true],
  ["货架装配搞定了。", true], ["货架配件发出去了。", true], ["展柜的订单取消了。", true],
  ["展柜已经安装失败两次。", false], ["展柜已经安装但没成功。", false], ["展柜已验收但未通过。", false],
  ["展柜系统上线完成后已经回滚下线。", false], ["展柜签收单已发布后被撤回。", false],
  ["展柜验收结果已发布又被撤销。", false], ["展柜测试已通过但作业已中止。", false],
  ["展柜灯修好了但又坏了。", false], ["展柜灯已安装还是不行。", false],
  ["展柜灯具快到货了吗", false], ["要是展柜闪烁解决了就好了。", false],
  ["We shipped it yesterday.", true], ["The lantern is fixed.", true], ["We resolved the latch issue.", true],
  ["The panel is done.", true], ["We merged the panel update.", true], ["The supplier delivered it.", true],
  ["The lantern order was canceled.", true], ["The lantern installed but failed to start.", false],
  ["We fixed the latch but it didn’t work.", false], ["We deployed the panel and rolled back.", false],
  ["We merged the latch update and reverted it.", false], ["We completed the panel build but aborted the rollout.", false],
  ["Has the lantern shipped?", false], ["If the lantern shipped, we could open tomorrow.", false], ["The latch wasn't fixed.", false],
] as const)("识别中英文结果原话 %s → %s", (text, expected) => {
  expect(isReportedResult(text)).toBe(expected);
});

test.each([
  ["展柜灯具已经安装", "展柜灯具已经安装失败两次。"],
  ["展柜系统已上线", "展柜系统已上线但已经回滚。"],
  ["We shipped the lantern", "We shipped the lantern but rolled back."],
  ["灯具到货了", "灯具快到货了吗？"],
  ["展柜灯具到货了", "要是展柜灯具到货了就好了。"],
] as const)("不能截掉失败、疑问或假设来关闭：%s", (quote, body) => {
  const ctx = resultSeed({ body });
  try {
    expect(isReportedResult(quote)).toBe(true);
    expect(resultQuoteBounds(ctx.db.stored(ctx.fresh.id)!, quote)).toBeNull();
  } finally { ctx.cleanup(); }
});

test.each([
  ["展柜灯具已经完成，等待检视", "展柜灯具已经装上", true],
  ["蔬菜已经完成，问题需要确认", "墨水已经完成，问题需要确认", false],
  ["The lantern issue needs progress", "The curtain issue needs progress and is done", false],
  ["Wait for red paint", "The red lantern arrived", false],
  ["Wait for the lantern", "The lantern arrived", true],
  ["Wait for the red crate", "The red crate arrived", true],
] as const)("配对使用具体且足量的共同线索：%s", (waiting, result, eligible) => {
  const ctx = resultSeed({ waiting, result });
  try {
    expect(projectRequest(ctx.store, "p", "合成项目", []).canResolve).toBe(eligible);
  } finally { ctx.cleanup(); }
});

test("每天只为配对调用两次，正常项目重写仍可携带配对，次日恢复", async () => {
  const ctx = resultSeed();
  try {
    ctx.store.upsertProject({ ...ctx.store.project("p")!, needs_regen: 0 });
    const fake = pairModel();
    for (let i = 0; i < 3; i++) await projectStep({ db: ctx.db, llm: fake.llm }, ctx.store, at + i);
    expect(fake.requests).toHaveLength(2);
    expect(ctx.store.getState("project_resolution_daily:p")).toEqual({ date: localDateString(at), count: 2 });
    ctx.store.upsertProject({ ...ctx.store.project("p")!, needs_regen: 1 });
    await projectStep({ db: ctx.db, llm: fake.llm }, ctx.store, at + 3);
    expect(fake.requests[2]!.resolution_pairs).toHaveLength(1);
    expect(ctx.store.getState("project_resolution_daily:p")).toEqual({ date: localDateString(at), count: 2 });
    ctx.add("new-delivery", "展柜灯具补货也已到货并签收。", "inference", at + 4);
    await projectStep({ db: ctx.db, llm: fake.llm }, ctx.store, at + 5);
    expect(fake.requests).toHaveLength(3);
    const tomorrow = localDayStartAt(at, 1);
    await projectStep({ db: ctx.db, llm: fake.llm }, ctx.store, tomorrow);
    expect(fake.requests[3]!.resolution_pairs).toHaveLength(1);
    expect(ctx.store.getState("project_resolution_daily:p")).toEqual({ date: localDateString(tomorrow), count: 1 });
  } finally { ctx.cleanup(); }
});

test("简略版未决文字变化后，重新核对同一份后续依据", () => {
  const ctx = resultSeed();
  try {
    ctx.db.db.prepare("DELETE FROM facts WHERE id='fact-A'").run();
    ctx.store.upsertThread({ ...ctx.store.thread("A")!, brief: "等待展柜灯具到货" });
    const review = () => {
      const t = ctx.store.thread("A")!;
      return projectRequest(ctx.store, "p", "合成供货", [{ id: t.id, title: t.title, brief: t.brief!, project: "合成供货", status: t.status, last: "" }]);
    };
    const first = review();
    expect(first.canResolve).toBe(true);
    const input = JSON.parse(first.prompt.split("<data>\n")[1]!.split("\n</data>")[0]!) as ResolutionInput;
    first.apply({ goal: "", status: "", people: [], unrelated_pairs: input.resolution_pairs }, at);
    expect(review().canResolve).toBe(false);
    ctx.store.upsertThread({ ...ctx.store.thread("A")!, brief: "等待展柜灯具签收单" });
    expect(review().canResolve).toBe(true);
  } finally { ctx.cleanup(); }
});

test.each(["decision", "rejected"] as const)("AI 报告的结果关闭未决时只补写推测：%s", async kind => {
  const ctx = resultSeed({ assistant: true });
  try {
    ctx.db.db.prepare("UPDATE facts SET kind=?, confidence=1 WHERE id='fact-B'").run(kind);
    const fake = pairModel(input => answerWithQuote(input, delivery));
    await projectStep({ db: ctx.db, llm: fake.llm }, ctx.store, at + 1);
    const closed = ctx.store.fact("fact-A")!;
    expect(closed.invalid_at).toBe(ctx.fresh.t_start);
    const replacement = ctx.store.fact(closed.superseded_by!)!;
    expect(replacement).toMatchObject({ kind: "inference", origin: "llm", confidence: 0.79 });
    expect(ctx.store.decisionCitations(closed.id, replacement.id)?.current?.record_id).toBe(ctx.fresh.id);
  } finally { ctx.cleanup(); }
});

test.each([
  { waiting: "等 macOS v1 样机上线", result: "Android v1 样机已上线" },
  { waiting: "等 v1 样机上线", result: "v1.1 样机已上线" },
  { waiting: "等样机正式上线", result: "样机测试通过，明天上线" },
  { waiting: "等样机正式上线", result: "样机预发环境已上线" },
  { waiting: "等样机上线", result: "提议等测试通过后上线样机" },
  { waiting: "等样机上线", result: "如果验收通过，样机已上线" },
  { private: true },
  { user: true },
  { unassigned: true },
  { evaluation: true },
])("不同范围、非结果与不合格来源不进候选 %#", async options => {
  const ctx = resultSeed(options);
  try {
    const m = pairModel();
    await projectStep({ db: ctx.db, llm: m.llm }, ctx.store, at + 1);
    expect(m.requests[0]!.resolution_pairs).toEqual([]);
    expect(m.requests[0]!.completion_evidence).toEqual([]);
    expect(ctx.store.fact("fact-A")?.invalid_at).toBeNull();
  } finally { ctx.cleanup(); }
});

test("超过 30 条依据和 12 条旧未决仍逐批覆盖，每次保留现有上限", async () => {
  const ctx = resultSeed();
  try {
    const expected = new Set<string>();
    for (let i = 0; i < 14; i++) {
      ctx.add(`wait${i}`, `等待合成货架 Rack${i} 完成验收`, "open", at - 120_000 + i);
    }
    for (let i = 0; i < 31; i++) {
      const evidence = ctx.add(`evidence${i}`, `合成货架 Rack${i % 14} 已验收通过，批次 ${i}。`, "inference", at + i + 10);
      expected.add(evidence.id);
    }
    expected.add(ctx.fresh.id);
    const seen = new Set<string>();
    const m = pairModel((input, req) => {
      expect(input.resolution_pairs.length).toBeLessThanOrEqual(12);
      expect(input.completion_evidence.length).toBeLessThanOrEqual(30);
      for (const record of input.completion_evidence) {
        expect(Array.from(record.excerpt).length).toBeLessThanOrEqual(1800);
        const id = req.refs![record.id]!;
        expect(seen.has(id)).toBe(false);
        seen.add(id);
      }
      return { unrelated_pairs: input.resolution_pairs };
    });
    for (let i = 1; i <= 6; i++) await projectStep({ db: ctx.db, llm: m.llm }, ctx.store, at + 200 + i);
    expect(seen).toEqual(expected);
    expect(m.requests).toHaveLength(3);
    expect(ctx.store.getState("project_evidence_at:p")).toBe(at + 40);
  } finally { ctx.cleanup(); }
});
