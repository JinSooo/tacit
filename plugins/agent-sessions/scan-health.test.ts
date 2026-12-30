import { expect, test } from "bun:test";
import { appendFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SessionScan } from "../../packages/record/session-capture.ts";
import { at, base, sessionFixture } from "./adapter-fixture.ts";
import type { Options, State } from "./main.ts";

const ms = (minute: number) => Date.parse(at(minute));
const header = { type: "session_meta", payload: { id: "synthetic-conversation" } };
const message = (minute: number, content: unknown, extra = {}) => ({
  type: "response_item", timestamp: at(minute), payload: { type: "message", role: "user", content, ...extra },
});
const broken = (minute: number) => message(minute, [{ type: "input_text", text: 123 }]);

function fixture() {
  const f = sessionFixture();
  const file = f.file("codex/sessions/synthetic-file.jsonl");
  const scan = async (minute: number, state?: State, options: Partial<Options> = {}) => {
    let tools: SessionScan | undefined;
    const result = await f.run({ now: ms(minute), ...options, onScan: value => { tools = value; } }, state);
    return { ...result, tools };
  };
  return { ...f, filePath: file, scan };
}

test.each(["darwin", "win32"] as const)("%s 同批较早的成功不能掩盖后续格式异常，恢复后不再提醒", async platform => {
  const f = fixture();
  try {
    f.write(f.filePath, [header, message(1, "虚构的首条输入"), broken(2)]);
    const first = await f.scan(10, undefined, { platform });
    expect(first.records.map(r => r.body)).toEqual(["[我] 虚构的首条输入"]);
    expect(first.tools).toEqual({ "codex.session": "unrecognized" });
    let state = first.state;
    for (const minute of [12, 17, 22]) {
      f.write(f.filePath, [broken(minute)], true);
      const next = await f.scan(minute + 4, state, { platform });
      expect(next.records).toEqual([]);
      expect(next.tools).toEqual(first.tools);
      expect(next.state.files[f.filePath]!.offset).toBe(statSync(f.filePath).size);
      state = next.state;
    }
    expect((await f.scan(30, state, { platform })).tools).toEqual(first.tools);
    f.write(f.filePath, [message(31, "恢复可读")], true);
    const recovered = await f.scan(40, state, { platform });
    expect(recovered.records.map(r => r.body)).toEqual(["[我] 恢复可读"]);
    expect(recovered.tools).toEqual({ "codex.session": "found" });
    expect((await f.scan(50, recovered.state, { platform })).records).toEqual([]);
  } finally { f.close(); }
});

test.each(["darwin", "win32"] as const)("%s WorkBuddy 补录只在同一份会话恢复可读时解除原有提醒", async platform => {
  const f = fixture();
  try {
    const file = f.file("workbuddy/projects/kite/task.jsonl");
    const row = (n: number, text: string | number) => ({
      type: "message", role: "user", timestamp: ms(n), content: [{ type: "input_text", text }],
    });
    const retry = { platform, since: base };
    f.write(file, [row(1, "核对清单"), row(2, 42)]);
    const failed = await f.scan(10, undefined, { platform });
    expect(failed.tools).toEqual({ "workbuddy.session": "unrecognized" });
    f.write(f.file("workbuddy/projects/kite/other.jsonl"), [row(11, "另一项任务")]);
    const other = await f.scan(20, failed.state, retry);
    expect(other.tools).toEqual(failed.tools);
    f.write(file, [row(22, "中途恢复"), row(23, 42)], true);
    const newer = await f.scan(30, other.state, retry);
    expect(newer.tools).toEqual(failed.tools);
    f.write(file, [row(35, "补上两根横杆")], true);
    const recovered = await f.scan(40, newer.state, retry);
    expect(recovered.records.map(record => record.body)).toEqual(["[我] 补上两根横杆"]);
    expect(recovered.tools).toEqual({ "workbuddy.session": "found" });
    const next = await f.scan(50, recovered.state, { platform });
    expect(next.tools).toEqual(recovered.tools);
    expect(next.records).toEqual([]);
  } finally { f.close(); }
});

test("已读过的主会话被索引故障阻断，另一目录正常推进也要显示暂时无法读取", async () => {
  const f = fixture();
  try {
    const firstLog = f.file("antigravity/antigravity/brain/example/.system_generated/logs/transcript_full.jsonl");
    const secondLog = f.file("antigravity/antigravity-cli/brain/other/.system_generated/logs/transcript_full.jsonl");
    const index = f.file("antigravity/antigravity/conversation_summaries.db");
    const row = (n: number) => ({ type: "USER_INPUT", source: "USER_EXPLICIT", created_at: at(n), content: `虚构输入 ${n}` });
    f.write(firstLog, [row(1)]);
    const good = await f.scan(10);
    expect(good.records).toHaveLength(1);
    expect(good.tools).toEqual({ "antigravity.session": "found" });
    writeFileSync(index, "synthetic invalid index");
    expect((await f.scan(12)).tools).toEqual({});
    expect((await f.scan(12, good.state, { since: base })).tools).toEqual({});
    expect((await f.scan(12, good.state, { pauses: { "antigravity.session": [ms(11)] } })).tools).toEqual({});
    const excluded = structuredClone(good.state);
    Object.values(excluded.sessions)[0]!.cwd = "/synthetic/private";
    expect((await f.scan(12, excluded, { excludeDirs: ["/synthetic"] })).tools).toEqual({});
    expect((await f.scan(24 * 60 + 12, good.state)).tools).toEqual({});
    f.write(secondLog, [row(15)]);
    let state = good.state;
    for (const n of [16, 21, 26]) {
      f.write(firstLog, [row(n)], true);
      const next = await f.scan(n + 4, state);
      expect(next.records.map(r => r.body)).toEqual(n === 16 ? ["[我] 虚构输入 15"] : []);
      expect(next.state.files[firstLog]).toEqual(good.state.files[firstLog]);
      expect(statSync(firstLog).size).toBeGreaterThan(next.state.files[firstLog]!.offset);
      expect(next.tools).toEqual({ "antigravity.session": "unavailable" });
      state = next.state;
    }
    unlinkSync(index);
    const recovered = await f.scan(35, state);
    expect(recovered.tools).toEqual(good.tools);
    expect(recovered.records.map(r => r.body)).toEqual(["[我] 虚构输入 16\n\n[我] 虚构输入 21\n\n[我] 虚构输入 26"]);
    expect((await f.scan(50, recovered.state)).records).toEqual([]);
  } finally { f.close(); }
});

test("复制旧会话会刷新文件时间，随后索引损坏也不能当成近期对话读取停止", async () => {
  const f = fixture();
  try {
    const file = f.file("antigravity/antigravity/brain/old/.system_generated/logs/transcript.jsonl");
    f.write(file, [{ type: "USER_INPUT", source: "USER_EXPLICIT", created_at: at(-3000), content: "虚构旧输入" }]);
    const imported = await f.scan(6, undefined, { since: ms(-7 * 24 * 60) });
    expect(imported.records).toHaveLength(1);
    writeFileSync(f.file("antigravity/antigravity/conversation_summaries.db"), "invalid synthetic index");
    const next = await f.scan(11, imported.state);
    expect(next.tools).toEqual({});
    expect(next.records).toEqual([]);
    expect(next.state.files[file]).toEqual(imported.state.files[file]);
  } finally { f.close(); }
});

test("等待回复、读到过程行、未写完的半行及无新增都不推断漏记", async () => {
  const f = fixture();
  try {
    f.write(f.filePath, [header, message(1, "虚构问题")]);
    const waiting = await f.scan(2);
    expect(waiting.records).toEqual([]);
    expect(waiting.tools).toEqual({ "codex.session": "waiting" });
    const saved = await f.scan(10, waiting.state);
    expect(saved.records).toHaveLength(1);
    expect(saved.tools).toEqual({ "codex.session": "found" });
    f.write(f.filePath, [
      message(11, null, { role: "assistant", phase: "commentary" }),
      message(12, null, { role: "assistant", channel: "analysis" }),
      { type: "response_item", payload: { type: "function_call_output" } },
      message(14, [{ type: "tool_result" }]),
      message(14, null, { role: "assistant" }),
      { type: "response_item", timestamp: at(14), payload: { type: "message", role: "assistant" } },
    ], true);
    f.write(f.file("codex/sessions/child.jsonl"), [
      { ...header, payload: { id: "child", thread_source: "subagent" } }, broken(13),
    ]);
    f.write(f.filePath, Array.from({ length: 24 }, () => ({ type: "new-process-event" })), true);
    const progress = await f.scan(15, saved.state);
    expect(progress.state.files[f.filePath]!.offset).toBe(statSync(f.filePath).size);
    expect(progress.records).toEqual([]);
    expect(progress.tools).toEqual(saved.tools);
    let state = progress.state;
    for (const minute of [30, 60, 90]) {
      appendFileSync(f.filePath, minute === 30 ? '{"type":"response_item","payload":"' : "fragment");
      const next = await f.scan(minute, state);
      expect(next.state.files[f.filePath]!.offset).toBe(progress.state.files[f.filePath]!.offset);
      expect(next.tools).toEqual(saved.tools);
      state = next.state;
    }
    expect((await f.scan(180, state)).tools).toEqual(saved.tools);
  } finally { f.close(); }
});

test("工具关闭、全局暂停、排除目录和旧历史重读不触发新的读取提醒", async () => {
  const f = fixture();
  try {
    const file = f.file("workbuddy/projects/demo/synthetic.jsonl");
    const row = (n: number) => ({ type: "message", role: "user", timestamp: ms(n), content: [{ type: "input_text", text: 42 }] });
    f.write(file, [row(1), row(3)]);
    const disabled = await f.scan(10, undefined, { pauses: { "workbuddy.session": [base] } });
    expect(disabled.tools).toEqual({});
    expect(disabled.state.files).toEqual({});
    const resumed = await f.scan(12, disabled.state, {
      capturePauses: [base, ms(2)], pauses: { "workbuddy.session": [ms(2), ms(4)] },
    });
    expect(resumed.tools).toEqual({ "workbuddy.session": "found" });
    f.write(f.filePath, [{ ...header, payload: { id: "ignored", cwd: "/synthetic/excluded/task" } }, broken(15)]);
    f.write(file, [row(-1500)], true);
    const normal = await f.scan(20, resumed.state, { excludeDirs: ["/synthetic/excluded"] });
    expect(normal.tools).toEqual({ "codex.session": "found", "workbuddy.session": "found" });
    expect(normal.records).toEqual([]);
    const replay = await f.scan(25, normal.state, { since: base, excludeDirs: ["/synthetic/excluded"] });
    expect(replay.tools).toEqual(normal.tools);
    f.write(file, [row(26)], true);
    const failed = await f.scan(30, replay.state, { excludeDirs: ["/synthetic/excluded"] });
    expect(failed.tools).toEqual({ "codex.session": "found", "workbuddy.session": "unrecognized" });
  } finally { f.close(); }
});

test("旧游标没有失败时间时保持安静，过期、暂停或恢复开关后不再沿用旧告警", async () => {
  const f = fixture();
  try {
    f.write(f.filePath, [header, message(1, "虚构输入")]);
    const first = await f.scan(10);
    first.state.files[f.filePath]!.formatIssue = true;
    const legacy = await f.scan(20, first.state);
    expect(legacy.tools).toEqual(first.tools);
    f.write(f.filePath, [broken(21)], true);
    const replayed = await f.scan(25, legacy.state, { since: base });
    expect(replayed.tools).toEqual(first.tools);
    expect((await f.scan(26, replayed.state)).tools).toEqual(first.tools);
    const recovering = structuredClone(legacy.state);
    recovering.recovering = { start: base, end: ms(25) };
    expect((await f.scan(25, recovering)).tools).toEqual(first.tools);
    const failed = await f.scan(25, legacy.state);
    expect(failed.tools).toEqual({ "codex.session": "unrecognized" });
    expect((await f.scan(30, failed.state, { since: base })).tools).toEqual(failed.tools);
    expect((await f.scan(30, failed.state, { capturePauses: [ms(23), ms(27)] })).tools).toEqual(first.tools);
    const off = await f.scan(30, failed.state, { pauses: { "codex.session": [ms(27)] } });
    expect(off.tools).toEqual({});
    const back = await f.scan(40, off.state, { pauses: { "codex.session": [ms(27), ms(35)] } });
    expect(back.tools).toEqual(first.tools);
    expect((await f.scan(24 * 60 + 22, failed.state)).tools).toEqual(first.tools);
  } finally { f.close(); }
});

test("扫描不再枚举的旧文件、归档和分支继承消息不产生新告警", async () => {
  const f = fixture();
  try {
    f.write(f.filePath, [header, broken(1)]);
    const failed = await f.scan(5);
    expect(failed.tools).toEqual({ "codex.session": "unrecognized" });
    f.write(f.file("claude/projects/example/fork.jsonl"), [{ type: "user", sessionId: "fork", uuid: "copy",
      forkedFrom: { sessionId: "parent", messageUuid: "original" }, timestamp: at(6),
      message: { role: "user", content: [{ type: "text", text: 123 }] } }]);
    const other = dirname(f.file("elsewhere/placeholder"));
    const moved = await f.scan(10, failed.state, { codexDir: other });
    expect(moved.tools).toEqual({ "claude_code.session": "found" });
    const archive = f.file("elsewhere/archived_sessions/past.jsonl");
    f.write(archive, [header, broken(7)]);
    const history = await f.scan(12, moved.state, { codexDir: other });
    expect(history.tools).toEqual({ "codex.session": "found", "claude_code.session": "found" });
  } finally { f.close(); }
});

test("独立格式的主对话只认明确损坏的正文，忽略工具、后台和注入消息", async () => {
  const f = fixture();
  try {
    const bad = { text: 123 };
    const qwen = { type: "user", sessionId: "example", timestamp: at(1), message: { role: "user", parts: [bad] } };
    const gemini = { type: "user", id: "example", timestamp: at(1), content: [bad] };
    const antigravity = { type: "USER_INPUT", source: "USER_EXPLICIT", created_at: at(1), content: 123 };
    const copilot = { type: "user.message", timestamp: at(1), data: { content: 123 } };
    const samples = [
      ["qwen/projects/demo/chats/example.jsonl", { ...qwen, backgroundTurn: true }, qwen],
      ["gemini/tmp/demo/chats/session-demo-1.jsonl", { ...gemini, content: [{ ...bad, thought: true }] }, gemini],
      ["antigravity/antigravity/brain/one/.system_generated/logs/transcript.jsonl", { ...antigravity, source: "SYSTEM" }, antigravity],
      ["copilot/session-state/example/events.jsonl", { ...copilot, data: { content: 123, parentToolCallId: "ignored" } }, copilot],
    ] as const;
    for (const [file, ignored] of samples) f.write(f.file(file), [ignored]);
    const quiet = await f.scan(5);
    const expected = (state: "found" | "unrecognized") => ({
      "qwen_code.session": state, "gemini_cli.session": state, "antigravity.session": state, "copilot_cli.session": state,
    });
    expect(quiet.tools).toEqual(expected("found"));
    for (const [file, , broken] of samples) f.write(f.file(file), [broken], true);
    const failed = await f.scan(10, quiet.state);
    expect(failed.tools).toEqual(expected("unrecognized"));
    expect(failed.records).toEqual([]);
  } finally { f.close(); }
});
