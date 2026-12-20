import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Projection } from "../src/devices/projection.ts";
import { touchProjectionDay } from "../src/devices/projection-store.ts";
import { HubDB } from "../src/db.ts";
import { DistillStore } from "../src/distill/store.ts";
import { dayStep, distillRound, type LLM } from "../src/distill/run.ts";
import type { ReviewItem } from "../src/distill/day-review.ts";
import { updateGeneral } from "../src/general-settings.ts";
import { localDateString, localDayStartAt } from "../src/local-date.ts";
import type { LLMRequest } from "../src/llm/index.ts";
import { correctTimelineSegment, deleteTimelineSegment } from "../src/timeline.ts";
import { toLocalIso } from "../../packages/record/identity.ts";
import { fixture, setup } from "./helpers.ts";

const shanghai = "Asia/Shanghai", tokyo = "Asia/Tokyo";
const dec3 = "2026-12-03", dec4 = "2026-12-04";
const time = (clock: string) => Date.parse(`${dec3}T${clock}:00+08:00`);
const batch = (start: string, end: string, body: string) => fixture({
  source: "codex.session", source_ref: `fictional-lantern#${start}`, kind: "span",
  t_start: new Date(time(start)).toISOString(), t_end: new Date(time(end)).toISOString(), body: `[我] ${body}`,
});

function reviewFixture() {
  const tz = process.env.TZ;
  const ctx = setup(), store = new DistillStore(ctx.db);
  const calls: { task: string | null | undefined; prompt: string }[] = [];
  const modelOverview = "完成了灯笼的例行检查。两组读数都已复核。";
  const llm: LLM = {
    async complete<T>({ task, prompt }: LLMRequest) {
      calls.push({ task, prompt });
      if (task === "day_brief") return { ok: true, ms: 1, data: { summary: modelOverview } as T };
      if (task !== "day" && task !== "day_polish") throw new Error(`Unexpected model task ${task}`);
      const { activities } = JSON.parse(/<data>\n([\s\S]*)\n<\/data>/.exec(prompt)![1]!) as {
        activities: { key: string; evidence: { key: string; secondary?: boolean }[] }[];
      };
      return { ok: true, ms: 1, data: { highlight: null, omissions: [], items: activities.map(activity => ({
        activity: activity.key, content: "result", title: "灯笼检查", description: "核对了灯笼的读数。",
        refs: activity.evidence.filter(ref => !ref.secondary).map(ref => ref.key),
      })) } as T };
    },
  };
  updateGeneral(ctx.db, { language: "zh" });
  // Leave frame assignment out of the test; all day paths still read the ingested originals.
  store.setState("enabled_ms", time("23:59") + 2 * 86_400_000);
  const deps = { db: ctx.db, llm };
  return { ctx, store, calls, deps, modelOverview,
    round: (now: number, slow = false) => distillRound({ ...deps, now: () => now }, { days: "all", slow }),
    close: (date: string) => dayStep(deps, store, date, time("23:59") + 2 * 86_400_000),
    cleanup() {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
      ctx.cleanup();
    },
  };
}

test.each([true, false])("a Shanghai segment survives Tokyo midnight and owner close (owner closes first: %s)", async ownerFirst => {
  const f = reviewFixture();
  try {
    process.env.TZ = shanghai;
    const first = batch("22:50", "22:57", "已经核对第一组灯笼读数。");
    const second = batch("23:02", "23:10", "已经核对第二组灯笼读数。");
    expect(f.ctx.db.ingest([first, second]).accepted).toBe(2);
    if (ownerFirst) expect(await f.close(dec3)).toEqual({ ok: true, calls: 1 });
    else expect((await f.round(time("23:55"))).today).toMatchObject({ ok: true, calls: 1 });
    const [item] = f.store.day(dec3)?.detail.items as ReviewItem[];
    expect(item).toMatchObject({ id: first.id, record_ids: [first.id, second.id] });
    const description = "两组读数都已校对，并在合成表格中签字。";
    expect(correctTimelineSegment(f.store, dec3, item!.id, { description })?.item.description).toBe(description);

    process.env.TZ = tokyo;
    const nextMorning = time("23:59") + 8 * 3_600_000;
    if (!ownerFirst) expect(await f.close(dec3)).toEqual({ ok: true, calls: 0 });
    expect(f.store.dayView(dec4, { now: nextMorning })?.drafts).toEqual([]);
    expect((await f.round(nextMorning)).today).toMatchObject({ ok: true, calls: 0 });
    expect(f.store.dayView(dec4, { now: nextMorning })?.drafts).toEqual([]);
    expect(await f.close(dec4)).toEqual({ ok: true, calls: 0 });
    expect(f.store.day(dec4)?.detail.items).toEqual([]);
    expect(f.store.day(dec4)?.detail.omitted_record_ids).not.toContain(second.id);
    expect(f.store.dayView(dec3, { now: nextMorning })?.detail.items).toMatchObject([{
      ...item, description,
    }]);
    expect(f.calls).toHaveLength(1);
  } finally { f.cleanup(); }
});

test.each([
  ["long batch", false], ["reply-only batch", false], ["long batch", true], ["reply-only batch", true],
] as const)("Tokyo never reprocesses the tail of a published %s (legacy: %s)", async (scenario, legacy) => {
  const f = reviewFixture();
  try {
    process.env.TZ = shanghai;
    const long = scenario === "long batch";
    const result = "全部灯笼校验通过，共四十二项。";
    const first = batch("22:40", long ? "23:25" : "22:55",
      "运行完整灯笼校验脚本。" + (long ? `\n\n[AI] ${result}` : ""));
    const reply = { ...batch("23:16", "23:22", result), body: `[AI] ${result}` };
    const originals = long ? [first] : [first, reply];
    const record_ids = originals.map(record => record.id);
    expect(f.ctx.db.ingest(originals).accepted).toBe(originals.length);
    if (long) expect(await f.close(dec3)).toEqual({ ok: true, calls: 1 });
    else expect((await f.round(time("23:57"))).today).toMatchObject({ ok: true, calls: 1 });
    const original = f.store.day(dec3)!.detail.items[0];
    expect(original).toMatchObject({ id: first.id, record_ids, active_seconds: long ? 1800 : 900 });
    expect(original.evidence.map((ref: { id: string }) => ref.id)).toEqual(record_ids);
    expect(f.calls[0]?.prompt).toContain(result);
    if (legacy) {
      const { item_claims: _claims, ...detail } = f.store.day(dec3)!.detail;
      f.store.upsertDay({ date: dec3, detail });
    }
    const description = "签字确认了四十二项灯笼校验结果。";
    expect(correctTimelineSegment(f.store, dec3, first.id, { description })?.item.description).toBe(description);

    process.env.TZ = tokyo;
    const morning = time("23:59") + 8 * 3_600_000;
    expect(f.store.dayView(dec4, { now: morning })?.drafts).toEqual([]);
    const late = batch("23:40", "23:45", "补查灯笼挂绳后确认需要更换。");
    expect(f.ctx.db.ingest([late]).accepted).toBe(1);
    if (!long) expect(await f.close(dec3)).toEqual({ ok: true, calls: 0 });
    expect(f.store.dayView(dec4, { now: morning })?.drafts).toMatchObject([{ id: late.id, record_ids: [late.id], active_seconds: 300 }]);
    const closeNext = () => f.close(dec4);
    if (long) {
      expect(await closeNext()).toEqual({ ok: true, calls: 1 });
      expect(await f.close(dec3)).toEqual({ ok: true, calls: 0 });
    } else {
      expect((await f.round(morning)).today).toMatchObject({ ok: true, calls: 1 });
    }
    expect(f.calls[1]?.prompt).toContain("补查灯笼挂绳");
    expect(f.calls[1]?.prompt).not.toContain(result);
    expect(f.store.day(dec4)?.detail.items).toMatchObject([{ id: late.id, record_ids: [late.id], active_seconds: 300 }]);

    process.env.TZ = shanghai;
    expect(await f.close(dec3)).toEqual({ ok: true, calls: 0 });
    expect(f.store.dayView(dec3, { now: morning })?.detail.items).toMatchObject([{ ...original, description }]);
    expect(f.store.day(dec4)?.detail.omitted_record_ids).not.toContain(first.id);
    if (!long) expect(f.store.day(dec4)?.detail.omitted_record_ids).not.toContain(reply.id);
    expect(f.calls).toHaveLength(2);
  } finally { f.cleanup(); }
});

test("AI batches only claim a day when they supplied its primary material", async () => {
  const f = reviewFixture();
  try {
    process.env.TZ = shanghai;
    const audio = fixture({
      source: "mac.audio", kind: "span", source_ref: "fictional-paper-lantern-meeting",
      t_start: `${dec3}T22:35:00+08:00`, t_end: `${dec3}T23:25:00+08:00`,
      body: "[22:40:00] 我：已经把纸灯笼摆到圆桌上。",
    });
    const replyText = "备用灯芯通过测试，可以移到展示柜。";
    const secondary = { ...batch("23:05", "23:15", replyText), body: `[AI] ${replyText}` };
    expect(f.ctx.db.ingest([audio, secondary]).accepted).toBe(2);
    expect(await f.close(dec3)).toEqual({ ok: true, calls: 1 });
    // Merely overlapping an unrelated recording does not attach an AI reply to it.
    expect(f.calls[0]?.prompt).not.toContain(replyText);
    const detail = f.store.day(dec3)!.detail;
    expect(detail.items).toMatchObject([{ id: audio.id, record_ids: [audio.id], active_seconds: 3000 }]);

    const late = batch("23:18", "23:23", "我已经换好损坏的灯笼挂钩。");
    expect(f.ctx.db.ingest([late]).accepted).toBe(1);
    const [saved] = detail.items;
    // Still handle a legacy page which included both unclaimed AI rows as secondary material.
    f.store.upsertDay({ date: dec3, detail: {
      ...detail, items: [{ ...saved, record_ids: [...saved.record_ids, secondary.id, late.id] }],
    } });
    process.env.TZ = tokyo;
    const morning = time("23:59") + 8 * 3_600_000;
    expect(f.store.dayView(dec4, { now: morning })?.drafts).toMatchObject([{ id: late.id, record_ids: [late.id], active_seconds: 300 }]);
    expect(await f.close(dec4)).toEqual({ ok: true, calls: 1 });
    expect(f.calls[1]?.prompt).toContain(replyText);
    expect(f.calls[1]?.prompt).toContain("我已经换好损坏的灯笼挂钩。");
    expect(f.calls[1]?.prompt).not.toContain("已经把纸灯笼摆到圆桌上。");
    expect(f.store.day(dec4)?.detail.items).toMatchObject([
      { id: secondary.id, record_ids: [secondary.id], active_seconds: 0 },
      { id: late.id, record_ids: [late.id], active_seconds: 300 },
    ]);
    expect(f.calls).toHaveLength(2);
  } finally { f.cleanup(); }
});

test.each([false, true])("an occupied recording middle survives the two free sides (legacy combined sides: %s)", async legacy => {
  const f = reviewFixture();
  try {
    process.env.TZ = tokyo;
    const left = "已检查纸灯笼的左侧挂钩。", middle = "决定把纸灯笼移到圆桌中央。", right = "已收好纸灯笼右侧的备用挂绳。";
    const audio = fixture({
      source: "mac.audio", kind: "span", source_ref: "fictional-three-part-recording",
      t_start: `${dec3}T22:30:00+08:00`, t_end: `${dec3}T23:45:00+08:00`,
      body: `[22:35:00] 我：${left}\n[23:05:00] 我：${middle}\n[23:30:00] 我：${right}`,
    });
    expect(f.ctx.db.ingest([audio]).accepted).toBe(1);
    f.store.upsertThread({ id: "fictional-recording", status: "active", title: "纸灯笼" });
    f.store.createFrame({ id: "fictional-frame", key: "fictional-lantern", record_ids: [audio.id],
      t_start_ms: time("22:30"), t_end_ms: time("23:45"), chars: audio.body.length, private: 0, status: "new" });
    f.store.assign("fictional-frame", "fictional-recording", "rule", 1);
    expect(await dayStep(f.deps, f.store, dec4, time("23:15") - 1)).toEqual({ ok: true, calls: 1 });
    expect(f.calls[0]?.prompt).toContain(middle);
    expect(f.calls[0]?.prompt).not.toContain(left);
    expect(f.calls[0]?.prompt).not.toContain(right);
    const [saved] = f.store.day(dec4)!.detail.items;
    expect(saved).toMatchObject({ id: `${audio.id}:${time("23:00")}`, record_ids: [audio.id], active_seconds: 900 });
    const description = "确认纸灯笼摆在圆桌中央。";
    expect(correctTimelineSegment(f.store, dec4, saved.id, { description })?.item.description).toBe(description);

    process.env.TZ = shanghai;
    const sides = [{ id: audio.id, record_ids: [audio.id], active_seconds: 1800 },
      { id: `${audio.id}:${time("23:15")}`, record_ids: [audio.id], active_seconds: 1800 }];
    expect(f.store.dayView(dec3, { now: time("23:56") })?.drafts).toMatchObject([
      { ...sides[0], excerpt: left }, { ...sides[1], excerpt: right },
    ]);
    expect(await f.close(dec3)).toEqual({ ok: true, calls: 1 });
    const { activities } = JSON.parse(/<data>\n([\s\S]*)\n<\/data>/.exec(f.calls[1]!.prompt)![1]!);
    expect(activities.map((activity: { evidence: { text: string }[] }) => activity.evidence.map(ref => ref.text))).toEqual([[left], [right]]);
    expect(f.store.day(dec3)?.detail.items).toMatchObject(sides);
    expect(f.store.day(dec3)?.detail.items.map((item: ReviewItem) => item.evidence.map(ref => ref.id))).toEqual([[audio.id], [audio.id]]);

    if (legacy) {
      // Older day closes could save both sides with a single outer interval.
      const detail = f.store.day(dec3)!.detail;
      const [before, after] = detail.items;
      const { item_claims: _claims, ...old } = detail;
      const { item_claims: _middleClaims, ...oldMiddle } = f.store.day(dec4)!.detail;
      f.store.upsertDay({ date: dec3, detail: { ...old, items: [{
        ...before, t_end: after.t_end, active_seconds: 3600, active_intervals: [...before.active_intervals, ...after.active_intervals],
      }] } });
      f.store.upsertDay({ date: dec4, detail: oldMiddle });
    }

    process.env.TZ = tokyo;
    const morning = time("23:59") + 8 * 3_600_000;
    expect(f.store.dayView(dec4, { now: morning })?.drafts).toEqual([]);
    expect((await f.round(morning)).today).toMatchObject({ ok: true, calls: 0 });
    expect(await f.close(dec4)).toEqual({ ok: true, calls: 0 });
    expect(f.store.dayView(dec4, { now: morning })?.detail.items).toMatchObject([{ ...saved, description }]);
    if (!legacy) expect(f.store.day(dec3)?.detail.items).toMatchObject(sides);
    expect(f.calls).toHaveLength(2);
  } finally { f.cleanup(); }
});

test.each([[shanghai, tokyo, dec3, dec4], [tokyo, shanghai, dec4, dec3]])(
  "a corrected segment keeps its only owner when the hub moves from %s to %s", async (from, to, owner, other) => {
    const f = reviewFixture();
    try {
      process.env.TZ = from;
      const old = batch("23:30", "23:36", "已确定灯笼应摆在长桌上。");
      expect(f.ctx.db.ingest([old]).accepted).toBe(1);
      expect(await f.close(owner)).toEqual({ ok: true, calls: 1 });
      const description = "灯笼应摆在长桌西端。";
      expect(correctTimelineSegment(f.store, owner, old.id, { description })?.item.description).toBe(description);

      process.env.TZ = to;
      const morning = time("23:59") + 8 * 3_600_000;
      expect(await f.close(owner)).toEqual({ ok: true, calls: 0 });
      expect((await f.round(morning)).today).toMatchObject({ ok: true, calls: 0 });
      expect(await f.close(other)).toEqual({ ok: true, calls: 0 });
      expect(f.store.day(other)?.detail.items).toEqual([]);
      expect(f.store.dayView(owner, { now: morning })?.detail.items).toMatchObject([{ id: old.id, description }]);
      expect(f.calls).toHaveLength(1);
    } finally { f.cleanup(); }
  },
);

test("a legacy capture-only segment claims its evidence once a manual correction makes it readable", async () => {
  const f = reviewFixture();
  try {
    process.env.TZ = shanghai;
    const raw = batch("23:30", "23:36", "已确定灯笼应摆在长桌上。");
    expect(f.ctx.db.ingest([raw]).accepted).toBe(1);
    expect(await f.close(dec3)).toEqual({ ok: true, calls: 1 });
    const detail = f.store.day(dec3)!.detail;
    const item = { ...detail.items[0], description: "有 Codex 会话记录。" };
    f.store.upsertDay({ date: dec3, detail: { ...detail, items: [item] } });

    process.env.TZ = tokyo;
    const morning = time("23:59") + 8 * 3_600_000;
    expect(f.store.dayView(dec3, { now: morning })?.detail.items).toEqual([]);
    expect(f.store.dayView(dec4, { now: morning })?.drafts).toMatchObject([{ id: raw.id }]);
    const description = "灯笼应摆在长桌西端。";
    expect(correctTimelineSegment(f.store, dec3, raw.id, { description })?.item.description).toBe(description);
    expect(f.store.dayView(dec3, { now: morning })?.detail.items).toMatchObject([{ id: raw.id, description }]);
    expect(f.store.dayView(dec4, { now: morning })?.drafts).toEqual([]);
    expect((await f.round(morning)).today).toMatchObject({ ok: true, calls: 0 });
    expect(f.calls).toHaveLength(1);
  } finally { f.cleanup(); }
});

test.each([shanghai, tokyo])("a recording carries only its unclaimed transcript into the next day in %s", async target => {
  const f = reviewFixture();
  try {
    process.env.TZ = shanghai;
    const audio = fixture({
      source: "mac.audio", kind: "span", source_ref: "fictional-lantern-recording",
      t_start: `${dec3}T22:58:00+08:00`, t_end: `${dec4}T00:12:00+08:00`,
      body: "[22:59:30] 我：我们已经看过灯笼的铭牌。\n[23:06:00] 我：铭牌的号码已经核对。\n[00:00:00] 我：合成记录表已经签字。",
    });
    expect(f.ctx.db.ingest([audio]).accepted).toBe(1);
    expect(await f.close(dec3)).toEqual({ ok: true, calls: 1 });
    expect(f.calls[0]?.prompt).toContain("铭牌的号码已经核对。");
    expect(f.calls[0]?.prompt).not.toContain("合成记录表已经签字。");

    process.env.TZ = target;
    const morning = time("23:59") + 8 * 3_600_000;
    const drafts = f.store.dayView(dec4, { now: morning })?.drafts;
    expect(drafts).toMatchObject([{ record_ids: [audio.id], excerpt: "合成记录表已经签字。", active_seconds: 720 }]);
    expect((await f.round(morning)).today).toMatchObject({ ok: true, calls: 1 });
    expect(f.calls[1]?.prompt).toContain("合成记录表已经签字。");
    expect(f.calls[1]?.prompt).not.toContain("铭牌的号码已经核对。");
    expect(f.store.day(dec4)?.detail.items[0].active_seconds).toBe(720);
    expect(f.ctx.db.delete(audio.id)).toBe(true);
    expect(f.store.dayView(dec3, { now: morning })?.detail).toBeNull();
    expect(f.store.dayView(dec4, { now: morning })?.detail.items).toEqual([]);
  } finally { f.cleanup(); }
});

test("a late batch stays eligible and a raw correction releases a withdrawn owner's claim", async () => {
  const f = reviewFixture();
  try {
    process.env.TZ = shanghai;
    const first = batch("22:50", "22:57", "已经核对第一组灯笼读数。");
    const second = batch("23:02", "23:10", "已经核对第二组灯笼读数。");
    expect(f.ctx.db.ingest([first, second]).accepted).toBe(2);
    expect(await f.close(dec3)).toEqual({ ok: true, calls: 1 });

    process.env.TZ = tokyo;
    const morning = time("23:59") + 8 * 3_600_000;
    const late = batch("23:11", "23:16", "迟到的第三组读数已经完成复核。");
    expect(f.ctx.db.ingest([late]).accepted).toBe(1);
    expect(f.store.dayView(dec4, { now: morning })?.drafts).toMatchObject([{ record_ids: [late.id] }]);
    expect((await f.round(morning)).today).toMatchObject({ calls: 1, ok: true });
    expect(f.calls[1]?.prompt).toContain("迟到的第三组读数");
    expect(f.calls[1]?.prompt).not.toContain("第二组");

    const edit = fixture({
      source: "manual.correction", corrects: second.id, t_start: new Date(morning + 1).toISOString(),
      body: "第二组读数已经按新版清单校正。",
    });
    expect(f.ctx.db.ingest([edit]).accepted).toBe(1);
    expect(f.store.day(dec3)?.detail).toBeNull();
    expect((await f.round(morning + 60_000)).today).toMatchObject({ calls: 1, ok: true });
    expect(f.calls[2]?.prompt).toContain(edit.body);
    expect(f.calls[2]?.prompt).not.toContain("已经核对第二组");

    expect(f.ctx.db.ingest([fixture({
      source: "manual.correction", corrects: edit.id, sensitivity: "private",
      t_start: new Date(morning + 60_001).toISOString(), body: "合成私密的改动。",
    })]).accepted).toBe(1);
    expect((await f.round(morning + 120_000)).today).toMatchObject({ calls: 1, ok: true });
    expect(f.calls[3]?.prompt).toContain("迟到的第三组读数");
    expect(f.calls[3]?.prompt).not.toContain("第二组");
    expect(f.calls[3]?.prompt).not.toContain("私密的改动");
  } finally { f.cleanup(); }
});

test.each(["day", "day_polish"])("a foreign owner published while %s awaits the model wins at commit", async task => {
  const f = reviewFixture();
  try {
    process.env.TZ = tokyo;
    const first = batch("22:50", "22:57", "已经核对第一组灯笼读数。");
    const second = batch("23:02", "23:10", "已经核对第二组灯笼读数。");
    expect(f.ctx.db.ingest([first, second]).accepted).toBe(2);
    const morning = time("23:59") + 8 * 3_600_000;
    const llm: LLM = {
      async complete<T>(req: LLMRequest) {
        expect(req.task).toBe(task);
        expect(req.prompt).toContain("第二组");
        const writer = new HubDB(f.ctx.file, f.ctx.config.dbKey);
        try {
          process.env.TZ = shanghai;
          expect(await dayStep({ db: writer, llm: f.deps.llm }, new DistillStore(writer), dec3, morning))
            .toEqual({ calls: 1, ok: true });
        } finally {
          process.env.TZ = tokyo;
          writer.close();
        }
        return f.deps.llm.complete<T>(req);
      },
    };
    if (task === "day") {
      expect(await dayStep({ ...f.deps, llm }, f.store, dec4, morning)).toMatchObject({ calls: 1, ok: false });
    } else {
      const result = await distillRound({ ...f.deps, llm, now: () => morning }, { days: "all" });
      expect(result.today).toMatchObject({ calls: 1, ok: false });
    }
    expect(f.store.day(dec4)).toMatchObject({ needs_regen: 1, detail: null });
    expect(f.store.dayView(dec4, { now: morning })?.drafts).toEqual([]);
    expect(await f.close(dec4)).toEqual({ calls: 0, ok: true });
    expect(f.store.dayView(dec3, { now: morning })?.detail.items).toMatchObject([{ record_ids: [first.id, second.id] }]);
  } finally { f.cleanup(); }
});

test("a round trip between day windows keeps the current overview hidden until the day closes", async () => {
  const f = reviewFixture();
  try {
    process.env.TZ = shanghai;
    updateGeneral(f.ctx.db, { timeline_overview: "every_3h" });
    expect(f.ctx.db.ingest([batch("10:00", "10:15", "已经读完灯笼的检查说明并复核了标签。")]).accepted).toBe(1);
    expect((await f.round(time("12:00"), true)).today).toMatchObject({ ok: true, calls: 1 });
    expect(f.store.dayView(dec3, { now: time("12:00") })?.detail.summary).toBeNull();
    process.env.TZ = tokyo;
    expect(f.store.dayView(dec3, { now: time("12:10") })?.detail.summary).toBeNull();
    expect((await f.round(time("12:10"))).today).toMatchObject({ ok: true, calls: 0 });
    process.env.TZ = shanghai;
    expect((await f.round(time("12:20"), true)).today).toMatchObject({ ok: true, calls: 0 });
    expect(f.calls.map(call => call.task)).toEqual(["day_polish"]);
    await f.close(dec3);
    expect(f.store.day(dec3)?.detail.summary).toBe(f.modelOverview);
  } finally { f.cleanup(); }
});

test("a stored diary keeps its original day boundaries and a live draft publishes both boundaries", async () => {
  const ctx = setup();
  try {
    const store = new DistillStore(ctx.db);
    const now = new Date(2026, 11, 5, 12).getTime();
    const today = localDateString(now);
    const current = { day_start: toLocalIso(localDayStartAt(now)), day_end: toLocalIso(localDayStartAt(now, 1)) };
    const past = localDateString(localDayStartAt(now, -1));
    const result = await dayStep({ db: ctx.db, llm: { complete: () => { throw new Error("empty day"); } } }, store, past, now);
    expect(result.ok).toBe(true);
    expect(store.day(past)?.detail).toMatchObject({ day_start: toLocalIso(localDayStartAt(now, -1)), day_end: current.day_start });
    // Stored before moving the hub. A reader must never get boundaries invented from its new system zone.
    const saved = { day_start: past + "T00:00:00-03:00", day_end: today + "T00:00:00-03:00" };
    store.upsertDay({ date: past, detail: { ...store.day(past)!.detail, ...saved } });
    expect(store.dayView(past, { now })).toMatchObject(saved);
    expect(store.dayView(today, { now })).toMatchObject(current);
    touchProjectionDay(ctx.db.db, today);
    const page = new Projection(ctx.db, now).pull("synthetic-viewer", { cursor: 0 });
    expect(page.changes.find(change => change.kind === "day" && change.id === past)?.data).toMatchObject(saved);
    expect(page.changes.find(change => change.kind === "day" && change.id === today)?.data).toMatchObject(current);
    store.upsertDay({ date: "2026-12-01", detail: { summary: "An older review", items: [] } });
    expect(store.dayView("2026-12-01", { now })).not.toHaveProperty("day_start");
  } finally { ctx.cleanup(); }
});

test("moving a hub keeps already polished activity fetchable on its original key through the next day close", async () => {
  const ctx = setup();
  try {
    const store = new DistillStore(ctx.db);
    const midnight = new Date(2026, 11, 4).getTime(), hour = 3_600_000;
    const date = localDateString(midnight);
    const oldBounds = { day_start: toLocalIso(midnight - hour), day_end: toLocalIso(localDayStartAt(midnight, 1) - hour) };
    const raw = fixture({ source: "manual.note", t_start: toLocalIso(midnight - hour / 2), body: "Checked the lantern." });
    expect(ctx.db.ingest([raw]).accepted).toBe(1);
    const item: ReviewItem = {
      id: raw.id, title: "Lantern check", description: "The lantern works.", t_start: raw.t_start, t_end: raw.t_start,
      active_seconds: 0, sources: [raw.source], apps: [], record_ids: [raw.id], project_id: null,
      evidence: [{ id: raw.id, at: raw.t_start, source: raw.source, title: raw.title }],
    };
    const current: ReviewItem = { ...item, id: "today", title: "Gate check", description: "The gate opens.",
      t_start: toLocalIso(midnight + hour), t_end: toLocalIso(midnight + hour) };
    // An old snapshot has an overview mixing both sides of the new local midnight.
    store.upsertDay({ date, brief: "Old whole-day headline", detail: {
      ...oldBounds, summary: "Old whole-day headline", items: [item, current],
    } });
    expect(store.dayView(date, { now: midnight + 2 * hour })?.detail.summary).toBeNull();
    store.upsertDay({ date, detail: {
      ...oldBounds, items: [item], record_ids: [raw.id], cutoff: item.t_end, omitted_record_ids: [], summary: item.description,
    } });
    const today = store.dayView(date, { now: midnight + 2 * hour });
    expect(today?.detail.items.map((entry: ReviewItem) => entry.id)).toEqual([item.id]);
    expect(today?.detail.summary).toBeNull();
    const deps = { db: ctx.db, llm: { complete: () => { throw Error("A clock change must not require a model."); } } };
    const later = localDayStartAt(midnight, 2);
    expect(await dayStep(deps, store, date, later)).toEqual({ ok: true, calls: 0 });
    expect(store.dayView(date, { now: later })?.detail.items.map((entry: ReviewItem) => entry.id)).toEqual([item.id]);
    const projected = new Projection(ctx.db, later).pull("synthetic-viewer", { cursor: 0 });
    const change = projected.changes.find(change => change.kind === "day" && change.id === date);
    expect(change?.data).toMatchObject({ detail: { summary: null, items: [expect.objectContaining({ id: raw.id })] } });
    expect(ctx.db.delete(raw.id)).toBe(true);
    expect(store.dayView(date, { now: later })?.detail?.items ?? []).toEqual([]);
  } finally { ctx.cleanup(); }
});

test.skipIf(process.platform !== "darwin")("a running unpinned Mac process follows the system zone while an explicit zone stays fixed", () => {
  const dir = mkdtempSync(join(tmpdir(), "tacit-zone-"));
  try {
    const zones = join(dir, "zoneinfo", "Asia");
    mkdirSync(zones, { recursive: true });
    writeFileSync(join(zones, "Taipei"), "UTC+8");
    writeFileSync(join(zones, "Tokyo"), "UTC+09");
    const link = join(dir, "localtime");
    const module = new URL("../src/hub-json.ts", import.meta.url).href;
    const script = `
      import { renameSync, symlinkSync } from "node:fs";
      import { followSystemTimezone, timezoneStatus } from ${JSON.stringify(module)};
      const stop = followSystemTimezone(${JSON.stringify(dir)}, ${JSON.stringify(link)}, 40);
      const at = new Date("2026-12-03T15:30:00Z");
      const dateBefore = at.getDate();
      symlinkSync(${JSON.stringify(join(zones, "Tokyo"))}, ${JSON.stringify(link + ".next")});
      renameSync(${JSON.stringify(link + ".next")}, ${JSON.stringify(link)});
      const until = Date.now() + 1600;
      while (at.getDate() === 3 && Date.now() < until) await Bun.sleep(25);
      const status = timezoneStatus({ dataDir: ${JSON.stringify(dir)} });
      console.log(JSON.stringify([dateBefore, at.getDate(), status.current, status.source]));
      stop();
    `;
    for (const pinned of [false, true]) {
      rmSync(link, { force: true });
      symlinkSync(join(zones, "Taipei"), link);
      const env = { ...process.env, RA_HUB_MODE: "mac" };
      if (pinned) Object.assign(env, { TZ: "Asia/Taipei" });
      else Reflect.deleteProperty(env, "TZ");
      const proc = Bun.spawnSync([process.execPath, "-e", script], { env });
      expect(proc.exitCode, proc.stderr.toString()).toBe(0);
      expect(JSON.parse(proc.stdout.toString())).toEqual(pinned
        ? [3, 3, "Asia/Taipei", "env"] : [3, 4, "Asia/Tokyo", "unset"]);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a running Windows process follows the zone the app writes down, and ignores a damaged file", () => {
  const dir = mkdtempSync(join(tmpdir(), "tacit-zone-"));
  try {
    const module = new URL("../src/hub-json.ts", import.meta.url).href;
    const script = `
      import { renameSync, writeFileSync } from "node:fs";
      import { followSystemTimezone, timezoneStatus, WINDOWS_ZONE_FILE } from ${JSON.stringify(module)};
      const file = ${JSON.stringify(dir)} + "/" + WINDOWS_ZONE_FILE;
      const write = zone => { writeFileSync(file + ".next", zone); renameSync(file + ".next", file); };
      const until = async done => { const end = Date.now() + 1600; while (!done() && Date.now() < end) await Bun.sleep(25); };
      write("Asia/Taipei");
      const stop = followSystemTimezone(${JSON.stringify(dir)}, undefined, 40, "win32");
      const at = new Date("2026-12-03T15:30:00Z"), days = [at.getDate()];
      write("Asia/Tokyo"); await until(() => at.getDate() === 4); days.push(at.getDate());
      write("../../synthetic"); await Bun.sleep(120); days.push(at.getDate());
      const status = timezoneStatus({ dataDir: ${JSON.stringify(dir)} });
      console.log(JSON.stringify([...days, status.current, status.source]));
      stop();
    `;
    const env: NodeJS.ProcessEnv = { ...process.env, RA_HUB_MODE: "mac" };
    Reflect.deleteProperty(env, "TZ");
    const proc = Bun.spawnSync([process.execPath, "-e", script], { env });
    expect(proc.exitCode, proc.stderr.toString()).toBe(0);
    expect(JSON.parse(proc.stdout.toString())).toEqual([3, 4, 4, "Asia/Tokyo", "unset"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a draft rewrite follows its absolute start through a hub zone switch and a real day rebuild", async () => {
  const f = reviewFixture();
  try {
    process.env.TZ = shanghai;
    const first = batch("23:10", "23:17", "已经复核了合成灯笼的亮度。");
    const second = batch("23:20", "23:27", "已记录了第二组灯笼亮度。");
    const now = time("23:40");
    expect(f.ctx.db.ingest([first]).accepted).toBe(1);
    const draft = f.store.dayView(dec3, { now })?.drafts[0];
    const description = "第一组灯笼已通过复核，保留原读数。";
    const confirmation = { t_start: new Date(draft.t_start).toISOString(), record_ids: draft.record_ids };
    expect(correctTimelineSegment(f.store, dec3, draft.id, { ...confirmation, description }, { now })?.item)
      .toMatchObject({ id: draft.id, excerpt: description });
    expect(f.ctx.db.ingest([second]).accepted).toBe(1);
    process.env.TZ = tokyo;
    expect(f.store.dayView(dec4, { now })?.drafts[0]).toMatchObject({
      id: draft.id, excerpt: description, record_ids: [first.id, second.id],
    });
    expect(f.store.day(dec4)).toBeNull();
    expect(await f.close(dec4)).toEqual({ ok: true, calls: 1 });
    expect(f.store.day(dec4)?.detail.items[0]).toMatchObject({ description: "核对了灯笼的读数。" });
    const published = f.store.dayView(dec4, { now: time("23:59") + 2 * 86_400_000 })?.detail.items[0];
    expect(published).toMatchObject({ description, record_ids: [first.id, second.id] });
    expect(f.ctx.db.get(first.id)?.body).toBe(first.body);
    expect(() => deleteTimelineSegment(f.store, dec4, draft.id, confirmation)).toThrow("请刷新后再确认删除");
    expect(f.ctx.db.get(second.id)?.body).toBe(second.body);
    const revised = "复核了合成灯笼两组读数。";
    expect(correctTimelineSegment(f.store, dec4, published.id, {
      t_start: published.t_start, record_ids: published.record_ids, description: revised,
    })?.item.description).toBe(revised);
    expect(f.store.dayView(dec4, { now: time("23:59") + 2 * 86_400_000 })?.detail.items[0].description).toBe(revised);
  } finally { f.cleanup(); }
});
