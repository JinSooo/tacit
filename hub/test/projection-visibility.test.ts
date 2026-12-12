import { expect, test } from "bun:test";
import { HubDB } from "../src/db.ts";
import { Projection } from "../src/devices/projection.ts";
import { DistillStore } from "../src/distill/store.ts";
import { publicRecord, publicThreadInput } from "../src/record-catalog.ts";
import { fixture, setup } from "./helpers.ts";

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
