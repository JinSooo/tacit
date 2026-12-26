import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { renameSync, utimesSync } from "node:fs";
import { fixture, setup } from "./helpers.ts";
import { AgentReads } from "../src/agent.ts";
import { base, sessionFixture } from "../../plugins/agent-sessions/adapter-fixture.ts";
import type { RecordV1 } from "../../packages/record/index.ts";

const phrase = "虚构纸鸢计划", later = "独立的新消息";
const options = { since: base, now: base + 7200000, excludeDirs: [] };
const legacy = (r: RecordV1): RecordV1 => ({ ...r, context: { app: r.context?.app, cwd: null, repo: null } });
const row = (sessionId: string, ms: number, content: string) => ({ type: "user", sessionId,
  timestamp: new Date(base + ms).toISOString(), message: { role: "user", content } });
const file = "vscode/User/globalStorage/emptyWindowChatSessions/a.json";
const request = { modelId: "copilot/test", requestId: "example-1", timestamp: base + 3598000,
  message: "什么时候出发", response: phrase, responseTimestamp: base + 3599900 };
const complete = { value: 1, completedAt: base + 3600200 };

function scenario(name: string, check: (s: ReturnType<typeof sessionFixture>,
  h: ReturnType<typeof setup>, hits: () => number) => Promise<void>) {
  test(name, async () => {
    const s = sessionFixture(), h = setup();
    try { await check(s, h, () => new AgentReads(h.db).askRead("search", new URLSearchParams({ q: phrase })).ids.length); }
    finally { s.close(); h.cleanup(); }
  });
}

function hide(h: ReturnType<typeof setup>, record: RecordV1, makePrivate: boolean) {
  expect(h.db.ingest([record]).accepted).toBe(1);
  if (makePrivate) expect(h.db.ingest([fixture({ source: "manual.correction", corrects: record.id,
    sensitivity: "private", title: "限本人", body: "仅本人可见", capture: { method: "manual" } })]).accepted).toBe(1);
  else expect(h.db.delete(record.id)).toBe(true);
}

type QwenStore = "desktop" | "jsonl" | "sqlite";

function qwenWriter(s: ReturnType<typeof sessionFixture>, store: QwenStore) {
  const file = s.file(store === "desktop" ? "qwenwork/data/agents.db" : store === "jsonl"
    ? "qwenwork/projects/demo/example.jsonl" : "qwenwork/.harness/flash-cli/qwenwork/qwenwork.db");
  const messages: unknown[] = [];
  let sequence = 0;
  return (ms: number, text = phrase) => {
    const time = base + ms;
    if (store === "jsonl") {
      s.write(file, [row("example", ms, text)], true);
      utimesSync(file, time / 1000, time / 1000);
      return;
    }
    const db = new Database(file);
    try {
      if (store === "desktop") {
        if (!messages.length) db.exec(`CREATE TABLE chats(id TEXT,project_id TEXT,deleted_at INTEGER,worktree_path TEXT);
          CREATE TABLE projects(id TEXT,path TEXT);CREATE TABLE sub_chats(id TEXT,chat_id TEXT,session_id TEXT,messages TEXT);
          INSERT INTO chats VALUES('1','p',NULL,NULL);INSERT INTO sub_chats VALUES('s','1','example','[]')`);
        messages.push({ role: "user", createdAt: time, parts: [{ type: "text", text }] });
        db.run("UPDATE sub_chats SET messages=?", [JSON.stringify(messages)]);
      } else {
        if (!sequence) db.exec(`CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, time_updated INTEGER);
          CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
          CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, time_updated INTEGER, data TEXT);
          INSERT INTO session VALUES('example',NULL,NULL,${base})`);
        const id = String(++sequence);
        db.run("INSERT INTO message VALUES(?,'example',?,?,?)", [id, time, time, JSON.stringify({ role: "user" })]);
        db.run("INSERT INTO part VALUES(?,?,?,?)", [id, id, time, JSON.stringify({ type: "text", text })]);
      }
    } finally { db.close(); }
  };
}

for (const [from, to, mode] of [
  ["desktop", "jsonl", "deleted"], ["desktop", "sqlite", "private"], ["desktop", "jsonl", "repeat"],
  ["jsonl", "desktop", "private"], ["sqlite", "desktop", "deleted"],
] as const) {
  scenario(`QwenWork preserves repeated turns across the seven-day cutoff, ${from} to ${to}, ${mode}`, async (s, h, hits) => {
    const original = qwenWriter(s, from);
    original(1000);
    const a = await s.run({ ...options, now: base + 300000 });
    hide(h, a.records[0], mode === "private");
    original(1200000);
    const b = await s.run({ now: base + 1500000 }, a.state);
    expect(b.records.map(r => r.body)).toEqual(["[我] " + phrase]);
    hide(h, b.records[0], mode === "private");
    expect(hits()).toBe(0);
    expect(JSON.stringify(b.state)).not.toContain(phrase);
    if (from === "desktop") {
      const path = s.file("qwenwork/data/agents.db");
      renameSync(path, path + ".offline");
    }
    const replay = qwenWriter(s, to);
    replay(1000);
    replay(1205000);
    if (mode === "repeat") replay(1380000);
    replay(1800000, later);
    const now = base + 7 * 86400000 + 600000;
    const full = await s.run({ ...options, now });
    // Cover both a manual import with its incremental cursor and a fresh
    // seven-day recovery after losing all delivery state.
    const recent = mode === "private" ? await s.run({ now, since: base + 600000 }, b.state) : await s.run({ now });
    expect(recent.records[0]?.context?.extra?.session_turn_ms)
      .toBe(mode === "repeat" ? "1205000,1380000,1800000" : "1205000,1800000");
    expect(h.db.ingest(recent.records)).toMatchObject({ accepted: 1, rejected: [] });
    expect(h.db.stored(recent.records[0].id)?.context?.extra?.session_turn_ms)
      .toBe(mode === "repeat" ? "1380000,1800000" : "1800000");
    expect(hits()).toBe(mode === "repeat" ? 1 : 0);
    expect(h.db.ingest(full.records)).toMatchObject({ accepted: 0, duplicates: 1, rejected: [] });
  });
}

for (const mode of ["lost-checkpoint", "json-to-jsonl", "legacy"]) {
  scenario("Copilot completion in a different hour cannot republish the reply after " + mode, async (s, h, hits) => {
    const source = s.file(file);
    s.write(source, [{ sessionId: "test", requests: [request] }]);
    const previous = await s.run(options);
    hide(h, mode === "legacy" ? legacy(previous.records[0]) : previous.records[0], mode === "json-to-jsonl");
    const current = { sessionId: "test", requests: [
      { ...request, modelState: complete, responseTimestamp: mode === "legacy" ? request.responseTimestamp : undefined },
      { ...request, requestId: "example-2", timestamp: base + 3900000, message: later, response: "明天",
        responseTimestamp: base + 3905000 },
    ] };
    if (mode === "json-to-jsonl") s.write(source + "l", [{ kind: 0, v: current }]);
    else s.write(source, [current]);
    const next = await s.run(options, mode === "json-to-jsonl" ? previous.state : undefined);
    expect(h.db.ingest(next.records).rejected).toEqual([]);
    expect(hits()).toBe(0);
    expect(h.db.list(new URLSearchParams({ q: later })).records).toHaveLength(1);
  });
}

for (const privacy of [false, true]) {
  scenario("pre-upgrade recovery-like session name, private=" + privacy, async (s, h, hits) => {
    const id = "harbor#r" + "f".repeat(32), path = s.file("claude/projects/example/session.jsonl");
    s.write(path, [row(id, 1000, phrase)]);
    const previous = await s.run(options);
    hide(h, legacy(previous.records[0]), privacy);
    s.write(path, [row(id, 1000, phrase), row(id, 120000, later)]);
    const next = await s.run(options);
    expect(h.db.ingest(next.records).accepted).toBe(1);
    expect(hits()).toBe(0);
    expect(h.db.stored(next.records[0].id)?.body).toBe("[我] " + later);
  });
}

for (const source of ["vscode_copilot.session", "qwenwork.session"]) {
  scenario("an older collector retries a disjoint hour after a modern collector " + source, async (s, h) => {
    if (source === "vscode_copilot.session") s.write(s.file(file), [{ sessionId: "test", requests: [request, {
      ...request, requestId: "example-2", timestamp: base + 4800000, responseTimestamp: base + 4805000,
      message: "另一条提问", response: "另一条答复",
    }] }]);
    else s.write(s.file("qwenwork/projects/demo/test.jsonl"), [row("test", 1000, phrase), row("test", 4800000, later)]);
    const [before, after] = (await s.run(options)).records;
    expect([before.source, after.source]).toEqual([source, source]);
    expect(h.db.ingest([after]).accepted).toBe(1);
    expect(h.db.ingest([legacy(before)])).toMatchObject({ accepted: 1, duplicates: 0, rejected: [] });
    expect(h.db.stored(before.id)?.body).toContain(phrase);
  });
}

for (const mode of ["legacy private", "legacy deleted", "repeat", "pending", "toggle"]) {
  scenario("QwenWork switches between snapshots and engine logs, " + mode, async (s, h, hits) => {
    const path = s.file("qwenwork/data/agents.db"), engine = s.file("qwenwork/projects/demo/example.jsonl");
    qwenWriter(s, "desktop")(mode === "pending" ? 299000 : 1000);
    const a = await s.run({ ...options, now: base + 300000 });
    if (mode === "pending") expect(a.records).toEqual([]);
    else if (mode === "repeat") expect(h.db.ingest(a.records).accepted).toBe(1);
    else hide(h, mode.startsWith("legacy") ? legacy(a.records[0]) : a.records[0], mode === "legacy private");
    renameSync(path, path + ".offline");
    const say = (t: number, text = phrase) => row("example", t, text);
    s.write(engine, mode === "repeat" ? [say(1000), say(10000, later), say(180000), say(360000)]
      : [say(mode === "pending" ? 299300 : 5000)]);
    const b = await s.run({ ...options, now: base + 600000 }, a.state);
    expect(h.db.ingest(b.records).rejected).toEqual([]);
    if (mode === "repeat" || mode === "pending") {
      const target = mode === "repeat" ? "[我] " + later + "\n\n[我] " + phrase + "\n\n[我] " + phrase : "[我] " + phrase;
      expect(h.db.stored(b.records[0].id)?.body).toBe(target);
    } else {
      expect(hits()).toBe(0);
      if (mode === "toggle") for (const n of [3, 4, 5, 6]) {
        if (n % 2) renameSync(path + ".offline", path);
        else renameSync(path, path + ".offline");
        const replay = await s.run({ ...options, now: base + n * 10 * 86400000 });
        expect(replay.records).toHaveLength(1);
        expect(h.db.ingest(replay.records).duplicates).toBe(1);
        expect(hits()).toBe(0);
      }
    }
  });
}
