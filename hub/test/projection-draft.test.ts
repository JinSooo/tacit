import { afterEach, expect, spyOn, test } from "bun:test";
import { toLocalIso } from "../../packages/record/identity.ts";
import { Projection } from "../src/devices/projection.ts";
import { refreshHistoricalDraftDays, refreshHistoricalDraftsAfterZoneSwitch } from "../src/devices/historical-drafts.ts";
import { flushProjectionDraft, projectionHead, projectionWithdrawal, scheduleProjectionDraft } from "../src/devices/projection-store.ts";
import { correctTimelineSegment, deleteTimelineSegment } from "../src/timeline.ts";
import { markDistillExclusions } from "../src/distill/segment-exclusion.ts";
import { DistillStore } from "../src/distill/store.ts";
import { localDateString, localDayStart, localDayStartAt } from "../src/local-date.ts";
import { fixture, setup } from "./helpers.ts";

let ctx: ReturnType<typeof setup>;
afterEach(() => ctx?.cleanup());

const viewer = "android-abcd2345";
const hour = 3_600_000;
const session = (time: number, key: string) => fixture({
  source: "codex.session", source_ref: "seed-" + key + "#batch", kind: "span", title: "整理播种托盘",
  t_start: toLocalIso(time), t_end: toLocalIso(time + 60_000), body: "[我] 已确认播种托盘的编号和摆放位置。",
});

function registerViewer() {
  ctx.db.db.prepare("INSERT INTO devices(id,name,platform,public_key,paired_at,last_seen,role) VALUES (?,'测试手机','android',X'00','2026-11-23','2026-11-23','view')")
    .run(viewer);
}

test("只有草稿变化时，给查看端推当天最多每 5 分钟一次", () => {
  ctx = setup();
  const sql = ctx.db.db, date = "2026-11-24", t0 = 1_800_000_000_000;
  const head = () => projectionHead(sql).seq;

  scheduleProjectionDraft(sql, t0);
  flushProjectionDraft(sql, t0 + 29_000, date);
  const before = head();
  flushProjectionDraft(sql, t0 + 30_000, date);
  expect(head()).toBeGreaterThan(before);

  // 推过一次后，紧接着的新记录要等到上次推送 5 分钟后才再推。
  const first = head();
  scheduleProjectionDraft(sql, t0 + 60_000);
  flushProjectionDraft(sql, t0 + 90_000, date);
  flushProjectionDraft(sql, t0 + 329_000, date);
  expect(head()).toBe(first);
  flushProjectionDraft(sql, t0 + 330_000, date);
  expect(head()).toBeGreaterThan(first);

  // 隔了很久的新记录照旧 30 秒后推。
  const second = head();
  scheduleProjectionDraft(sql, t0 + 3_600_000);
  flushProjectionDraft(sql, t0 + 3_630_000, date);
  expect(head()).toBeGreaterThan(second);
});

test("a long day batches visibility without disclosing missing, withdrawn or inherited private inputs", () => {
  ctx = setup();
  registerViewer();
  const now = Date.now(), start = localDayStartAt(now, -2) + hour, date = localDateString(start);
  const open = Array.from({ length: 160 }, (_, i) => fixture({
    kind: "span", title: "样品目录", body: "录入样品 " + i, t_start: toLocalIso(start + i * 1000), t_end: toLocalIso(start + (i + 1) * 1000),
  }));
  const withdrawn = open.pop()!;
  const hidden = fixture({ source: "manual.correction", corrects: withdrawn.id, t_start: toLocalIso(start + hour),
    body: "封存样品", sensitivity: "private" });
  const descendant = fixture({ source: "manual.correction", corrects: hidden.id, t_start: toLocalIso(start + 2 * hour), body: "封存" });
  expect(ctx.db.ingest([...open, withdrawn, hidden, descendant]).accepted).toBe(open.length + 3);
  const ids = [...open.map(r => r.id), withdrawn.id, hidden.id, descendant.id, fixture().id];
  const cursor = projectionHead(ctx.db.db).seq;
  new DistillStore(ctx.db).upsertDay({ date, detail: {
    summary: "已登记", items: [], cutoff: open[0]!.t_start, record_ids: ids, omitted_record_ids: ids,
  } });
  const projection = new Projection(ctx.db, now);
  const visits = spyOn(projection as unknown as { checkVisibility(ids: string[]): void }, "checkVisibility");
  const reads = spyOn(DistillStore.prototype, "day");
  try {
    const { changes } = projection.pull(viewer, { cursor, epoch: 1 });
    const day = changes.find(change => change.kind === "day" && change.id === date);
    expect(day?.data).toMatchObject({ detail: { summary: null, omitted_record_ids: open.map(r => r.id), omitted_count: open.length } });
    expect(visits.mock.calls.length).toBeLessThan(5);
    expect(reads.mock.calls.filter(([key]) => key === date)).toHaveLength(1);
  } finally { visits.mockRestore(); reads.mockRestore(); }
});

test("one original page checks its roots together and still rejects a new private correction", () => {
  ctx = setup();
  const now = Date.now();
  const notes = Array.from({ length: 48 }, (_, i) => fixture({
    source: "manual.note", body: "种子编号 " + i, t_start: toLocalIso(now + i),
  }));
  const ids = notes.map(note => note.id);
  expect(ctx.db.ingest(notes).accepted).toBe(ids.length);
  const projection = new Projection(ctx.db, now);
  const visits = spyOn(projection as unknown as { checkVisibility(ids: string[]): void }, "checkVisibility");
  const read = () => projection.read("records.get", { ids, include_corrections: true }, 1024 * 1024) as {
    records: { id: string; cacheable?: boolean; redacted_private?: boolean }[];
  };
  try {
    const page = read();
    expect(page.records.map(r => r.id)).toEqual(ids);
    expect(page.records.every(r => r.cacheable)).toBe(true);
    expect(visits.mock.calls.length).toBeLessThan(4);
    const hidden = fixture({ source: "manual.correction", corrects: ids[30], t_start: toLocalIso(now + hour),
      body: "封存", sensitivity: "private" });
    expect(ctx.db.ingest([hidden]).accepted).toBe(1);
    expect(read().records[30]).toEqual({ id: ids[30]!, redacted_private: true });
  } finally { visits.mockRestore(); }
});

test("补写到往日的记录不等今天的推送节奏，马上推给查看端", () => {
  ctx = setup();
  registerViewer();
  const cursor = projectionHead(ctx.db.db).seq, start = localDayStartAt(Date.now(), -3) + 10 * hour;
  const added = fixture({ source: "manual.note", t_start: toLocalIso(start), title: "约好换土", body: "和园丁约好周六来换土。" });
  expect(ctx.db.ingest([added]).accepted).toBe(1);
  const { changes } = new Projection(ctx.db, Date.now()).pull(viewer, { cursor, epoch: 1 });
  expect(changes).toMatchObject([{ kind: "day", id: localDateString(start), op: "upsert",
    data: { drafts: [{ id: added.id, late: true, title: "约好换土" }] } }]);
});

test.each(["删除", "整段删除", "转私密", "退出整理"])("已配对手机补收往日草稿，跨午夜记录补来和%s时都刷新两天", action => {
  ctx = setup();
  registerViewer();
  const sql = ctx.db.db, now = Date.now();
  const yesterday = localDayStartAt(now, -1), otherDay = localDayStartAt(now, -2);
  const first = session(yesterday + 2 * hour, "first");
  const before = projectionHead(sql);
  expect(ctx.db.ingest([first]).accepted).toBe(1);
  expect(projectionHead(sql)).toEqual(before);

  refreshHistoricalDraftDays(sql, now, true);
  const seeded = new Projection(ctx.db, now).pull(viewer, { cursor: before.seq, epoch: before.epoch });
  expect(seeded.changes).toMatchObject([{ kind: "day", id: localDateString(yesterday), op: "upsert",
    data: { detail: null, drafts: [{ record_ids: [first.id], late: true }] } }]);
  refreshHistoricalDraftDays(sql, now, true);
  expect(projectionHead(sql).seq).toBe(seeded.cursor);

  const crossing = fixture({
    source: "mac.audio", kind: "span", t_start: toLocalIso(yesterday - 2 * 60_000), t_end: toLocalIso(yesterday + 2 * 60_000),
    body: "[23:59:55] 我：合成的前一天发言。\n[00:01:30] 我：合成的第二天决定。",
  });
  expect(ctx.db.ingest([crossing]).accepted).toBe(1);
  flushProjectionDraft(sql, now + hour, localDateString(now), () => refreshHistoricalDraftDays(sql, now + hour));
  const updated = new Projection(ctx.db, now + hour).pull(viewer, { cursor: seeded.cursor, epoch: seeded.epoch });
  for (const day of [otherDay, yesterday]) {
    expect(updated.changes.find(change => change.kind === "day" && change.id === localDateString(day)))
      .toMatchObject({ op: "upsert", data: { detail: null, drafts: expect.arrayContaining([
        expect.objectContaining({ late: true, record_ids: [crossing.id] }),
      ]) } });
  }

  if (action === "删除") {
    expect(ctx.db.delete(crossing.id)).toBe(true);
  } else if (action === "整段删除") {
    const store = new DistillStore(ctx.db), owner = localDateString(otherDay), neighbor = localDateString(yesterday);
    expect(store.day(owner)).toBeNull();
    expect(store.day(neighbor)).toBeNull();
    const draft = store.dayView(owner, { now, historicalDrafts: true })?.drafts[0];
    expect(draft.record_ids).toEqual([crossing.id]);
    const snapshot = { t_start: draft.t_start, record_ids: draft.record_ids };
    expect(correctTimelineSegment(store, owner, draft.id, { ...snapshot, description: "核对午夜前的合成笔记。" }))
      .toMatchObject({ item: { excerpt: "核对午夜前的合成笔记。" } });
    expect(store.dayView(neighbor, { now, historicalDrafts: true })?.drafts[0].excerpt)
      .not.toBe("核对午夜前的合成笔记。");
    const indexed = sql.prepare<[string], { urgent_seq: number }>(
      "SELECT urgent_seq FROM projection_changes WHERE kind='day' AND entity_id=?").get(neighbor);
    expect(indexed!.urgent_seq).toBeGreaterThan(updated.cursor);
    expect(deleteTimelineSegment(store, owner, draft.id, snapshot)).toEqual({ deleted: 1 });
  } else if (action === "转私密") {
    const correction = fixture({ source: "manual.correction", corrects: crossing.id, sensitivity: "private",
      t_start: toLocalIso(now), body: "仅保留私密的合成说明。" });
    expect(ctx.db.ingest([correction]).accepted).toBe(1);
  } else {
    expect(projectionWithdrawal(sql, () => markDistillExclusions(new DistillStore(ctx.db), new Set([crossing.id]), now))).toBe(1);
  }
  const revised = new Projection(ctx.db, now + hour).pull(viewer, { cursor: updated.cursor, epoch: updated.epoch });
  expect(revised.changes).toContainEqual(expect.objectContaining({ id: crossing.id, kind: "record_gone", op: "delete" }));
  expect(revised.changes).toContainEqual(expect.objectContaining({ id: localDateString(otherDay), kind: "day", op: "delete" }));
  expect(revised.changes.find(change => change.kind === "day" && change.id === localDateString(yesterday)))
    .toMatchObject({ op: "upsert", data: { detail: null, drafts: [{ record_ids: [first.id], late: true }] } });
});

test("冷启动翻页每次至多切四个往日，只切最近 29 天，每天最多下推 30 段", () => {
  ctx = setup();
  registerViewer();
  const now = localDayStartAt(Date.now()) + 12 * hour;
  const dates = Array.from({ length: 45 }, (_, i) => localDayStartAt(now, -i - 1));
  const records = dates.map((start, i) => session(start + hour, String(i)));
  records.push(...Array.from({ length: 35 }, (_, i) => session(dates[0]! + (i + 2) * 60_000, "extra-" + i)));
  expect(ctx.db.ingest(records).accepted).toBe(records.length);
  const store = new DistillStore(ctx.db);
  for (const date of dates.slice(29)) {
    // Older entities may already be indexed. They still do not trigger historical cutting.
    store.upsertDay({ date: localDateString(date), detail: null });
  }
  const cut = spyOn(DistillStore.prototype, "dayView");
  try {
    const delivered: string[] = [];
    let cursor = 0, more = true;
    for (let pageIndex = 0; more && pageIndex < 10; pageIndex++) {
      cut.mockClear();
      const page = new Projection(ctx.db, now).pull(viewer, { cursor, epoch: 1, window_days: 365 });
      const cuts = cut.mock.calls.filter(([, options]) => options?.historicalDrafts);
      expect(cuts.length).toBeLessThanOrEqual(4);
      const days = page.changes.filter(change => change.kind === "day" && change.op === "upsert" &&
        (change.data as { drafts?: object[] }).drafts?.length);
      expect(cuts.map(([date]) => date)).toEqual(days.map(day => day.id));
      for (const day of days) {
        const { drafts } = day.data as { drafts: { late: boolean }[] };
        expect(drafts.every(item => item.late)).toBe(true);
        if (day.id === localDateString(dates[0]!)) expect(drafts).toHaveLength(30);
      }
      delivered.push(...days.map(day => day.id));
      expect(page.cursor).toBeGreaterThan(cursor);
      ({ cursor, more } = page);
    }
    expect(more).toBe(false);
    expect(delivered.sort()).toEqual(dates.slice(0, 29).map(localDateString).sort());
  } finally { cut.mockRestore(); }
});

test("中枢换时区后，往日草稿按新时区重新下推，不漏掉跨日记录", () => {
  const zone = process.env.TZ;
  process.env.TZ = "Asia/Shanghai";
  try {
    ctx = setup();
    registerViewer();
    const sql = ctx.db.db, now = Date.now();
    const day = localDayStartAt(now, -3);
    // Shanghai early morning and midday fall on different Los Angeles dates.
    const records = [session(day + 2 * hour, "early"), session(day + 12 * hour, "noon")];
    expect(ctx.db.ingest(records).accepted).toBe(2);
    const marker = localDateString(now) + "/" + localDayStart(localDateString(now));
    const cold = new Projection(ctx.db, now).pull(viewer, { cursor: 0, epoch: 1, window_days: 30 });
    expect(cold.more).toBe(false);

    process.env.TZ = "America/Los_Angeles";
    expect(refreshHistoricalDraftsAfterZoneSwitch(sql, marker, now)).toBe(true);
    const after = new Projection(ctx.db, now).pull(viewer, { cursor: cold.cursor, epoch: cold.epoch });
    const sent = after.changes.filter(change => change.kind === "day" && change.op === "upsert")
      .flatMap(change => ((change.data as { drafts?: { record_ids: string[] }[] }).drafts ?? []).flatMap(item => item.record_ids));
    for (const record of records) expect(sent).toContain(record.id);
    // An ordinary day change in the same zone is not a zone switch.
    expect(refreshHistoricalDraftsAfterZoneSwitch(sql, localDateString(now) + "/" + localDayStart(localDateString(now)), now)).toBe(false);
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});


test("中继主动推送一次最多现切一个往日，其余交给手机自己拉", () => {
  ctx = setup();
  registerViewer();
  const now = Date.now();
  const days = [2, 3, 4].map(back => localDayStartAt(now, -back) + 10 * hour);
  expect(ctx.db.ingest(days.map((time, i) => session(time, "relay-" + i))).accepted).toBe(3);
  refreshHistoricalDraftDays(ctx.db.db, now);
  const cut = spyOn(DistillStore.prototype, "dayView");
  try {
    const page = new Projection(ctx.db, now).pull(viewer, { cursor: 0, epoch: 1 }, undefined, false, 1);
    expect(cut.mock.calls.filter(([, options]) => options?.historicalDrafts)).toHaveLength(1);
    expect(page.more).toBe(true);
  } finally { cut.mockRestore(); }
});
