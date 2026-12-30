import { expect, spyOn, test } from "bun:test";
import { AgentReads } from "../src/agent.ts";
import { HubDB } from "../src/db.ts";
import { DirectPulls } from "../src/devices/direct-pulls.ts";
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

test("a prepared visibility lookup rechecks missing rows and the first or last restricted version", () => {
  const ctx = setup();
  try {
    const root = fixture({ source: "manual.note" }), other = fixture({ source: "manual.note" });
    expect(ctx.db.ingest([root, other]).accepted).toBe(2);
    const sql = ctx.db.db;
    const ids = JSON.stringify([root.id, other.id, fixture().id, null]);
    const read = sql.prepare<[string], { full: number; fast: number }>(`
      SELECT ${publicRecord} AS full, ${publicThreadInput} AS fast
      FROM json_each(?) i LEFT JOIN records r ON r.id=i.value ORDER BY i.key`);
    function check(expected: number[]) {
      const rows = read.all(ids);
      expect(rows.map(row => row.full)).toEqual(expected);
      expect(rows.map(row => row.fast)).toEqual(expected);
    }
    const hide = sql.prepare("UPDATE records SET sensitivity=? WHERE id=?");
    check([1, 1, 0, 0]);
    sql.transaction(() => {
      hide.run("private", root.id);
      check([0, 1, 0, 0]);
      hide.run("normal", root.id);
      check([1, 1, 0, 0]);
    })();
    sql.prepare("UPDATE records SET source='manual.correction',corrects=? WHERE id=?").run(other.id, other.id);
    check([1, 0, 0, 0]);
    hide.run("private", root.id);
    check([0, 0, 0, 0]);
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
    // Multiple children can name a parent. A private newest child must
    // still withdraw that parent when the index also contains NULLs.
    correct.run(original, withdrawn);
    check([0, 0, 0, 0, 1]);
    sql.prepare("UPDATE records SET source='manual.note', corrects=NULL WHERE id=?").run(withdrawn);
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

test("project inputs distinguish private originals, orphaned corrections and late revisions", () => {
  const ctx = setup();
  try {
    const rows = Array.from({ length: 133 }, () => fixture({ source: "manual.note" }));
    expect(ctx.db.ingest(rows).accepted).toBe(rows.length);
    const db = ctx.db.db;
    const root = rows[0]!.id, hidden = rows[131]!.id, orphan = rows[132]!.id;
    db.prepare("UPDATE records SET sensitivity='private' WHERE id=?").run(hidden);
    const correct = db.prepare("UPDATE records SET source='manual.correction',corrects=? WHERE id=?");
    correct.run(null, orphan);
    const read = db.prepare<[string], { full: number; fast: number }>(`
      SELECT ${publicRecord} AS full, ${publicThreadInput} AS fast
      FROM json_each(?) i LEFT JOIN records r ON r.id=i.value ORDER BY i.key`);
    db.transaction(() => {
      for (const row of rows.slice(1, 131)) correct.run(root, row.id);
      const ids = JSON.stringify([root, rows[130]!.id, hidden, orphan, fixture().id]);
      const check = (expected: number[]) => {
        const found = read.all(ids);
        expect(found.map(r => r.full)).toEqual(expected);
        expect(found.map(r => r.fast)).toEqual(expected);
      };
      check([1, 1, 0, 0, 0]);
      correct.run(root, orphan);
      check([1, 1, 0, 1, 0]);
      correct.run(hidden, orphan);
      check([1, 1, 0, 0, 0]);
    }).immediate();
  } finally { ctx.cleanup(); }
});

test("coalesced projections scan a thread once, but recheck withdrawals and deletions at the next commit", async () => {
  const ctx = setup(), sql = ctx.db.db;
  const queue = new DirectPulls(sql);
  try {
    const record = fixture({ source: "manual.note" });
    expect(ctx.db.ingest([record]).accepted).toBe(1);
    const store = new DistillStore(ctx.db);
    store.upsertProject({ id: "paint", name: "Palette", brief: "Indigo", keys: { repos: [], hosts: [], chats: [] } });
    store.upsertThread({ id: "mix", title: "Paint", project_id: "paint", status: "active",
      detail: { quotes: [{ record_id: record.id, text: "sample" }] } });
    const read = (device: string, time: number) => queue.run((_, inputs) =>
      new Projection(ctx.db, time, inputs).pull(device, { cursor: 0 }));
    const now = Date.now();
    const prepare = spyOn(sql, "prepare");
    const timer = spyOn(performance, "now").mockReturnValue(0);
    const both = async (visible: boolean) => {
      prepare.mockClear();
      const pages = await Promise.all([read("east", now), read("west", now + 1)]);
      expect(pages[0].server_time).not.toBe(pages[1].server_time);
      for (const page of pages) {
        const item = page.changes.find(c => c.kind === "project" && c.id === "paint");
        if (visible) expect(item?.data).toMatchObject({ brief: "Indigo" });
        else expect(item?.data == null).toBe(true);
      }
      expect(prepare.mock.calls.filter(([s]) => s.includes("AS some_public"))).toHaveLength(1);
    };
    try {
      await both(true);
      // The first page has been prepared before this late failure. Neither a
      // reply nor an authorization fact may survive the rolled-back group.
      const failure = new Error("simulated page failure");
      const aborted = await Promise.allSettled([
        read("east", now),
        queue.run(() => { throw failure; }),
      ]);
      for (const result of aborted) expect(result).toMatchObject({ status: "rejected", reason: failure });
      expect(sql.inTransaction).toBe(false);
      const privacy = sql.prepare("UPDATE records SET sensitivity=? WHERE id=?");
      privacy.run("private", record.id);
      await both(false);
      privacy.run("normal", record.id);
      await both(true);
      sql.prepare("DELETE FROM records WHERE id=?").run(record.id);
      await both(false);
    } finally { prepare.mockRestore(); timer.mockRestore(); }
  } finally { queue.stop(); ctx.cleanup(); }
});

test("a project needs a public input and no hidden input, even after many identical quotes", async () => {
  const ctx = setup();
  try {
    const store = new DistillStore(ctx.db);
    const visible = fixture({ source: "manual.note" });
    const hidden = fixture({ source: "manual.note", sensitivity: "private" });
    expect(ctx.db.ingest([visible, hidden]).accepted).toBe(2);
    store.upsertProject({ id: "clay", name: "Swatches", brief: "Ochre", keys: { repos: [], hosts: [], chats: [] } });
    async function check(ids: string[], expected: "public" | "mixed" | "hidden") {
      const quotes = ids.map(record_id => ({ record_id, text: "sample" }));
      store.upsertThread({ id: "glaze", title: "Glaze", status: "active", project_id: "clay", detail: { quotes } });
      const project = new Projection(ctx.db, Date.now()).pull("viewer", { cursor: 0 }).changes
        .find(change => change.kind === "project" && change.id === "clay")?.data;
      if (expected === "hidden") expect(project == null).toBe(true);
      else expect(project).toMatchObject({ thread_count: 1, brief: expected === "public" ? "Ochre" : null });
      const response = await new AgentReads(ctx.db).handle("get", new URLSearchParams({ id: "clay", level: "brief", tool: "test" }));
      expect(response.status).toBe(200);
      expect((await response.json()).item.brief).toBe(expected === "public" ? "Ochre" : undefined);
    }
    const yes = Array<string>(48).fill(visible.id), no = Array<string>(48).fill(hidden.id);
    await check([], "hidden");
    await check(yes, "public");
    await check([...yes, hidden.id], "mixed");
    await check(no, "hidden");
    await check([...no, visible.id], "mixed");
    await check([hidden.id, ...yes], "mixed");
    await check([visible.id, ...no], "mixed");
    await check(yes, "public");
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
