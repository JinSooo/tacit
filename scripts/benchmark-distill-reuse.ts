/**
 * bun scripts/benchmark-distill-reuse.ts
 *
 * Offline, synthetic replay. Only the ability to verify the previous response
 * changes between arms. Count both the project work and the upstream digests.
 * No real history, model, credentials, timers, or estimated token prices.
 */
import { strict as assert } from "node:assert";
import { fixture, setup } from "../hub/test/helpers.ts";
import { updateGeneral } from "../hub/src/general-settings.ts";
import { digestStep, projectStep, touchThread, type LLM } from "../hub/src/distill/run.ts";
import { DistillStore } from "../hub/src/distill/store.ts";
import type { LLMRequest } from "../hub/src/llm/types.ts";
import { toLocalIso } from "../packages/record/index.ts";

assert.equal(Bun.argv.length, 2);
const base = Date.parse("2026-10-10T12:00:00+08:00");
const at = (m: number) => base + m * 60_000;
const model = "synthetic-extractor";
const first = "主展厅尚待核对。", last = "主展厅改为周六开放。";

// Read only the prompt, never the expected answer or the database.
function answer(req: LLMRequest) {
  if (req.task === "thread_brief" || req.task === "project_brief") {
    const { detail } = JSON.parse(req.prompt);
    return { brief: detail.progress ?? detail.status };
  }
  const data = JSON.parse(req.prompt.split("<data>\n").at(-1)!.split("\n</data>")[0]!);
  if (req.task === "project") return { goal: "布展", status: data.threads[0].brief, people: [], resolutions: [] };
  assert.equal(req.task, "thread_digest");
  const text = data.at(-1).records.at(-1).excerpt;
  return { domain: "work", in_project: true, title: text, status_hint: "active",
    detail: { goal: "布展", progress: text, artifacts: { files: [], urls: [], commands: [], people: [] }, quotes: [] },
    new_facts: [], invalidate: [] };
}

async function replay(late: number, reuse: boolean) {
  const ctx = setup();
  try {
    const { db } = ctx, store = new DistillStore(db);
    updateGeneral(db, { language: "zh" });
    const calls = { project: 0, thread: 0 };
    const llm: LLM = {
      summaryModelKey: async () => reuse ? model : null,
      async complete<T>(req: LLMRequest) {
        if (req.task?.startsWith("project")) calls.project++;
        else calls.thread++;
        return { ok: true, data: answer(req) as T, ms: 0, summaryModelKey: reuse ? model : undefined };
      },
    };
    store.upsertProject({ id: "p", name: "合成布展", keys: { repos: [], hosts: [], chats: [] }, needs_regen: 1 });
    // A full set of recent threads already exists. Each later receipt is in a
    // different thread. Alternate late and current receipts for the mixed run.
    for (let i = 0; i < 20; i++) store.upsertThread({
      id: "initial-" + i, title: "场地" + i, brief: i ? "已登记第" + i + "区。" : first,
      status: "active", project_id: "p", last_ms: at(-i), needs_regen: 0,
    });
    const states = [];
    const received = new Map<string, string>();
    let expected = first;
    for (let i = 0; i <= 21; i++) {
      const now = at(60 * (i + 1));
      if (i) {
        const older = i <= 20 && Math.floor(i * late / 20) > Math.floor((i - 1) * late / 20);
        const start = older ? at(-100 - i) : now - 60_000;
        const body = i === 21 ? last : "已清点第" + i + "批物料。";
        const id = "batch-" + i;
        const r = fixture({ source: "manual.note", body, t_start: toLocalIso(start) });
        assert.equal(db.ingest([r]).accepted, 1);
        received.set(r.id, body);
        store.upsertThread({ id, title: "物料" + i, project_id: "p", project_hint: "p", status: "active" });
        const frame = { id, key: "note:" + id, record_ids: [r.id], t_start_ms: start, t_end_ms: start,
          chars: body.length, private: 0, status: "new" as const };
        store.createFrame(frame);
        store.assign(id, id, "user", 1);
        touchThread(store, id, frame);
        const digest = await digestStep({ db, llm }, store, now);
        assert.equal(digest.updated, 1);
        assert.equal(store.thread(id)?.brief, body);
        if (!older) expected = body;
      }
      const result = await projectStep({ db, llm }, store, now);
      assert.equal(result.failed, 0);
      const p = store.project("p")!;
      assert.equal(p.needs_regen, 0);
      assert.equal(p.brief, expected);
      assert.equal((p.detail as { status: string }).status, expected);
      states.push([p.detail, p.brief, p.last_ms, p.salience]);
    }
    const records = store.view("projects", "p", "evidence")!.records;
    assert.deepEqual(new Set(records.map((r: { id: string }) => r.id)), new Set(received.keys()));
    for (const [id, text] of received) assert.equal(db.get(id)?.body, text);
    return { states, calls: { ...calls, total: calls.thread + calls.project } };
  } finally { ctx.cleanup(); }
}

for (const late of [0, 10, 20]) {
  const before = await replay(late, false), after = await replay(late, true);
  assert.deepEqual(after.states, before.states);
  assert.equal(after.calls.thread, before.calls.thread);
  assert.equal(after.calls.project, before.calls.project - 2 * late);
  console.log(JSON.stringify({ late, current: 21 - late, checkpoints: before.states.length, before: before.calls, after: after.calls }));
}
