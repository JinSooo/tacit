import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { toLocalIso } from "../../packages/record/index.ts";
import { stopAgentAudit } from "../src/agent-audit.ts";
import { ask, PLAN_SCHEMA } from "../src/ask.ts";
import type { LLM } from "../src/distill/run.ts";
import type { LLMRequest } from "../src/llm/index.ts";
import { fixture, setup } from "./helpers.ts";

let ctx: ReturnType<typeof setup>;
beforeEach(() => { ctx = setup(); });
afterEach(() => { stopAgentAudit(ctx.db); ctx.cleanup(); });

const base = Date.parse("2026-11-16T10:00:00");
const at = (minute: number) => toLocalIso(base + minute * 60_000);
const plan = "苗圃导览图初步考虑印制五百份。";
const final = "定稿改成三百份。";
const shared = [
  "东面的长廊已经画上参观顺序和无障碍路线。",
  plan,
  "志愿者在玻璃温室门口发放彩色的纸质手册。",
  "开放日把登记表放在木制展示架的最上面。",
];
function recording(source: "mac.audio" | "android.audio", start: number, texts: string[], first = 4) {
  return fixture({
    source, device: source === "mac.audio" ? "synthetic-mac" : "synthetic-phone", kind: "span",
    t_start: at(start), t_end: at(start + 10), capture: { method: "asr" },
    body: texts.map((text, i) => `[${at(first + i).slice(11, 19)}] 我：${text}`).join("\n"),
  });
}
const pair = () => [recording("mac.audio", 0, shared), recording("android.audio", 3, [...shared, final])];

async function run(records: ReturnType<typeof fixture>[], source?: string, cites = [1, 2]) {
  expect(ctx.db.ingest(records).accepted).toBe(records.length);
  let prompt = "";
  const model: LLM = { async complete<T>(request: LLMRequest) {
    const planning = request.schema === PLAN_SCHEMA;
    if (!planning) prompt = request.prompt;
    const data = planning ? { queries: [{ keywords: "苗圃 导览图", from: null, to: null, source: null }], date_range: null }
      : { status: "answer", sentences: [{ text: plan, cites }], queries: [] };
    return { ok: true, data: data as T, ms: 1 };
  } };
  const result = await ask(ctx.db, { question: "苗圃导览图怎么讨论的？", language: "zh", scope: source ? { source } : undefined },
    { dataDir: ctx.dir, model });
  if (result.status !== "answered") throw new Error(result.status);
  const versions = ctx.db.db.prepare<[], { version_id: string }>(`
    SELECT v.version_id FROM agent_read_versions v JOIN agent_reads a ON v.audit_id=a.id
    WHERE a.kind='ask' AND a.ok=1`).all().map(row => row.version_id);
  expect(versions.sort()).toEqual(records.filter(r => !source || r.source === source).map(r => r.id).sort());
  for (const record of records) expect(ctx.db.get(record.id)?.body).toBe(record.body);
  return { prompt, evidence: result.evidence };
}

test("同场同一句只送一次，两个出处可核对，手机独有的改口只归手机", async () => {
  const records = pair();
  const { prompt, evidence } = await run(records);
  for (const text of [...shared, final]) expect(prompt.split(text)).toHaveLength(2);
  const phone = evidence.find(e => e.source === "android.audio")!;
  expect(prompt.split("\n").find(line => line.includes(plan))).toStartWith("[1][2]");
  expect(prompt.split("\n").find(line => line.includes(final))).toStartWith(`[${phone.n}] `);
  expect(evidence.map(e => e.version_id).sort()).toEqual(records.map(r => r.id).sort());
  expect(evidence.filter(e => e.quote.includes(final)).map(e => e.source)).toEqual(["android.audio"]);
  expect(evidence.flatMap(e => e.shared_utterances ?? []).some(ref => ref.quote.includes(final))).toBe(false);
});

test("不同场次同时念到同一句，不能只凭相同时间和文字合并", async () => {
  const other = ["渔船停靠在港湾北侧的临时码头。", plan, "换掉甲板下生锈的锚链。", "明天下午从旧灯塔出发。"];
  const { prompt } = await run([recording("mac.audio", 0, shared), recording("android.audio", 3, other)]);
  expect(prompt.split(plan)).toHaveLength(3);
});

test("同场有一句观点相反，保留双方的原话", async () => {
  const opposed = "苗圃导览图初步考虑不印制五百份。";
  const { prompt } = await run([recording("mac.audio", 0, shared),
    recording("android.audio", 3, shared.map(text => text === plan ? opposed : text))]);
  expect(prompt).toContain(plan);
  expect(prompt).toContain(opposed);
  expect(prompt.split(shared[0]!)).toHaveLength(2);
});

test("相邻会议即使逐字重复，短暂重叠内的同一句也各自保留", async () => {
  const { prompt } = await run([recording("mac.audio", 0, shared, 6), recording("android.audio", 6, shared, 6)]);
  for (const text of shared) expect(prompt.split(text)).toHaveLength(3);
});

test.each(["mac.audio", "android.audio"])("只查 %s 时保留选中设备的原文和审计", async source => {
  const { prompt, evidence } = await run(pair(), source, [1]);
  expect(prompt.split(plan)).toHaveLength(2);
  expect(prompt.includes(final)).toBe(source === "android.audio");
  expect(evidence.map(e => e.source)).toEqual([source]);
  expect(prompt).not.toContain(source === "mac.audio" ? "android.audio" : "mac.audio");
});

test("模型只引用一个编号时，仍能从回答核对另一台设备录到的同一句", async () => {
  const records = [recording("mac.audio", 0, shared), recording("android.audio", 3, shared)];
  const { evidence } = await run(records, undefined, [1]);
  expect(evidence).toHaveLength(1);
  const other = records.find(r => r.id !== evidence[0]!.record_id)!;
  const ref = evidence[0]!.shared_utterances?.find(r => r.quote.includes(plan));
  expect(ref).toMatchObject({ record_id: other.id, version_id: other.id, source: other.source, t_start: other.t_start });
  expect(other.body.split("\n")).toContain(ref!.quote);
});

test.each([
  ["相差一秒", "[10:05:01] 我："],
  ["发言人角色不同", "[10:05:00] 对方 1："],
])("同场但%s，保留两句", async (_label, marker) => {
  const records = pair();
  records[1]!.body = records[1]!.body.replace("[10:05:00] 我：", marker);
  const { prompt } = await run(records);
  expect(prompt.split(plan)).toHaveLength(3);
  expect(prompt.split(shared[0]!)).toHaveLength(2);
});

test("长录音只标记片段里的完整同句，不带出截掉的后文", async () => {
  const texts = [...shared, "志愿者核对入口名单。".repeat(50), "未截取的远处尾句。"];
  const { prompt, evidence } = await run([recording("mac.audio", 0, texts), recording("android.audio", 3, texts)]);
  expect(prompt.split(plan)).toHaveLength(2);
  expect(prompt).not.toContain("未截取的远处尾句");
  expect(JSON.stringify(evidence)).not.toContain("未截取的远处尾句");
  expect(prompt.split("志愿者核对入口名单。").length).toBeGreaterThan(2);
});

test.each(["全部", "watch.audio"])("三端同一句仅合并选中的出处（%s）", async scope => {
  const source = scope === "全部" ? undefined : scope;
  const texts = shared.map(text => text === plan ? text : `苗圃导览图，${text}`);
  const scene = randomUUID();
  const wrist = texts.map((text, i) => fixture({
    source: "watch.audio", device: "watch-abcde234", title: "对话记录", kind: "span", capture: { method: "asr" },
    source_ref: createHash("sha256").update(`${scene}:${i}`).digest("hex"),
    context: { extra: { conversation_scene_id: scene } }, t_start: at(4 + i), t_end: at(4 + i + 0.1),
    body: `[${at(4 + i).slice(11, 19)}] 我：${text}`,
  }));
  const records = [recording("mac.audio", 0, texts), recording("android.audio", 3, [...texts, final]), ...wrist];
  const { prompt, evidence } = await run(records, source, [1]);
  for (const text of texts) expect(prompt.split(text)).toHaveLength(2);
  if (source) {
    expect(prompt).not.toContain(final);
    expect(evidence.every(e => e.source === source && !e.shared_utterances)).toBe(true);
  } else {
    expect(prompt.split("\n").find(line => line.includes(plan))).toMatch(/^\[\d+\]\[\d+\]\[\d+\]/);
    // Even if only one number was cited, both matching recordings remain verifiable.
    expect(evidence).toHaveLength(1);
    const item = evidence[0]!;
    const text = texts.find(value => item.quote.includes(value))!;
    const other = item.shared_utterances!.filter(e => e.quote.endsWith(text));
    expect([item.source, ...other.map(e => e.source)].sort()).toEqual(["android.audio", "mac.audio", "watch.audio"]);
    for (const ref of other) expect(records.find(r => r.id === ref.version_id)?.body).toContain(ref.quote);
    expect(evidence.flatMap(e => e.shared_utterances ?? []).some(e => e.quote.includes(final))).toBe(false);
  }
});
