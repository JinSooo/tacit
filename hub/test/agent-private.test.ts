import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { toLocalIso, ulid, type RecordV1 } from "../../packages/record/index.ts";
import { currentNow } from "../src/now-status.ts";
import { AgentReads } from "../src/agent.ts";
import { setParticipantAlias } from "../src/conversation-participant-alias-write.ts";
import { dayStep, distillRound, type LLM } from "../src/distill/run.ts";
import type { LLMRequest } from "../src/llm/types.ts";
import { DistillStore } from "../src/distill/store.ts";
import { chatAliases } from "../src/chat-aliases.ts";
import { fixture, setup, weChatMessage } from "./helpers.ts";

let ctx: ReturnType<typeof setup>, reads: AgentReads, store: DistillStore;
beforeEach(() => { ctx = setup(); reads = new AgentReads(ctx.db); store = reads.store; });
afterEach(() => ctx.cleanup());

const cwd = "/synthetic/orchard", keyword = "opalmill";
const read = (kind: string, input: Record<string, string> = {}) =>
  reads.read(kind, new URLSearchParams({ tool: "privacy-test", ...input }));

function excludes(value: unknown, hidden: RecordV1[]) {
  const text = JSON.stringify(value);
  for (const record of hidden) {
    expect(text).not.toContain(record.id);
    expect(text).not.toContain(record.title);
    expect(text).not.toContain(record.body.slice(-10));
  }
}
function checkAudit(hidden: RecordV1[]) {
  const { reads: rows, next_cursor } = reads.audit(new URLSearchParams({ limit: "100" }));
  expect(rows.length).toBeGreaterThan(0);
  expect(next_cursor).toBeNull();
  for (const { result_ids, result_versions, args } of rows) {
    excludes([result_ids, result_versions, args.approximate_result_ids], hidden);
  }
}

function assign(thread: string, record: RecordV1) {
  const id = ulid(), ms = Date.parse(record.t_start);
  store.createFrame({ id, key: "manual:fixture", record_ids: [record.id], t_start_ms: ms, t_end_ms: ms,
    chars: record.body.length, private: Number(record.sensitivity === "private"), status: "new" });
  store.assign(id, thread, "user", 1);
}

test("private records never consume search pages, return content by ID, or supply audit results", () => {
  const note = (minute: number, extra: Partial<RecordV1> = {}) => fixture({ source: "manual.note",
    title: `Orchard sample ${minute}`, body: `${keyword} lantern sample-${minute}-end`,
    t_start: toLocalIso(new Date(2026, 3, 6, 10, minute)), ...extra });
  const visible = [note(1), note(3), note(5)];
  const root = note(2), secret = note(4, { sensitivity: "private" });
  const withdrawn = note(7, { source: "manual.correction", corrects: root.id, sensitivity: "private" });
  const inherited = note(8, { source: "manual.correction", corrects: secret.id });
  const hidden = [root, secret, note(6, { source: "mac.audio", sensitivity: "private" }),
    note(9, { source: "mac.wechat", sensitivity: "private" }), withdrawn, inherited];
  expect(ctx.db.ingest([...visible, ...hidden]).accepted).toBe(9);
  store.upsertProject({ id: "orchard", name: "Orchard", keys: { repos: [cwd], hosts: [], chats: [] } });
  store.upsertThread({ id: "t", project_id: "orchard", title: "Inspect trees", domain: "work", status: "active" });
  for (const record of [...visible, ...hidden.filter(r => !r.corrects)]) assign("t", record);
  const filters: Record<string, string>[] = [{ q: keyword }, { q: keyword, cwd },
    { from: "2026-04-06", to: "2026-04-06" }, { source: "manual.note" }];
  for (const filter of filters) {
    const page = (cursor?: string) => {
      const result = read("search", { ...filter, limit: "2", ...(cursor && { cursor }) });
      expect(result.status).toBe(200);
      excludes(result.body, hidden);
      return result.body as { next_cursor: string | null; records: { id: string }[] };
    };
    const first = page();
    expect(first.records.map(r => r.id)).toEqual(visible.slice(1).reverse().map(r => "v:" + r.id));
    expect(first.next_cursor).toBeTruthy();
    const second = page(first.next_cursor!);
    expect(second.records.map(r => r.id)).toEqual(["v:" + visible[0]!.id]);
    expect(second.next_cursor).toBeNull();
  }
  const approximate = read("search", { q: keyword + " lantern missing", cwd });
  excludes(approximate.body, hidden);
  expect(approximate.body).toMatchObject({ records: [], approximate_records: expect.arrayContaining(
    visible.map(r => expect.objectContaining({ id: "v:" + r.id }))) });
  for (const row of hidden) {
    const keys: Record<string, string>[] = [{ id: row.id }, { id: "v:" + row.id }, { id: row.corrects ?? row.id, version_id: row.id }];
    for (const key of keys) expect(read("get", { ...key, level: "detail" })).toEqual({ status: 200, body: { kind: "private_record" } });
  }
  expect(read("get", { id: ulid() }).status).toBe(404);
  expect(ctx.db.list(new URLSearchParams({ q: keyword, body: "1" })).records).toHaveLength(9);
  checkAudit(hidden);
});

test("participant matches follow transcript privacy, including aliases created while private", () => {
  const root = fixture({ source: "mac.audio", capture: { method: "asr" }, body: "对方1：虚构站台开门" });
  const edit = fixture({ source: "manual.correction", corrects: root.id, t_start: toLocalIso(Date.now()),
    title: "合成灯光记录", body: "对方1：虚构站台亮起橙色灯光", sensitivity: "private" });
  expect(ctx.db.ingest([root, edit]).accepted).toBe(2);
  expect(setParticipantAlias(ctx.db, { v: 1, record_id: root.id, revision_id: edit.id, line_index: 0,
    alias_revision: ulid(), expected_alias_revision: null, name: "合成沙鸥" }).status).toBe(200);
  const search = () => read("search", { q: "合成沙鸥" }).body;
  expect(search()).toMatchObject({ records: [] });
  expect(ctx.db.deleteMany([edit.id])).toBe(1);
  expect(ctx.db.list(new URLSearchParams({ q: "合成沙鸥" })).records[0]?.participant_match?.revision_id).toBe(root.id);
  expect(search()).toMatchObject({ records: [] });
  checkAudit([root, edit]);
});

test("stored day headings, chapters and segment handles cannot reveal withdrawn evidence", () => {
  const date = "2026-04-06";
  const open = fixture({ source: "manual.note", t_start: date + "T09:00:00+08:00", title: "Orchard", body: "Check the trees." });
  const secret = fixture({ source: "manual.note", t_start: date + "T10:00:00+08:00", title: "Hidden orchard entry",
    body: "Water the saffron seedlings.", sensitivity: "private" });
  expect(ctx.db.ingest([open, secret]).accepted).toBe(2);
  const segment = (r: RecordV1) => ({ id: r.id, title: r.title, description: r.body, t_start: r.t_start, t_end: r.t_start,
    active_seconds: 30, sources: [r.source], apps: [], record_ids: [r.id],
    evidence: [{ id: r.id, title: r.title, at: r.t_start, source: r.source }] });
  store.upsertDay({ date, brief: secret.body, detail: { summary: secret.body, timeline: [{ text: secret.title }],
    items: [segment(open), segment(secret)] } });
  const page = read("timeline", { from: date, to: date, limit: "1" });
  excludes(page, [secret]);
  expect(page.body).toMatchObject({ days: [{ segments: [{ title: open.title }] }], next_cursor: null });
  for (const level of ["brief", "detail", "evidence"]) excludes(read("get", { id: date, level }), [secret]);
  const direct = read("get", { id: "seg:" + date + ":" + secret.id });
  expect(direct.status).toBe(404);
  excludes(direct, [secret]);
  expect(read("get", { id: "seg:" + date + ":" + open.id }).body).toMatchObject({ evidence: [{ snippet: open.body }] });
  checkAudit([secret]);
});

test("a saved user fact can outlive its source visibility without exposing it through summaries or evidence", () => {
  const at = toLocalIso(Date.now() - 60_000);
  const open = fixture({ source: "manual.note", t_start: at, title: "Orchard tour", body: "Check the trees." });
  const original = fixture({ source: "manual.note", t_start: at, title: "Hidden orchard plan", body: "Water the saffron seedlings." });
  const edit = fixture({ source: "manual.correction", corrects: original.id, title: "Revised orchard plan",
    body: "Use the other greenhouse.", sensitivity: "private" });
  expect(ctx.db.ingest([open, original]).accepted).toBe(2);
  store.upsertProject({ id: "p", name: "Orchard", keys: { repos: [cwd], hosts: [], chats: [] } });
  store.upsertThread({ id: "t", status: "active", domain: "work", title: "Tour", project_id: "p" });
  for (const r of [open, original]) {
    assign("t", r);
    store.writeFact({ id: ulid(), origin: "user", thread_id: "t", project_id: "p", kind: "open", text: r.body,
      evidence: [r.id], valid_at: at, created_at: at });
  }
  expect(ctx.db.ingest([edit]).accepted).toBe(1);
  expect(store.facts("thread_id", "t")).toHaveLength(2);
  // The correction withdrew the digest, but a user fact and its searchable text remain.
  expect(read("search", { q: "saffron" }).body).toMatchObject({ threads: [], projects: [], records: [] });
  excludes(read("get", { id: "t", level: "evidence" }), [original, edit]);
  // Exercise a retained summary as well as the actual surviving user fact.
  const detail = { quotes: [{ record_id: original.id, text: original.body }] };
  store.upsertThread({ ...store.thread("t")!, title: original.title, brief: original.body, detail, last_ms: Date.parse(at) });
  store.upsertProject({ ...store.project("p")!, brief: original.body, detail });
  store.setState("now", { brief: original.body, detail: { threads: [{ thread_id: "t", title: original.title }] }, updated_at: at });
  for (const kind of ["now", "context", "search"]) {
    const result = read(kind, kind === "now" ? {} : kind === "context" ? { cwd } : { q: "saffron" });
    expect(result.status).toBe(200);
    excludes(result, [original, edit]);
    if (kind === "search") expect(result.body).toMatchObject({ threads: [], projects: [], records: [] });
  }
  for (const id of ["p", "t"]) for (const level of ["brief", "detail", "evidence"]) {
    const result = read("get", { id, level });
    excludes(result, [original, edit]);
    if (level !== "brief") expect(result.body).toMatchObject({ item: { facts: [{ text: open.body }] } });
    if (level === "evidence") expect(result.body).toMatchObject({ item: { records: [{ id: open.id }] } });
  }
  checkAudit([original, edit]);
});

for (const input of ["fact", "quote", "frame"] as const) {
  test(`project summaries recheck child task ${input} evidence after a private correction`, () => {
    const open = fixture({ source: "manual.note", title: "Orchard tour", body: "Inspect the public path." });
    const original = fixture({ source: "manual.note", title: "Watering plan", body: "Water the saffron seedlings." });
    const edit = fixture({ source: "manual.correction", corrects: original.id, title: "Revised plan",
      body: "Use the other greenhouse.", sensitivity: "private" });
    expect(ctx.db.ingest([open, original]).accepted).toBe(2);
    store.upsertProject({ id: "p", name: "Orchard", keys: { repos: [cwd], hosts: [], chats: [] } });
    store.upsertThread({ id: "t", status: "active", title: "Tour", project_id: "p" });
    assign("t", open);
    store.writeFact({ id: ulid(), origin: "user", project_id: "p", kind: "open", text: open.body,
      evidence: [open.id], valid_at: open.t_start, created_at: open.t_start });
    if (input === "fact") store.writeFact({ id: ulid(), origin: "user", thread_id: "t", kind: "open",
      text: original.body, evidence: [original.id], valid_at: original.t_start, created_at: original.t_start });
    if (input === "frame") assign("t", original);
    const rewrite = () => {
      if (input === "quote") store.upsertThread({ ...store.thread("t")!,
        detail: { quotes: [{ record_id: original.id, text: original.body }] } });
      store.upsertProject({ ...store.project("p")!, brief: original.body, detail: { goal: original.body } });
    };
    rewrite();
    expect(read("search", { q: "saffron" }).body).toMatchObject({ projects: [{ id: "p", snippet: original.body }] });
    expect(ctx.db.ingest([edit]).accepted).toBe(1);
    rewrite();
    expect(read("search", { q: "saffron" }).body).toMatchObject({ projects: [] });
    const result = read("get", { id: "p", level: "evidence" });
    excludes(result, [original, edit]);
    expect(result.body).toMatchObject({ item: { facts: [{ text: open.body }], records: [{ id: open.id }] } });
  });
}

const date = "2026-04-06", at = (hour: number, minute = 0) => toLocalIso(new Date(2026, 3, 6, hour, minute));
const heading = "The orchard gate was repaired.", title = "Repair the gate";
const dayModel: LLM = { async complete<T>(req: LLMRequest) {
  const [activity] = JSON.parse(req.prompt.split("<data>\n")[1]!.split("\n</data>")[0]!).activities;
  return { ok: true, ms: 1, data: {
    highlight: { activities: [activity.key], text: heading },
    items: [{ activity: activity.key, content: "result", title, description: heading, refs: [activity.evidence[0].key] }],
    omissions: [],
  } as T };
} };
const publicSession = () => fixture({ source: "codex.session", source_ref: "orchard#0", kind: "span",
  t_start: at(9), t_end: at(9, 10), title: "Gate maintenance", body: "[我] The orchard gate was repaired." });

function expectPublicDay(open: RecordV1, hidden: RecordV1[], summary: string) {
  const day = read("get", { id: date, level: "detail" });
  const timeline = read("timeline", { from: date, to: date });
  const segment = read("get", { id: `seg:${date}:${open.id}` });
  excludes([day, timeline, segment], hidden);
  expect(day.body).toMatchObject({ item: { brief: summary, detail: {
    summary, timeline: [{ text: title }], items: [{ title }] } } });
  expect(timeline.body).toMatchObject({ days: [{ summary, segments: [{ title }] }] });
  expect(segment.body).toMatchObject({ item: { title }, evidence: [{ id: "v:" + open.id }] });
}

test("a private correction to an omitted screen leaves the closed day's public overview and segments intact", async () => {
  const open = publicSession();
  const screen = fixture({ kind: "span", t_start: at(12), t_end: at(12, 1), title: "Unused window", body: "Unrelated screen text." });
  const edit = fixture({ source: "manual.correction", t_start: at(14), corrects: screen.id,
    title: "Withdrawn window", body: "Withdrawn screen text.", sensitivity: "private" });
  expect(ctx.db.ingest([open, screen]).accepted).toBe(2);
  expect(await dayStep({ db: ctx.db, llm: dayModel }, store, date, Date.parse(at(25)))).toMatchObject({ ok: true, calls: 1 });
  expect(store.day(date)!.detail.omitted_record_ids).toContain(screen.id);
  const summary = store.day(date)!.detail.summary;
  expect(summary).toBeTruthy();
  expect(ctx.db.ingest([edit]).accepted).toBe(1);
  expect(store.day(date)!.detail.summary).toBe(summary);
  expectPublicDay(open, [screen, edit], summary);
});

test("an omitted private chat leaves today's public timeline and stored overview intact", async () => {
  const now = Date.parse(at(13)), clock = spyOn(Date, "now").mockReturnValue(now);
  try {
    const open = publicSession();
    const secret = fixture({ source: "mac.wechat", t_start: at(11), sensitivity: "private",
      context: { chat: "Synthetic hidden chat" }, title: "Private chat", body: "Secret orchard message." });
    expect(ctx.db.ingest([open, secret]).accepted).toBe(2);
    await distillRound({ db: ctx.db, llm: dayModel, now: () => now }, { slow: true, days: "all", enabledDefault: now });
    const detail = store.day(date)!.detail;
    expect(detail.omitted_record_ids).toContain(secret.id);
    expect(detail.record_ids).toContain(secret.id);
    expect(detail.timeline).toMatchObject([{ text: title }]);
    expect(read("get", { id: date, level: "detail" }).body).toMatchObject({ item: { detail: { timeline: detail.timeline } } });
    // Today's polish writes segments first. Also check the same checkpoint with a published overview.
    store.upsertDay({ date, brief: heading, detail: { ...detail, summary: heading, overview_closed: true } });
    expectPublicDay(open, [secret], heading);
  } finally { clock.mockRestore(); }
});

test("empty search does not distinguish private-only storage from an empty library", () => {
  const search = () => read("search", { q: "missing" }).body;
  const empty = search();
  const original = fixture({ source: "manual.note" });
  expect(ctx.db.ingest([fixture({ sensitivity: "private" })]).accepted).toBe(1);
  expect(search()).toEqual(empty);
  expect(ctx.db.ingest([original]).accepted).toBe(1);
  expect(search()).not.toEqual(empty);
  expect(ctx.db.ingest([fixture({ source: "manual.correction", corrects: original.id, sensitivity: "private" })]).accepted).toBe(1);
  expect(search()).toEqual(empty);
});

for (const hours of [1, 25]) {
  test(`now ignores a private correction to activity from ${hours} hours ago in both AI and app status`, () => {
    const now = Date.now();
    const original = fixture({ source: "manual.note", t_start: toLocalIso(now - hours * 3600_000) });
    const edit = fixture({ source: "manual.correction", corrects: original.id, sensitivity: "private",
      t_start: toLocalIso(now - 1000), body: "Private change to the route." });
    const status = () => ({ agent: read("now").body, app: currentNow(ctx.db, now) });
    const empty = status();
    expect(ctx.db.ingest([original]).accepted).toBe(1);
    const visible = status();
    expect(visible.app).not.toBeNull();
    expect(visible.agent).not.toEqual(empty.agent);
    expect(ctx.db.ingest([edit]).accepted).toBe(1);
    expect(status()).toEqual(empty);
    expect(ctx.db.effective(original.id)?.body).toBe(edit.body);
  });
}

test("a private-only chat alias cannot move public excerpts in AI search or Ask", () => {
  const q = "合成松塔群", variant = "合成松搭群";
  const note = fixture({ source: "manual.note", title: q, body: "Public opening. " + "Sample. ".repeat(30) + variant });
  expect(ctx.db.ingest([note]).accepted).toBe(1);
  const search = () => read("search", { q }).body;
  const baseline = search();
  expect(JSON.stringify(baseline)).toContain("Title match: " + q);
  const privateChats = [q, variant].map(chat => ({ ...weChatMessage({ chat }), sensitivity: "private" as const }));
  expect(ctx.db.ingest(privateChats).accepted).toBe(2);
  expect(chatAliases(ctx.db).variants(q)).toContain(variant);
  expect(search()).toEqual(baseline);
  expect(reads.askRead("search", new URLSearchParams({ q })).value).toEqual(baseline);
});
