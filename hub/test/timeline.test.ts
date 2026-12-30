import { expect, spyOn, test } from "bun:test";
import { setTimeZone } from "bun:jsc";
import { toLocalIso } from "../../packages/record/index.ts";
import type { DraftItem, ReviewItem } from "../src/distill/day-review.ts";
import actions from "../../schema/fixtures/timeline-segment-actions.json";
import { segmentTarget } from "../src/distill/segment-target.ts";
import { operationAccess, type DeviceRole } from "../src/devices/permissions.ts";
import appIcons from "../../schema/fixtures/timeline-app-icons.json";
import { DistillStore } from "../src/distill/store.ts";
import { localDateString, localDayStartAt } from "../src/local-date.ts";
import { Projection } from "../src/devices/projection.ts";
import { startServer } from "../src/server.ts";
import { fixture, setup } from "./helpers.ts";

const day = "2026-06-18", previousDay = "2026-06-17", midnight = Date.parse(`${day}T00:00:00`);
const at = (minutes: number) => toLocalIso(midnight + minutes * 60_000);

function segment(id: string, recordIds: string[], project: string | null = "trail", start = 0): ReviewItem {
  return {
    id, title: "校对步道地图", description: "核对石桥到林场的路线。", t_start: at(start), t_end: at(start + 4),
    active_seconds: 240, sources: ["manual.note"], apps: [{ source: "manual.note", app: null }], record_ids: recordIds, devices: ["mac"],
    project_id: project, evidence: [],
  };
}

test("live and historical drafts resolve all devices in one read and refresh them on the next visit", () => {
  const ctx = setup();
  try {
    const store = new DistillStore(ctx.db);
    const notes = ["win", "phone-2", "mac", "mac"].map((device, i) => fixture({
      device, source: "manual.note", body: "Seedling batch " + i, t_start: at(60 + i * 30),
    }));
    expect(ctx.db.ingest(notes).accepted).toBe(notes.length);
    const sql = ctx.db.db, lookups = spyOn(store, "recordDevices");
    const read = (historicalDrafts: boolean) => {
      lookups.mockClear();
      const drafts = store.dayView(day, { now: Date.parse(at(historicalDrafts ? 1500 : 300)), historicalDrafts })!.drafts as DraftItem[];
      expect(drafts).toHaveLength(4);
      expect(lookups).not.toHaveBeenCalled();
      for (const draft of drafts) expect(draft.devices).toEqual(store.recordDevices(draft.record_ids));
      return drafts.find(draft => draft.record_ids.includes(notes[0]!.id))!.devices;
    };
    try {
      expect(read(false)).toEqual(["win"]);
      sql.prepare("UPDATE records SET device = ? WHERE id = ?").run("laptop", notes[0]!.id);
      expect(read(false)).toEqual(["laptop"]);
      expect(read(true)).toEqual(["laptop"]);
    } finally { lookups.mockRestore(); }
  } finally { ctx.cleanup(); }
});

test("reading a day resolves devices in bulk in the same order as SQLite, including missing and duplicate members", () => {
  const ctx = setup();
  try {
    const store = new DistillStore(ctx.db);
    const notes = ["win", "mac", "mac", "phone-2"].map((device, i) => fixture({
      device, source: "manual.note", body: "Route " + i, t_start: at(i),
    }));
    expect(ctx.db.ingest(notes).accepted).toBe(notes.length);
    const ids = notes.map(note => note.id), missing = fixture().id;
    const groups = [[...ids, ids[0]!, missing], [ids[2]!, ids[1]!], [missing], []];
    const expected = groups.map(group => store.recordDevices(group));
    const lookups = spyOn(store, "recordDevices");
    const rows = store.readingItems(groups.map((group, i) => segment(String(i), group)));
    expect(rows.map(r => r.devices)).toEqual(expected);
    expect(lookups).not.toHaveBeenCalled();
  } finally { ctx.cleanup(); }
});

function timelineFixture() {
  const ctx = setup();
  const store = new DistillStore(ctx.db);
  const server = startServer({ db: ctx.db, token: ctx.config.token, agentToken: ctx.config.agentToken, port: 0 });
  const send = (path: string, method = "GET", body?: unknown, token = ctx.config.token) => fetch(`http://127.0.0.1:${server.port}${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { ...ctx, store, send, async cleanup() { await server.stop(true); ctx.cleanup(); } };
}

test("timeline project links do not load facts for a confirmed project", () => {
  const ctx = setup();
  const store = new DistillStore(ctx.db);
  try {
    const note = fixture({ source: "manual.note", t_start: at(30) });
    expect(ctx.db.ingest([note]).accepted).toBe(1);
    store.upsertProject({ id: "trail", name: "Trail", confirmed: 1, keys: { repos: [], hosts: [], chats: [] } });
    store.upsertDay({ date: day, detail: { items: [{ ...segment("garden-work", [note.id]),
      evidence: [{ id: note.id, at: note.t_start, source: note.source, title: note.title }] }] } });
    const facts = spyOn(DistillStore.prototype, "facts");
    try {
      const page = new Projection(ctx.db, midnight).read("timeline.query", { project_id: "trail" }, 65536, true);
      expect(page).toMatchObject({ days: [{ items: [{ project_id: "trail" }] }] });
      expect(facts).not.toHaveBeenCalled();
    } finally { facts.mockRestore(); }
  } finally { ctx.cleanup(); }
});

test("locate a saved segment by its evidence after the hub moves across a midnight boundary", async () => {
  const ctx = timelineFixture();
  try {
    const raw = fixture({ source: "manual.note", t_start: at(30) });
    expect(ctx.db.ingest([raw]).accepted).toBe(1);
    const saved = segment("garden-work", [raw.id], null, 30);
    ctx.store.upsertDay({ date: previousDay, detail: { items: [saved] } });
    expect(await (await ctx.send(`/v1/timeline/record/${raw.id}`)).json())
      .toEqual({ date: previousDay, segment_id: saved.id });
  } finally { await ctx.cleanup(); }
});

test("a manual edit on a historical duplicate follows the same occurrence through both dates and search", async () => {
  const ctx = timelineFixture();
  try {
    const raw = fixture({ source: "manual.note", t_start: at(30) });
    ctx.db.ingest([raw]);
    const saved = { ...segment("garden-work", [raw.id], null, 30),
      evidence: [{ id: raw.id, at: raw.t_start, source: raw.source, title: raw.title }] };
    const other = { ...saved, t_start: at(40), id: "later" };
    ctx.store.upsertDay({ date: previousDay, detail: { items: [saved, other] } });
    ctx.store.upsertDay({ date: day, detail: { items: [{ ...saved, t_start: new Date(saved.t_start).toISOString() }] } });
    // Older versions could save a user's only edit on either copy.
    ctx.store.setState("timeline_corrections:" + day, { [saved.id]: { record_ids: [raw.id], description: "Checked the northern gate." } });
    const read = async (date: string) => (await (await ctx.send(`/v1/days/${date}`)).json()).detail.items;
    for (const date of [previousDay, day]) expect((await read(date))[0].description).toBe("Checked the northern gate.");
    expect((await read(previousDay))[1].description).toBe(other.description);
    expect((await (await ctx.send("/v1/timeline?q=northern")).json()).days.map((row: { date: string }) => row.date))
      .toEqual([day, previousDay]);
    expect(await (await ctx.send(`/v1/timeline/record/${raw.id}`)).json()).toEqual({ date: previousDay, segment_id: saved.id });
    for (const date of [previousDay, day]) {
      const description = "Verified the gate on " + date;
      expect((await ctx.send(`/v1/days/${date}/segments/${saved.id}`, "PATCH", { description })).status).toBe(200);
      for (const owner of [previousDay, day]) expect((await read(owner))[0].description).toBe(description);
    }
    const privateContext = fixture({ source: "manual.note", t_start: at(32), sensitivity: "private" });
    ctx.db.ingest([privateContext]);
    ctx.store.upsertDay({ date: day, detail: { record_ids: [raw.id, privateContext.id], items: [saved] } });
    // A later change in the source page's visibility withdraws only its inherited edit.
    expect((await read(previousDay))[0].description).toBe("Verified the gate on " + previousDay);
    expect((await read(day))[0].description).toBe("Verified the gate on " + day);
  } finally { await ctx.cleanup(); }
});

test("one calendar response places saved segments, trusted headings and raw records in the viewer month", async () => {
  const ctx = timelineFixture();
  try {
    const raw = fixture({ source: "manual.note", t_start: "2026-12-03T23:30:00+08:00" });
    ctx.db.ingest([raw]);
    const moved = { ...segment("docks", []), t_start: "2026-11-30T23:40:00+08:00" };
    ctx.store.upsertDay({ date: "2026-11-30", detail: { items: [moved] } });
    ctx.store.upsertDay({ date: "2026-12-09", detail: { summary: "Dock closed.", items: [],
      day_start: "2026-12-09T00:00:00+09:00", day_end: "2026-12-10T00:00:00+09:00" } });
    ctx.store.upsertDay({ date: "2026-12-10", detail: { summary: "Unknown day bounds.", items: [] } });
    const calendar = (zone: string) => ctx.send("/v1/days/active?month=2026-12&time_zone=" + encodeURIComponent(zone));
    expect(await (await calendar("Asia/Tokyo")).json()).toEqual({ month: "2026-12", time_zone: "Asia/Tokyo",
      dates: ["2026-12-01", "2026-12-04", "2026-12-09"] });
    expect((await (await calendar("Asia/Taipei")).json()).dates).toEqual(["2026-12-03"]);
    expect((await calendar("Unknown/Place")).status).toBe(400);
    // Samoa and American Samoa have the same midnight but label it one date apart.
    ctx.store.upsertDay({ date: "2026-11-30", detail: { summary: "Reopened the greenhouse.", items: [],
      day_start: "2026-11-30T00:00:00-11:00", day_end: "2026-12-01T00:00:00-11:00" } });
    expect((await (await calendar("Pacific/Apia")).json()).dates).toContain("2026-12-01");
  } finally { await ctx.cleanup(); }
});

test("the paired calendar includes the middle viewer date of a 25-hour hub day", () => {
  const previous = Intl.DateTimeFormat().resolvedOptions().timeZone;
  setTimeZone("America/St_Johns");
  const ctx = setup();
  try {
    // From 23:30 on October 31 through 00:30 on November 2 in Buenos Aires.
    const now = Date.parse("2026-11-02T03:25:00Z");
    const audio = fixture({ source: "mac.audio", kind: "span", t_start: "2026-11-01T02:15:00Z", t_end: "2026-11-01T15:15:00Z",
      body: "[15:10:00] 我：温室的卷帘已经收好。" });
    expect(ctx.db.ingest([audio, fixture({ t_start: "2026-11-02T03:10:00Z" })]).accepted).toBe(2);
    const store = new DistillStore(ctx.db);
    store.upsertDay({ date: "2026-11-01", detail: { items: [], cutoff: "2026-11-01T15:00:00Z" } });
    expect(store.dayView("2026-11-01", { now })?.drafts).toMatchObject([{ record_ids: [audio.id] }]);
    const params = { month: "2026-11", time_zone: "America/Argentina/Buenos_Aires" };
    for (const admin of [false, true]) {
      expect(new Projection(ctx.db, now).read("days.active", params, 1_000_000, admin))
        .toMatchObject({ dates: ["2026-11-01", "2026-11-02"] });
    }
  } finally {
    ctx.cleanup();
    setTimeZone(previous);
  }
});

test("day and project reads recover app names from records cited in an old review", async () => {
  const ctx = timelineFixture();
  try {
    const cases = appIcons.cases.filter(row => ["helper-without-bundle", "unidentified-window", "browser-from-another-computer"].includes(row.id));
    const records = cases.map(row => fixture({ source: row.source, kind: "span", t_start: at(10), t_end: at(11),
      context: { app: row.app }, title: `${row.name ?? "unknown"} · Greenhouse layout` }));
    expect(ctx.db.ingest(records).accepted).toBe(3);
    ctx.store.upsertDay({ date: day, detail: { items: [{ ...segment("planting", records.map(row => row.id)),
      evidence: records.map(row => ({ id: row.id, source: row.source, at: row.t_start, title: "Legacy excerpt" })),
    }] } });
    const expected = cases.map(row => ({ source: row.source, app: row.app, ...(row.name ? { name: row.name } : {}) }));
    const projected = await (await ctx.send(`/v1/days/${day}`)).json();
    expect(projected.detail.items[0].apps).toEqual(expected);
    const project = await (await ctx.send("/v1/timeline?project_id=trail")).json();
    expect(project.days[0].items[0].apps).toEqual(expected);
  } finally { await ctx.cleanup(); }
});

test("时间线按项目和搜索词分页，按记录编号定位跨午夜段或全天原文", async () => {
  const ctx = timelineFixture();
  try {
    const crosses = fixture({ source: "mac.audio", kind: "span", t_start: at(-2), t_end: at(2) });
    const older = fixture({ t_start: at(-70) });
    const raw = fixture({ t_start: at(-60) });
    expect(ctx.db.ingest([crosses,older,raw]).accepted).toBe(3);
    const newer = { ...segment("segment-new", [crosses.id]),
      active_intervals: [{ start: new Date(at(0)).toISOString(), end: new Date(at(4)).toISOString() }] };
    const earlier = segment("segment-old", [older.id], "trail", -70);
    ctx.store.upsertDay({ date: day, detail: { items: [newer, segment("other", [crosses.id], "garden", 20)] } });
    ctx.store.upsertDay({ date: previousDay, detail: { items: [earlier, { id: "old-diary", title: "旧回顾" }], omitted_record_ids: [raw.id] } });

    const project = "/v1/timeline?project_id=trail&limit=1";
    expect(await (await ctx.send(project)).json()).toEqual({ days: [{ date: day, items: [newer] }], next_cursor: day });
    expect(await (await ctx.send(`${project}&before=${day}`)).json()).toEqual({ days: [{ date: previousDay, items: [earlier] }], next_cursor: null });
    const query = (text: string) => `/v1/timeline?q=${encodeURIComponent(text)}`;
    const matches = await (await ctx.send(query("路线 地图"))).json();
    expect(matches.days.map((row: {date: string}) => row.date)).toEqual([day, previousDay]);
    expect(await (await ctx.send(query("旧回顾"))).json()).toEqual({ days: [], next_cursor: null });
    expect(await (await ctx.send(`/v1/timeline/record/${crosses.id}`)).json()).toEqual({ date: day, segment_id: newer.id });
    expect(await (await ctx.send(`/v1/timeline/record/${raw.id}`)).json()).toEqual({ date: previousDay, segment_id: null });
    expect((await ctx.send(project, "GET", undefined, ctx.config.agentToken)).status).toBe(403);
    const rawDay = await (await ctx.send(`/v1/days/${previousDay}`)).json();
    expect(rawDay.detail.omitted_record_ids).toEqual([raw.id]);
    const mcp = await (await ctx.send(`/v1/agent/get?tool=codex&id=${previousDay}&level=detail`, "GET", undefined, ctx.config.agentToken)).json();
    expect(mcp.item.detail.items[0]).not.toHaveProperty("record_ids");
    expect(mcp.item.detail).not.toHaveProperty("omitted_record_ids");
  } finally { await ctx.cleanup(); }
});

test("时间线按引用原文的事项归属跨天分页，事项可无项目且与其他筛选互斥", async () => {
  const ctx = timelineFixture();
  try {
    ctx.store.upsertThread({ id: "route", title: "核对入口路线", status: "active" });
    ctx.store.upsertThread({ id: "sign", title: "更新指示牌", status: "active" });
    const updates = [
      { id: "route-today", thread: "route", start: 10 },
      { id: "sign-today", thread: "sign", start: 20 },
      { id: "sign-yesterday", thread: "sign", start: -35 },
      { id: "route-earlier", thread: "route", start: -1470 },
    ].map(({ id, thread, start }) => {
      const raw = fixture({ source: "manual.note", t_start: at(start), title: "合成步道笔记", body: "记录步道入口的标记。" });
      expect(ctx.db.ingest([raw]).accepted).toBe(1);
      ctx.store.createFrame({ id, key: "trail", record_ids: [raw.id], t_start_ms: Date.parse(raw.t_start),
        t_end_ms: Date.parse(raw.t_start), chars: 1, private: 0, status: "new" });
      ctx.store.assign(id, thread, "user", 1);
      return { ...segment(id, [raw.id], null, start),
        evidence: [{ id: raw.id, at: raw.t_start, source: raw.source, title: raw.title }] };
    });
    const earlierDay = "2026-06-16";
    ctx.store.upsertDay({ date: day, detail: { items: updates.slice(0, 2) } });
    ctx.store.upsertDay({ date: previousDay, detail: { items: [updates[2]] } });
    ctx.store.upsertDay({ date: earlierDay, detail: { items: [updates[3]] } });

    const path = "/v1/timeline?thread_id=route&limit=1";
    expect(await (await ctx.send(path)).json()).toEqual({
      days: [{ date: day, items: [{ ...updates[0], thread_id: "route" }] }], next_cursor: day,
    });
    expect(await (await ctx.send(`${path}&before=${day}`)).json()).toEqual({
      days: [{ date: earlierDay, items: [{ ...updates[3], thread_id: "route" }] }], next_cursor: null,
    });
    for (const filters of ["thread_id=route&project_id=trail", "thread_id=route&q=route",
      "project_id=trail&q=route", "thread_id=route&q=", "thread_id=", `thread_id=${"a".repeat(129)}`]) {
      expect((await ctx.send(`/v1/timeline?${filters}`)).status).toBe(400);
    }
  } finally { await ctx.cleanup(); }
});

test("段描述修正跨重整保留，整段确认按成员原子删除并清除跨日结果和修正", async () => {
  const ctx = timelineFixture();
  try {
    const records = Array.from({ length: 101 }, () => fixture({ source: "mac.audio", kind: "span", t_start: at(-2), t_end: at(2) }));
    const device = "android-abcd2345";
    records[0] = { ...records[0]!, device, source: "android.audio" };
    ctx.db.db.prepare("INSERT INTO devices(id,name,platform,public_key,paired_at,last_seen) VALUES(?, '测试手机', 'android', ?, ?, ?)").run(device, Buffer.alloc(32), at(0), at(0));
    const unaffected = fixture({ t_start: at(-30) });
    expect(ctx.db.ingest([...records,unaffected]).accepted).toBe(102);
    const ids = records.map(record => record.id), item = segment("segment:trail", ids);
    ctx.store.upsertDay({ date: day, detail: { items: [item] } });
    ctx.store.upsertDay({ date: previousDay, detail: { items: [segment("earlier", [ids[0]!], "trail", -2)] } });
    const path = `/v1/days/${day}/segments/${encodeURIComponent(item.id)}`;
    const corrected = "把东侧的石桥标为绕行起点。";
    expect((await (await ctx.send(path, "PATCH", { description: corrected })).json()).item.description).toBe(corrected);
    ctx.store.upsertDay({ date: day, detail: { items: [{ ...item, description: "重新整理的地图。" }] } });
    expect((await (await ctx.send(`/v1/days/${day}`)).json()).detail.items[0].description).toBe(corrected);
    expect((await (await ctx.send(`/v1/timeline?q=${encodeURIComponent("绕行")}`)).json()).days[0].items[0].description).toBe(corrected);
    expect(ctx.db.get(ids[0]!)?.body).toBe(records[0]!.body);

    expect((await ctx.send(path, "DELETE", { record_ids: ids.slice(1) })).status).toBe(409);
    expect(ctx.db.get(ids[0]!)).not.toBeNull();
    expect(await (await ctx.send(path, "DELETE", { record_ids: ids })).json()).toEqual({ deleted: records.length });
    expect(ctx.db.deviceChanges(device, 0).changes).toMatchObject([{ kind: "delete", id: ids[0] }]);
    expect(records.every(record => ctx.db.get(record.id) === null)).toBe(true);
    expect(ctx.db.get(unaffected.id)).not.toBeNull();
    expect(ctx.store.day(day)?.detail).toBeNull();
    expect(ctx.store.day(previousDay)?.detail).toBeNull();
    expect(ctx.store.getState(`timeline_corrections:${day}`)).toBeNull();
  } finally { await ctx.cleanup(); }
});

test("项目带入预览沿用会话带入筛选，读取预览不写 Agent 审计", async () => {
  const ctx = timelineFixture();
  try {
    const now = Date.now(), working = { project_id: "trail", domain: "work" as const, title: "绘制地图", brief: "补齐了步道图例。" };
    ctx.store.upsertProject({ id: "trail", name: "青石步道", keys: { repos: ["/tmp/trail"], hosts: [], chats: [] } });
    ctx.store.upsertThread({ ...working, id: "active", status: "active", last_ms: now });
    ctx.store.upsertThread({ ...working, id: "recent", status: "paused", last_ms: now - 60_000 });
    ctx.store.upsertThread({ ...working, id: "old", status: "paused", last_ms: now - 4 * 86_400_000 });
    ctx.store.upsertThread({ ...working, id: "life", status: "active", last_ms: now, domain: "life" });
    const data = await (await ctx.send("/v1/projects/trail/context")).json();
    expect(data.threads.map((thread: {id: string}) => thread.id)).toEqual(["active", "recent"]);
    expect(ctx.db.db.prepare("SELECT count(*) AS n FROM agent_reads").get()).toEqual({ n: 0 });
  } finally { await ctx.cleanup(); }
});

test("旧回顾隐藏采集占位，来源和事项归属取自实际引用，省略记录仍能定位到原文", async () => {
  const ctx = timelineFixture();
  try {
    const raw = fixture({ source: "codex.session", source_ref: "synthetic-route", t_start: at(10), body: "[我] 入口改到北门。",
      context: { app: "org.example.writer" } });
    const window = fixture({ t_start: at(20), title: "合成窗口", context: { app: "org.example.music" } });
    expect(ctx.db.ingest([raw, window]).accepted).toBe(2);
    ctx.store.upsertProject({ id: "trail", name: "合成步道", keys: { repos: [], hosts: [], chats: [] } });
    ctx.store.upsertThread({ id: "route-thread", title: "入口路线", status: "active", project_id: "trail" });
    ctx.store.createFrame({ id: "route-frame", key: "route", record_ids: [raw.id], t_start_ms: Date.parse(raw.t_start),
      t_end_ms: Date.parse(raw.t_start), chars: 1, private: 0, status: "new" });
    ctx.store.assign("route-frame", "route-thread", "user", 1);
    const actual = { ...segment("route", [raw.id, window.id], "trail", 10),
      evidence: [{ id: raw.id, at: raw.t_start, source: raw.source, title: raw.title }],
      apps: [{ source: "mac.screen", app: "org.example.music" }], sources: ["mac.screen"] };
    const capture = { ...segment("capture", [window.id], "trail", 20), title: "Codex 会话", description: "有 Codex 会话记录。" };
    ctx.store.upsertDay({ date: day, brief: capture.title, detail: { summary: capture.title, items: [actual, capture] } });
    const projected = await (await ctx.send(`/v1/days/${day}`)).json();
    expect(projected.detail.summary).toBe(actual.title);
    expect(projected.detail.items).toHaveLength(1);
    expect(projected.detail.items[0]).toMatchObject({ thread_id: "route-thread",
      sources: [raw.source], apps: [{ source: raw.source, app: "org.example.writer" }] });
    expect(projected.detail.omitted_record_ids).toEqual([]); // 原文已由另一条可见段包含，不能标成遗漏。
    expect((await (await ctx.send("/v1/timeline?project_id=trail")).json()).days[0].items).toHaveLength(1);
    expect((await (await ctx.send(`/v1/records/${window.id}`)).json()).id).toBe(window.id);

    ctx.store.upsertDay({ date: day, detail: { summary: "Codex 会话", items: [capture] } });
    const onlyCapture = await (await ctx.send(`/v1/days/${day}`)).json();
    expect(onlyCapture.detail).toMatchObject({ summary: null, items: [], omitted_record_ids: [window.id] });
    expect(await (await ctx.send(`/v1/timeline/record/${window.id}`)).json()).toEqual({ date: day, segment_id: null });
    expect(await (await ctx.send("/v1/timeline?q=Codex")).json()).toEqual({ days: [], next_cursor: null });
    // 用户对描述的有效修正优先；无需重写正式历史。
    expect((await ctx.send(`/v1/days/${day}/segments/capture`, "PATCH", { description: "决定保留北门的绕行路线。" })).status).toBe(200);
    expect((await (await ctx.send(`/v1/days/${day}`)).json()).detail.items[0].description).toBe("决定保留北门的绕行路线。");
    expect(ctx.store.day(day)?.detail.items[0].description).toBe(capture.description);
  } finally { await ctx.cleanup(); }
});

test("阅读投影保留本地午夜 24:00 的时间轴结束边界", async () => {
  const ctx = timelineFixture();
  try {
    const item = { ...segment("midnight", [], "trail", 23 * 60 + 50), t_end: at(24 * 60) };
    ctx.store.upsertDay({ date: day, detail: { items: [item] } });
    const response = await (await ctx.send(`/v1/days/${day}`)).json();
    expect(response.detail.timeline).toEqual([{ start: "23:50", end: "24:00", text: item.title }]);
  } finally { await ctx.cleanup(); }
});

test("旧窗口占位不出现在当天、项目或搜索正文，原文仍在全天记录中", async () => {
  const ctx = timelineFixture();
  try {
    const rows = ["远程工具 · 无标题", "会话工具 · No"].map((title, i) =>
      fixture({ title, t_start: at(12 * 60 + i), context: { app: `org.example.capture${i}` } }));
    expect(ctx.db.ingest(rows).accepted).toBe(2);
    const items = rows.map((raw, i) => ({ ...segment(`window-${i}`, [raw.id], "trail", 12 * 60 + i),
      title: raw.title, description: "有前台窗口记录。", sources: [raw.source],
      evidence: [{ id: raw.id, at: raw.t_start, source: raw.source, title: raw.title }] }));
    ctx.store.upsertDay({ date: day, detail: { summary: items[0]!.title, items } });
    const result = await (await ctx.send(`/v1/days/${day}`)).json();
    expect(result.detail).toMatchObject({ summary: null, items: [] });
    expect(result.detail.omitted_record_ids).toEqual(rows.map(row => row.id));
    for (const suffix of ["project_id=trail", `q=${encodeURIComponent("窗口")}`])
      expect((await (await ctx.send(`/v1/timeline?${suffix}`)).json()).days).toEqual([]);
    for (const row of rows) {
      expect((await (await ctx.send(`/v1/records/${row.id}`)).json()).id).toBe(row.id);
      expect(await (await ctx.send(`/v1/timeline/record/${row.id}`)).json()).toEqual({ date: day, segment_id: null });
    }
  } finally { await ctx.cleanup(); }
});

test("按月查询活跃日期支持原始记录、整理段、跨月边界与非法参数校验", async () => {
  const ctx = timelineFixture();
  try {
    const localMs = (year: number, month: number, dayNum: number, h = 0, m = 0, s = 0, ms = 0) =>
      new Date(year, month - 1, dayNum, h, m, s, ms).getTime();

    const mayEnd = fixture({ t_start: toLocalIso(localMs(2026, 5, 31, 23, 59, 59, 999)) });
    const juneStart = fixture({ t_start: toLocalIso(localMs(2026, 6, 1, 0, 0, 0, 0)) });
    const juneRawOnly = fixture({ t_start: toLocalIso(localMs(2026, 6, 5, 14, 30)) });
    const juneDeleted = fixture({ t_start: toLocalIso(localMs(2026, 6, 7, 9, 0)) });
    const juneEnd = fixture({ t_start: toLocalIso(localMs(2026, 6, 30, 23, 59, 59, 999)) });
    const julyStart = fixture({ t_start: toLocalIso(localMs(2026, 7, 1, 0, 0, 0, 0)) });
    const leapDay = fixture({ t_start: toLocalIso(localMs(2024, 2, 29, 12, 0)) });
    expect(ctx.db.ingest([mayEnd, juneStart, juneRawOnly, juneDeleted, juneEnd, julyStart, leapDay]).accepted).toBe(7);
    expect(ctx.db.delete(juneDeleted.id)).toBe(true);

    // 仅有整理段、仅有 summary、以及只有采集占位（无记录时不应入活跃日期）
    ctx.store.upsertDay({ date: "2026-06-10", detail: { items: [segment("seg-only", [], "trail", 10)] } });
    ctx.store.upsertDay({ date: "2026-06-12", detail: { summary: "整理了虚构项目的文档结构。", items: [] } });
    ctx.store.upsertDay({
      date: "2026-06-14",
      detail: { summary: "有前台窗口记录", items: [{ ...segment("capture-only", [], null, 10), description: "有前台窗口记录。" }] },
    });
    // 与 juneRawOnly 同一天也有整理段：结果应去重
    ctx.store.upsertDay({ date: "2026-06-05", detail: { items: [segment("dup-day", [juneRawOnly.id], "trail", 10)] } });
    // detail 为 NULL 的空记录天
    ctx.store.upsertDay({ date: "2026-06-15", detail: null });

    expect(await (await ctx.send("/v1/days/active?month=2026-05")).json()).toEqual({
      month: "2026-05",
      dates: ["2026-05-31"],
    });
    expect(await (await ctx.send("/v1/days/active?month=2026-06")).json()).toEqual({
      month: "2026-06",
      dates: ["2026-06-01", "2026-06-05", "2026-06-10", "2026-06-12", "2026-06-30"],
    });
    expect(await (await ctx.send("/v1/days/active?month=2026-07")).json()).toEqual({
      month: "2026-07",
      dates: ["2026-07-01"],
    });
    expect(await (await ctx.send("/v1/days/active?month=2026-08")).json()).toEqual({
      month: "2026-08",
      dates: [],
    });
    expect(await (await ctx.send("/v1/days/active?month=2024-02")).json()).toEqual({
      month: "2024-02",
      dates: ["2024-02-29"],
    });

    for (const bad of [
      "/v1/days/active",
      "/v1/days/active?month=",
      "/v1/days/active?month=2026-00",
      "/v1/days/active?month=2026-13",
      "/v1/days/active?month=2026-6",
      "/v1/days/active?month=2026-06-01",
      "/v1/days/active?month=0000-01",
      "/v1/days/active?month=not-a-month",
    ]) {
      expect((await ctx.send(bad)).status).toBe(400);
    }
    expect((await ctx.send("/v1/days/active?month=2026-06", "GET", undefined, ctx.config.agentToken)).status).toBe(403);
  } finally { await ctx.cleanup(); }
});

for (const sample of actions.confirmation) {
  test(`segment confirmation fixture: ${sample.id}`, () => {
    const ctx = setup();
    try {
      const store = new DistillStore(ctx.db);
      const items = sample.current.map(row => ({ ...segment(row.id, row.record_ids), ...row }));
      store.dayView = () => ({
        detail: { items: items.filter(row => row.kind === "formal") },
        drafts: items.filter(row => row.kind !== "formal").map(item => ({
          ...item, excerpt: "校验苗圃标签。", ...(item.kind === "late" ? { late: true } : {}),
        })),
      });
      const { id, t_start, record_ids } = sample.confirm;
      const result = segmentTarget(store, sample.date, id, { start: Date.parse(t_start), members: new Set(record_ids) }, {}, "edit");
      expect(!result ? 404 : "changed" in result ? 409 : 200).toBe(sample.status);
      if (sample.id === "live_draft_shadows_same_id") expect(result).toMatchObject({ item: { excerpt: "校验苗圃标签。" } });
    } finally { ctx.cleanup(); }
  });
}

for (const sample of actions.correction_read) {
  test(`segment correction fixture: ${sample.id}`, () => {
    const ctx = setup();
    try {
      const store = new DistillStore(ctx.db);
      const date = "2026-12-09";
      const items = sample.items.map(({ kind: _fixtureKind, ...row }) => ({ ...segment(row.id, row.record_ids), ...row }));
      const records = [...new Set(items.flatMap(row => row.record_ids))].map(id =>
        fixture({ id, source: "manual.note", t_start: items[0]!.t_start, body: "检查了虚构苗圃的标签。" }));
      expect(ctx.db.ingest(records).accepted).toBe(records.length);
      store.upsertDay({ date, detail: { items } });
      store.setState("timeline_corrections:" + date, sample.edits);
      for (const id of sample.private_record_ids ?? []) expect(ctx.db.ingest([
        fixture({ source: "manual.correction", corrects: id, sensitivity: "private", body: "虚构私密改写。" }),
      ]).accepted).toBe(1);
      for (const id of sample.deleted_record_ids ?? []) expect(ctx.db.delete(id)).toBe(true);
      const displayed = store.correctedTimelineItems(date, items);
      expect(displayed.map((item, i) => item.description === items[i]!.description ? null : item.description)).toEqual(sample.expected);
      expect(store.getState("timeline_corrections:" + date)).toEqual(
        sample.private_record_ids?.length || sample.deleted_record_ids?.length ? null : sample.edits);
    } finally { ctx.cleanup(); }
  });
}

test("segment role fixtures limit shared edits to admins", () => {
  for (const { role, correct, delete: deletion } of actions.permissions) {
    expect(operationAccess(role as DeviceRole, "segment.correct") === "allow" ? 200 : 403).toBe(correct);
    expect(operationAccess(role as DeviceRole, "segment.delete") === "allow" ? 200 : 403).toBe(deletion);
  }
});

test("HTTP checks a live draft again after a late arrival and deletes only current members", async () => {
  const ctx = timelineFixture();
  try {
    // A historical day is stable even when run at midnight.
    const start = localDayStartAt(Date.now(), -1), past = localDateString(start);
    const batch = (offset: number, key: string) => fixture({ source: "codex.session", source_ref: `fictional-${key}#${offset}`,
      kind: "span", title: "苗圃地图", body: "[我] 已经核对西侧的苗圃标签并留了记录。",
      t_start: toLocalIso(start + offset * 60_000), t_end: toLocalIso(start + (offset + 1) * 60_000) });
    const first = batch(480, "nursery"), late = batch(482, "nursery"), independent = batch(610, "rail");
    expect(ctx.db.ingest([first, independent]).accepted).toBe(2);
    const read = async (): Promise<DraftItem[]> => (await (await ctx.send(`/v1/days/${past}`)).json()).drafts;
    const initial = (await read()).find(item => item.record_ids.includes(first.id))!;
    const path = `/v1/days/${past}/segments/${initial.id}`;
    const selection = (item: DraftItem) => ({ t_start: item.t_start, record_ids: item.record_ids });
    const description = "把西侧标签更新为已核对。";
    for (const [method, body] of [["PATCH", { description }], ["DELETE", { record_ids: initial.record_ids }]] as const) {
      expect((await ctx.send(path, method, body)).status).toBe(actions.result_shapes.stale_confirmation_status);
    }
    const response = await ctx.send(path, "PATCH", { ...selection(initial), description });
    expect(response.status).toBe(200);
    expect((await response.json()).item[actions.result_shapes.draft_description_field]).toBe(description);
    expect(ctx.db.get(first.id)?.body).toBe(first.body);
    expect(ctx.db.ingest([late]).accepted).toBe(1);
    const expanded = (await read()).find(item => item.record_ids.includes(first.id))!;
    expect(expanded.record_ids).toEqual([first.id, late.id]);
    expect(expanded.excerpt).toBe(description);
    for (const [method, body] of [["PATCH", { ...selection(initial), description: "另一句。" }], ["DELETE", selection(initial)]] as const) {
      expect((await ctx.send(path, method, body)).status).toBe(actions.result_shapes.stale_confirmation_status);
    }
    const deleteResponse = await ctx.send(path, "DELETE", selection(expanded));
    expect(deleteResponse.status).toBe(200);
    expect(await deleteResponse.json()).toEqual({ deleted: 2 });
    expect((await read()).map(item => item.record_ids)).toEqual([[independent.id]]);
    expect(ctx.db.db.prepare("SELECT id FROM tombstones WHERE id IN (?,?)").all(first.id, late.id)).toHaveLength(2);
    expect(ctx.store.getState(`timeline_corrections:${past}`)).toBeNull();
    expect((await ctx.send(path, "DELETE", selection(expanded))).status).toBe(actions.result_shapes.gone_status);
  } finally { await ctx.cleanup(); }
});

test("简约时间线只连接同一会话的紧接进展，保留原段和等待空档", () => {
  const ctx = setup();
  const store = new DistillStore(ctx.db);
  try {
    const part = (minute: number, session: string, project = "trail") => {
      const raw = fixture({ source: "codex.session", source_ref: session + "#" + minute,
        t_start: at(minute), body: "[我] 校对步道地图。" });
      expect(ctx.db.ingest([raw]).accepted).toBe(1);
      return { ...segment("map-" + minute, [raw.id], project, minute),
        evidence: [{ id: raw.id, at: raw.t_start, source: raw.source, title: raw.title }] };
    };
    const first = part(10, "fictional-map");
    first.active_seconds = 0;
    first.t_end = first.t_start;
    first.evidence[0]!.at = at(70);
    const items = [first, part(60, "fictional-other"), part(75, "fictional-map"),
      part(89, "fictional-map"), part(94, "fictional-map", "garden"), part(109, "fictional-map", "garden")];
    store.upsertDay({ date: day, detail: { items } });
    const visible: ReviewItem[] = store.dayView(day, { now: midnight + 86400000 })!.detail.items;
    const key = visible[0]!.reading_group;
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    expect(visible.map(item => item.reading_group)).toEqual([key, undefined, key, key, undefined, undefined]);
    expect(visible[0]!.active_seconds).toBe(0);
    expect(JSON.stringify(store.day(day))).not.toContain("reading_group");
    expect(JSON.stringify(store.dayView(day, { agent: true }))).not.toContain("reading_group");
  } finally { ctx.cleanup(); }
});
