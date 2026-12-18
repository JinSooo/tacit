import { expect, spyOn, test } from "bun:test";
import { AgentReads } from "../src/agent.ts";
import { HubDB } from "../src/db.ts";
import { Projection } from "../src/devices/projection.ts";
import { dayDrafts } from "../src/distill/day-review.ts";
import { recordTextHash, versionReferences } from "../src/record-catalog.ts";
import { expireScreenTextBatch } from "../src/screen-text-retention.ts";
import { createHandler } from "../src/server.ts";
import { fixture, setup, weChatMessage } from "./helpers.ts";

const now = Date.parse("2026-12-12T00:00:00.000Z");
const ago = (hours: number) => new Date(now - hours * 60 * 60_000).toISOString();

// These checks need two rows in one transaction, even on a heavily loaded host.
function expirePair(db: HubDB, at: number) {
  const clock = spyOn(performance, "now").mockReturnValue(performance.now());
  try { return expireScreenTextBatch(db, at, 2); }
  finally { clock.mockRestore(); }
}

function localAPI(db: HubDB, token: string) {
  const host = "127.0.0.1:47823";
  const handler = createHandler({ db, token, port: 47823 });
  return async (path: string, body?: object) => {
    const response = await handler(new Request(`http://${host}${path}`, {
      headers: { host, authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body ? { method: "PUT", body: JSON.stringify(body) } : {}),
    }));
    expect(response.status).toBe(200);
    return response.json();
  };
}

test("only screen text older than 48 hours expires, with title search and activity drafts intact", async () => {
  const { db, config, cleanup } = setup();
  try {
    const mac = fixture({ kind: "span", t_start: ago(49.1), t_end: ago(49), title: "Copper Orchard",
      body: "germinationcalendar", context: { app: "example.orchard", window: "Copper Orchard", url: "https://example.com/orchard" } });
    const win = fixture({ source: "windows.screen", device: "win-fixture", t_start: ago(49), body: "raisedbedrotation" });
    const recent = fixture({ kind: "span", t_start: ago(49), t_end: ago(47), body: "wateringreminder" });
    const boundary = fixture({ kind: "span", t_start: ago(49), t_end: "2026-12-10T08:00:00+08:00" });
    const naturallyEmpty = fixture({ t_start: ago(49), body: "" });
    const untouched = [recent, boundary, naturallyEmpty, weChatMessage({ at: ago(49), fromMe: true, body: "今天温室里的番茄已经装箱" }),
      fixture({ source: "codex.session", source_ref: "garden-session#1", t_start: ago(49), body: "Synthetic conversation" }),
      fixture({ source: "mac.browser", source_ref: "garden-visit", t_start: ago(49), body: "Synthetic page text" })];
    expect(db.ingest([mac, win, ...untouched]).accepted).toBe(8);
    const draftsBefore = dayDrafts(db, Date.parse(ago(50)), Date.parse(ago(48)), { covered: new Set() });
    expect(draftsBefore.length).toBeGreaterThan(0);
    const request = localAPI(db, config.token);
    const records = async (q: string) => (await request("/v1/records?" + new URLSearchParams({ q, body: "1" }))).records;
    expect((await records(mac.body))[0]).toMatchObject({ id: mac.id, body: mac.body });

    expect(expirePair(db, now)).toBe(2);
    expect(await records(mac.body)).toEqual([]);
    expect(await records(win.body)).toEqual([]);
    expect(await records(mac.title)).toEqual([expect.objectContaining({ id: mac.id, body: "", body_expired: true,
      context: { ...mac.context, extra: { body_expired_at: new Date(now).toISOString() } },
      capture: mac.capture, t_start: mac.t_start, t_end: mac.t_end,
    })]);
    expect((await records(recent.body))[0]).toMatchObject({ id: recent.id, body: recent.body });
    expect(db.stored(win.id)).toMatchObject({ body: "", body_expired: true });
    for (const record of untouched) {
      expect(db.stored(record.id)?.body).toBe(record.body);
      expect(db.stored(record.id)?.body_expired).toBeUndefined();
    }
    expect(dayDrafts(db, Date.parse(ago(50)), Date.parse(ago(48)), { covered: new Set() })).toEqual(draftsBefore);
    expect(db.db.prepare("SELECT id FROM tombstones").all()).toEqual([]);
    expect(db.ingest([mac, win]).duplicates).toBe(2);
    db.checkRecordSearchIndex();
  } finally { cleanup(); }
});

test("a failed batch rolls back, and restarting resumes after committed batches", () => {
  const ctx = setup();
  try {
    const records = Array.from({ length: 4 }, (_, i) => fixture({ t_start: ago(52 - i), body: `Seedcatalog${i}` }));
    const ids = records.map(record => record.id);
    expect(ctx.db.ingest(records).accepted).toBe(4);
    // A legacy writer can leave a version without a cached hash.
    ctx.db.db.prepare("UPDATE record_ingest_seq SET text_hash=NULL WHERE record_id=?").run(ids[0]);
    const refs = versionReferences(ctx.db.db, ids);
    expect(expirePair(ctx.db, now)).toBe(2);
    expect(records.map(r => ctx.db.stored(r.id)?.body)).toEqual(["", "", records[2]!.body, records[3]!.body]);
    ctx.db.db.exec(`CREATE TEMP TRIGGER interrupt_batch BEFORE UPDATE OF body ON records
      WHEN OLD.body='Seedcatalog3' BEGIN SELECT RAISE(ABORT, 'synthetic interruption'); END;`);
    expect(() => expirePair(ctx.db, now)).toThrow("synthetic interruption");
    expect(records.map(r => ctx.db.stored(r.id)?.body)).toEqual(["", "", records[2]!.body, records[3]!.body]);
    ctx.db.checkRecordSearchIndex();
    ctx.db.close();

    ctx.db = new HubDB(ctx.file, ctx.config.dbKey);
    expect(expirePair(ctx.db, now + 1000)).toBe(2);
    expect(expireScreenTextBatch(ctx.db, now + 2000, 2)).toBe(0);
    expect(records.map(r => ctx.db.stored(r.id)?.body)).toEqual(["", "", "", ""]);
    expect(ctx.db.stored(ids[0]!)?.context?.extra?.body_expired_at).toBe(new Date(now).toISOString());
    expect(ctx.db.stored(ids[3]!)?.context?.extra?.body_expired_at).toBe(new Date(now + 1000).toISOString());
    expect(versionReferences(ctx.db.db, ids)).toEqual(refs);
    ctx.db.checkRecordSearchIndex();
  } finally { ctx.cleanup(); }
});

test("pinned reads, old cursors and old quote selections report expired text", async () => {
  const { db, config, cleanup } = setup();
  try {
    const record = fixture({ t_start: ago(49), title: "Glasshouse ledger", body: "Sample stock count\n".repeat(5_000) });
    expect(db.ingest([record]).accepted).toBe(1);
    const reader = new AgentReads(db);
    const handle = async (action: "get" | "search", params: Record<string, string>) => {
      const response = await reader.handle(action, new URLSearchParams({ tool: "codex", ...params }));
      expect(response.status).toBe(200);
      return response.json();
    };
    const get = { id: record.id, version_id: record.id, level: "detail", citation_ref: "p1" };
    const before = await handle("get", get);
    expect(before.next_cursor).toBeTruthy();
    expect(before.citation_ref).toBe("p1");
    const selection = { record_id: record.id, version_id: record.id, start: "0", end: "6" };
    const request = localAPI(db, config.token);
    const mark = "/v1/quote-marks/selection";
    const quote = `/v1/records/${record.id}/quote?${new URLSearchParams(selection)}`;
    expect(await request(quote)).toMatchObject({ text: "Sample" });
    expect(await request(mark, { ...selection, start: 0, end: 6, marked: true })).toEqual({ marked: true });

    expect(expireScreenTextBatch(db, now)).toBe(1);
    const hit = (await handle("search", { q: record.title, source: record.source })).records[0];
    expect(hit).toMatchObject({ id: `v:${record.id}`, body: "", body_expired: true });
    expect((await handle("search", { q: "Sample stock count", source: record.source })).records).toEqual([]);
    const stale = await reader.handle("get", new URLSearchParams({ ...get, tool: "codex", cursor: before.next_cursor }));
    expect(stale.status).toBe(409);
    for (const params of [get,
      { id: hit.id, level: "evidence", citation_ref: "p2" }]) {
      const result = await handle("get", params);
      expect(result).toMatchObject({ item: { record_id: record.id, version_id: record.id, content_hash: before.item.content_hash,
        body_expired: true, body: "", body_range: { start: 0, end: 0, total: 0 } }, next_cursor: null });
      expect(result.citation_ref).toBeUndefined();
    }
    expect(await request(quote)).toMatchObject({ version_id: record.id, text: "", body_expired: true });
    expect(await request(mark + "?" + new URLSearchParams(selection))).toEqual({ marked: false, can_mark: false, body_expired: true });
    expect(await request("/v1/quote-marks")).toEqual({ marks: [], next_cursor: null });
  } finally { cleanup(); }
});

test("legacy screen timestamps SQLite cannot parse still expire", () => {
  const { db, cleanup } = setup();
  try {
    const rows = ["2020-01-01t09:00:00z", "2020-01-01T09:00:00+0800"].map(at =>
      fixture({ kind: "span", t_start: at, t_end: at, body: "Synthetic older text" }));
    expect(db.ingest(rows).accepted).toBe(2);
    expect(expirePair(db, now)).toBe(2);
    for (const row of rows) expect(db.stored(row.id)?.body_expired).toBe(true);
  } finally { cleanup(); }
});

test("startup yields before cleanup and releases the writer between batches", async () => {
  const ctx = setup();
  try {
    const rows = Array.from({ length: 21 }, () => fixture({ t_start: "2020-01-01T00:00:00Z" }));
    expect(ctx.db.ingest(rows).accepted).toBe(21);
    const other = new HubDB(ctx.file, ctx.config.dbKey);
    const remaining = () => ctx.db.db.prepare("SELECT count(*) n FROM records WHERE source='mac.screen' AND body<>''").get() as { n: number };
    const stop = ctx.db.startScreenTextRetention();
    try {
      expect(remaining().n).toBe(21);
      for (let i = 0; i < 80 && remaining().n === 21; ++i) await Bun.sleep(20);
      // A batch can yield on its time budget before reaching the 20-row limit.
      const pending = remaining().n;
      expect(pending).toBeGreaterThan(0);
      expect(pending).toBeLessThan(rows.length);
      expect(other.ingest([fixture({ source: "manual.note" })]).accepted).toBe(1);
      await Bun.sleep(100);
      expect(remaining().n).toBe(pending);
    } finally { stop(); other.close(); }
  } finally { ctx.cleanup(); }
});

test("device pagination retries the whole read if an earlier page expires", () => {
  const { db, cleanup } = setup();
  try {
    const a = fixture({ t_start: ago(49), body: "Synthetic material ".repeat(600) });
    const b = fixture({ source: "manual.note", body: "Synthetic note ".repeat(600) });
    expect(db.ingest([a,b]).accepted).toBe(2);
    const reader = new Projection(db, now), input = { ids: [a.id, b.id] };
    const partial = reader.read("records.get", input, 4900) as { next_cursor: string };
    const completeFirst = reader.read("records.get", input, 17000) as { records: { body: string }[]; next_cursor: string };
    expect(partial.next_cursor).toBeTruthy();
    expect(completeFirst.next_cursor).toBeTruthy();
    expect(completeFirst.records[0]?.body).toBe(a.body);
    expect(expireScreenTextBatch(db, now)).toBe(1);
    for (const cursor of [partial.next_cursor, completeFirst.next_cursor]) {
      expect(() => reader.read("records.get", { ...input, cursor }, 4900)).toThrow("记录已修正或删除");
    }
    expect(reader.read("records.get", input, 4900)).toMatchObject({ records: [expect.objectContaining({ id: a.id, body: "", body_expired: true }), expect.anything()] });
  } finally { cleanup(); }
});

test("ingest retires overdue offline uploads before writing a search index entry", () => {
  const ctx = setup();
  try {
    const hub = new HubDB(ctx.file, ctx.config.dbKey);
    try {
      const record = fixture({ t_start: "2020-01-01T00:00:00Z", body: "Fictional winter greenhouse" });
      expect(hub.ingest([record]).accepted).toBe(1);
      expect(hub.stored(record.id)).toMatchObject({ body: "", body_expired: true });
      expect(versionReferences(hub.db, [record.id]).get(record.id)?.content_hash).toBe(recordTextHash(record.title, record.body).toString("hex"));
      expect(hub.list(new URLSearchParams({ q: "greenhouse" })).records).toEqual([]);
      hub.checkRecordSearchIndex();
    } finally { hub.close(); }
  } finally { ctx.cleanup(); }
});

test("a busy startup batch retries soon after the competing writer releases", async () => {
  const ctx = setup();
  try {
    const record = fixture({ t_start: "2020-01-01T00:00:00Z" });
    expect(ctx.db.ingest([record]).accepted).toBe(1);
    const other = new HubDB(ctx.file, ctx.config.dbKey);
    other.db.exec("BEGIN IMMEDIATE");
    const stop = ctx.db.startScreenTextRetention();
    try {
      await Bun.sleep(100);
      expect(ctx.db.stored(record.id)?.body).toBe(record.body);
      other.db.exec("COMMIT");
      for (let i = 0; i < 60 && !ctx.db.stored(record.id)?.body_expired; i++) await Bun.sleep(100);
      expect(ctx.db.stored(record.id)).toMatchObject({ body: "", body_expired: true });
    } finally { stop(); other.close(); }
  } finally { ctx.cleanup(); }
}, 8_000);
