import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { at, base, sessionFixture } from "./adapter-fixture.ts";

function fixture(wal = false) {
  const f = sessionFixture();
  const file = f.file("t3/statev2.sqlite");
  const db = new Database(file);
  db.exec(`
    PRAGMA journal_mode = ${wal ? "WAL" : "DELETE"};
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT);
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY, project_id TEXT, default_provider TEXT, provider_instance_id TEXT,
      updated_at TEXT, deleted_at TEXT, payload_json TEXT
    );
    CREATE INDEX threads_project_updated ON orchestration_v2_projection_threads(project_id, updated_at);
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, role TEXT, streaming INTEGER,
      created_at TEXT, updated_at TEXT, payload_json TEXT
    );
    CREATE INDEX messages_thread_created ON orchestration_v2_projection_messages(thread_id, created_at, message_id);
    CREATE INDEX messages_run ON orchestration_v2_projection_messages(run_id);
    CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, completed_at TEXT, status TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (
      provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, provider TEXT NOT NULL
    );
    INSERT INTO projection_projects VALUES ('project', '/synthetic/project');
  `);
  const thread = (id: string, provider: string, payload = {}, deleted: string | null = null, project = "project") =>
    db.run("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)",
      [id, project, provider, provider, at(12), deleted, JSON.stringify(payload)]);
  const message = (threadId: string, minute: number, role: string, text: string,
    { id = `${threadId}-${minute}`, run = null as string | null, streaming = 0, createdBy = role }: {
      id?: string; run?: string | null; streaming?: number; createdBy?: string;
    } = {}) => db.run("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [id, threadId, run, role, streaming, at(minute), at(minute), JSON.stringify({ text, createdBy })]);
  const close = () => { db.close(); f.close(); };
  return { ...f, db, file, thread, message, close };
}

test("T3 只读其他提供方的主会话及每次运行的最终回复", async () => {
  const f = fixture(true);
  try {
    f.thread("main", "antigravity", { worktreePath: "/synthetic/worktree" });
    f.thread("second", "MiniMax");
    f.thread("no-project", "other", {}, null, "missing");
    f.thread("claude", "claudeAgent");
    f.thread("codex", "codex");
    f.thread("claude-second-account", "work-claude");
    f.db.run("INSERT INTO orchestration_v2_projection_provider_threads VALUES ('p1', 'claude-second-account', 'claudeAgent')");
    f.thread("thread:delegated-task-test", "MiniMax");
    f.thread("child-payload", "MiniMax", { lineage: { parentThreadId: "main" } });
    f.thread("child-delegated", "MiniMax", { delegatedFrom: { threadId: "main" } });
    f.thread("deleted", "MiniMax", {}, at(12));
    for (const id of ["claude", "codex", "claude-second-account", "thread:delegated-task-test", "child-payload", "child-delegated", "deleted"]) {
      f.message(id, 1, "user", "不应出现的合成输入");
    }
    f.db.run("INSERT INTO orchestration_v2_projection_runs VALUES ('completed', ?, 'completed'), ('active', NULL, 'running')", [at(9)]);
    f.message("main", 1, "user", "核对虚构展板");
    f.message("main", 2, "user", "合成通知", { createdBy: "agent" });
    f.message("main", 3, "assistant", "合成过程", { run: "completed" });
    f.message("main", 4, "assistant", "合成的上一条过程话", { run: "completed", id: "z-commentary" });
    f.message("main", 4, "assistant", "展板已核对", { run: "completed", id: "a-final" });
    f.message("main", 5, "assistant", "还在流式输出", { run: "completed", streaming: 1 });
    f.message("main", 8, "assistant", "未完成的运行", { run: "active" });
    f.message("second", 6, "user", "验证虚构报告");
    f.message("no-project", 7, "user", "记录虚构计划");
    const result = await f.run({});
    expect(result.records.map(r => [r.source, r.source_ref, r.context?.cwd, r.context?.extra?.provider, r.body]).sort()).toEqual([
      ["t3_code.session", "main#2026-11-27T02:00:00.000Z", "/synthetic/worktree", "antigravity", "[我] 核对虚构展板\n\n[AI] 展板已核对"],
      ["t3_code.session", "no-project#2026-11-27T02:00:00.000Z", null, "other", "[我] 记录虚构计划"],
      ["t3_code.session", "second#2026-11-27T02:00:00.000Z", "/synthetic/project", "MiniMax", "[我] 验证虚构报告"],
    ]);
    expect(result.diagnostics).toEqual([]);
  } finally { f.close(); }
});

test("T3 续读同一时间戳的新消息与稍后完成的回复，重跑不重复", async () => {
  const f = fixture();
  try {
    f.thread("main", "MiniMax");
    f.message("main", 2, "assistant", "虚构回复已写完", { run: "run" });
    f.message("main", 3, "user", "先保存的合成输入");
    f.db.run("INSERT INTO orchestration_v2_projection_runs VALUES ('run', NULL, 'running')");
    const first = await f.run({});
    expect(first.records.map(r => r.body)).toEqual(["[我] 先保存的合成输入"]);
    expect(first.state.databases?.[f.file]?.updated).toBe(Date.parse(at(3)));

    f.message("main", 3, "user", "同一时刻的另一条合成输入", { id: "delayed" });
    f.db.run("UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = ?", [at(7)]);
    const second = await f.run({}, first.state);
    expect(second.records.map(r => [r.source_ref, r.body])).toEqual([
      ["main#2026-11-27T02:00:00.000Z#2", "[AI] 虚构回复已写完\n\n[我] 同一时刻的另一条合成输入"],
    ]);
    expect(second.state.databases?.[f.file]?.updated).toBe(Date.parse(at(7)));
    expect((await f.run({}, second.state)).records).toEqual([]);
    expect((await f.run({ since: base }, second.state)).records).toEqual([]);
  } finally { f.close(); }
});

test("T3 发现等待发送的线程已删除时丢弃该批消息", async () => {
  const f = fixture();
  try {
    f.thread("main", "antigravity");
    f.message("main", 11, "user", "待发送的虚构内容");
    const first = await f.run({ now: Date.parse(at(13)) });
    expect(first.records).toEqual([]);
    expect(first.state.sessions["t3-code:main"]).toBeDefined();
    f.db.run("UPDATE orchestration_v2_projection_threads SET deleted_at = ?, updated_at = ?", [at(14), at(14)]);
    const second = await f.run({}, first.state);
    expect(second.records).toEqual([]);
    expect(second.state.sessions["t3-code:main"]).toBeUndefined();
  } finally { f.close(); }
});

test("T3 主会话中新损坏的最终回复独立于上次成功，未完成和子任务不计", async () => {
  const f = fixture();
  try {
    f.thread("main", "MiniMax");
    f.thread("child", "MiniMax", { parentThreadId: "main" });
    f.db.run("INSERT INTO orchestration_v2_projection_runs VALUES ('done', ?, 'completed'), ('active', NULL, 'running')", [at(5)]);
    f.message("main", 1, "user", "第一条虚构输入");
    f.message("main", 2, "assistant", "过程", { run: "done" });
    f.message("main", 3, "assistant", "最终回复", { run: "done" });
    f.message("main", 4, "assistant", "尚未结束", { run: "active" });
    f.message("child", 5, "user", "子会话");
    f.message("main", 5, "user", "无法确认是否为注入");
    f.db.run("UPDATE orchestration_v2_projection_messages SET payload_json='{' WHERE message_id!='main-1'");
    const scan = (expected: string) => (tools: unknown) => expect(tools).toEqual({ "t3_code.session": expected });
    const result = await f.run({ onScan: scan("unrecognized") });
    expect(result.records.map(r => r.body)).toEqual(["[我] 第一条虚构输入"]);
    await f.run({ capturePauses: [Date.parse(at(3)), Date.parse(at(4))], onScan: scan("found") });
    await f.run({ excludeDirs: ["/synthetic"], onScan: scan("found") });
    const quiet = await f.run({ onScan: scan("unrecognized") }, result.state);
    expect(quiet.records).toEqual([]);
    f.message("main", 6, "user", "虚构的新输入");
    const resumed = await f.run({ onScan: scan("found") }, quiet.state);
    expect(resumed.records.map(r => r.body)).toEqual(["[我] 虚构的新输入"]);
  } finally { f.close(); }
});

test("T3 写锁不推进游标，解锁后下轮继续读取", async () => {
  const f = fixture();
  try {
    f.thread("main", "MiniMax");
    f.message("main", 1, "user", "首条合成输入");
    const first = await f.run({});
    expect(first.records.map(r => r.body)).toEqual(["[我] 首条合成输入"]);
    f.db.exec("BEGIN EXCLUSIVE");
    f.message("main", 2, "user", "锁内合成输入");
    const locked = await f.run({}, first.state);
    expect(locked.records).toEqual([]);
    expect(locked.diagnostics).toEqual([]);
    expect(locked.state.databases).toEqual(first.state.databases);
    f.db.exec("COMMIT");
    expect((await f.run({}, locked.state)).records.map(r => r.body)).toEqual(["[我] 锁内合成输入"]);
  } finally { f.close(); }
});

test.each([
  "DROP TABLE orchestration_v2_projection_messages",
  "ALTER TABLE orchestration_v2_projection_messages DROP COLUMN payload_json",
])("T3 数据库缺表或缺列时汇报格式变化并保留旧游标：%s", async sql => {
  const f = fixture();
  try {
    f.thread("main", "MiniMax");
    f.message("main", 1, "user", "虚构输入");
    const first = await f.run({});
    f.db.exec(sql);
    const changed = await f.run({}, first.state);
    expect(changed.diagnostics).toEqual([{ unrecognized: 1 }]);
    expect(changed.records).toEqual([]);
    expect(changed.state.databases).toEqual(first.state.databases);
  } finally { f.close(); }
});
