import { expect, test } from "bun:test";
import { recordDetailFixture, sentence } from "./record-detail-fixture.ts";
import { readFileSync } from "node:fs";
import { HubDB } from "../src/db.ts";
import { QuoteMarks } from "../src/quote-marks.ts";
import { fixture, setup } from "./helpers.ts";

test("encrypted Hub marks exact public versions and permanently withdraws them after deletion or privacy", async () => {
  const hub = await recordDetailFixture();
  const base = "/v1/quote-marks";
  const fields = (version: typeof hub.old, selected = sentence) => ({
    record_id: hub.original.id, version_id: version.id,
    start: version.body.indexOf(selected), end: version.body.indexOf(selected) + selected.length,
  });
  const old = fields(hub.old), original = fields(hub.original);
  const set = (selection: typeof old, marked: boolean) =>
    hub.call(base + "/selection", undefined, "PUT", { ...selection, marked });
  const get = async (suffix = "") => {
    const reply = await hub.call(base + suffix);
    expect(reply.status).toBe(200);
    expect(reply.headers.get("cache-control")).toBe("no-store");
    return await reply.json();
  };
  const oneMark = async (query = "") => {
    const { marks } = await get(query);
    expect(marks).toHaveLength(1);
    return marks[0];
  };
  try {
    const admin = await hub.pair("admin"), viewer = await hub.pair("view"), collector = await hub.pair("collect");
    expect((await hub.call(base, hub.agentToken)).status).toBe(403);
    expect((await set({ ...old, start: old.start + 1 }, true)).status).toBe(400);
    expect((await set({ ...old, record_id: hub.unrelated.id }, true)).status).toBe(404);

    expect(await (await set(old, true)).json()).toEqual({ marked: true });
    const mark = await oneMark("?q=VIOLET+rack&source=manual.note");
    expect(mark).toMatchObject({ ...old, text: sentence, source: hub.original.source, t_start: hub.original.t_start,
      version_source: "manual.correction", version_time: hub.old.t_start });
    expect(await get("/" + mark.id)).toEqual(mark);
    expect(await get("/selection?" + new URLSearchParams(Object.entries(old).map(([key, value]) => [key, String(value)]))))
      .toEqual({ marked: true, can_mark: true });
    expect(await (await admin.send("quote-marks.set", { ...old, marked: true })).body).toEqual({ marked: true });
    expect((await oneMark()).id).toBe(mark.id);
    expect((await viewer.send("quote-marks.list", { q: "我 rack", from: hub.original.t_start, to: hub.original.t_start })).body)
      .toEqual({ marks: [mark], next_cursor: null });
    expect((await viewer.send("quote-marks.get", { id: mark.id })).body).toEqual(mark);
    expect((await viewer.send("quote-marks.selection", old)).body).toEqual({ marked: true, can_mark: false });
    expect((await viewer.send("quote-marks.set", { ...old, marked: false })).status).toBe(403);
    expect((await collector.send("quote-marks.list", {})).status).toBe(403);
    for (const filter of ["?q=violet+yellow", "?q=Garden", "?source=manual.correction", "?from=2026-12-01T00%3A00%3A00Z"]) {
      expect((await get(filter)).marks).toEqual([]);
    }

    await hub.write(fixture({ source: "manual.correction", corrects: hub.original.id,
      t_start: "2026-11-08T10:15:00+08:00", body: "Brand-new lines in the log." }));
    expect(await get("/" + mark.id)).toEqual(mark);
    expect(await (await set(original, true)).json()).toEqual({ marked: true });
    const both = await get();
    expect(both.marks).toHaveLength(2);
    const originalMark = both.marks.find((entry: typeof mark) => entry.version_id === original.version_id);
    expect(originalMark.id).not.toBe(mark.id);
    for (let i = 0; i < 2; i++) expect((await admin.send("quote-marks.set", { ...original, marked: false })).body)
      .toEqual({ marked: false });
    expect((await hub.call(base + "/" + originalMark.id)).status).toBe(404);
    await set(original, true);
    const markedAgain = (await get()).marks.find((entry: typeof mark) => entry.version_id === original.version_id);
    expect(markedAgain.id).not.toBe(originalMark.id);

    expect((await hub.call("/v1/records/" + hub.old.id, undefined, "DELETE")).status).toBe(200);
    expect((await oneMark()).id).toBe(markedAgain.id);
    expect((await viewer.send("quote-marks.get", { id: mark.id })).status).toBe(404);
    expect((await set(old, true)).status).toBe(404);
    await hub.makePrivate();
    expect((await get()).marks).toEqual([]);
    expect((await viewer.send("quote-marks.get", { id: markedAgain.id })).status).toBe(404);
    expect((await set(original, true)).status).toBe(404);
    expect((await viewer.send("records.quote", original)).status).toBe(404);

    // A newer public sibling can restore public access under the existing record rules.
    // It cannot restore marks erased by the previous withdrawal.
    await hub.write(fixture({ source: "manual.correction", corrects: hub.original.id,
      t_start: "2026-11-08T10:25:00+08:00", body: "Shared edition." }));
    expect((await viewer.send("records.quote", original)).status).toBe(200);
    expect((await get()).marks).toEqual([]);
    expect((await hub.call(base + "/" + markedAgain.id)).status).toBe(404);
    expect(await (await set(original, true)).json()).toEqual({ marked: true });
    const rootMark = await oneMark();
    expect((await hub.call("/v1/records/" + hub.original.id, undefined, "DELETE")).status).toBe(200);
    expect((await get()).marks).toEqual([]);
    expect((await hub.call(base + "/" + rootMark.id)).status).toBe(404);

    const root = fixture({ source: "manual.note", body: "This root stays after deleting the newest correction." });
    const correction = (at: string, sensitivity: "normal" | "private") => fixture({
      source: "manual.correction", corrects: root.id, t_start: at, sensitivity,
    });
    const publicSibling = correction("2026-11-08T13:30:00+08:00", "normal");
    await hub.write(root);
    await hub.write(publicSibling);
    const range = { record_id: root.id, version_id: root.id, start: 0, end: root.body.length };
    expect(await (await set(range, true)).json()).toEqual({ marked: true });
    const hiddenByRemoval = await oneMark();
    await hub.write(correction("2026-11-08T13:20:00+08:00", "private"));
    expect((await oneMark()).id).toBe(hiddenByRemoval.id);
    expect((await hub.call("/v1/records/" + publicSibling.id, undefined, "DELETE")).status).toBe(200);
    expect((await viewer.send("records.quote", range)).status).toBe(404);
    expect((await get()).marks).toEqual([]);
    await hub.write(correction("2026-11-08T13:40:00+08:00", "normal"));
    expect((await viewer.send("records.quote", range)).status).toBe(200);
    expect((await hub.call(base + "/" + hiddenByRemoval.id)).status).toBe(404);
    expect((await get()).marks).toEqual([]);
  } finally { await hub.stop(); }
});

test("mark search paginates equal times without resurrecting a removed anchor", async () => {
  const hub = await recordDetailFixture();
  try {
    const base = "/v1/quote-marks";
    const record = fixture({ source: "manual.note", body: "First " + "x".repeat(30) });
    await hub.write(record);
    const markers = await Promise.all(Array.from({ length: 24 }, (_, i) => hub.call(base + "/selection", undefined, "PUT", {
      record_id: record.id, version_id: record.id, start: 0, end: 5 + i, marked: true,
    })));
    expect(markers.every(response => response.ok)).toBe(true);
    const first = await (await hub.call(base + "?q=First")).json();
    expect(first.marks).toHaveLength(20);
    expect(first.next_cursor).toBeTruthy();
    const anchor = first.marks.at(-1);
    expect((await hub.call(base + "/selection", undefined, "PUT", { ...anchor, marked: false })).status).toBe(200);
    const next = await (await hub.call(base + "?q=First&cursor=" + first.next_cursor)).json();
    expect(next.marks).toHaveLength(4);
    expect(next.next_cursor).toBeNull();
    expect(new Set([...first.marks, ...next.marks].map(mark => mark.id)).size).toBe(24);
  } finally { await hub.stop(); }
});

test("only locators persist across encrypted Hub reopen", () => {
  const ctx = setup();
  try {
    const record = fixture({ source: "manual.note", body: "Synthetic quote stays in the original record." });
    expect(ctx.db.ingest([record]).accepted).toBe(1);
    const location = { record_id: record.id, version_id: record.id, start: 0, end: record.body.length };
    const marks = new QuoteMarks(ctx.db);
    expect(marks.set({ ...location, marked: true })).toEqual({ marked: true });
    const [mark] = marks.list({}).marks;
    expect(ctx.db.db.prepare("SELECT * FROM quote_marks").all()).toEqual([{ id: mark!.id, ...location }]);
    ctx.db.close();
    expect(readFileSync(ctx.file).includes(Buffer.from(record.body))).toBe(false);
    ctx.db = new HubDB(ctx.file, ctx.config.dbKey);
    expect(new QuoteMarks(ctx.db).get(mark!.id)).toEqual(mark);
  } finally { ctx.cleanup(); }
});

test("paired administrators cannot mark expired screen selections", async () => {
  const hub = await recordDetailFixture();
  try {
    const admin = await hub.pair("admin");
    const record = fixture({ body: "", context: { extra: { body_expired_at: "2026-12-12T00:00:00Z" } } });
    const response = await hub.call("/v1/ingest", undefined, "POST", { device: record.device, records: [record] });
    expect((await response.json()).accepted).toBe(1);
    const selection = await admin.send("quote-marks.selection",
      { record_id: record.id, version_id: record.id, start: 0, end: 6 });
    expect(selection).toMatchObject({ status: 200, body: { marked: false, can_mark: false, body_expired: true } });
  } finally { await hub.stop(); }
});
