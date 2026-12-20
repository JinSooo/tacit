import path from "node:path";
import { repositoryPathKey, workspacePath } from "../../packages/platform/paths.ts";
import { desktopData } from "./adapters/desktop.ts";
import { cleanWindowsSqliteSnapshots } from "./adapters/sqlite.ts";

import { pathToFileURL } from "node:url";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import { at, base, sessionFixture } from "./adapter-fixture.ts";
import cache from "./fixtures/doubaowork.json";

function database(file: string, table: "ItemTable" | "cursorDiskKV") {
  const db = new Database(file);
  db.exec(`CREATE TABLE ${table}(key TEXT PRIMARY KEY,value TEXT)`);
  return {
    db,
    add(key: string, value: unknown) {
      db.run(`INSERT OR REPLACE INTO ${table} VALUES (?,?)`, [key, JSON.stringify(value)]);
    },
  };
}

test("Cursor 只记当前分支的人和最终答复，不重放工具、孤立消息、子任务或取消的回答", async () => {
  const s = sessionFixture();
  const { db, add } = database(s.file("cursor/User/globalStorage/state.vscdb"), "cursorDiskKV");
  try {
    const thread = { composerId: "main", status: "aborted", fullConversationHeadersOnly:
      ["q", "progress", "call", "a", "q2", "a2"].map(bubbleId => ({ bubbleId })) };
    add("composerData:main", thread);
    add("composerData:child", { ...thread, composerId: "child", parentComposerId: "main" });
    const bubble = (bubbleId: string, minute: number, type: number, text: string, other = {}) =>
      add(`bubbleId:main:${bubbleId}`, { bubbleId, type, createdAt: at(minute), text, ...other });
    const cwd = s.file("synthetic/project");
    bubble("q", 1, 1, "问题", { workspaceUris: [pathToFileURL(cwd).href] });
    bubble("progress", 2, 2, "正在调查");
    bubble("call", 3, 2, "工具细节", { toolFormerData: {} });
    bubble("a", 4, 2, "最终答复");
    bubble("q2", 5, 1, "再问");
    bubble("a2", 6, 2, "已取消");
    bubble("other", 7, 1, "已删除");
    add("bubbleId:child:q", { bubbleId: "q", type: 1, createdAt: at(1), text: "委派任务" });
    db.exec("CREATE TABLE composerHeaders(composerId TEXT); UPDATE cursorDiskKV SET value=CAST(value AS BLOB)");
    const first = await s.run({ since: base });
    expect(first.records).toMatchObject([{ source: "cursor.session", context: { cwd },
      body: "[我] 问题\n\n[AI] 最终答复\n\n[我] 再问" }]);
    expect((await s.run({}, first.state)).records).toEqual([]);
    add("composerData:main", { ...thread, status: "completed" });
    bubble("a2", 8, 2, "补完的回答");
    const next = await s.run({}, first.state);
    expect(next.records.map(r => r.body)).toEqual(["[AI] 补完的回答"]);
    expect((await s.run({ since: base }, next.state)).records).toEqual([]);
  } finally { db.close(); s.close(); }
});

const copilot = { timestamp: base, message: { text: "提问" }, agent: { extensionId: { value: "GitHub.copilot-chat" } } };
const chat = "vscode/User/workspaceStorage/example/chatSessions/id.jsonl";
test("VS Code 增量日志还原覆盖、删除和追加，只收 Copilot 的可见问答，未写完的一行下次重试", async () => {
  const s = sessionFixture();
  try {
    const file = s.file(chat);
    s.write(s.file(chat.slice(0, -1)), [{ sessionId: "old", requests: [{ ...copilot, message: "旧副本" }] }]);
    s.write(file, [
      { kind: 0, v: { sessionId: "chat", requests: [] } },
      { kind: 2, k: ["requests"], v: [
        { ...copilot, response: [{ value: "准备运行" }], modelState: { value: 0 } },
        { ...copilot, message: "别的插件", agent: { extensionId: "other" }, modelId: "copilot/model" },
        { ...copilot, message: "系统自动发起", isSystemInitiated: true },
        { ...copilot, message: "隐藏问题", requestHiddenFromTranscript: true },
      ] },
    ]);
    const first = await s.run({ since: base });
    expect(first.records).toMatchObject([{ source: "vscode_copilot.session", body: "[我] 提问" }]);
    s.write(file, [
      { kind: 2, k: ["requests", 0, "response"], v: [{ kind: "toolInvocationSerialized" }, { value: "错误草稿" }] },
      { kind: 2, k: ["requests", 0, "response"], i: 2, v: [{ kind: "thinking", value: "过程" }, { value: "已完成" }] },
      { kind: 3, k: ["requests", 0, "result"] },
    ], true);
    const end = JSON.stringify({ kind: 1, k: ["requests", 0, "modelState"], v: { value: 1, completedAt: base + 5000 } });
    fs.appendFileSync(file, end.slice(0, -1));
    const partial = await s.run({}, first.state);
    expect(partial.records).toEqual([]);
    fs.appendFileSync(file, "}\n");
    const done = await s.run({}, partial.state);
    expect(done.records.map(r => [r.body, Date.parse(r.t_start)])).toEqual([["[AI] 已完成", base + 5000]]);
    expect((await s.run({ since: base }, done.state)).records).toEqual([]);
  } finally { s.close(); }
});

test("VS Code 空窗口 JSON 不用文件时间猜回复时间，也不把失败的输出当答复", async () => {
  const s = sessionFixture();
  try {
    const file = s.file("vscode/User/globalStorage/emptyWindowChatSessions/main.json");
    s.write(file, [{ sessionId: "main", requests: [{ ...copilot, timestamp: null, responseTimestamp: base, response: "没有提问时间" }] }]);
    const undated = await s.run({ since: base, onScan: scan => expect(scan).toEqual({ "vscode_copilot.session": "no_transcript" }) });
    expect(undated.records).toEqual([]);
    s.write(file, [
      { sessionId: "main", requests: [{ ...copilot, response: [{ value: "未写完" }] },
        { ...copilot, timestamp: base + 6000, message: "问二", responseTimestamp: base + 7000, response: [{ value: "答二" }] },
        { ...copilot, timestamp: base + 8000, message: "问三", responseTimestamp: base + 9000, response: [{ value: "错误" }], result: { errorDetails: {} } }] },
    ]);
    const first = await s.run({}, undated.state);
    expect(first.records.map(r => r.body)).toEqual(["[我] 提问\n\n[我] 问二\n\n[AI] 答二\n\n[我] 问三"]);
  } finally { s.close(); }
});

test("TRAE 看见加密库或会话索引时不采标题，明文对话只记有角色和时间的消息", async () => {
  const s = sessionFixture();
  const { db, add } = database(s.file("trae/User/workspaceStorage/one/state.vscdb"), "ItemTable");
  try {
    fs.writeFileSync(s.file("trae/ModularData/ai-agent/database.db"), "opaque");
    add("memento/icube-ai-agent-storage", { list: [{ sessionId: "index", title: "只有标题", createdAt: base }] });
    const only = await s.run({ since: base, onScan: scan => expect(scan).toEqual({ "trae.session": "no_transcript" }) });
    expect(only.records).toEqual([]);
    add("memento/icube-ai-ng-chat-storage-123", { list: [{ sessionId: "main", messages: [
      { role: "user", timestamp: base, content: "问题" },
      { role: "assistant", createdAt: base + 1, content: "已删", status: "deleted" },
      { role: "assistant", content: "没有时间" },
      { role: "assistant", createdAt: base + 2, content: "流式", status: "in_progress" },
      { role: "assistant", createdAt: String(base / 1000 + 3), status: "completed", agentTaskContent: { guideline: {
        planItems: [{ thought: "思考" }, { toolCallInfo: { name: "finish", params: { summary: "答复" } } }],
      } } },
      { role: "user", timestamp: base + 4000, content: "隐藏提问", isHidden: true },
      { role: "assistant", timestamp: base + 5000, content: "跟随隐藏提问的回复" },
    ] }] });
    db.exec("UPDATE ItemTable SET value=CAST(value AS BLOB)");
    const two = await s.run({ onScan: scan => expect(scan).toEqual({ "trae.session": "found" }) }, only.state);
    expect(two.records.map(r => [r.body, Date.parse(r.t_end!)])).toEqual([["[我] 问题\n\n[AI] 答复", base + 3000]]);
  } finally { db.close(); s.close(); }
});

test("千问办公新版主对话与旧版 JSONL 共用工具选项，剔除注入的工作区说明、子会话和工具调用", async () => {
  const s = sessionFixture();
  const db = new Database(s.file("qwenwork/.harness/flash-cli/qwenwork/qwenwork.db"));
  try {
    db.exec(`CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, time_updated INTEGER);
      CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, time_updated INTEGER, data TEXT);
      INSERT INTO session VALUES ('a',NULL,'/synthetic',${base}),('child','a','/synthetic',${base});`);
    for (const [i, text] of ["<workspace_context>私有上下文</workspace_context>\n问题", "运行工具", "回答", "子任务"].entries()) {
      const msg = { role: i === 0 || i === 3 ? "user" : "assistant", time: { completed: base + i }, finish: i === 1 ? "tool-calls" : "stop" };
      db.run("INSERT INTO message VALUES(?,?,?,?,?)", [String(i), i === 3 ? "child" : "a", base + i, base + i, JSON.stringify(msg)]);
      db.run("INSERT INTO part VALUES(?,?,?,?)", [String(i), String(i), base + i, JSON.stringify({ type: "text", text })]);
    }
    s.write(s.file("qwenwork/projects/demo/older.jsonl"), [
      { type: "user", timestamp: at(1), sessionId: "old", message: { role: "user", content: "旧版提问" } },
    ]);
    const off = await s.run({ since: base, pauses: { "qwenwork.session": [base + 120000] }, onScan: scan => expect(scan).toEqual({}) });
    expect(off.records).toEqual([]);
    const first = await s.run({ pauses: { "qwenwork.session": [base + 120000, base + 140000] } }, off.state);
    expect(first.records.map(r => [r.source, r.body])).toEqual([
      ["qwenwork.session", "[我] 旧版提问"], ["qwenwork.session", "[我] 问题\n\n[AI] 回答"],
    ]);
    expect((await s.run({}, first.state)).records).toEqual([]);
  } finally { db.close(); s.close(); }
});

test("千问办公桌面库优先，跳过已删任务、应用外转发、工具输出和重复的引擎日志", async () => {
  const s = sessionFixture();
  const db = new Database(s.file("qwenwork/data/agents.db"));
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE chats(id TEXT,project_id TEXT,deleted_at INTEGER,worktree_path TEXT);
      CREATE TABLE projects(id TEXT,path TEXT);
      CREATE TABLE sub_chats(id TEXT,chat_id TEXT,session_id TEXT,messages TEXT);
      CREATE TABLE messages(sub_chat_id TEXT,sequence INTEGER,role TEXT,created_at INTEGER,parts TEXT,metadata TEXT,searchable_text TEXT);
      INSERT INTO projects VALUES('p','/synthetic/desk');
      INSERT INTO chats VALUES ('1','p',NULL,NULL),('2','p',1234,NULL);
      INSERT INTO sub_chats VALUES ('a','1','visible','[]'),('b','2','deleted','[]');`);
    const insert = (id: string, i: number, role: string, text: string, metadata = {}) =>
      db.run("INSERT INTO messages VALUES(?,?,?,?,?,?,?)", [id, i, role, base / 1000 + i, JSON.stringify([
        { type: "reasoning", text: "思考" }, { type: "tool-command", output: { stdout: "工具" } }, { type: "text", text },
      ]), JSON.stringify(metadata), "不能记索引里的内容"]);
    insert("a", 1, "user", "桌面提问");
    insert("a", 2, "assistant", "中间结果", { turnTerminal: false });
    insert("a", 3, "assistant", "完成", { turnTerminal: true, status: "completed" });
    insert("a", 4, "user", "别人的消息", { channelId: "incoming" });
    insert("b", 5, "user", "已删除的对话");
    s.write(s.file("qwenwork/projects/p/visible.jsonl"), [
      { type: "user", sessionId: "visible", timestamp: at(3), message: { role: "user", content: "桌面提问" } },
    ]);
    const first = await s.run({ since: base });
    expect(first.records).toMatchObject([{ source: "qwenwork.session", context: { cwd: "/synthetic/desk" },
      body: "[我] 桌面提问\n\n[AI] 完成" }]);
    expect(Date.parse(first.records[0]!.t_start)).toBe(base + 1000);
    insert("a", 7, "user", "继续问");
    expect((await s.run({}, first.state)).records.map(r => r.body)).toEqual(["[我] 继续问"]);
  } finally { db.close(); s.close(); }
});

// Synthetic Chromium keys and Node V8 values in an actual LevelDB (classic-level).
// The compressed table contains two keys. The WAL deletes the second key, replaces
// the first question in a newer cell, and includes an undated and a deleted message.
const origin = "doubaowork/Default/IndexedDB/chrome_doubaowork-chat_0.indexeddb.leveldb/";
test("豆包工作只收当前有效消息，读压缩表和日志时跳过删除、缺时刻、旧稿和关闭期间的内容", async () => {
  const s = sessionFixture();
  try {
    for (const [file, data] of Object.entries(cache)) fs.writeFileSync(s.file(origin + file), Buffer.from(data, "base64"));
    const pauses = { "doubaowork.session": [base + 4000, base + 6000] };
    const first = await s.run({ since: base, pauses });
    expect(first.records).toMatchObject([{ source: "doubaowork.session", body: "[我] 最终提问\n\n[AI] 结果✓" }]);
    expect((await s.run({ pauses }, first.state)).records).toEqual([]);
    expect((await s.run({ since: base, pauses }, first.state)).records).toEqual([]);
    const log = Object.keys(cache).find(name => name.endsWith(".log"))!;
    fs.truncateSync(s.file(origin + log), 10);
    const bad = await s.run({ onScan: scan => expect(scan["doubaowork.session"]).toBe("unavailable") });
    expect(bad.records).toEqual([]);
    expect(bad.state.databases).toBeUndefined();
  } finally { s.close(); }
});

test("Windows desktop app data honors case-insensitive paths and profile fallbacks", () => {
  const env = { UserProfile: "C:\\Users\\Example", AppData: "D:\\Roaming", LocalAppData: "E:\\Local" };
  expect(desktopData(undefined, "Cursor", env, "win32")).toBe("D:\\Roaming\\Cursor");
  expect(desktopData(undefined, "DoubaoWork", env, "win32")).toBe("E:\\Local\\DoubaoWork\\User Data");
  expect(desktopData(undefined, "QwenWorkCN", { UserProfile: env.UserProfile }, "win32"))
    .toBe("C:\\Users\\Example\\AppData\\Roaming\\QwenWorkCN");
});

test.each(["file:///c%3A/Users/Example", "/c:/Users/Example", "/C:/Users/Example"])(
  "Windows workspace %s resolves to the same repository path", value => {
    const cwd = workspacePath(value, "win32");
    expect(cwd).toBe("C:\\Users\\Example");
    expect(repositoryPathKey(cwd!, "win32")).toBe("c:\\users\\example");
  });

test("SQLite startup cleans abandoned snapshots without removing live copies", () => {
  const s = sessionFixture();
  const child = Bun.spawnSync([process.execPath, "-e", "console.log(process.pid)"]);
  const orphan = s.file(`snapshots/${child.stdout.toString().trim()}-orphan/data.db`);
  const live = s.file(`snapshots/${process.pid}-live/data.db`);
  try {
    fs.writeFileSync(orphan, "synthetic");
    fs.writeFileSync(live, "synthetic");
    cleanWindowsSqliteSnapshots(path.dirname(path.dirname(live)));
    expect(fs.existsSync(orphan)).toBe(false);
    expect(fs.existsSync(live)).toBe(true);
  } finally { s.close(); }
});

test.skipIf(process.platform !== "win32")("Windows reads around Chromium LOCK and defers an exclusively held log", async () => {
  const s = sessionFixture();
  type Held = { child: Bun.Subprocess<"pipe", "ignore", "pipe">; ready: string };
  const handles: Held[] = [];
  function hold(file: string, mode: "Read" | "None"): Held {
    const ready = file + ".ready";
    fs.rmSync(ready, { force: true });

    const command = [
      '$ErrorActionPreference = "Stop"',
      `$file = [IO.File]::Open($env:RA_TEST_FILE, "Open", "ReadWrite", "${mode}")`,
      '[IO.File]::WriteAllText($env:RA_TEST_FILE + ".ready", "ready")',
      '[Console]::ReadLine() | Out-Null',
      '$file.Dispose()',
    ].join("; ");
    const child = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command], {
      env: { ...process.env, RA_TEST_FILE: file }, stdin: "pipe", stdout: "ignore", stderr: "pipe",
    });
    handles.push({ child, ready });
    return { child, ready };
  }
  async function ready({ child, ready }: ReturnType<typeof hold>) {
    for (let i = 0; i < 100; i++) {
      if (fs.existsSync(ready)) return;
      if (child.exitCode !== null) throw new Error(await new Response(child.stderr).text());
      await Bun.sleep(30);
    }
    throw new Error("Fixture writer did not open the file");
  }
  try {
    for (const [file, data] of Object.entries(cache)) fs.writeFileSync(s.file(origin + file), Buffer.from(data, "base64"));
    const lock = s.file(origin + "LOCK");
    fs.writeFileSync(lock, "");
    const log = s.file(origin + Object.keys(cache).find(name => name.endsWith(".log"))!);
    await ready(hold(lock, "None"));
    const writer = hold(log, "Read");
    await ready(writer);
    expect((await s.run({ since: base })).records.map(record => record.source)).toContain("doubaowork.session");
    writer.child.stdin.end();
    expect(await writer.child.exited).toBe(0);

    await ready(hold(log, "None"));
    s.appendLegacy();
    const result = await s.run({ since: base, onScan: scan => expect(scan["doubaowork.session"]).toBe("unavailable") });
    expect(result.diagnostics).toEqual([]);
    expect(result.records.map(record => record.source)).toEqual(["claude_code.session"]);
  } finally {
    for (const { child } of handles) {
      child.stdin.end();
      await child.exited;
    }
    s.close();
  }
}, 20_000);
