import { expect, test } from "bun:test";
import fc from "fast-check";
import { propertyDatabase } from "./property-database.ts";
import { toLocalIso, type RecordV1 } from "../../packages/record/index.ts";
import { reviewPlan } from "../src/distill/day-review.ts";
import { updateGeneral } from "../src/general-settings.ts";
import { fixture, weChatMessage } from "./helpers.ts";

// 随机拼一天里的 AI 会话、屏幕、微信、录音和笔记，检查时间线切段的整体性质。全部为虚构内容。
const base = Date.parse("2026-11-16T10:00:00"), minute = 60_000, hours = 6;
const at = (offset: number) => toLocalIso(base + offset * minute);

const offset = fc.integer({ min: 0, max: hours * 60 - 1 });
const length = fc.integer({ min: 0, max: 45 });
const said = fc.constantFrom("入口改到北门。", "图例还差两项。", "周六九点集合。", "我已经把手册放在入口。", "明天再印刷。");

const record = fc.oneof(
  fc.record({ from: offset, length, session: fc.constantFrom("s1", "s2", "s3"), turn: fc.nat(40), text: said })
    .map(r => fixture({ source: "codex.session", kind: "span", source_ref: `${r.session}#${r.turn}`, t_start: at(r.from), t_end: at(r.from + r.length),
      title: `合成会话 ${r.session}`, body: `[我] ${r.text}\n\n[AI] 好的。` })),
  fc.record({ from: offset, length, app: fc.constantFrom("预览", "备忘录", "地图"), device: fc.constantFrom("mac", "windows-test") })
    .map(r => fixture({ source: "mac.screen", kind: "span", device: r.device, t_start: at(r.from), t_end: at(r.from + r.length),
      title: `${r.app}窗口`, context: { app: r.app, window: `${r.app}窗口` }, body: "屏幕正文" })),
  fc.record({ from: offset, chat: fc.constantFrom("合成展览群", "合成苗圃群"), fromMe: fc.boolean(), text: said })
    .map(r => weChatMessage({ at: at(r.from), shownTime: at(r.from).slice(0, 16).replace("T", " "), chat: r.chat, fromMe: r.fromMe, body: r.text })),
  fc.record({ from: offset, length, text: said })
    .map(r => fixture({ source: "mac.audio", kind: "span", t_start: at(r.from), t_end: at(r.from + r.length),
      body: `[${at(r.from).slice(11, 19)}] 我：${r.text}` })),
  fc.record({ from: offset, text: said })
    .map(r => fixture({ source: "manual.note", t_start: at(r.from), title: "合成笔记", body: r.text })),
);

// 同一来源编号只会入库第一条，先到先得；这里给每条会话记录不同的编号，让写入顺序只影响行号。
const records = (max: number) => fc.array(record, { minLength: 1, maxLength: max })
  .map(list => list.map((r, i) => r.source === "codex.session" ? { ...r, source_ref: `${r.source_ref!.split("#")[0]}#${i}` } : r));

function plan(sample: ReturnType<typeof propertyDatabase>, records: RecordV1[]) {
  return sample(hub => {
    updateGeneral(hub, { language: "zh" });
    const receipt = hub.ingest(records);
    expect(receipt.rejected).toEqual([]);
    expect(receipt.accepted).toBeGreaterThan(0);
    const result = reviewPlan(hub, base, base + hours * 60 * minute);
    const ingested = new Set((hub.db.prepare("SELECT id FROM records").all() as { id: string }[]).map(r => r.id));
    return { ...result, ingested };
  });
}

const summary = (result: ReturnType<typeof plan>) => ({
  segments: result.segments.map(s => ({ id: s.id, start: s.start, end: s.end, kind: s.kind, records: s.records.map(r => r.id).sort() }))
    .sort((a, b) => a.start - b.start || a.id.localeCompare(b.id)),
  omitted: [...result.omittedRecordIds].sort(),
});

test("每条入库记录要么进了某一段，要么列在省略里；同一活动的段互不重叠，段 id 不重复", () => {
  const sample = propertyDatabase();
  fc.assert(fc.property(records(25), list => {
    const result = plan(sample, list);
    const shown = new Set(result.segments.flatMap(s => s.records.map(r => r.id)));
    const omitted = new Set(result.omittedRecordIds);
    for (const id of result.ingested) expect(shown.has(id) || omitted.has(id)).toBe(true);
    for (const id of shown) expect(omitted.has(id)).toBe(false);
    expect(new Set(result.segments.map(s => s.id)).size).toBe(result.segments.length);
    for (const a of result.segments) {
      expect(a.end).toBeGreaterThanOrEqual(a.start);
      for (const b of result.segments) {
        if (a === b || a.activity.key !== b.activity.key) continue;
        expect(a.end <= b.start || b.end <= a.start).toBe(true);
      }
    }
  }), { numRuns: 60 });
}, 120_000);

test("切段结果与记录的写入顺序无关", () => {
  const sample = propertyDatabase();
  fc.assert(fc.property(records(20), list => {
    expect(summary(plan(sample, [...list].reverse()))).toEqual(summary(plan(sample, list)));
  }), { numRuns: 40 });
}, 120_000);
