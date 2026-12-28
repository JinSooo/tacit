import { expect, spyOn, test } from "bun:test";
import { HubDB } from "../src/db.ts";
import { Projection } from "../src/devices/projection.ts";
import { projectionHead } from "../src/devices/projection-store.ts";
import { DistillStore } from "../src/distill/store.ts";
import { publicRecord, publicThreadInput } from "../src/record-catalog.ts";
import { fixture, setup } from "./helpers.ts";

function readBatched(hub: HubDB, op: string, args: Record<string, unknown>, includePrivate = false) {
  const projection = new Projection(hub, Date.parse("2026-05-20T12:00:00Z"));
  const visits = spyOn(projection as unknown as { checkVisibility(ids: string[]): unknown }, "checkVisibility");
  try {
    const data = projection.read(op, args, 64_000, includePrivate);
    expect(visits.mock.calls.length).toBeLessThan(6);
    return data;
  } finally { visits.mockRestore(); }
}

test("history checks a whole range together before grouping, including withdrawals outside the range", () => {
  const ctx = setup();
  try {
    const start = Date.parse("2026-04-01T08:00:00Z");
    const at = (i: number) => new Date(start + i * 1000).toISOString();
    const notes = Array.from({ length: 80 }, (_, i) => fixture({
      source: "manual.note", t_start: at(i), sensitivity: i === 5 ? "private" : "normal",
    }));
    const hidden = fixture({ source: "manual.correction", corrects: notes[6]!.id, sensitivity: "private", t_start: at(100) });
    const audio = fixture({ source: "mac.audio", kind: "span", t_start: at(80), t_end: at(90) });
    const tail = fixture({ source: "mac.audio", kind: "span", t_start: at(91), t_end: at(95), sensitivity: "private" });
    expect(ctx.db.ingest([...notes, hidden, audio, tail]).accepted).toBe(notes.length + 3);
    for (const includePrivate of [true, false]) {
      const page = readBatched(ctx.db, "history.segments", { from: at(0), to: at(90) }, includePrivate) as {
        segments: { record_ids: string[]; private: number }[]; conversations: { record_ids: string[] }[];
      };
      const ids = notes.filter((_, i) => includePrivate || (i !== 5 && i !== 6)).map(note => note.id);
      expect(page.segments.map(s => s.record_ids)).toEqual([[audio.id], ids]);
      expect(page.segments[1]!.private).toBe(includePrivate ? 1 : 0);
      expect(page.conversations.map(g => g.record_ids)).toEqual(includePrivate ? [[audio.id, tail.id]] : []);
    }
  } finally { ctx.cleanup(); }
});

test("the calendar skips reading metadata and timeline search still checks every input of a match", () => {
  const ctx = setup();
  try {
    const store = new DistillStore(ctx.db);
    const notes = Array.from({ length: 80 }, (_, i) => fixture({
      source: "manual.note", t_start: "2026-03-15T08:00:00Z", body: "样布 " + i,
    }));
    const hidden = fixture({ source: "manual.correction", corrects: notes.at(-1)!.id,
      sensitivity: "private", t_start: "2026-03-16T08:00:00Z" });
    expect(ctx.db.ingest([...notes, hidden]).accepted).toBe(notes.length + 1);
    // No raw April records. Only the saved items can mark those dates active.
    for (const date of ["2026-04-01", "2026-04-02"]) {
      const ids = notes.slice(0, -1).map(note => note.id), at = date + "T08:00:00Z";
      const inputs = date.endsWith("02") ? [...ids, notes.at(-1)!.id] : ids;
      store.upsertDay({ date, detail: { record_ids: inputs, items: [{
        id: date, title: "样布", description: "复核样布配色", t_start: at, t_end: at,
        active_seconds: 0, sources: ["manual.note"], apps: [], record_ids: ids, project_id: null,
        evidence: [{ id: ids[0], source: "manual.note", at, title: "样布" }],
      }] } });
    }
    const metadata = spyOn(DistillStore.prototype, "readingItems");
    try {
      const month = "2026-04";
      expect(readBatched(ctx.db, "days.active", { month }, true)).toEqual({ month, dates: ["2026-04-01", "2026-04-02"] });
      expect(readBatched(ctx.db, "days.active", { month })).toEqual({ month, dates: ["2026-04-01"] });
      expect(metadata).not.toHaveBeenCalled();
      const search = readBatched(ctx.db, "timeline.query", { q: "样布" }) as { days: { date: string; items: object[] }[] };
      expect(search.days.map(day => day.date)).toEqual(["2026-04-01"]);
      expect(search.days[0]!.items).toMatchObject([{ devices: ["mac"] }]);
      expect(metadata).toHaveBeenCalled();
    } finally { metadata.mockRestore(); }
  } finally { ctx.cleanup(); }
});

test("now references a confirmed name without reading the entire project and still withholds unsafe summaries", () => {
  const ctx = setup();
  try {
    const store = new DistillStore(ctx.db), now = Date.parse("2026-12-06T10:00:00Z");
    const note = fixture({ source: "manual.note", t_start: new Date(now).toISOString() });
    const hidden = fixture({ source: "manual.note", sensitivity: "private" });
    expect(ctx.db.ingest([note, hidden]).accepted).toBe(2);
    const project = { id: "samples", name: "Paint samples", confirmed: 1, brief: "Unsafe",
      keys: { repos: [], hosts: [], chats: [] } };
    store.upsertProject(project);
    for (const [i, row] of [note, hidden].entries()) {
      store.upsertThread({ id: "palette-" + i, status: "active", title: "Swatches", brief: "Series " + i,
        last_ms: now - i, project_id: project.id, detail: { quotes: [{ record_id: row.id }] } });
    }
    const pull = () => {
      const { seq: cursor, epoch } = projectionHead(ctx.db.db);
      store.setState("now", { brief: "Synthetic", updated_at: new Date(now).toISOString() });
      return new Projection(ctx.db, now).pull("viewer", { cursor, epoch }).changes.find(c => c.kind === "now")?.data;
    };
    const facts = spyOn(DistillStore.prototype, "facts");
    try {
      expect(pull()).toMatchObject({ brief: "Paint samples：Series 0",
        detail: { threads: [{ thread_id: "palette-0", project: project.name }] } });
      expect(facts).not.toHaveBeenCalledWith("project_id", project.id, "context");
    } finally { facts.mockRestore(); }
    const full = new Projection(ctx.db, now).pull("viewer", { cursor: 0 });
    expect(full.changes.find(c => c.kind === "project")?.data).toMatchObject({ name: project.name, brief: null });
    store.upsertProject({ ...project, confirmed: 0 });
    expect(pull()).toMatchObject({ brief: "项目：Series 0", detail: { threads: [{ project: "项目" }] } });
  } finally { ctx.cleanup(); }
});

test("project visibility agrees with full lineage checks after corrections, withdrawals and deletion", () => {
  const ctx = setup();
  try {
    const sql = ctx.db.db;
    const notes = Array.from({ length: 5 }, (_, i) => fixture({ source: "manual.note",
      body: "Synthetic sample " + i, t_start: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() }));
    const ids = notes.map(note => note.id);
    const [original, revision, latest, withdrawn, isolated] = ids;
    expect(ctx.db.ingest(notes).accepted).toBe(5);
    const check = (expected: number[]) => {
      const rows = sql.prepare<[string], { full: number; fast: number }>(`
        SELECT ${publicRecord} AS full, ${publicThreadInput} AS fast
        FROM json_each(?) i LEFT JOIN records r ON r.id=i.value ORDER BY i.key`)
        .all(JSON.stringify([...ids, fixture().id]));
      expect(rows.map(row => row.full)).toEqual([...expected, 0]);
      expect(rows.map(row => row.fast)).toEqual(rows.map(row => row.full));
    };
    check([1, 1, 1, 1, 1]);
    // Reconstruct older snapshots with nested corrections, including malformed lineages.
    const correct = sql.prepare("UPDATE records SET source='manual.correction', corrects=? WHERE id=?");
    const privacy = sql.prepare("UPDATE records SET sensitivity=? WHERE id=?");
    correct.run(original, revision);
    correct.run(revision, latest);
    privacy.run("private", withdrawn);
    check([1, 1, 1, 0, 1]);
    privacy.run("private", revision);
    check([0, 0, 0, 0, 1]);
    privacy.run("normal", revision);
    check([1, 1, 1, 0, 1]);
    sql.prepare("DELETE FROM records WHERE id=?").run(original);
    check([0, 0, 0, 0, 1]);
    correct.run(latest, revision);
    check([0, 0, 0, 0, 1]);
    sql.prepare("DELETE FROM records WHERE id=?").run(isolated);
    check([0, 0, 0, 0, 0]);
  } finally { ctx.cleanup(); }
});

test("a frozen v19 project and its writable upgrade both withhold a brief with a missing quote", () => {
  const ctx = setup();
  try {
    const now = Date.parse("2026-12-06T10:00:00Z");
    const store = new DistillStore(ctx.db);
    const note = fixture({ source: "manual.note", t_start: new Date(now).toISOString() });
    expect(ctx.db.ingest([note]).accepted).toBe(1);
    store.upsertProject({ id: "color", name: "Samples", brief: "Indigo", keys: { repos: [], hosts: [], chats: [] } });
    const quote = { record_id: note.id, text: note.body };
    const save = (last: string) => store.upsertThread({ id: "palette", title: "Palette", status: "active",
      project_id: "color", detail: { quotes: [quote, quote, { ...quote, record_id: last }] } });
    const pull = () => new Projection(ctx.db, now + 60_000).pull("viewer", { cursor: 0 }).changes
      .find(change => change.kind === "project" && change.id === "color")?.data;
    save(note.id);
    expect(pull()).toMatchObject({ brief: "Indigo" });
    save(fixture().id);
    const expected = pull();
    expect(expected).toMatchObject({ brief: null, thread_count: 1 });
    ctx.db.db.exec("DROP INDEX records_visibility_exceptions");
    for (const frozen of [true, false]) {
      ctx.db.close();
      ctx.db = new HubDB(ctx.file, ctx.config.dbKey, { frozen, fileMustExist: true });
      expect(pull()).toEqual(expected);
    }
  } finally { ctx.cleanup(); }
});

test("a single withdrawn version in a large project still suppresses a stale shared brief", () => {
  const ctx = setup();
  try {
    const store = new DistillStore(ctx.db);
    const now = Date.parse("2026-12-06T10:00:00Z");
    const records = Array.from({ length: 1050 }, (_, i) => fixture({
      source: "manual.note", t_start: new Date(now + i).toISOString(), body: "Fictional swatch " + i,
    }));
    expect(ctx.db.ingest(records).accepted).toBe(records.length);
    const brief = "Jade fabric selected";
    const project = { id: "samples", name: "Cloth samples", brief, keys: { repos: [], hosts: [], chats: [] } };
    const thread = { id: "weaving", title: "Weaving", project_id: project.id, status: "active" as const, brief };
    store.upsertProject(project);
    store.upsertThread(thread);
    store.createFrame({ id: "fabric", key: "fixture", t_start_ms: now, t_end_ms: now + records.length,
      record_ids: records.map(record => record.id), chars: 1000, private: 0, status: "new" });
    store.assign("fabric", thread.id, "user", 1);
    const pull = () => new Projection(ctx.db, now + 60_000).pull("viewer", { cursor: 0 }).changes
      .find(change => change.kind === "project" && change.id === project.id);
    expect(pull()?.data).toMatchObject({ name: project.name, brief });
    const restricted = fixture({ source: "manual.correction", corrects: records.at(-1)!.id, sensitivity: "private",
      t_start: new Date(now + 2000).toISOString() });
    expect(ctx.db.ingest([restricted]).accepted).toBe(1);
    // Recreate a stale digest for the independent visibility guard to reject.
    store.upsertProject(project);
    store.upsertThread(thread);
    expect(pull()?.data).toMatchObject({ brief: null, thread_count: 1 });
  } finally { ctx.cleanup(); }
});
