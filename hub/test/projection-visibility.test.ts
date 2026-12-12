import { expect, test } from "bun:test";
import { Projection } from "../src/devices/projection.ts";
import { DistillStore } from "../src/distill/store.ts";
import { fixture, setup } from "./helpers.ts";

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
