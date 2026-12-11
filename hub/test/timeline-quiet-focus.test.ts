import { expect, test } from "bun:test";
import fixtureRows from "../../schema/fixtures/timeline-quiet-focus.json";
import { toLocalIso, type RecordV1 } from "../../packages/record/index.ts";
import { AgentReads } from "../src/agent.ts";
import { Projection } from "../src/devices/projection.ts";
import { refreshHistoricalDraftDays } from "../src/devices/historical-drafts.ts";
import { touchProjectionDay } from "../src/devices/projection-store.ts";
import { composeReview, reviewInput, reviewMaterial, type ReviewItem } from "../src/distill/day-review.ts";
import type { DayOutput } from "../src/distill/prompts.ts";
import { dayStep, distillRound, type LLM } from "../src/distill/run.ts";
import { segmentTarget } from "../src/distill/segment-target.ts";
import { DistillStore } from "../src/distill/store.ts";
import { updateGeneral } from "../src/general-settings.ts";
import { localDateString, localDayStart, localDayStartAt } from "../src/local-date.ts";
import { fixture, setup } from "./helpers.ts";

const minute = 60_000;
const date = "2026-11-03", start = localDayStart(date)!;
const at = (minutes: number) => start + minutes * minute;
const span = (from: number, to: number, fields: Partial<RecordV1> = {}) =>
  fixture({ kind: "span", t_start: toLocalIso(from), t_end: toLocalIso(to), ...fields });
const screen = (from: number, to: number, app: string, title: string, fields: Partial<RecordV1> = {}) =>
  span(from, to, { context: { app }, title, ...fields });
const session = (from: number, to: number, name: string) =>
  span(from, to, { source: "codex.session", source_ref: `synthetic-${name}#1`, title: name, body: `[我] 已核对合成样品 ${name} 的标签。` });

function rows(view: ReturnType<DistillStore["dayView"]>) {
  return [...view?.detail?.items ?? [], ...view?.drafts ?? []] as ReviewItem[];
}

test.each([[31, 3], [3, 31]])("分别留 30 个结果段和 30 个 quiet 段（%i 个结果，%i 个 quiet）", (normal, quiet) => {
  const ctx = setup();
  try {
    const records = Array.from({ length: normal + quiet }, (_, i) => session(at(i * 35), at(i * 35 + i + 1), String(i)));
    expect(ctx.db.ingest(records).accepted).toBe(records.length);
    const end = localDayStartAt(start, 1);
    const segments = reviewInput(ctx.db, start, end);
    const material = reviewMaterial(segments);
    expect(material).toHaveLength(records.length);
    const items: DayOutput["items"] = material.map((activity, i) => ({
      activity: activity.key, content: i < normal ? "result" : i % 2 ? "empty" : "request_only",
      title: `样品 ${i}`, description: "关于样品的简短讨论。", refs: [activity.evidence[0]!.key],
    }));
    const entry = items.pop()!;
    const detail = composeReview(segments, { items,
      omissions: [{ ...entry, reason: "empty" }],
      highlight: { activities: [material[0]!.key, entry.activity], text: "样品已清点。这句也概括了零碎讨论。" },
    }, end, toLocalIso(end), [], []);
    const quietItems = detail.items.filter(item => item.quiet);
    expect(quietItems).toHaveLength(Math.min(quiet, 30));
    expect(detail.items.filter(item => !item.quiet)).toHaveLength(Math.min(normal, 30));
    expect(quietItems.at(-1)?.id).toBe(records.at(-1)?.id);
    if (quiet > 30) expect(quietItems.map(item => item.id)).not.toContain(records[normal]!.id);
    expect(quietItems.map(item => item.title)).not.toContain(detail.summary);
    expect(detail.summary).not.toContain("零碎讨论");
  } finally { ctx.cleanup(); }
});

test("早晚整理保存 quiet，收尾概述跳过 quiet，原文更新后由新结果决定标记", async () => {
  const ctx = setup();
  try {
    const store = new DistillStore(ctx.db), calls: { task?: string; prompt: string }[] = [];
    updateGeneral(ctx.db, { language: "zh" });
    const quiet = session(at(60), at(68), "零碎讨论"), normal = session(at(110), at(120), "确认种植日期");
    expect(ctx.db.ingest([quiet, normal]).accepted).toBe(2);
    let quietContent: "empty" | "result" = "empty";
    const llm: LLM = { async complete<T>(req: import("../src/llm/types.ts").LLMRequest) {
      calls.push(req);
      if (req.task === "day_brief") return { ok: true, data: { summary: "确认种植日期。苗床已贴标签。" } as T, ms: 1 };
      if (req.task !== "day" && req.task !== "day_polish") return { ok: true, data: { items: [] } as T, ms: 1 };
      const { activities } = JSON.parse(req.prompt.split("<data>\n")[1]!.split("\n</data>")[0]!) as { activities: ReturnType<typeof reviewMaterial> };
      return { ok: true, data: { highlight: null, items: activities.map(({ key, evidence }) => {
        const minor = evidence.some(e => e.text.includes("零碎讨论"));
        return { activity: key, content: minor ? quietContent : "result",
          title: minor ? "零碎讨论" : "确认种植日期", description: minor ? "讨论了样品标签。" : "已定周三种植。", refs: [evidence[0]!.key] };
      }) } as T, ms: 1 };
    } };
    const deps = (now: number) => ({ db: ctx.db, now: () => now, llm, log: () => {} });
    await distillRound(deps(at(200)), { days: "all", enabledDefault: at(200) });
    expect(store.day(date)?.detail.items).toMatchObject([{ id: quiet.id, quiet: true }, { id: normal.id }]);
    expect(await dayStep(deps(at(1470)), store, date, at(1470))).toMatchObject({ ok: true });
    const overview = calls.find(call => call.task === "day_brief")?.prompt;
    expect(overview).toContain("确认种植日期");
    expect(overview).not.toContain("零碎讨论");
    expect(store.day(date)?.detail.items[0]).toMatchObject({ id: quiet.id, quiet: true });
    quietContent = "result";
    expect(ctx.db.ingest([fixture({ source: "manual.correction", corrects: quiet.id, t_start: toLocalIso(at(1490)),
      body: "零碎讨论有了结论，决定统一用绿色标签。" })]).accepted).toBe(1);
    expect(await dayStep(deps(at(1500)), store, date, at(1500))).toMatchObject({ ok: true });
    expect(store.day(date)?.detail.items[0]).toMatchObject({ id: quiet.id, title: "零碎讨论" });
    expect(store.day(date)?.detail.items[0]).not.toHaveProperty("quiet");
  } finally { ctx.cleanup(); }
});

test("专注块按前台区间并集、五分钟间隔和主标题计算，浏览器以 host 分块", () => {
  const ctx = setup();
  try {
    updateGeneral(ctx.db, { language: "en" });
    const browser = (from: number, to: number, site: string) => screen(at(from), at(to), "test.browser", `Browser · ${site}`, {
      source: "mac.browser", source_ref: `synthetic-browser-${from}`,
      context: { app: "test.browser", url: `https://${site}/document/${from}` },
    });
    const records = [
      screen(at(0), at(19), "test.short", "Editor · Nineteen minutes"),
      screen(at(30), at(38), "test.editor", "Editor · Appendix"),
      screen(at(43), at(49), "test.editor", "Editor · Report"),
      screen(at(49), at(55), "test.editor", "Editor · Report"),
      screen(at(44), at(46), "test.editor", "Editor · Duplicate interval"),
      screen(at(75), at(85), "test.gap", "Editor · Draft"),
      screen(at(91), at(101), "test.gap", "Editor · Draft"),
      browser(120, 130, "one.example"), browser(132, 142, "two.example"), browser(135, 145, "one.example"),
      browser(147, 157, "two.example"),
    ];
    expect(ctx.db.ingest(records).accepted).toBe(records.length);
    const store = new DistillStore(ctx.db);
    const live = rows(store.dayView(date, { now: at(170) }));
    const past = rows(store.dayView(date, { now: at(1500), historicalDrafts: true }));
    expect(live).toHaveLength(3);
    expect(past.map(item => item.id)).toEqual(live.map(item => item.id));
    expect(live).toMatchObject([
      { kind: "focus", active_seconds: 1200, t_start: toLocalIso(at(30)), t_end: toLocalIso(at(55)),
        title: "Editor · Report", description: "In front for about 20 min", record_ids: [records[1]!.id, records[2]!.id, records[4]!.id, records[3]!.id] },
      { kind: "focus", active_seconds: 1200, title: "Browser · one.example", record_ids: [records[7]!.id, records[9]!.id] },
      { kind: "focus", active_seconds: 1200, title: "Browser · two.example", record_ids: [records[8]!.id, records[10]!.id] },
    ]);
    expect(store.day(date)).toBeNull();
    expect(reviewMaterial(reviewInput(ctx.db, start, at(170)))).toEqual([]);
    touchProjectionDay(ctx.db.db, date);
    const downlink = new Projection(ctx.db, at(170)).pull("synthetic-viewer", { cursor: 0, epoch: 1 });
    const transmitted = downlink.changes.find(change => change.id === date)?.data as ReturnType<DistillStore["dayView"]>;
    expect(rows(transmitted).map(({ id, kind, description }) => ({ id, kind, description })))
      .toEqual(live.map(({ id, kind, description }) => ({ id, kind, description })));
    expect(segmentTarget(store, date, live[0]!.id,
      { start: at(30), members: new Set(live[0]!.record_ids) }, { now: at(170) }, "edit")).toBeNull();
  } finally { ctx.cleanup(); }
});

test("以用户参与的时间并集判定重叠，五分钟保留、六分钟撤下，已整理段与草稿一致", () => {
  const ctx = setup();
  try {
    const first = session(at(0), at(3), "first"), second = session(at(2), at(5), "second");
    const pastLimit = session(at(40), at(46), "past-limit");
    const records = [
      first, second, pastLimit,
      screen(at(0), at(20), "test.allowed", "编辑器 · 样品清单"),
      screen(at(40), at(60), "test.blocked", "编辑器 · 苗圃清单"),
      screen(at(80), at(100), "test.passive", "编辑器 · 库存清单"),
      span(at(80), at(88), { source: "mac.wechat", context: { chat: "测试聊天", extra: { from_me: 0 } }, body: "园丁发来的通知。" }),
    ];
    expect(ctx.db.ingest(records).accepted).toBe(records.length);
    const store = new DistillStore(ctx.db);
    const visible = (now: number) => rows(store.dayView(date, { now, historicalDrafts: true })).filter(item => item.kind === "focus");
    expect(visible(at(110)).map(item => item.title)).toEqual(["编辑器 · 样品清单", "编辑器 · 库存清单"]);
    const segments = reviewInput(ctx.db, start, at(1440)), material = reviewMaterial(segments);
    const detail = composeReview(segments, {
      highlight: null, items: material.map(item => ({
        activity: item.key, content: "result", title: "样品整理", description: "核对了样品标签。", refs: [item.evidence[0]!.key],
      })),
    }, at(1440), toLocalIso(at(1440)), [], []);
    store.upsertDay({ date, detail });
    expect(visible(at(1500)).map(item => item.title)).toEqual(["编辑器 · 样品清单", "编辑器 · 库存清单"]);
  } finally { ctx.cleanup(); }
});

test("共有样例字段可以由真实的段填入，查看设备和 MCP 返回可选标记", async () => {
  const ctx = setup();
  try {
    const store = new DistillStore(ctx.db), now = Date.now(), yesterday = localDayStartAt(now, -1);
    const day = localDateString(yesterday), focusOnlyDay = localDateString(localDayStartAt(now, -2));
    updateGeneral(ctx.db, { language: "zh" });
    const example = fixtureRows.cases[0]!.segments;
    const quietExample = example.find(item => item.quiet)!;
    const focusExample = example.find(item => item.kind === "focus")!;
    const fixtureTime = (text: string) => yesterday + (Number(text.slice(11, 13)) * 60 + Number(text.slice(14, 16))) * minute;
    const quiet = session(fixtureTime(quietExample.t_start), fixtureTime(quietExample.t_end), "fixture-quiet");
    const focus = screen(fixtureTime(focusExample.t_start), fixtureTime(focusExample.t_end), "example.notion", focusExample.title);
    const previousDay = localDayStartAt(now, -2);
    const other = screen(previousDay + Date.parse(focus.t_start) - yesterday,
      previousDay + Date.parse(focus.t_end!) - yesterday, "example.notion", "Notion · 花园周报");
    expect(ctx.db.ingest([quiet, focus, other]).accepted).toBe(3);
    const segments = reviewInput(ctx.db, yesterday, localDayStartAt(yesterday, 1));
    const material = reviewMaterial(segments);
    const detail = composeReview(segments, { highlight: null, items: [{
      activity: material[0]!.key, title: quietExample.title, description: quietExample.description,
      content: "empty", refs: [material[0]!.evidence[0]!.key],
    }] }, localDayStartAt(yesterday, 1), toLocalIso(localDayStartAt(yesterday, 1)), [], []);
    store.upsertDay({ date: day, detail });
    expect(store.day(day)?.detail.summary).toBeNull();
    expect(store.day(day)?.detail.items).toHaveLength(1);
    const expected = [quietExample, focusExample].map(({ id: _fixtureID, t_start, t_end, ...fields }) =>
      ({ ...fields, t_start: toLocalIso(fixtureTime(t_start)), t_end: toLocalIso(fixtureTime(t_end)) }));
    expect(rows(store.dayView(day, { now, historicalDrafts: true }))).toMatchObject(expected);
    const viewer = "android-abcd2345";
    ctx.db.db.prepare("INSERT INTO devices(id,name,platform,public_key,paired_at,last_seen,role) VALUES (?,'测试手机','android',X'00',?,?,'view')")
      .run(viewer, toLocalIso(now), toLocalIso(now));
    touchProjectionDay(ctx.db.db, localDateString(now));
    const projection = new Projection(ctx.db, now).pull(viewer, { cursor: 0, epoch: 1 });
    expect(projection.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: day, data: expect.objectContaining({ detail: expect.objectContaining({ items: expect.arrayContaining(
        expected.map(item => expect.objectContaining(item)),
      ) }) }) }),
      expect.objectContaining({ id: focusOnlyDay, data: expect.objectContaining({ detail: null, drafts: [
        expect.objectContaining({ kind: "focus", description: focusExample.description, record_ids: [other.id], late: true }),
      ] }) }),
    ]));
    const agent = new AgentReads(ctx.db), params = new URLSearchParams({ tool: "codex", from: focusOnlyDay, to: day });
    const result = await (await agent.handle("timeline", params)).json();
    expect(result.days[0].segments).toMatchObject([
      { ...expected[1], active_seconds: 67 * 60 },
      { quiet: true, title: quietExample.title, summary: quietExample.description },
    ]);
    expect(result.days[0].segments[0]).not.toHaveProperty("draft");
    const get = await (await agent.handle("get", new URLSearchParams({ tool: "codex", id: result.days[0].segments[0].id }))).json();
    expect(get).toMatchObject({ item: { kind: "focus" }, evidence: [{ id: `v:${focus.id}` }] });
    expect(result.days[1].segments).toMatchObject([{ kind: "focus" }]);
    expect(agent.askRead("timeline", params).value.days.flatMap((entry: { segments: object[] }) => entry.segments))
      .toMatchObject([{ quiet: true, title: quietExample.title }]);

    const late = screen(yesterday + 900 * minute, yesterday + 925 * minute, "example.editor", "Editor · 补到的活动");
    const hidden = screen(yesterday + 940 * minute, yesterday + 965 * minute, "example.private", "不可下推", { sensitivity: "private" });
    expect(ctx.db.ingest([late, hidden]).accepted).toBe(2);
    refreshHistoricalDraftDays(ctx.db.db, now);
    const delta = new Projection(ctx.db, now).pull(viewer, { cursor: projection.cursor, epoch: projection.epoch });
    const projected = delta.changes.find(change => change.id === day)?.data as ReturnType<DistillStore["dayView"]>;
    expect(rows(projected).filter(item => item.kind === "focus").map(item => item.title)).toEqual([focus.title, late.title]);
    expect(ctx.db.delete(late.id)).toBe(true);
    const removed = new Projection(ctx.db, now).pull(viewer, { cursor: delta.cursor, epoch: delta.epoch });
    const revised = removed.changes.find(change => change.id === day)?.data as ReturnType<DistillStore["dayView"]>;
    expect(rows(revised).filter(item => item.kind === "focus").map(item => item.title)).toEqual([focus.title]);
  } finally { ctx.cleanup(); }
});
