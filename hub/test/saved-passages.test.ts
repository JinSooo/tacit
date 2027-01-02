import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { ulid, type RecordV1 } from "../../packages/record/index.ts";
import { HubDB } from "../src/db.ts";
import { QuoteMarks } from "../src/quote-marks.ts";
import { SavedPassages } from "../src/saved-passages.ts";
import { screenTextRetentionMs, expireScreenTextBatch } from "../src/screen-text-retention.ts";
import { registerRecording } from "../src/segment-cut-registry.ts";
import { registrationSchema } from "../src/segment-cut-schema.ts";
import { absolute } from "../src/segment-cut-marks.ts";
import { createHandler } from "../src/server.ts";
import { fixture, ingestMacCapture, setup } from "./helpers.ts";

const at = Date.parse("2026-11-10T12:18:00.000Z");
const when = (offset = 0) => new Date(at + offset).toISOString();
const note = () => ({ id: ulid(), title: "试映后", body: "决定在片尾留两秒。", t_start: when(60_000) });
const screen = (overrides?: Partial<RecordV1>) => fixture({
  t_start: when(-1000), t_end: when(), kind: "span", title: "不应保留的窗口标题", body: "邻行\r\n📌 Écho 留两秒\n未选择的备注", ...overrides,
});
function selection(record: RecordV1, text: string, start = record.body.indexOf(text)) {
  return { id: ulid(), text, start, end: start + text.length, record_id: record.id, version_id: record.id, current_version_id: record.id };
}
const audio = () => fixture({ t_start: when(), t_end: when(9000), source: "mac.audio", source_ref: ulid(),
  kind: "span", capture: { method: "asr" }, body: "[12:18:00] 我：汽笛响了。\n\n[12:18:05] 对方：汽笛响了。" });
const revise = (row: RecordV1, ms: number, sensitivity: "private" | "normal" = "normal") =>
  fixture({ source: "manual.correction", corrects: row.id, capture: { method: "manual" },
    t_start: when(ms), body: "调整为三秒。", sensitivity });

test("only the confirmed excerpt outlives 48 hours, a mark and an encrypted database restart", () => {
  const ctx = setup();
  try {
    const records = [screen(), screen({ source: "windows.screen", device: "win-abcdefgh" })];
    expect(ctx.db.ingest(records).accepted).toBe(2);
    let saved = new SavedPassages(ctx.db, () => at + screenTextRetentionMs - 1);
    for (const row of records) {
      const input = selection(row, "📌 Écho 留两秒");
      expect(new QuoteMarks(ctx.db).set({ ...input, marked: true }).marked).toBe(true);
      expect(saved.save(input)).toMatchObject({ text: input.text, record_id: row.id });
      expect(saved.save({ ...input, id: ulid() }).id).toBe(input.id);
    }
    expect(expireScreenTextBatch(ctx.db, at + screenTextRetentionMs + 1)).toBe(2);
    expect(new QuoteMarks(ctx.db).list({}).marks).toHaveLength(0);
    ctx.db.close();
    expect(readFileSync(ctx.file).includes(Buffer.from("Écho"))).toBe(false);
    ctx.db = new HubDB(ctx.file, ctx.config.dbKey);
    saved = new SavedPassages(ctx.db);
    const result = saved.list({ q: "echo   两秒" });
    expect(result.passages.map(p => p.text)).toEqual(["📌 Écho 留两秒", "📌 Écho 留两秒"]);
    expect(JSON.stringify(result)).not.toContain("窗口标题");
    expect(JSON.stringify(result)).not.toContain("邻行");
    expect(JSON.stringify(result)).not.toContain("未选择");
    expect(saved.list({ q: "未选择" }).passages).toHaveLength(0);
    expect(saved.list({ source: "mac.screen", from: when(-1000), to: when(-1000) }).passages).toHaveLength(1);
    for (const row of records) expect(ctx.db.get(row.id)?.body).toBe("");
    expect(ctx.db.db.prepare("SELECT 1 FROM records_fts WHERE records_fts MATCH 'echo'").get()).toBeUndefined();
    ctx.db.deleteMany([records[0].id]);
    expect(ctx.db.ingest([revise(records[1], 5000, "private")]).accepted).toBe(1);
    expect(ctx.db.ingest([revise(records[1], 6000)]).accepted).toBe(1);
    expect(saved.list({}).passages).toHaveLength(0);
    expect(ctx.db.db.prepare("SELECT 1 FROM saved_passages").get()).toBeUndefined();
  } finally { ctx.cleanup(); }
});

test("no late save, forged selection, split surrogate, private version or stale retry can keep an excerpt", () => {
  const ctx = setup();
  try {
    const root = screen(), other = screen({ sensitivity: "private" }), voice = audio();
    const input = selection(root, "📌 Écho");
    expect(ctx.db.ingest([root, other, voice]).accepted).toBe(3);
    // No maintenance batch yet. A stale window is still too late.
    expect(() => new SavedPassages(ctx.db, () => at + screenTextRetentionMs).save(input)).toThrow();
    const saved = new SavedPassages(ctx.db, () => at);
    for (const invalid of [{ ...input, start: input.start + 1 }, { ...input, text: "别的字" },
      { ...input, current_version_id: ulid() }, selection(other, "Écho"), selection(voice, "汽笛")]) {
      expect(() => saved.save(invalid)).toThrow();
    }
    expect(saved.list({}).passages).toHaveLength(0);
    const stored = saved.save(input);
    const duplicate = { ...input, id: ulid() };
    expect(saved.save(duplicate).id).toBe(stored.id);
    expect(saved.save(duplicate).id).toBe(stored.id);
    expect(() => saved.save({ ...selection(root, "邻行"), id: duplicate.id })).toThrow();
    saved.remove(stored.id);
    expect(ctx.db.stored(root.id)?.body).toBe(root.body);
    expect(() => saved.save(input)).toThrow();
    expect(() => saved.save(duplicate)).toThrow();
    expect(ctx.db.db.prepare("SELECT 1 FROM saved_passage_requests").get()).toBeUndefined();
    expect(() => saved.get(stored.id)).toThrow();
    const otherID = saved.save({ ...input, id: ulid() }).id;
    expect(() => saved.save(duplicate)).toThrow();
    ctx.db.db.prepare("UPDATE saved_passages SET pending=1 WHERE id=?").run(otherID);
    expect(() => saved.get(otherID)).toThrow();
    expect(saved.list({})).toEqual({ passages: [], next_cursor: null });
    expect(saved.status()).toEqual({ excerpts: false, pending: true });
  } finally { ctx.cleanup(); }
});

test("the later note keeps its own words while its reference follows the selected version or is withdrawn", () => {
  const ctx = setup();
  try {
    const root = audio(), saved = new SavedPassages(ctx.db);
    expect(ctx.db.ingest([root]).accepted).toBe(1);
    const input = { ...selection(root, "汽笛", root.body.lastIndexOf("汽笛")), note: note() };
    const link = saved.writeNote(input, "mac");
    expect(link).toMatchObject({ text: "汽笛", start: root.body.lastIndexOf("汽笛"), note_id: input.note.id });
    expect(link).not.toHaveProperty("cue");
    expect(saved.writeNote(input, "mac").id).toBe(link.id);
    expect(saved.list({}).passages).toHaveLength(0);
    expect(saved.list({ note_id: input.note.id }).passages).toEqual([link]);
    expect(ctx.db.stored(input.note.id)?.body).toBe(input.note.body);
    expect(JSON.stringify(ctx.db.stored(input.note.id))).not.toContain("汽笛");
    expect(ctx.db.db.prepare("SELECT excerpt FROM saved_passages").get()).toEqual({ excerpt: null });
    const change = revise(root, 7000);
    expect(ctx.db.ingest([change]).accepted).toBe(1);
    expect(saved.get(link.id)).toMatchObject({ version_id: root.id, current_version_id: change.id, text: "汽笛" });
    const stale = note();
    expect(() => saved.writeNote({ ...input, note: stale }, "mac")).toThrow();
    expect(ctx.db.get(stale.id)).toBeNull();
    ctx.db.deleteMany([root.id]);
    expect(() => saved.get(link.id)).toThrow();
    expect(ctx.db.stored(input.note.id)?.body).toBe(input.note.body);
  } finally { ctx.cleanup(); }
});

test("reject note loss, partial writes, retry after unlink and either endpoint turning private", () => {
  const ctx = setup();
  try {
    const root = audio(), saved = new SavedPassages(ctx.db);
    expect(ctx.db.ingest([root]).accepted).toBe(1);
    const input = { ...selection(root, "汽笛"), note: note() };
    ctx.db.db.exec("CREATE TEMP TRIGGER block_link BEFORE INSERT ON saved_passages BEGIN SELECT RAISE(ABORT,'full'); END");
    expect(() => saved.writeNote(input, "mac")).toThrow();
    expect(ctx.db.stored(input.note.id)).toBeNull();
    ctx.db.db.exec("DROP TRIGGER block_link");
    const link = saved.writeNote(input, "mac");
    saved.remove(link.id);
    expect(() => saved.writeNote(input, "mac")).toThrow();
    expect(ctx.db.stored(input.note.id)?.title).toBe(input.note.title);
    const next = saved.writeNote({ ...input, note: note() }, "mac");
    const source = ctx.db.stored(next.note_id!)!;
    expect(ctx.db.ingest([revise(source, 80_000, "private")]).accepted).toBe(1);
    expect(() => saved.get(next.id)).toThrow();
    const third = saved.writeNote({ ...input, note: note() }, "mac");
    expect(ctx.db.ingest([revise(root, 90_000, "private")]).accepted).toBe(1);
    expect(() => saved.get(third.id)).toThrow();
    expect(ctx.db.db.prepare("SELECT 1 FROM saved_passages").get()).toBeUndefined();
  } finally { ctx.cleanup(); }
});

test("only a registered local utterance with the same revision and sample manifest offers precise replay", () => {
  const ctx = setup();
  try {
    writeFileSync(join(ctx.dir, "token"), randomBytes(32).toString("hex"));
    const root = audio(), saved = new SavedPassages(ctx.db);
    expect(ingestMacCapture(ctx.db, [root]).accepted).toBe(1);
    expect(saved.writeNote({ ...selection(root, "汽笛"), note: note() }, "mac")).not.toHaveProperty("cue");
    ctx.db.db.exec(registrationSchema);
    const origin = ulid(), manifest = randomBytes(32).toString("hex");
    registerRecording(ctx.db, "local", {
      capability: "audio_cut_v1", root: root.id, origin, generation: 0, manifest, start: String(absolute(when())),
      span: [0, 9_000_000], lines: [{ line: 0, span: [0, 2_000_000] }, { line: 2, span: [5_379_000, 8_346_000] }],
      tracks: [{ id: "fixture", anchors: [[0, 0], [9_000_000, 144_000]] }],
    });
    const input = { ...selection(root, "汽笛", root.body.lastIndexOf("汽笛")), note: note() };
    const link = saved.writeNote(input, "mac");
    expect(link).toMatchObject({ cue: { from_us: at * 1000 + 5_379_000, to_us: at * 1000 + 8_346_000, line: 2 } });
    expect(JSON.stringify(link)).not.toContain(manifest);
    expect(saved.writeNote({ ...selection(root, root.body), note: note() }, "mac")).not.toHaveProperty("cue");
    ctx.db.db.prepare("UPDATE cut_tracks SET manifest=? WHERE root=?").run(randomBytes(32).toString("hex"), root.id);
    expect(saved.get(link.id)).not.toHaveProperty("cue");
    expect(saved.get(link.id).text).toBe("汽笛");
  } finally { ctx.cleanup(); }
});

test("a quotation crossing the whole-second close needs the registered end and real clock coverage", () => {
  const ctx = setup();
  try {
    writeFileSync(join(ctx.dir, "token"), randomBytes(32).toString("hex"));
    const root = { ...audio(), t_end: when(9000).replace(".000Z", "Z") };
    expect(ingestMacCapture(ctx.db, [root]).accepted).toBe(1);
    const saved = new SavedPassages(ctx.db);
    ctx.db.db.exec(registrationSchema);
    const origin = ulid(), manifest = randomBytes(32).toString("hex");
    registerRecording(ctx.db, "local", {
      capability: "audio_cut_v1", root: root.id, origin, generation: 0, manifest, start: String(absolute(when())),
      span: [0, 9_375_000], lines: [{ line: 0, span: [0, 2_000_000] }, { line: 2, span: [5_379_000, 9_375_000] }],
      tracks: [{ id: "mic-0", anchors: [[0, 0], [9_375_000, 150_000]] }],
    });
    const link = saved.writeNote({ ...selection(root, "汽笛", root.body.lastIndexOf("汽笛")), note: note() }, "mac");
    expect(link).toMatchObject({ cue: { to_us: at * 1000 + 9_375_000 } });
    for (const clocks of [
      [{ id: "mic-0", anchors: [[0, 0], [9_000_000, 144_000]] }],
      [{ id: "mic-0", anchors: [[0, 0], [6_000_000, 96_000]] },
       { id: "mic-1", anchors: [[7_000_000, 0], [9_375_000, 38_000]] }],
    ]) {
      ctx.db.db.prepare("UPDATE cut_tracks SET tracks=? WHERE root=?").run(JSON.stringify(clocks), root.id);
      expect(saved.get(link.id)).not.toHaveProperty("cue");
      expect(saved.get(link.id).text).toBe("汽笛");
    }
  } finally { ctx.cleanup(); }
});

test("a marker anywhere on the registered line precludes an exact playback offer", () => {
  const ctx = setup();
  try {
    writeFileSync(join(ctx.dir, "token"), randomBytes(32).toString("hex"));
    ctx.db.db.exec(registrationSchema);
    for (const mask of ["[已脱敏]", "[REDACTED:phrase]", "[已脱敏:密码]"]) {
      const root = { ...audio(), body: "[12:18:00] 我：汽笛 " + mask };
      expect(ingestMacCapture(ctx.db, [root]).accepted).toBe(1);
      registerRecording(ctx.db, "local", {
        capability: "audio_cut_v1", root: root.id, origin: ulid(), generation: 0,
        manifest: randomBytes(32).toString("hex"), start: String(absolute(when())),
        span: [0, 9_000_000], lines: [{ line: 0, span: [0, 2_000_000] }],
        tracks: [{ id: "fixture", anchors: [[0, 0], [9_000_000, 144_000]] }],
      });
      const saved = new SavedPassages(ctx.db);
      const link = saved.writeNote({ ...selection(root, "汽笛"), note: note() }, "mac");
      expect(link.text).toBe("汽笛");
      expect(link).not.toHaveProperty("cue");
    }
  } finally { ctx.cleanup(); }
});

test("local admin HTTP endpoints never expose saved text to agent tokens or to non-desktop hubs", async () => {
  const ctx = setup();
  try {
    const local = createHandler({ db: ctx.db, token: ctx.config.token, agentToken: ctx.config.agentToken, mode: "mac",
      settings: { dataDir: ctx.dir, env: {} } });
    const request = (token: string, body?: object, route = "/v1/saved-passages") =>
      new Request("http://127.0.0.1:47823" + route, { headers: { host: "127.0.0.1:47823", authorization: "Bearer " + token },
        method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined });
    const row = screen({ t_start: new Date().toISOString(), t_end: undefined, kind: "event" });
    expect(ctx.db.ingest([row]).accepted).toBe(1);
    const input = selection(row, "Écho");
    expect((await local(request(ctx.config.agentToken!, input))).status).toBe(403);
    const response = await local(request(ctx.config.token, input));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ id: input.id, text: input.text });
    expect((await local(request(ctx.config.agentToken!, undefined, "/v1/saved-passages/" + input.id))).status).toBe(403);
    const server = createHandler({ db: ctx.db, token: ctx.config.token, mode: "server", settings: { dataDir: ctx.dir, env: {} } });
    expect((await server(request(ctx.config.token))).status).toBe(403);
  } finally { ctx.cleanup(); }
});
