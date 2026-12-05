import { expect, test } from "bun:test";
import { toLocalIso } from "../../packages/record/index.ts";
import { AgentReads } from "../src/agent.ts";
import { conversationDetail, conversationsIn, saveSummary } from "../src/conversations.ts";
import { HubDB } from "../src/db.ts";
import { reviewInput, type ReviewDetail, type ReviewItem } from "../src/distill/day-review.ts";
import { dayStep, distillRound, frameView, type LLM } from "../src/distill/run.ts";
import { excludeTimelineSegment } from "../src/distill/segment-exclusion.ts";
import { DistillStore } from "../src/distill/store.ts";
import { localDateString, localDayStart } from "../src/local-date.ts";
import type { LLMRequest } from "../src/llm/types.ts";
import { currentNow } from "../src/now-status.ts";
import { startServer } from "../src/server.ts";
import { emptyDayOutput, fixture, setup } from "./helpers.ts";

const minute = 60_000;
const start = Date.parse("2026-06-18T08:00:00");
const day = localDateString(start);
const now = start + 5 * 60 * minute;
const note = (title: string, offset = 0) => fixture({ source: "manual.note", title, body: title,
  t_start: toLocalIso(start + offset * minute), capture: { method: "manual" } });
const selection = ({ t_start, record_ids }: Pick<ReviewItem, "t_start" | "record_ids">) => ({ t_start, record_ids });

function item(id: string, ...records: ReturnType<typeof fixture>[]): ReviewItem {
  const first = records[0]!;
  return { id, title: first.title, description: first.body, t_start: first.t_start, t_end: first.t_end ?? first.t_start,
    active_seconds: 120, sources: [first.source], apps: [], project_id: null, record_ids: records.map(r => r.id),
    evidence: [{ id: first.id, at: first.t_start, source: first.source, title: first.title }] };
}

function saveDay(store: DistillStore, date: string, items: ReviewItem[], modelDependency?: string) {
  store.upsertDay({ date, brief: items[0]?.title, detail: {
    summary: items[0]?.title ?? null, cutoff: toLocalIso(now), timeline: [], items, omitted_record_ids: [],
    record_ids: [...new Set([...items.flatMap(item => item.record_ids), ...(modelDependency ? [modelDependency] : [])])],
    polished_segments: items.map(({ id, record_ids, t_start, t_end }) => ({ id, anchor: id, record_ids, dependencies: record_ids,
      ...(modelDependency ? { model_dependencies: [modelDependency] } : {}), start: Date.parse(t_start), end: Date.parse(t_end),
    })),
  } satisfies ReviewDetail });
}

test("excludes the confirmed roots across days and derived owners while HTTP and Agent still read their original versions", async () => {
  const ctx = setup();
  const server = startServer({ db: ctx.db, token: ctx.config.token, agentToken: ctx.config.agentToken, port: 0, env: { RA_DATA_DIR: ctx.dir } });
  const send = (path: string, method = "GET", body?: unknown, token = ctx.config.token) => fetch(new URL(path, server.url), {
    method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  try {
    const store = new DistillStore(ctx.db);
    const root = note("Juniper embargo decision"), second = note("Seal the north drawer", 5);
    const keep = note("Catalogue the willow seeds", 90);
    const correction = (target: string, text: string, offset: number) => ({ ...note(text, offset), source: "manual.correction", corrects: target });
    const corrected = correction(root.id, "Juniper embargo revision one", 10);
    const latest = correction(corrected.id, "Juniper embargo revision two", 12);
    const ingested = ctx.db.ingest([root, second, keep, corrected, latest]);
    expect(ingested.accepted).toBe(5);
    const saved = item("seed:from-hub", root, second);
    const canonical = "2026-06-17";
    saveDay(store, canonical, [saved, item("kept", keep)]);
    saveDay(store, day, [item("shared-reference", root)]);
    saveDay(store, "2026-06-19", [item("shared-prompt", keep)], root.id);
    store.setState("timeline_corrections:" + canonical, { [saved.id]: { record_ids: saved.record_ids, description: "Withdraw this edit." } });
    store.upsertProject({ id: "seed", name: "Seed bank", keys: { repos: [], hosts: [], chats: [] }, brief: root.body });
    store.upsertThread({ id: "tasks", title: root.title, brief: root.body, detail: { progress: root.body }, status: "active",
      project_id: "seed", domain: "work", first_ms: start, last_ms: start + 90 * minute });
    const frame = { id: "seed-frame", key: "seed:fixture", record_ids: [root.id, keep.id], t_start_ms: start,
      t_end_ms: start + 90 * minute, chars: 50, private: 0, status: "new" as const };
    store.createFrame(frame);
    store.assign(frame.id, "tasks", "user", 1);
    store.upsertThread({ id: "drawer", title: second.title, brief: second.body, status: "active", project_id: "seed", last_ms: start });
    store.createFrame({ ...frame, id: "drawer-frame", record_ids: [second.id] });
    store.assign("drawer-frame", "drawer", "user", 1);
    store.setState("now", { brief: root.body, detail: { threads: [] } });
    store.writeFact({ id: "embargo", kind: "decision", text: root.body, thread_id: "tasks", project_id: "seed",
      origin: "user", valid_at: root.t_start, created_at: root.t_start, evidence: [latest.id] });
    expect(new AgentReads(ctx.db).pendingProjectEvidence("seed", now).map(entry => entry.id)).toContain(root.id);

    const path = `/v1/days/${canonical}/segments/${saved.id}/exclude`;
    expect((await send(path, "POST", selection(saved), ctx.config.agentToken)).status).toBe(403);
    const before = ctx.db.get(root.id);
    expect((await send(path, "POST", { ...selection(saved), record_ids: [root.id] })).status).toBe(409);
    expect((await send(path, "POST", { ...selection(saved), t_start: toLocalIso(start + minute) })).status).toBe(409);
    expect(store.thread("tasks")?.brief).toBe(root.body);

    const response = await send(path, "POST", { ...selection(saved), t_start: new Date(start).toISOString() });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ excluded: 2, invalidation: { kind: "projection.invalidate", items: expect.arrayContaining([
      { kind: "day", id: canonical }, { kind: "day", id: day }, { kind: "day", id: "2026-06-19" }, { kind: "thread", id: "tasks" },
      { kind: "project_context", id: "seed" }, { kind: "now", id: "current" }, { kind: "record_gone", id: root.id },
    ]) } });
    expect((await send(path, "POST", selection(saved))).status).toBe(409);
    expect(store.day(canonical)?.detail).toMatchObject({ summary: null, items: [{ id: "kept" }] });
    for (const date of [day, "2026-06-19"]) expect(store.day(date)?.detail).toMatchObject({ summary: null, items: [] });
    expect(store.thread("tasks")).toMatchObject({ status: "active", brief: null, detail: null, needs_regen: 1,
      first_ms: Date.parse(keep.t_start), last_ms: Date.parse(keep.t_start) });
    expect(store.thread("drawer")).toMatchObject({ status: "archived", brief: null, detail: null, sessions: 0 });
    expect(store.project("seed")).toMatchObject({ brief: null, needs_regen: 1 });
    expect(store.facts("thread_id", "tasks")).toEqual([]);
    expect(store.getState("now")).toBeNull();
    expect(JSON.stringify(currentNow(ctx.db, now))).not.toContain(root.title);
    const pending = new AgentReads(ctx.db).pendingProjectEvidence("seed", now).map(entry => entry.id);
    expect(pending).toEqual([keep.id]);
    expect(frameView(store, frame, { maxRecords: 10, excerpt: () => 200 }).records.map(record => record.id)).toEqual([keep.id]);

    expect(await (await send(`/v1/records/${root.id}`)).json()).toEqual(before);
    const agent = (path: string) => send("/v1/agent/" + path, "GET", undefined, ctx.config.agentToken);
    const rawSearch = await (await agent("search?tool=codex&q=Juniper+embargo")).json();
    expect(JSON.stringify(rawSearch)).toContain(root.id);
    const raw = await (await agent(`get?tool=codex&level=detail&id=${root.id}&version_id=${corrected.id}`)).json();
    expect(raw.item.body).toBe(corrected.body);
    expect((await (await send(`/v1/history/segments?from=${encodeURIComponent(toLocalIso(start - minute))}&to=${encodeURIComponent(toLocalIso(now))}`)).text())).toContain(root.id);
    expect(ctx.db.db.prepare("SELECT COUNT(*) n FROM tombstones").get()).toEqual({ n: 0 });
    expect(ctx.db.db.prepare("SELECT COUNT(*) n FROM device_changes WHERE kind='delete'").get()).toEqual({ n: 0 });

    const newer = correction(latest.id, "Juniper embargo after exclusion", 15);
    const later = fixture({ source: "mac.audio", kind: "span", capture: { method: "asr" },
      t_start: toLocalIso(start + 170 * minute), t_end: toLocalIso(start + 172 * minute),
      body: "[10:50:30] 我：Replant the orchard markers by the north fence." });
    expect(ctx.db.ingest([newer, later]).accepted).toBe(2);
    expect(ctx.db.effective(root.id)?.body).toBe(newer.body);
    const reopened = new HubDB(ctx.file, ctx.config.dbKey);
    try {
      const freshStore = new DistillStore(reopened);
      const prompts: string[] = [];
      const llm: LLM = { async complete<T>({ prompt }: { prompt: string }) {
        prompts.push(prompt);
        const { activities } = JSON.parse(/<data>\n([\s\S]*)\n<\/data>/.exec(prompt)![1]!) as {
          activities: { key: string; evidence: { key: string; secondary?: boolean }[] }[];
        };
        return { ok: true, data: { ...emptyDayOutput, items: activities.map(a => ({
          activity: a.key, title: "Orchard markers", description: "Replant the orchard markers by the north fence.",
          refs: [a.evidence.find(e => !e.secondary)!.key],
        })) } as T, ms: 1 };
      } };
      expect((await dayStep({ db: reopened, llm }, freshStore, day, now)).ok).toBe(true);
      expect(prompts.join()).toContain("Replant the orchard markers");
      expect(prompts.join()).not.toMatch(/Juniper embargo|north drawer/);
      expect(freshStore.persistFrames(0, now, now).frames.flatMap(f => f.record_ids)).toEqual([later.id]);
      expect(JSON.stringify(freshStore.day(day)?.detail)).not.toContain(root.id);
    } finally { reopened.close(); }
    const frozen = new HubDB(ctx.file, ctx.config.dbKey, { frozen: true });
    try {
      expect(() => excludeTimelineSegment(new DistillStore(frozen), canonical, "kept", selection(item("kept", keep))))
        .toThrow("当前只能查看记录");
    } finally { frozen.close(); }
  } finally { await server.stop(true); ctx.cleanup(); }
});

test("live draft member changes reject the old selection and a running review cannot restore excluded text", async () => {
  const ctx = setup();
  const store = new DistillStore(ctx.db);
  const take = (offset: number, text: string) => fixture({ source: "mac.audio", kind: "span", capture: { method: "asr" },
    t_start: toLocalIso(start + offset * minute), t_end: toLocalIso(start + (offset + 1) * minute),
    body: `[08:${String(offset).padStart(2, "0")}:30] 我：${text}` });
  const first = take(0, "苗圃移交记录，需要核对架子编号。"), late = take(2, "苗圃移交记录，准备好三个新的木箱。"), keep = note("Catalogue the willow seeds", 90);
  const entered = Promise.withResolvers<void>(), resumed = Promise.withResolvers<void>();
  try {
    const displayed = () => store.dayView(day, { now })?.drafts.find((draft: ReviewItem) => draft.record_ids.includes(first.id));
    expect(ctx.db.ingest([first]).accepted).toBe(1);
    const before = displayed();
    expect(before?.record_ids).toEqual([first.id]);
    expect(ctx.db.ingest([late, keep]).accepted).toBe(2);
    const current = displayed();
    expect(current?.record_ids).toEqual([first.id, late.id]);
    expect(() => excludeTimelineSegment(store, day, before.id, selection(before), now)).toThrow("这段记录已更新");
    expect(displayed()?.record_ids).toEqual([first.id, late.id]);

    const group = conversationsIn(ctx.db, start, now)[0]!;
    expect(saveSummary(ctx.db, group, { title: "苗圃移交", summary: first.body, points: [] })).toBe(true);
    const llm: LLM = { async complete<T>(req: LLMRequest) {
      if (req.prompt.includes("苗圃移交")) {
        entered.resolve();
        await resumed.promise;
      }
      return { ok: true, data: emptyDayOutput as T, ms: 1 };
    } };
    const review = dayStep({ db: ctx.db, llm }, store, day, now);
    await Promise.race([entered.promise, review.then(() => { throw new Error("Expected a review of the audio excerpt"); })]);
    expect(excludeTimelineSegment(store, day, current.id, selection(current), now).excluded).toBe(2);
    resumed.resolve();
    expect(await review).toMatchObject({ ok: false, calls: 1 });
    expect(displayed()).toBeUndefined();
    expect(conversationDetail(ctx.db, late.id)).toMatchObject({ state: "excluded", summary: null, record_ids: [first.id, late.id] });
    expect(saveSummary(ctx.db, group, { title: "Replay", summary: "Replay", points: [] })).toBe(false);
    expect(JSON.stringify(reviewInput(ctx.db, localDayStart(day)!, now))).not.toContain(first.id);

    const tasks: string[] = [];
    const clean: LLM = { async complete<T>(req: LLMRequest) {
      expect(req.prompt).not.toContain("苗圃移交");
      tasks.push(req.task ?? "unknown");
      return { ok: true, data: (req.task === "assign" ? { items: [] } : emptyDayOutput) as T, ms: 1 };
    } };
    await distillRound({ db: ctx.db, llm: clean, now: () => now }, { slow: true, days: "all", enabledDefault: start });
    expect(tasks).toContain("day_polish");
    expect(tasks).not.toContain("conversation_summary");
    expect(store.frames().flatMap(frame => frame.record_ids)).toEqual([keep.id]);
  } finally { resumed.resolve(); ctx.cleanup(); }
});
