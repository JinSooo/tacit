import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Projection } from "../src/devices/projection.ts";
import { touchProjectionDay } from "../src/devices/projection-store.ts";
import { DistillStore } from "../src/distill/store.ts";
import { dayStep } from "../src/distill/run.ts";
import type { ReviewItem } from "../src/distill/day-review.ts";
import { localDateString, localDayStartAt } from "../src/local-date.ts";
import { toLocalIso } from "../../packages/record/identity.ts";
import { fixture, setup } from "./helpers.ts";

test("a stored diary keeps its original day boundaries and a live draft publishes both boundaries", async () => {
  const ctx = setup();
  try {
    const store = new DistillStore(ctx.db);
    const now = new Date(2026, 11, 5, 12).getTime();
    const today = localDateString(now);
    const current = { day_start: toLocalIso(localDayStartAt(now)), day_end: toLocalIso(localDayStartAt(now, 1)) };
    const past = localDateString(localDayStartAt(now, -1));
    const result = await dayStep({ db: ctx.db, llm: { complete: () => { throw new Error("empty day"); } } }, store, past, now);
    expect(result.ok).toBe(true);
    expect(store.day(past)?.detail).toMatchObject({ day_start: toLocalIso(localDayStartAt(now, -1)), day_end: current.day_start });
    // Stored before moving the hub. A reader must never get boundaries invented from its new system zone.
    const saved = { day_start: past + "T00:00:00-03:00", day_end: today + "T00:00:00-03:00" };
    store.upsertDay({ date: past, detail: { ...store.day(past)!.detail, ...saved } });
    expect(store.dayView(past, { now })).toMatchObject(saved);
    expect(store.dayView(today, { now })).toMatchObject(current);
    touchProjectionDay(ctx.db.db, today);
    const page = new Projection(ctx.db, now).pull("synthetic-viewer", { cursor: 0 });
    expect(page.changes.find(change => change.kind === "day" && change.id === past)?.data).toMatchObject(saved);
    expect(page.changes.find(change => change.kind === "day" && change.id === today)?.data).toMatchObject(current);
    store.upsertDay({ date: "2026-12-01", detail: { summary: "An older review", items: [] } });
    expect(store.dayView("2026-12-01", { now })).not.toHaveProperty("day_start");
  } finally { ctx.cleanup(); }
});

test("moving a hub keeps already polished activity fetchable on its original key through the next day close", async () => {
  const ctx = setup();
  try {
    const store = new DistillStore(ctx.db);
    const midnight = new Date(2026, 11, 4).getTime(), hour = 3_600_000;
    const date = localDateString(midnight);
    const oldBounds = { day_start: toLocalIso(midnight - hour), day_end: toLocalIso(localDayStartAt(midnight, 1) - hour) };
    const raw = fixture({ source: "manual.note", t_start: toLocalIso(midnight - hour / 2), body: "Checked the lantern." });
    expect(ctx.db.ingest([raw]).accepted).toBe(1);
    const item: ReviewItem = {
      id: raw.id, title: "Lantern check", description: "The lantern works.", t_start: raw.t_start, t_end: raw.t_start,
      active_seconds: 0, sources: [raw.source], apps: [], record_ids: [raw.id], project_id: null,
      evidence: [{ id: raw.id, at: raw.t_start, source: raw.source, title: raw.title }],
    };
    const current: ReviewItem = { ...item, id: "today", title: "Gate check", description: "The gate opens.",
      t_start: toLocalIso(midnight + hour), t_end: toLocalIso(midnight + hour) };
    // An old snapshot has an overview mixing both sides of the new local midnight.
    store.upsertDay({ date, brief: "Old whole-day headline", detail: {
      ...oldBounds, summary: "Old whole-day headline", items: [item, current],
    } });
    expect(store.dayView(date, { now: midnight + 2 * hour })?.detail.summary).toBe("The gate opens.");
    store.upsertDay({ date, detail: {
      ...oldBounds, items: [item], record_ids: [raw.id], cutoff: item.t_end, omitted_record_ids: [], summary: item.description,
    } });
    const today = store.dayView(date, { now: midnight + 2 * hour });
    expect(today?.detail.items.map((entry: ReviewItem) => entry.id)).toEqual([item.id]);
    expect(today?.detail.summary).toBeNull();
    const deps = { db: ctx.db, llm: { complete: () => { throw Error("A clock change must not require a model."); } } };
    const later = localDayStartAt(midnight, 2);
    expect(await dayStep(deps, store, date, later)).toEqual({ ok: true, calls: 0 });
    expect(store.dayView(date, { now: later })?.detail.items.map((entry: ReviewItem) => entry.id)).toEqual([item.id]);
    const projected = new Projection(ctx.db, later).pull("synthetic-viewer", { cursor: 0 });
    const change = projected.changes.find(change => change.kind === "day" && change.id === date);
    expect(change?.data).toMatchObject({ detail: { summary: null, items: [expect.objectContaining({ id: raw.id })] } });
    expect(ctx.db.delete(raw.id)).toBe(true);
    expect(store.dayView(date, { now: later })?.detail?.items ?? []).toEqual([]);
  } finally { ctx.cleanup(); }
});

test.skipIf(process.platform !== "darwin")("a running unpinned Mac process follows the system zone while an explicit zone stays fixed", () => {
  const dir = mkdtempSync(join(tmpdir(), "tacit-zone-"));
  try {
    const zones = join(dir, "zoneinfo", "Asia");
    mkdirSync(zones, { recursive: true });
    writeFileSync(join(zones, "Taipei"), "UTC+8");
    writeFileSync(join(zones, "Tokyo"), "UTC+09");
    const link = join(dir, "localtime");
    const module = new URL("../src/hub-json.ts", import.meta.url).href;
    const script = `
      import { renameSync, symlinkSync } from "node:fs";
      import { followMacSystemTimezone, timezoneStatus } from ${JSON.stringify(module)};
      const stop = followMacSystemTimezone(${JSON.stringify(dir)}, ${JSON.stringify(link)}, 40);
      const at = new Date("2026-12-03T15:30:00Z");
      const dateBefore = at.getDate();
      symlinkSync(${JSON.stringify(join(zones, "Tokyo"))}, ${JSON.stringify(link + ".next")});
      renameSync(${JSON.stringify(link + ".next")}, ${JSON.stringify(link)});
      const until = Date.now() + 1600;
      while (at.getDate() === 3 && Date.now() < until) await Bun.sleep(25);
      const status = timezoneStatus({ dataDir: ${JSON.stringify(dir)} });
      console.log(JSON.stringify([dateBefore, at.getDate(), status.current, status.source]));
      stop();
    `;
    for (const pinned of [false, true]) {
      rmSync(link, { force: true });
      symlinkSync(join(zones, "Taipei"), link);
      const env = { ...process.env, RA_HUB_MODE: "mac" };
      if (pinned) Object.assign(env, { TZ: "Asia/Taipei" });
      else Reflect.deleteProperty(env, "TZ");
      const proc = Bun.spawnSync([process.execPath, "-e", script], { env });
      expect(proc.exitCode, proc.stderr.toString()).toBe(0);
      expect(JSON.parse(proc.stdout.toString())).toEqual(pinned
        ? [3, 3, "Asia/Taipei", "env"] : [3, 4, "Asia/Tokyo", "unset"]);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
