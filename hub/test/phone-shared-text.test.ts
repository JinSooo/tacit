import { expect, spyOn, test } from "bun:test";
import type { RecordV1 } from "../../packages/record/index.ts";
import sample from "../../schema/fixtures/phone-shared-text.json";
import { timelineDayDates } from "../src/timeline.ts";
import { projectionHead } from "../src/devices/projection-store.ts";
import { toLocalIso } from "../../packages/record/index.ts";
import { Projection } from "../src/devices/projection.ts";
import { fixture, setup } from "./helpers.ts";

test("直连可读未入段的往年原话，清单和正文都遵守撤回，屏幕只取标题", () => {
  const ctx = setup();
  try {
    const records = sample.records.map(row => fixture(row as Partial<RecordV1>));
    const [old, correction, recent, screen, hidden] = records;
    expect(ctx.db.ingest(records).accepted).toBe(records.length);
    const device = "android-abcd2345";
    ctx.db.db.prepare("INSERT INTO devices(id,name,platform,public_key,paired_at,last_seen,role) VALUES (?,'测试手机','android',X'00','2026-12-15','2026-12-15','view')").run(device);
    const reader = () => new Projection(ctx.db, Date.parse(sample.now));
    const listed = () => {
      const ids: string[] = [];
      let cursor: string | undefined;
      do {
        const page = reader().read("records.list", { cursor, body: false, limit: 2 }, 128_000) as
          { records: Partial<RecordV1>[]; next_cursor?: string };
        expect(page.records.every(r => r.body === undefined)).toBe(true);
        ids.push(...page.records.map(r => r.id!));
        cursor = page.next_cursor;
      } while (cursor);
      return ids;
    };
    const get = (ids: string[]) => reader().read("records.get", {
      ids, include_corrections: true, exclude_body_sources: ["mac.screen"],
    }, 128_000);
    expect(listed()).toEqual([screen!.id, recent!.id, correction!.id, old!.id]);
    expect(get([old!.id, screen!.id, hidden!.id])).toMatchObject({ records: [
      { id: old!.id, cacheable: true, body: old!.body },
      { id: old!.id, corrections: [{ id: correction!.id, body: correction!.body, cacheable: true }] },
      { id: screen!.id, title: screen!.title, body: "", body_omitted: true },
      { id: hidden!.id, redacted_private: true },
    ] });
    const before = reader().pull(device, { cursor: 0, window_days: 30 });
    expect(ctx.db.ingest([fixture({ source: "manual.correction", corrects: old!.id, sensitivity: "private",
      t_start: sample.now, title: "内部交接", body: "不再共享" })]).accepted).toBe(1);
    expect(ctx.db.delete(recent!.id)).toBe(true);
    expect(listed()).toEqual([screen!.id]);
    const changes = reader().pull(device, { cursor: before.cursor, epoch: before.epoch }).changes;
    const gone = changes.filter(c => c.kind === "record_gone").map(c => c.id);
    expect(gone).toContain(old!.id);
    expect(gone).toContain(recent!.id);
    expect(JSON.stringify(get([old!.id]))).not.toContain(correction!.body);
  } finally { ctx.cleanup(); }
});

test("清单给出录制设备，两台手机的已授权转写都可以读，原声不在其中", () => {
  const ctx = setup();
  try {
    const rows = sample.audio.map(r => fixture(r as Partial<RecordV1>));
    expect(ctx.db.ingest(rows).accepted).toBe(2);
    const reader = new Projection(ctx.db, Date.parse(sample.now));
    const list = (limit: number) => reader.read("records.list", { body: false, limit }, 128_000) as
      { records: Partial<RecordV1>[]; next_cursor?: string };
    const newest = list(1);
    expect(newest.records).toHaveLength(1);
    expect(newest.next_cursor).toBeTruthy();
    expect(list(200).records.map(r => [r.id, r.device])).toEqual(rows.toReversed().map(r => [r.id, r.device]));
    const page = reader.read("records.get", { ids: rows.map(r => r.id), include_corrections: true }, 128_000);
    expect(page).toMatchObject({ records: rows.map(({ id, device, body }) => ({ id, device, body, cacheable: true })) });
    expect(JSON.stringify(page)).not.toContain('"media"');
  } finally { ctx.cleanup(); }
});

test("跨多年补历史只按有记录的日期花力气，跨日及日期上限都算在内", () => {
  const ctx = setup();
  try {
    const date = (time: string) => toLocalIso(Date.parse(time));
    const records = ["1970", "2012", "2025"].map(year =>
      fixture({ source: "manual.note", t_start: date(year + "-03-01T12:00:00"), body: "东侧展柜" }));
    records.push(fixture({ source: "manual.note", t_start: date("2016-03-01T23:57:00"),
      kind: "span", t_end: date("2016-03-02T00:35:00"), body: "试灯期间应关门" }));
    expect(ctx.db.ingest(records).accepted).toBe(4);
    const now = Date.parse("2026-12-15T10:00:00");
    const prepare = spyOn(ctx.db.db, "prepare");
    let probes = 0;
    try {
      expect([...timelineDayDates(ctx.db, null, null, now)]).toEqual([
        "2025-03-01", "2016-03-02", "2016-03-01", "2012-03-01", "1970-03-01",
      ]);
      probes = prepare.mock.calls.length;
    } finally { prepare.mockRestore(); }
    expect(probes).toBeLessThan(50);
    expect([...timelineDayDates(ctx.db, Date.parse("2016-03-02T00:00:00"), Date.parse("2023-03-01T23:59:00"), now)])
      .toEqual(["2016-03-02"]);
  } finally { ctx.cleanup(); }
});

test("过大的一天不能挡住后面的小日期和独立的原话", () => {
  const ctx = setup();
  try {
    const records = Array.from({length: 16}, (_, i) => fixture({ source:"manual.note",
      t_start: toLocalIso(Date.parse("2024-05-13T10:00:00") + i * 60_000), body:"展板使用红色衬纸".repeat(8) }));
    const other = fixture({source:"manual.note", t_start:toLocalIso(Date.parse("2024-05-11T10:00:00")), body:"核对入场时间"});
    expect(ctx.db.ingest([...records,other]).accepted).toBe(17);
    const epoch = projectionHead(ctx.db.db).epoch;
    const read = () => new Projection(ctx.db, Date.parse(sample.now));
    let cursor: string | null = "2024-05-14";
    const ids = new Set<string>();
    do {
      const page = read().sharedHistory({kind: "days", before: cursor, epoch}, 2200) as {days: {date:string}[]; next_cursor:string|null};
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(2200);
      for (const d of page.days) ids.add(d.date);
      if (page.next_cursor) expect(page.next_cursor < cursor!).toBe(true);
      cursor = page.next_cursor;
    } while (cursor);
    expect(ids.has("2024-05-11")).toBe(true);
    expect(read().sharedHistory({kind:"records", epoch})).toMatchObject({records: expect.arrayContaining([
      expect.objectContaining({id: records[0]!.id}), expect.objectContaining({id: other.id}),
    ])});
  } finally { ctx.cleanup(); }
});
