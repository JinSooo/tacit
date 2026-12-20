import { afterEach, expect, test } from "bun:test";
import drafts from "../../schema/fixtures/day-drafts.json";
import type { DayView, TimelineItem } from "./backendTypes";
import { localDayBounds, toDayKey } from "./dates";
import { activityKey, canonicalRange, groupTimelineDays, readLocalActiveDays, readLocalTimeline, recordTimelineFocus } from "./localTimeline";
import { withoutShown } from "./projects/projectPaging";

const previousZone = process.env.TZ;
afterEach(() => {
  if (previousZone === undefined) delete process.env.TZ;
  else process.env.TZ = previousZone;
});

function item(id: string, t_start: string, description?: string, t_end = t_start): TimelineItem {
  return { id, title: id, description, t_start, t_end, record_ids: [id + "-source"], sources: ["codex.session"], active_seconds: 0 };
}

function page(date: string, next: string, offset: string, items: TimelineItem[], drafts?: TimelineItem[]): DayView {
  return { date, day_start: date + "T00:00:00" + offset, day_end: next + "T00:00:00" + offset,
    detail: { summary: "Hub overview for " + date, items }, drafts };
}

function backend(pages: DayView[], timeZone?: string) {
  const reads: string[] = [];
  return { reads, readDay: async (date: string) => {
    reads.push(date);
    return pages.find(day => day.date === date) ?? null;
  }, readTimeZone: async () => timeZone };
}

for (const example of drafts.cases) test(`drafts: ${example.name}`, async () => {
  process.env.TZ = drafts.zone;
  const local = await readLocalTimeline(drafts.day.date, { ...backend([drafts.day]), now: Date.parse(example.now) });
  expect(local?.rows.map(row => row.item.id).sort()).toEqual(example.expected);
});

test("the same segment starts on the third in Taipei and the fourth in Tokyo", async () => {
  const crossing: TimelineItem = {
    ...item("seed-swap", "2026-12-03T23:30:00+08:00", "Confirmed the seed swap", "2026-12-04T00:10:00+08:00"),
    active_seconds: 900, active_intervals: [{ start: "2026-12-03T23:36:00+08:00", end: "2026-12-03T23:51:00+08:00" }],
    devices: ["fictional-win", "fictional-phone"],
  };
  const pages = [
    page("2026-12-03", "2026-12-04", "+08:00", [item("earlier", "2026-12-03T20:00:00+08:00"), crossing]),
    page("2026-12-04", "2026-12-05", "+08:00", [item("later", "2026-12-04T09:00:00+08:00", "Printed the labels.")]),
  ];
  process.env.TZ = "Asia/Taipei";
  const same = backend(pages);
  const original = await readLocalTimeline("2026-12-03", same);
  expect(same.reads).toEqual(["2026-12-03", "2026-12-02", "2026-12-04"]);
  expect(original?.overview).toBe("Hub overview for 2026-12-03");
  expect(original?.rows.map(row => row.item.id)).toEqual(["seed-swap", "earlier"]);

  process.env.TZ = "Asia/Tokyo";
  const shifted = backend(pages);
  const local = await readLocalTimeline("2026-12-04", shifted);
  expect(shifted.reads).toEqual(["2026-12-04", "2026-12-03", "2026-12-05"]);
  expect(local?.overview).toBeUndefined();
  expect(local?.overviewLines).toEqual(["Confirmed the seed swap", "Printed the labels."]);
  expect(local?.rows.map(row => row.item)).toContainEqual({ ...crossing, canonicalDate: "2026-12-03" });
  expect(local?.chapters?.[0]).toEqual({ text: crossing.title, t_start: crossing.t_start, t_end: crossing.t_end });
  expect((await readLocalTimeline("2026-12-03", shifted))?.rows.map(row => row.item.id)).toEqual(["earlier"]);
});

test("a whole-day overview follows the same midnight across the international date line", async () => {
  process.env.TZ = "Pacific/Apia";
  const saved = page("2026-11-30", "2026-12-01", "-11:00", []);
  const reader = backend([saved], "Pacific/Pago_Pago");
  const local = await readLocalTimeline("2026-12-01", reader);
  expect(local?.overview).toBe(saved.detail?.summary);
  expect(await readLocalActiveDays("2026-12", { ...reader, offline: true,
    activeDays: async month => ({ dates: month === "2026-11" ? [saved.date] : [] }),
    latestRecordDay: async () => null, signal: new AbortController().signal,
  })).toEqual(["2026-12-01"]);
});

test("only the exact local diary or a contributing live draft can supply failure metadata", async () => {
  process.env.TZ = "Asia/Taipei";
  const date = "2026-12-03", next = "2026-12-04";
  const foreign = page(next, "2026-12-05", "+09:00", []);
  foreign.failed = true;
  foreign.detail!.cutoff = "2026-12-04T00:05:00+09:00";
  const read = (pages: DayView[]) => readLocalTimeline(date, {
    ...backend(pages), now: Date.parse("2026-12-04T00:10:00+09:00"),
  });
  expect(await read([foreign])).toMatchObject({ rows: [], failed: false, reviewed: false, cutoff: undefined });
  foreign.drafts = [item("draft", "2026-12-04T00:05:00+09:00")];
  expect(await read([foreign])).toMatchObject({ failed: true, reviewed: false, cutoff: undefined });

  const exact = page(date, next, "+08:00", []);
  exact.failed = true;
  exact.detail!.cutoff = "2026-12-03T21:00:00+08:00";
  foreign.drafts = [];
  expect(await read([exact, foreign])).toMatchObject({ rows: [], failed: true, reviewed: true, cutoff: exact.detail!.cutoff });
});

test("the Hub's current draft can be on the viewer's yesterday and expires in the offline cache", async () => {
  process.env.TZ = "Asia/Taipei";
  const draft = item("draft-only", "2026-12-04T00:30:00+09:00", "Do not include this in the overview.");
  const pages = [page("2026-12-03", "2026-12-04", "+09:00", []), page("2026-12-04", "2026-12-05", "+09:00", [], [draft])];
  const offline = { ...backend(pages), offline: true, remote: true };
  const now = Date.parse("2026-12-04T00:05:00+08:00");
  const yesterday = await readLocalTimeline("2026-12-03", { ...offline, now });
  expect(yesterday?.rows).toEqual([{ item: { ...draft, canonicalDate: "2026-12-04" }, draft: true }]);
  expect(yesterday?.overview).toBeUndefined();
  expect(yesterday?.overviewLines).toEqual([]);
  expect(yesterday?.catchUpDay).toBe("2026-12-04");
  const expired = await readLocalTimeline("2026-12-03", { ...offline, now: Date.parse("2026-12-05T00:00:00+09:00") });
  expect(expired?.rows).toEqual([]);

  const cachedLegacy = { date: "2026-12-03", detail: null, drafts: [draft] };
  const legacy = await readLocalTimeline(cachedLegacy.date, { ...backend([cachedLegacy]), offline: true, now });
  expect(legacy?.rows).toEqual([]);
});

test("a legacy overview without verified day bounds never supplies the local overview", async () => {
  process.env.TZ = "Asia/Taipei";
  const date = "2026-12-03";
  const detail = { summary: "Stored before the upgrade.", timeline: [{ start: "09:00", end: "09:20", text: "Garden inventory" }] };
  const legacy = backend([{ date, detail }], "Asia/Taipei");
  const value = await readLocalTimeline(date, { ...legacy, remote: true });
  expect(value?.overview).toBeUndefined();
  expect(value?.overviewLines).toEqual([]);
  const result = await readLocalTimeline(date, backend([{ date, detail: {
    ...detail, items: [item("inventory", date + "T09:00:00+08:00", "Counted the seed packets.")],
  } }]));
  expect(result?.overview).toBeUndefined();
  expect(result?.overviewLines).toEqual(["Counted the seed packets."]);
});

test("an older Taipei row still reaches its Tokyo date when the primary page is Tokyo-aligned or absent", async () => {
  process.env.TZ = "Asia/Tokyo";
  const oldItem = item("seed-swap", "2026-12-03T23:30:00+08:00", "Confirmed the seed swap.");
  const currentItem = item("printing", "2026-12-04T10:00:00+09:00", "Printed the labels.");
  const current = page("2026-12-04", "2026-12-05", "+09:00", [currentItem]);
  // Old reviews may even have their day bounds serialized in the Hub's current time zone.
  const historical = page("2026-12-03", "2026-12-04", "+09:00", [oldItem]);
  const cases = [
    { pages: [{ ...historical, day_start: undefined, day_end: undefined }, current], expected: [currentItem.id, oldItem.id] },
    { pages: [historical, current], expected: [currentItem.id, oldItem.id] },
    { pages: [historical], expected: [oldItem.id] },
  ];
  for (const { pages, expected } of cases) {
    const result = await readLocalTimeline(current.date, { ...backend(pages, "Asia/Tokyo"), remote: true });
    expect(result?.rows.map(row => row.item.id)).toEqual(expected);
    expect(result?.rows.at(-1)?.item.canonicalDate).toBe(historical.date);
    expect(result?.canonicalDays).toContain(historical.date);
    expect(result?.overview).toBeUndefined();
    expect(result?.overviewLines[0]).toBe(oldItem.description!);
  }
});

test("copies with the same ID and instant prefer a polished segment and keep the correct mutation key", async () => {
  process.env.TZ = "Asia/Tokyo";
  const old = item("shared", "2026-12-03T23:30:00+08:00", "Old seed inventory.");
  const duplicate = item("shared", "2026-12-04T00:30:00+09:00", "New seed inventory.");
  const separate = item("shared", "2026-12-04T00:35:00+09:00");
  const oldDraft = item("notes", "2026-12-03T23:40:00+08:00");
  const duplicateDraft = item("notes", "2026-12-04T00:40:00+09:00");
  const historical = page("2026-12-03", "2026-12-04", "+08:00", [old], [oldDraft]);
  const current = page("2026-12-04", "2026-12-05", "+09:00", [separate], [duplicate, duplicateDraft]);
  const now = Date.parse("2026-12-04T00:45:00+09:00");
  const result = await readLocalTimeline(current.date, { ...backend([historical, current]), now });
  expect(result?.rows).toEqual([
    { item: { ...oldDraft, canonicalDate: historical.date }, draft: true },
    { item: { ...separate, canonicalDate: current.date }, draft: false },
    { item: { ...old, canonicalDate: historical.date }, draft: false },
  ]);
  const recomputed = await readLocalTimeline(current.date, {
    ...backend([historical, { ...current, detail: { items: [duplicate] }, drafts: [] }]), now,
  });
  expect(recomputed?.rows.filter(row => row.item.id === duplicate.id)).toEqual([
    { item: { ...old, canonicalDate: historical.date }, draft: false },
  ]);
});

test("the shifted overview uses up to four distinct polished sentences in start order", async () => {
  process.env.TZ = "Asia/Tokyo";
  const pages = [page("2026-12-03", "2026-12-04", "+08:00", [
    item("one", "2026-12-03T23:05:00+08:00", "Checked the stock. Unused."),
    item("duplicate", "2026-12-03T23:10:00+08:00", "  Checked the stock "),
  ]), page("2026-12-04", "2026-12-05", "+08:00", [
    item("two", "2026-12-04T01:00:00+08:00"),
    { ...item("unpublished", "2026-12-04T01:05:00+08:00"), record_ids: undefined },
    item("three", "2026-12-04T02:00:00+08:00"),
    item("four", "2026-12-04T03:00:00+08:00"),
    item("five", "2026-12-04T04:00:00+08:00"),
  ])];
  expect((await readLocalTimeline("2026-12-04", backend(pages)))?.overviewLines).toEqual(["Checked the stock.", "two", "three", "four"]);
  const longRows = [..."甲乙丙丁"].map((name, i) =>
    item(name, `2026-12-03T23:3${i}:00+08:00`, name + "温室标签".repeat(15) + "已对齐。"));
  longRows[3].description = "后来完成。";
  const composed = await readLocalTimeline("2026-12-04", backend([page("2026-12-03", "2026-12-04", "+08:00", longRows)]));
  expect(composed?.overviewLines).toEqual(longRows.slice(0, 2).map(row => row.description!));
});

test("a missing same-key page can require the second neighboring canonical date on either side", async () => {
  process.env.TZ = "Pacific/Kiritimati";
  const west = backend([page("2026-12-02", "2026-12-03", "-12:00", [
    item("second-previous", "2026-12-02T23:00:00-12:00"),
  ])], "Etc/GMT+12");
  expect((await readLocalTimeline("2026-12-04", west))?.rows[0]?.item.canonicalDate).toBe("2026-12-02");
  expect(west.reads).toEqual(["2026-12-04", "2026-12-02", "2026-12-03"]);

  process.env.TZ = "Etc/GMT+12";
  const east = backend([page("2026-12-05", "2026-12-06", "+14:00", [
    item("second-following", "2026-12-05T01:00:00+14:00"),
  ])], "Pacific/Kiritimati");
  expect((await readLocalTimeline("2026-12-03", east))?.rows[0]?.item.canonicalDate).toBe("2026-12-05");
  expect(east.reads).toEqual(["2026-12-03", "2026-12-04", "2026-12-05"]);
});

test("local DST bounds preserve both repeated hours and exclude the following midnight", async () => {
  process.env.TZ = "America/New_York";
  const [start, end] = localDayBounds("2026-11-01");
  expect(end - start).toBe(25 * 3_600_000);
  const pages = [page("2026-11-01", "2026-11-02", "Z", [
    item("first", "2026-11-01T01:30:00-04:00"), item("second", "2026-11-01T01:30:00-05:00"),
  ]), page("2026-11-02", "2026-11-03", "Z", [
    item("last-hour", "2026-11-02T04:59:59Z"), item("next-day", "2026-11-02T05:00:00Z"),
  ])];
  expect((await readLocalTimeline("2026-11-01", backend(pages)))?.rows.map(row => row.item.id)).toEqual(["last-hour", "second", "first"]);
  process.env.TZ = "America/Sao_Paulo";
  expect(localDayBounds("2018-11-04").map(at => new Date(at).toISOString())).toEqual(["2018-11-04T03:00:00.000Z", "2018-11-05T02:00:00.000Z"]);
});

test("calendar markers and historical coverage span canonical month boundaries", async () => {
  process.env.TZ = "Asia/Tokyo";
  const afterMidnight = item("label-check", "2026-11-30T23:30:00+08:00");
  const pages = [page("2026-11-30", "2026-12-01", "+08:00", [afterMidnight])];
  const months: string[] = [];
  const calendar = {
    ...backend(pages, "Asia/Taipei"),
    activeDays: async (month: string) => { months.push(month); return { dates: month === "2026-11" ? ["2026-11-30"] : [] }; },
    latestRecordDay: async (from: string, to: string) => {
      const at = Date.parse(afterMidnight.t_start);
      return Date.parse(from) <= at && at <= Date.parse(to) ? toDayKey(new Date(at)) : null;
    },
    signal: new AbortController().signal,
  };
  expect(await readLocalActiveDays("2026-12", calendar)).toEqual(["2026-12-01"]);
  expect(months).toEqual(["2026-12", "2026-11", "2027-01"]);
  expect(await readLocalActiveDays("2026-12", { ...calendar, offline: true })).toEqual(["2026-12-01"]);
  expect(canonicalRange("2026-12-01", "2026-12-01", "Asia/Taipei")).toEqual({ from: "2026-11-30", to: "2026-12-01" });

  const calls: string[] = [];
  const allDates = Array.from({ length: 30 }, (_, i) => "2026-12-" + String(i + 1).padStart(2, "0"));
  const online = { ...calendar,
    activeDays: async (month: string, timeZone?: string) => { calls.push(month); return { dates: allDates, time_zone: timeZone }; },
    latestRecordDay: async () => { throw new Error("Unexpected per-day record request"); },
    readDay: async () => { throw new Error("Unexpected per-day diary request"); },
  };
  expect(await readLocalActiveDays("2026-12", online)).toEqual(allDates);
  expect(calls).toEqual(["2026-12"]);

  months.length = 0;
  expect(await readLocalActiveDays("2026-12", {
    ...calendar, readTimeZone: async () => "Asia/Tokyo", latestRecordDay: async () => null,
  })).toEqual(["2026-12-01"]);
  expect(months).toEqual(["2026-12", "2026-11", "2027-01"]);
});

test("activity grouping and original-record jumps keep the canonical mutation key", async () => {
  process.env.TZ = "Asia/Tokyo";
  const crossing = item("crossing", "2026-12-03T23:30:00+08:00");
  const duplicate = item("crossing", "2026-12-04T00:30:00+09:00");
  const later = item("crossing", "2026-12-04T10:00:00+08:00");
  const days = [{ date: "2026-12-03", items: [crossing] }, { date: "2026-12-04", items: [
    duplicate, later,
  ] }];
  expect(groupTimelineDays(days)).toEqual([
    { date: "2026-12-04", items: [{ ...later, canonicalDate: "2026-12-04" }, { ...crossing, canonicalDate: "2026-12-03" }] },
  ]);
  expect(withoutShown(days, new Set([activityKey(crossing, days[0].date)]))).toEqual([{ ...days[1], items: [later] }]);
  const fixture = backend([page(days[0].date, days[1].date, "+08:00", [crossing])]);
  expect(await recordTimelineFocus("r", {
    day: fixture.readDay, timelineLocation: async () => ({ date: days[0].date, segment_id: crossing.id }),
    record: async () => { throw new Error("The segment already locates the original."); },
  })).toEqual({ day: "2026-12-04", canonicalDay: "2026-12-03", segment: "crossing", segmentStart: crossing.t_start, record: "r" });
});
