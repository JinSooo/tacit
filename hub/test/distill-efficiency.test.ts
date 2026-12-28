import { updateGeneral } from "../src/general-settings.ts";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { HubDB } from "../src/db.ts";
import { DistillStore } from "../src/distill/store.ts";
import { projectStep, distillRound, frameView, assignStep, digestStep, conversationStep, nominateByName, classifyStep, type LLM } from "../src/distill/run.ts";
import { ulid, toLocalIso } from "../../packages/record/index.ts";
import * as P from "../src/distill/prompts.ts";
import { conversationsIn, saveSummary } from "../src/conversations.ts";
import { hubStatus } from "../src/status.ts";
import type { LLMRequest } from "../src/llm/index.ts";
import { fixture, ingestMacCapture, setup, weChatMessage } from "./helpers.ts";

let ctx: ReturnType<typeof setup>, store: DistillStore;
beforeEach(() => { ctx = setup(); updateGeneral(ctx.db, { language: "zh" }); store = new DistillStore(ctx.db); });
afterEach(() => ctx.cleanup());
const now = new Date("2026-11-08T18:00:00").getTime(), date = "2026-11-08";
const base = new Date(`${date}T10:00:00`).getTime(), MIN = 60_000;
const projectDetail = { goal: "目标", status: "项目进展", people: [] };

test("按名称提名每轮只取一次项目，下一轮能看到改名和排除变化", () => {
  for (const id of ["garden", "studio"]) store.upsertProject({
    id, name: id, keys: { repos: [], chats: [], hosts: [id + ".example"] },
  });
  for (const [id, brief] of [["one", "Garden"], ["both", "garden 和 studio"], ["later", "gallery"]] as const)
    store.upsertThread({ id, title: "装修方案", brief, status: "paused", domain: "life" });
  const projects = spyOn(store, "projects");
  try {
    expect(nominateByName(store)).toBe(1);
    expect(store.thread("one")).toMatchObject({ project_hint: "garden", domain: null });
    expect(store.thread("both")?.project_hint).toBeNull();
    expect(projects).toHaveBeenCalledTimes(1);
    store.renameProject("studio", "gallery");
    store.setState("ignored_project_keys", { repos: [], chats: [], hosts: ["GARDEN.EXAMPLE"] });
    expect(nominateByName(store)).toBe(1);
    expect(store.thread("later")?.project_hint).toBe("studio");
    expect(store.thread("both")?.project_hint).toBeNull();
    expect(projects).toHaveBeenCalledTimes(2);
  } finally { projects.mockRestore(); }
});

test.each([
  ["Garden", "first", "Gallery", null],
  ["Garden", "other", "Garden", null],
  ["Gallery", "first", "Garden", "first"],
] as const)("同轮读取项目后另一个连接改名，重新判定唯一匹配 (%s, %s → %s)", async (initial, changed, name, expected) => {
  const keys = { repos: [], hosts: [], chats: [] };
  store.upsertProject({ id: "first", name: initial, keys });
  store.upsertProject({ id: "other", name: "Studio", keys });
  store.upsertThread({ id: "t", title: "Garden 样品", status: "active", domain: "life" });
  const writer = new HubDB(ctx.file, ctx.config.dbKey);
  const read = store.projects.bind(store);
  const projects = spyOn(store, "projects").mockImplementationOnce(() => {
    const snapshot = read();
    new DistillStore(writer).renameProject(changed, name);
    return snapshot;
  });
  const llm: LLM = { async complete<T>() {
    return { ok: true, data: { domain: "work", in_project: true } as T, ms: 1 };
  } };
  try {
    const result = await classifyStep({ db: ctx.db, llm }, store);
    expect(result.calls).toBe(expected ? 1 : 0);
    expect(store.thread("t")).toMatchObject({ project_id: expected, domain: expected ? "work" : "life" });
  } finally { projects.mockRestore(); writer.close(); }
});

test("重算名称提名时另一连接仍能入库，持续改名时让到下一轮", () => {
  store.upsertProject({ id: "p", name: "Garden", keys: { repos: [], hosts: [], chats: [] } });
  store.upsertThread({ id: "t", title: "Garden 样品", status: "active", domain: "life" });
  const writer = new HubDB(ctx.file, ctx.config.dbKey);
  writer.db.pragma("busy_timeout=20");
  const read = store.projects.bind(store), other = new DistillStore(writer);
  let arrivals = 0;
  const projects = spyOn(store, "projects").mockImplementation(() => {
    const snapshot = read();
    if (arrivals < 2) {
      expect(writer.ingest([fixture({ source: "manual.note", body: "新手记 " + arrivals })]).accepted).toBe(1);
      arrivals++;
    }
    return snapshot;
  });
  try {
    expect(nominateByName(store)).toBe(1);
    expect(arrivals).toBe(2);
    expect(store.thread("t")?.project_hint).toBe("p");
    store.upsertThread({ id: "second", title: "Garden 样品", status: "active", domain: "life" });
    projects.mockImplementation(() => {
      const snapshot = read();
      other.renameProject("p", snapshot[0]!.name === "Garden" ? "Studio" : "Garden");
      return snapshot;
    });
    expect(nominateByName(store)).toBe(0);
    expect(store.thread("second")).toMatchObject({ project_hint: null, domain: "life" });
  } finally { projects.mockRestore(); writer.close(); }
  store.renameProject("p", "Garden");
  expect(nominateByName(store)).toBe(1);
});

test("同一轮用已核对的聊天名排除原文，下一轮取消排除后再提名", () => {
  const seen = weChatMessage({ chat: "合成展览群" });
  const verified = weChatMessage({ chat: "合成展览组", method: "ax" });
  expect(ctx.db.ingest([seen, verified]).accepted).toBe(2);
  store.upsertProject({ id: "p", name: "Garden", keys: { repos: [], hosts: [], chats: [] } });
  store.upsertThread({ id: "t", title: "Garden 样品", status: "active", domain: "life" });
  store.createFrame({ id: "f", key: "app:sample", record_ids: [seen.id], chars: seen.body.length,
    t_start_ms: base, t_end_ms: base, private: 0, status: "new" });
  store.assign("f", "t", "user", 1);
  store.setState("ignored_project_keys", { repos: [], hosts: [], chats: ["合成展览组"] });
  expect(nominateByName(store)).toBe(0);
  expect(store.thread("t")?.project_hint).toBeNull();
  store.setState("ignored_project_keys", { repos: [], hosts: [], chats: [] });
  expect(nominateByName(store)).toBe(1);
});

test("轻量分类忽略片段顺序，但有片段替换、移出或记录减少时仍交给详细版", async () => {
  const records = [fixture({ source: "manual.note" }), fixture({ source: "manual.note" })];
  expect(ctx.db.ingest(records).accepted).toBe(2);
  store.upsertThread({ id: "t", title: "样品登记", status: "active" });
  for (const [i, r] of records.entries()) {
    store.createFrame({ id: "f" + i, key: "app:sample", record_ids: [r.id], chars: r.body.length,
      t_start_ms: base + i * MIN, t_end_ms: base + i * MIN, private: 0, status: "new" });
    store.assign("f" + i, "t", "user", 1);
  }
  const llm: LLM = { async complete<T>() {
    return { ok: true, data: { domain: "work", in_project: false } as T, ms: 1 };
  } };
  const classify = async (frames: string[], records: number) => {
    store.setState("digest:t", { frames, records });
    return (await classifyStep({ db: ctx.db, llm }, store)).calls;
  };
  expect(await classify(["f0", "other"], 2)).toBe(0);
  expect(await classify(["f0", "f1", "other"], 3)).toBe(0);
  expect(await classify(["f0", "f1"], 3)).toBe(0);
  expect(await classify(["f1", "f0"], 2)).toBe(1);
});

test("已有有效总结不再展开逐句转写，同场后来补入的录音仍重写一次", async () => {
  const audio = (i: number) => fixture({ source: "mac.audio", source_ref: "sample-" + i, kind: "span",
    t_start: toLocalIso(base + i * 2 * MIN), t_end: toLocalIso(base + (i * 2 + 1) * MIN), capture: { method: "asr" },
    body: `[${toLocalIso(base + i * 2 * MIN + 5000).slice(11, 19)}] 我：第${i}组样品，${"先核对尺寸和灯光再入场。".repeat(20)}` });
  expect(ingestMacCapture(ctx.db, [audio(0), audio(1)]).accepted).toBe(2);
  const group = conversationsIn(ctx.db, base, now)[0]!;
  expect(saveSummary(ctx.db, group, { title: "入场准备", summary: "已核对尺寸。", points: [] })).toBe(true);
  const calls: LLMRequest[] = [];
  const llm: LLM = { async complete<T>(req: LLMRequest) {
    calls.push(req);
    return { ok: true, data: { title: "入场准备", summary: "已核对三组样品。", points: [] } as T, ms: 1 };
  } };
  const run = () => conversationStep({ db: ctx.db, llm }, now);
  const effective = spyOn(ctx.db, "effective");
  try {
    expect(await run()).toEqual({ calls: 0, done: 0, pending: 0 });
    expect(effective).not.toHaveBeenCalled();
    expect(ingestMacCapture(ctx.db, [audio(2)]).accepted).toBe(1);
    effective.mockClear();
    expect(await run()).toEqual({ calls: 1, done: 1, pending: 0 });
    expect(effective).toHaveBeenCalled();
    expect(await run()).toEqual({ calls: 0, done: 0, pending: 0 });
    expect(calls).toHaveLength(1);
    for (const i of [0, 1, 2]) expect(calls[0]!.prompt).toContain(`第${i}组样品`);
  } finally { effective.mockRestore(); }
});

test("自动归类误把两个仓库的短请求指向同一项目时，不能靠已有编号或同名候选串回去", async () => {
  for (const id of ["garden","forms"]) store.upsertProject({
    id, name: id, keys: { repos: ["/lab/"+id], hosts: [], chats: [] },
  });
  store.upsertThread({ id: "bed", title: "核对尺寸", project_id: "garden", status: "active" });
  const records = ["garden","forms","forms"].map((name,i) => fixture({ source: "codex.session", source_ref: "task-"+i,
    t_start: toLocalIso(base+i*MIN), context: { repo: "/lab/"+name }, body: "[我] 按刚才的意见改完了吗？" }));
  ctx.db.ingest(records);
  for (const [i, r] of records.entries()) store.createFrame({ id: r.id, record_ids: [r.id], key: "session:codex.session:task-"+i,
    t_start_ms: base+i*MIN, t_end_ms: base+i*MIN, chars: r.body.length, private: 0, status: "new" });
  const llm: LLM = { async complete<T>() {
    return { ok: true, data: { items: records.map((_,i) => ({ frame_id: "s"+(i+1), thread_id: i===2?null:"t1",
      new_thread_title: i===2?"核对尺寸":null, confidence: 1, ignore: false })) } as T, ms: 1 };
  } };
  await assignStep({ db: ctx.db, llm },store,now);
  expect(ctx.db.db.prepare("SELECT frame_id FROM assignments WHERE thread_id='bed'").all()).toEqual([{frame_id:records[0]!.id}]);
});

test("归属只去掉全批不可选的项目，保留远处、未归项目和正文点名的候选", async () => {
  for (const id of ["garden", "forms", "harbor"]) store.upsertProject({
    id, name: id, keys: { repos: ["/lab/" + id], hosts: [], chats: [] },
  });
  for (let i = 0; i < 40; i++) store.upsertThread({
    id: `task-${i}`, title: `阶段 ${i}`, status: "active", last_ms: base + i * MIN,
    project_id: i === 0 ? "garden" : i === 1 ? null : i === 2 ? "harbor" : "forms",
  });
  store.setState("candidates", [{ id: "seed", title: "表格校验", frame_ids: [], minutes: 0, last_ms: base, project_id: "forms" }]);
  const r = fixture({ source: "codex.session", source_ref: "case-garden", t_start: toLocalIso(base),
    context: { repo: "/lab/garden" }, body: "[我] 确认阶段 0 的花坛宽度，参考 harbor 的图样。" });
  ctx.db.ingest([r]);
  store.createFrame({ id: "case", record_ids: [r.id], key: "session:codex.session:case-garden",
    t_start_ms: base, t_end_ms: base, chars: r.body.length, private: 0, status: "new" });
  const llm: LLM = { async complete<T>(req: LLMRequest) {
    expect(req.refs).toEqual({ s1: "case", t1: "task-2", t2: "task-1", t3: "task-0", r1: r.id });
    expect(req.prompt).not.toContain("表格校验");
    expect(req.prompt).not.toContain("阶段 39");
    return { ok: true, data: { items: [{ frame_id: "s1", thread_id: "t3", new_thread_title: null, confidence: 1, ignore: false }] } as T, ms: 1 };
  } };
  expect(await assignStep({ db: ctx.db, llm }, store, now)).toMatchObject({ assigned: 1, candidates: 1 });
  expect(ctx.db.db.prepare("SELECT thread_id FROM assignments WHERE frame_id='case'").get()).toEqual({ thread_id: "task-0" });
});

test("没有事项可归的纯屏幕批次不请求模型、不重复排队，也不影响原文", async () => {
  const records = Array.from({ length: 21 }, (_, i) => fixture({ title: `合成窗口${i}` }));
  expect(ctx.db.ingest(records).accepted).toBe(21);
  for (const r of records) store.createFrame({ id: r.id, record_ids: [r.id], key: "app:synthetic",
    t_start_ms: base, t_end_ms: base + MIN, chars: 1, private: 0, status: "new" });
  const llm: LLM = { async complete() { throw new Error("没有可选项"); } };
  expect(await assignStep({ db: ctx.db, llm }, store, now)).toMatchObject({ calls: 0, ignored: 21, failed: 0 });
  expect(await assignStep({ db: ctx.db, llm }, store, now)).toMatchObject({ calls: 0, ignored: 0 });
  expect(store.frames().every(f => f.status === "ignored")).toBe(true);
  for (const r of records) expect(ctx.db.get(r.id)?.title).toBe(r.title);
});

test.each(["事项", "候选", "正文", "修正"])("纯屏幕快路径保留含%s的归属请求", async kind => {
  const r = fixture(), note = fixture({ source: "manual.note" });
  ctx.db.ingest([r, note]);
  if (kind === "修正") ctx.db.ingest([fixture({ source: "manual.correction", corrects: r.id, body: "改用纸盒" })]);
  if (kind === "事项") store.upsertThread({ id: "t", title: "包装", status: "active" });
  if (kind === "候选") store.setState("candidates", [{ id: "c", title: "包装", frame_ids: [], last_ms: base, minutes: 1 }]);
  for (const row of kind === "正文" ? [note, r] : [r]) store.createFrame({ id: row.id, record_ids: [row.id],
    key: "app:synthetic", t_start_ms: base, t_end_ms: base + MIN, chars: 1, private: 0, status: "new" });
  const requests: LLMRequest[] = [];
  const llm: LLM = { async complete<T>(req: LLMRequest) {
    requests.push(req);
    return { ok: true, data: { items: [] } as T, ms: 1 };
  } };
  await assignStep({ db: ctx.db, llm }, store, now);
  expect(requests).toHaveLength(1);
  if (kind === "修正") expect(requests[0]!.prompt).toContain("改用纸盒");
});

function seed() {
  const record = fixture({ t_start: new Date(base).toISOString(), body: "合成活动证据" });
  ctx.db.ingest([record]);
  store.upsertProject({ id: "p", name: "合成项目", keys: { repos: [], hosts: [], chats: [] }, needs_regen: 1 });
  store.upsertThread({ id: "t", title: "合成线程", project_id: "p", domain: "work", status: "active", brief: "合成线程简略版", needs_regen: 0, last_ms: base });
  store.createFrame({ id: "f", record_ids: [record.id], key: "app:synthetic", t_start_ms: base, t_end_ms: base + MIN, chars: 10, private: 0, status: "new" });
  store.assign("f", "t", "user", 1);
  store.upsertDay({ date, needs_regen: 1 });
}
function retryModel() {
  const calls: LLMRequest[] = [], failed = new Set<string>();
  const llm: LLM = { async complete<T>(req: LLMRequest) {
    calls.push(req);
    if (req.task === "project_brief" && !failed.has(req.prompt)) {
      failed.add(req.prompt); return { ok: false, error: "合成短暂故障", ms: 1 };
    }
    const data = req.system === P.PROJECT_SYSTEM ? projectDetail : { brief: "最终简略版" };
    return { ok: true, data: data as T, ms: 1 };
  } };
  return { llm, calls };
}

test("项目重启后校验已发布结果，输入不变零请求，有新内容时保留完整核对", async () => {
  seed();
  let model: string | null = "fixture-model", status = "展板已试排。";
  const calls: string[] = [];
  const llm: LLM = { summaryModelKey: async () => model, async complete<T>(req: LLMRequest) {
    calls.push(req.task!);
    const data = req.task === "project" ? { ...projectDetail, status, resolutions: [] } : { brief: status };
    return { ok: true, data: data as T, ms: 1, summaryModelKey: model ?? undefined };
  } };
  const run = async (s: DistillStore) => {
    calls.length = 0;
    s.upsertProject({ ...s.project("p")!, needs_regen: 1 });
    const result = await projectStep({ db: s.hub, llm }, s, now);
    expect(result.calls).toBe(calls.length);
    expect(result.failed).toBe(0);
    expect(s.project("p")!.needs_regen).toBe(0);
    return [...calls];
  };
  const full = ["project", "project_brief"];
  expect(await run(store)).toEqual(full);
  const original = store.project("p");
  const db = new HubDB(ctx.file, ctx.config.dbKey);
  try {
    const s = new DistillStore(db);
    expect(await run(s)).toEqual([]);
    expect(s.project("p")).toEqual(original);
    expect(JSON.stringify(s.getState("project_output:p"))).not.toContain(status);
    // 新材料仍要整理，但模型给出的详细版完全相同，无需再提炼一句话。
    s.upsertThread({ ...s.thread("t")!, brief: "已试排第一套。" });
    expect(await run(s)).toEqual(["project"]);
    status = "取消第一套，改用第二套。";
    s.upsertThread({ ...s.thread("t")!, brief: status });
    expect(await run(s)).toEqual(full);
    expect(s.project("p")!.brief).toBe(status);
    s.upsertProject({ ...s.project("p")!, brief: null });
    expect(await run(s)).toEqual(full);
    updateGeneral(db, { language: "en" });
    expect(await run(s)).toEqual(full);
    model = "another-model";
    expect(await run(s)).toEqual(full);
    model = null;
    expect(await run(s)).toEqual(full);
    expect(await run(s)).toEqual(full);
  } finally { db.close(); }
});

test("排队时切换模型，详细版和一句话各自只认实际执行的配置", async () => {
  seed();
  let active = "old";
  const calls: string[] = [];
  const llm: LLM = { summaryModelKey: async () => active, async complete<T>(req: LLMRequest) {
    calls.push(req.task!);
    if (req.task === "project") {
      const selected = active;
      active = "new";
      return { ok: true, data: projectDetail as T, ms: 1, summaryModelKey: selected };
    }
    return { ok: true, data: { brief: "整理完成" } as T, ms: 1, summaryModelKey: active };
  } };
  for (const expected of [["project", "project_brief"], ["project"], []]) {
    calls.length = 0;
    store.upsertProject({ ...store.project("p")!, needs_regen: 1 });
    expect(await projectStep({ db: ctx.db, llm }, store, now)).toMatchObject({ failed: 0 });
    expect(calls).toEqual(expected);
  }
});

test("新增原文只更新详细版里的文件时复用一句话，发布范围仍前进，删除后不可复用", async () => {
  seed();
  const calls: string[] = [];
  const llm: LLM = { summaryModelKey: async () => "model", async complete<T>(req: LLMRequest) {
    calls.push(req.task!);
    const data = req.task === "thread_brief" ? { brief: "已核对纸样。" } : {
      domain: "work", in_project: true, title: "核对纸样", status_hint: "active",
      detail: { goal: "核对尺寸", progress: "已核对纸样。", quotes: [],
        artifacts: { files: [`样张${calls.length}`], urls: [], commands: [], people: [] } },
      new_facts: [], invalidate: [],
    };
    return { ok: true, data: data as T, ms: 1, summaryModelKey: "model" };
  } };
  store.upsertThread({ ...store.thread("t")!, project_hint: "p", needs_regen: 1 });
  const run = () => digestStep({ db: ctx.db, llm }, store, now);
  expect(await run()).toMatchObject({ calls: 2, updated: 1 });
  const r = fixture({ source: "manual.note", body: "补充核对底稿。", t_start: toLocalIso(base + 5 * MIN) });
  ctx.db.ingest([r]);
  store.createFrame({ id: "fresh", key: "app:synthetic", record_ids: [r.id], t_start_ms: base + 5 * MIN, t_end_ms: base + 6 * MIN,
    chars: r.body.length, private: 0, status: "new" });
  store.assign("fresh", "t", "user", 1);
  store.upsertThread({ ...store.thread("t")!, needs_regen: 1 });
  expect(await run()).toMatchObject({ calls: 1, updated: 1 });
  expect(calls).toEqual(["thread_digest", "thread_brief", "thread_digest"]);
  expect(store.getState("digest:t")).toMatchObject({ brief_frames: ["f", "fresh"] });
  expect(store.thread("t")!.detail).toMatchObject({ artifacts: { files: ["样张3"] } });
  expect(ctx.db.delete(r.id)).toBe(true);
  expect(store.thread("t")!.brief).toBeNull();
  expect(await run()).toMatchObject({ calls: 2, updated: 1 });
  expect(calls.slice(-2)).toEqual(["thread_digest", "thread_brief"]);
});

test("项目简略版失败后重开数据库，调度只重试简略版", async () => {
  seed(); const fake = retryModel();
  await projectStep({ db: ctx.db, llm: fake.llm }, store, now);
  const key = "project_brief:p";
  expect(store.project("p")).toMatchObject({ detail: projectDetail, brief: null, needs_regen: 0 });
  expect(store.getState(key)).toBe(true);
  expect(hubStatus(ctx.db, { port: 1, now }).distill.needs_regen.projects).toBe(1);
  store.upsertDay({ date, needs_regen: 0 });
  store.setState("cursor_ms", now); store.setState("dedup_ms", now);
  const reopened = new HubDB(ctx.file, ctx.config.dbKey);
  try {
    await distillRound({ db: reopened, llm: fake.llm, now: () => now }, { slow: true, days: "all" });
  } finally { reopened.close(); }
  expect(fake.calls.filter(c => c.system === P.PROJECT_SYSTEM)).toHaveLength(1);
  expect(fake.calls.filter(c => c.system === P.BRIEF_SYSTEM)).toHaveLength(2);
  expect(store.project("p")).toMatchObject({ detail: projectDetail, brief: "最终简略版", needs_regen: 0 });
  expect(store.getState(key)).toBeNull();
});

test("项目简略版待生成时有新变化，仍重做详细版", async () => {
  seed(); const fake = retryModel(), deps = { db: ctx.db, llm: fake.llm };
  await projectStep(deps, store, now);
  store.upsertThread({ ...store.thread("t")!, brief: "新的输入内容" });
  store.upsertProject({ ...store.project("p")!, needs_regen: 1 });
  await projectStep(deps, store, now);
  const calls = fake.calls.filter(c => c.system === P.PROJECT_SYSTEM);
  expect(calls).toHaveLength(2);
  expect(calls[1]!.prompt).toContain("新的输入内容");
});

test("三条同场录音：单片段及跨片段请求仅含一份总结，正文与证据 id 全保留，下一请求重新提供总结", async () => {
  const records = Array.from({ length: 3 }, (_, i) => fixture({ source: "mac.audio", source_ref: `audio-${i}`, kind: "span",
    t_start: new Date(base + i * 2 * MIN).toISOString(), t_end: new Date(base + (i * 2 + 1) * MIN).toISOString(),
    body: `第${i + 1}条独立正文${"内容".repeat(110)}`, capture: { method: "asr" } }));
  ctx.db.ingest(records);
  const group = conversationsIn(ctx.db, base, base + 10 * MIN)[0]!;
  const summary = "整场唯一总结：讨论构建和发布".repeat(8), point = "唯一要点：保留原始证据";
  saveSummary(ctx.db, group, { title: "构建发布讨论", summary, points: [point] });
  const frames = records.map((r, i) => ({ id: `f${i}`, record_ids: [r.id], key: "app:audio", t_start_ms: base + i * 2 * MIN, t_end_ms: base + (i * 2 + 1) * MIN, chars: r.body.length, private: 0, status: "new" as const }));
  const opts = { maxRecords: 10, excerpt: () => 240 };
  const single = frameView(store, { ...frames[0]!, record_ids: records.map(r => r.id) }, opts);
  expect(JSON.stringify(single).split(summary)).toHaveLength(2);
  for (const f of frames) store.createFrame(f);
  const calls: LLMRequest[] = [];
  const llm: LLM = { async complete<T>(req: LLMRequest) {
    calls.push(req);
    // 不改归属，方便同一组片段再次进入请求。
    return { ok: true, data: { items: [] } as T, ms: 1 };
  } };
  await assignStep({ db: ctx.db, llm }, store, now);
  await assignStep({ db: ctx.db, llm }, store, now);
  expect(calls).toHaveLength(2);
  for (const call of calls) {
    expect(call.prompt.split(summary)).toHaveLength(2);
    expect(call.prompt.split(point)).toHaveLength(2);
    for (const [i, record] of records.entries()) {
      expect(call.prompt).toContain(record.body);
      expect(call.prompt).not.toContain(record.id);
      expect(call.refs![`r${i + 1}`]).toBe(record.id);
    }
  }
  // digest 共用请求拼装：按记录预算仍保留各自正文。
  const prompt = P.threadPrompt({ title: "线程", detail: {} }, [], frames.map(f => frameView(store, f, { maxRecords: Infinity, excerpt: () => Infinity })));
  expect(prompt.split(summary)).toHaveLength(2);
  for (const record of records) expect(prompt).toContain(record.body);
});

test("生成项目简略版期间的新失效标记不被成功回写覆盖", async () => {
  seed();
  const llm: LLM = { async complete<T>(req: LLMRequest) {
    if (req.task === "project_brief") {
      store.upsertProject({ ...store.project("p")!, needs_regen: 1 });
      return { ok: true, data: { brief: "合成简略" } as T, ms: 1 };
    }
    return { ok: true, data: projectDetail as T, ms: 1 };
  } };
  await projectStep({ db: ctx.db, llm }, store, now);
  expect(store.project("p")!.needs_regen).toBe(1);
});

test("conversationsIn 经单条 SQL 继承修正记录的私密标记，不逐条回查", () => {
  const normal = fixture({ source: "android.audio", device: "phone-synth", source_ref: "a-1", kind: "span",
    t_start: toLocalIso(base), t_end: toLocalIso(base + MIN), body: "我：普通内容", capture: { method: "asr" } });
  const initiallyPrivate = fixture({ source: "android.audio", device: "phone-synth", source_ref: "a-2", kind: "span",
    t_start: toLocalIso(base + 30 * MIN), t_end: toLocalIso(base + 31 * MIN), body: "我：原私密内容", sensitivity: "private", capture: { method: "asr" } });
  const markPrivate = fixture({ source: "manual.correction", device: "phone-synth", corrects: normal.id,
    t_start: toLocalIso(base + 2 * MIN), body: "我：改标为私密", sensitivity: "private" });
  const tryRelax = fixture({ source: "manual.correction", device: "phone-synth", corrects: initiallyPrivate.id,
    t_start: toLocalIso(base + 32 * MIN), body: "我：修正文案", sensitivity: "normal" });
  expect(ctx.db.ingest([normal, initiallyPrivate, markPrivate, tryRelax]).accepted).toBe(4);
  const groups = conversationsIn(ctx.db, base, base + 40 * MIN, "phone-synth");
  expect(groups).toHaveLength(2);
  expect(groups[0]!.private).toBe(true);
  expect(groups[1]!.private).toBe(true);
});

test("批量展开大量手机录音片段不触发 O(N²) 窗口重查与内存暴涨", async () => {
  store.setState("enabled_ms", 0);
  const records = Array.from({ length: 300 }, (_, i) => {
    const start = base + i * 2 * MIN;
    return fixture({
      id: ulid(start), device: "phone-synth", source: "android.audio", source_ref: `batch-${i}`, kind: "span",
      t_start: toLocalIso(start), t_end: toLocalIso(start + 30_000), title: `合成录音 ${i}`,
      body: "我：核对苗圃浇水节奏。\n对方：明天上午完成。", capture: { method: "asr" },
    });
  });
  expect(ctx.db.ingest(records).accepted).toBe(300);
  const firstGroup = conversationsIn(ctx.db, base, base + 650 * MIN, "phone-synth")[0]!;
  saveSummary(ctx.db, firstGroup, { title: "苗圃浇水讨论", summary: "确认明天上午完成浇水。", points: ["明天上午完成"] });
  const persisted = store.persistFrames(0, base + 700 * MIN);
  expect(persisted.frames).toHaveLength(300);

  const rssBefore = process.memoryUsage().rss;
  const assignPrompts: string[] = [];
  const llm: LLM = {
    async complete<T>(req: LLMRequest) {
      if (req.task === "assign") {
        assignPrompts.push(req.prompt);
        return { ok: true, data: { items: [] } as T, ms: 1 };
      }
      return { ok: true, data: {
        domain: "life", in_project: false, title: "苗圃浇水",
        detail: { goal: "", progress: "已核对浇水节奏", artifacts: { files: [], urls: [], commands: [], people: [] }, quotes: [] },
        new_facts: [], invalidate: [], brief: "核对苗圃浇水节奏。",
      } as T, ms: 1 };
    },
  };
  await assignStep({ db: ctx.db, llm }, store, base + 700 * MIN);
  expect(assignPrompts.length).toBeGreaterThan(0);
  expect(assignPrompts[0]).toContain("苗圃浇水讨论");

  store.upsertThread({ id: "t-audio", title: "苗圃浇水", status: "active", needs_regen: 1, last_ms: base + 600 * MIN });
  ctx.db.db.transaction(() => {
    for (const frame of persisted.frames) store.assign(frame.id, "t-audio", "rule", 1);
  }).immediate();
  const digest = await digestStep({ db: ctx.db, llm }, store, base + 700 * MIN, "all");
  expect(digest.updated).toBe(1);
  const rssDeltaMB = (process.memoryUsage().rss - rssBefore) / 1048576;
  expect(rssDeltaMB).toBeLessThan(150);
});
