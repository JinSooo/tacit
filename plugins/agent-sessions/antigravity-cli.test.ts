import { pathToFileURL } from "node:url";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import { at, sessionFixture } from "./adapter-fixture.ts";

function varint(value: number): Buffer {
  const bytes: number[] = [];
  while (value >= 128) {
    bytes.push(value % 128 + 128);
    value = Math.floor(value / 128);
  }
  return Buffer.from([...bytes, value]);
}

function field(id: number, value: number | string | Buffer): Buffer {
  if (typeof value === "number") return Buffer.concat([varint(id * 8), varint(value)]);
  const bytes = typeof value === "string" ? Buffer.from(value) : value;
  return Buffer.concat([varint(id * 8 + 2), varint(bytes.length), bytes]);
}

const message = (...parts: Buffer[]) => Buffer.concat(parts);
const root = "antigravity/antigravity-cli";

function fixture() {
  const f = sessionFixture();
  const opened: Database[] = [];
  const conversation = (id: string, wal = false) => {
    const file = f.file(`${root}/conversations/${id}.db`);
    const db = new Database(file);
    opened.push(db);
    db.exec(`
      PRAGMA journal_mode = ${wal ? "WAL" : "DELETE"};
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER,
        metadata BLOB, step_payload BLOB, step_format INTEGER DEFAULT 0);
      CREATE INDEX idx_steps_step_type ON steps(step_type);
    `);
    const put = (idx: number, type: number, minute: number, payload: Buffer, source: number, status: number) => {
      const millis = Date.parse(at(minute)) + 123;
      const timestamp = message(field(1, Math.floor(millis / 1_000)), field(2, 123_000_000));
      const metadata = message(field(1, timestamp), field(3, source));
      const step = message(field(1, type), field(4, status), field(5, metadata), field(type === 14 ? 19 : 20, payload));
      db.run("INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?, 0)", [idx, type, status, idx % 2 ? metadata : null, step]);
    };
    return {
      db, file,
      user: (idx: number, minute: number, text: string, source = 4) =>
        put(idx, 14, minute, message(field(1, "虚构改写"), field(2, text)), source, 3),
      reply: (idx: number, minute: number, payload: Buffer, status = 3) => put(idx, 15, minute, payload, 2, status),
    };
  };
  const summaries = (nested = false) => {
    const index = new Database(f.file(nested ? `${root}/conversations/conversation_summaries.db` : `${root}/conversation_summaries.db`));
    opened.push(index);
    index.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT, parent_conversation_id TEXT, nesting_depth INTEGER)");
    return index;
  };
  return {
    ...f, conversation, summaries,
    close: () => { for (const db of opened.reverse()) db.close(); f.close(); },
  };
}

test("Antigravity CLI 读实际的二进制步骤结构，过滤工具、过程话、注入和子会话，并按同一个 ID 与旧日志去重", async () => {
  const f = fixture();
  try {
    const main = f.conversation("shared", true);
    main.user(0, 1, "<USER_REQUEST>核对虚构演示</USER_REQUEST>附加内容");
    main.reply(1, 2, field(1, "虚构过程话"));
    main.reply(2, 3, message(field(1, "虚构工具前说明"), field(7, field(1, "tool"))));
    main.user(3, 4, "虚构注入", 6);
    main.reply(4, 5, message(field(1, "仍非最终回复"), field(12, 10)));
    const thought = field(3, field(1, "虚构思考"));
    const rendered = field(12, message(field(1, "model"), field(2, field(10, field(3, "虚构演示已核对")))));
    main.reply(5, 6, message(field(21, thought), field(21, rendered)));
    main.user(6, 7, "再核对一页");
    main.reply(7, 8, message(field(1, "第二页已核对"), field(3, "虚构思考")));
    const child = f.conversation("child");
    child.user(0, 1, "虚构子会话");
    const cwd = f.file("synthetic/cli workspace");
    const index = f.summaries(true);
    index.run("INSERT INTO conversation_summaries VALUES ('shared', ?, '', 0), ('child', '', 'shared', 1)",
      [JSON.stringify([pathToFileURL(cwd).href])]);

    const legacy = (id: string, content: string) => f.write(f.file(`antigravity/antigravity/brain/${id}/.system_generated/logs/transcript_full.jsonl`),
      [{ type: "USER_INPUT", source: "USER_EXPLICIT", created_at: at(1), content }]);
    legacy("shared", "同 ID 的虚构镜像");
    legacy("legacy-only", "单独的旧虚构会话");
    const first = await f.run({});
    expect(first.records.map(r => [r.source, r.source_ref, r.context?.cwd, r.body])).toEqual([
      ["antigravity.session", "legacy-only#2026-11-27T02:00:00.000Z", null, "[我] 单独的旧虚构会话"],
      ["antigravity.session", "shared#2026-11-27T02:00:00.000Z", cwd,
        "[我] 核对虚构演示\n\n[AI] 虚构演示已核对\n\n[我] 再核对一页\n\n[AI] 第二页已核对"],
    ]);
    expect(Date.parse(first.records[1]!.t_start)).toBe(Date.parse(at(1)));
    expect(first.diagnostics).toEqual([]);
    expect((await f.run({}, first.state)).records).toEqual([]);
  } finally { f.close(); }
});

test("Antigravity CLI 接续 WAL 中后来完成的回复，文件不变时不重读", async () => {
  const f = fixture();
  try {
    const c = f.conversation("append", true);
    c.user(0, 1, "虚构问题");
    c.reply(1, 2, field(1, "虚构的未完回复"), 8);
    const first = await f.run({});
    expect(first.records.map(r => r.body)).toEqual(["[我] 虚构问题"]);
    const steady = await f.run({}, first.state);
    expect(steady.records).toEqual([]);
    expect(steady.state.databases).toEqual(first.state.databases);

    c.reply(1, 2, field(1, "迟到的虚构回复"));
    const second = await f.run({}, steady.state);
    expect(second.records.map(r => [r.source_ref, r.body])).toEqual([
      ["append#2026-11-27T02:00:00.000Z#2", "[AI] 迟到的虚构回复"],
    ]);
    expect(second.state.databases?.[c.file]?.revision).not.toEqual(first.state.databases?.[c.file]?.revision);
    expect((await f.run({}, second.state)).records).toEqual([]);
  } finally { f.close(); }
});

test("Antigravity CLI 读冷 WAL 时不创建 sidecar", async () => {
  const f = fixture();
  try {
    const c = f.conversation("cold", true);
    c.user(0, 1, "虚构冷库输入");
    c.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    c.db.close();
    fs.rmSync(c.file + "-shm", { force: true });
    fs.rmSync(c.file + "-wal", { force: true });
    const result = await f.run({});
    expect(result.records.map(r => r.body)).toEqual(["[我] 虚构冷库输入"]);
    expect(fs.existsSync(c.file + "-shm")).toBe(false);
    expect(fs.existsSync(c.file + "-wal")).toBe(false);
  } finally { f.close(); }
});

test("Antigravity CLI 锁住时保留游标，步骤列消失时发格式告警", async () => {
  const f = fixture();
  try {
    const c = f.conversation("busy");
    c.user(0, 1, "首条虚构输入");
    const first = await f.run({});
    expect(first.records.map(r => r.body)).toEqual(["[我] 首条虚构输入"]);
    c.db.exec("BEGIN EXCLUSIVE");
    c.reply(1, 3, field(1, "待提交的虚构回复"));
    const locked = await f.run({}, first.state);
    expect(locked.records).toEqual([]);
    expect(locked.state.databases).toEqual(first.state.databases);
    c.db.exec("COMMIT");
    const resumed = await f.run({}, locked.state);
    expect(resumed.records.map(r => r.body)).toEqual(["[AI] 待提交的虚构回复"]);
    c.db.exec("ALTER TABLE steps DROP COLUMN step_payload");
    const changed = await f.run({}, resumed.state);
    expect(changed.diagnostics).toEqual([{ unrecognized: 1 }]);
    expect(changed.state.databases).toEqual(resumed.state.databases);
  } finally { f.close(); }
});

test("Antigravity CLI 索引失效时只提醒曾读过的近期主会话，隐私排除和未知归属不计", async () => {
  const f = fixture();
  try {
    const cwd = f.file("synthetic/workspace");
    const main = f.conversation("main");
    main.user(0, 1, "虚构输入");
    f.conversation("child").user(0, 2, "虚构子会话");
    const index = f.summaries();
    index.run("INSERT INTO conversation_summaries VALUES ('main', ?, '', 0), ('child', '', 'main', 1)",
      [JSON.stringify([pathToFileURL(cwd).href])]);
    const scan = (expected: unknown) => (tools: unknown) => expect(tools).toEqual(expected);
    const normal = { "antigravity.session": "found" };
    const first = await f.run({ onScan: scan(normal) });
    expect(first.records).toHaveLength(1);
    index.exec("ALTER TABLE conversation_summaries RENAME TO unavailable");
    main.user(1, 6, "虚构的后续输入");
    await f.run({ onScan: scan({}) });
    await f.run({ excludeDirs: [cwd], onScan: scan({}) }, first.state);
    const blocked = await f.run({ onScan: scan({ "antigravity.session": "unavailable" }) }, first.state);
    expect(blocked.state.databases).toEqual(first.state.databases);
    expect(blocked.records).toEqual([]);
    index.exec("ALTER TABLE unavailable RENAME TO conversation_summaries");
    const resumed = await f.run({ onScan: scan(normal) }, blocked.state);
    expect(resumed.records.map(r => r.body)).toEqual(["[我] 虚构的后续输入"]);
  } finally { f.close(); }
});
