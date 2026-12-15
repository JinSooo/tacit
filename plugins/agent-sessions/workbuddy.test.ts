import { expect, test } from "bun:test";
import { statSync } from "node:fs";
import { at, base, sessionFixture } from "./adapter-fixture.ts";

const user = (text: string, extra = {}) => ({
  type: "message", role: "user", timestamp: at(1), cwd: "/Users/alice/work",
  content: [{ type: "input_text", text }], ...extra,
});
const reply = (text: string, minute: number) => ({
  type: "message", role: "assistant", status: "completed", timestamp: at(minute), content: [{ type: "output_text", text }],
});

test("WorkBuddy 和 CodeBuddy 补回旧版读到文件末尾却跳过的毫秒时间消息，只补一次", async () => {
  const s = sessionFixture();
  try {
    const { state } = await s.run({ since: base });
    for (const tool of ["workbuddy", "codebuddy"]) {
      const file = s.file(`${tool}/projects/demo/demo.jsonl`);
      s.write(file, [
        user("核对样品", { timestamp: Date.parse(at(1)) }),
        { type: "function_call", timestamp: Date.parse(at(2)) },
        { ...reply("样品齐全", 3), timestamp: Date.parse(at(3)) },
        user("不可信时刻", { timestamp: Number.MAX_SAFE_INTEGER }),
      ]);
      const stat = statSync(file);
      state.files[file] = { offset: stat.size, size: stat.size, mtime: stat.mtimeMs, identity: `${stat.dev}:${stat.ino}`, session: `${tool}:demo` };
    }
    const first = await s.run({}, state);
    expect(first.records.map(r => [r.source, r.body, Date.parse(r.t_start)])).toEqual(
      ["codebuddy.session", "workbuddy.session"].map(source => [source, "[我] 核对样品\n\n[AI] 样品齐全", Date.parse(at(1))]));
    expect((await s.run({}, first.state)).records).toEqual([]);
    expect((await s.run({ since: base }, first.state)).records).toEqual([]);
  } finally { s.close(); }
});

test("WorkBuddy 缺省目录安静跳过，按同源格式独立识别来源、过滤并续用游标", async () => {
  const s = sessionFixture();
  try {
    const empty = await s.run({}, s.oldCheckpoint());
    expect(empty.records).toEqual([]);
    expect(empty.diagnostics).toEqual([]);
    const dir = "workbuddy/projects/compressed";
    const target = s.file(`${dir}/same-id.jsonl`);
    s.write(s.file("codebuddy/projects/compressed/same-id.jsonl"), [user("CLI 项目")]);
    s.write(target, [
      user("<system-reminder data-role=\"hook\">钩子输出</system-reminder>\n核对导入表"),
      user("系统消息", { providerData: { isMeta: true } }),
      { type: "function_call", timestamp: at(2), name: "read", arguments: "工具输入" },
      { type: "function_call_output", timestamp: at(3), output: "工具输出" },
      { type: "summary", timestamp: at(4), content: "压缩摘要" },
      user("合成侧链", { isSidechain: true, cwd: "/synthetic/sidechain" }),
      reply("已核对三个字段。", 5),
    ]);
    s.write(s.file(`${dir}/same-id/subagents/agent-child.jsonl`), [user("子 Agent 路径")]);
    s.write(s.file(`${dir}/sidechain.jsonl`), [user("侧链", { isSidechain: true }), { ...reply("侧链回复", 2), isSidechain: true }]);
    s.write(s.file("workbuddy-ai/projects/compressed/other.jsonl"), [user("未经证实的目录")]);
    const first = await s.run({}, empty.state);
    expect(first.diagnostics).toEqual([]);
    expect(first.records.map(r => r.source)).toEqual(["codebuddy.session", "workbuddy.session"]);
    expect(first.records[1]).toMatchObject({
      source_ref: `same-id#${at(0)}`, body: "[我] 核对导入表\n\n[AI] 已核对三个字段。",
      context: { app: "workbuddy", cwd: "/Users/alice/work" },
    });
    expect(Date.parse(first.records[1]!.t_end!)).toBe(Date.parse(at(5)));
    s.write(target, [reply("已去掉空列。", 20)], true);
    s.appendLegacy();
    const next = await s.run({}, first.state);
    expect(next.records.map(r => [r.source, r.source_ref, r.body])).toEqual([
      ["claude_code.session", `old#${at(0)}#2`, "[我] 旧来源的新消息"],
      ["workbuddy.session", `same-id#${at(0)}#2`, "[AI] 已去掉空列。"],
    ]);
    expect(next.records[1]?.context?.cwd).toBe("/Users/alice/work");
    expect((await s.run({}, next.state)).records).toEqual([]);
  } finally { s.close(); }
});

test("单独关闭不扫该工具，恢复后按消息时间跳过关闭区间，强制重读也不会带回", async () => {
  const s = sessionFixture();
  try {
    const work = s.file("workbuddy/projects/demo/a.jsonl");
    s.write(work, [user("关闭前"), user("关闭时", { timestamp: at(2) })]);
    s.write(s.file("codebuddy/projects/demo/a.jsonl"), [user("另一工具")]);
    const pauses = { "workbuddy.session": [Date.parse(at(2))] };
    const paused = await s.run({ since: base, pauses, onScan: scan => expect(scan).toEqual({ "codebuddy.session": "found" }) });
    expect(paused.state.files[work]).toBeUndefined();
    expect(paused.records.map(r => r.source)).toEqual(["codebuddy.session"]);
    s.write(work, [reply("恢复时", 3)], true);
    pauses["workbuddy.session"].push(Date.parse(at(3)));
    const resumed = await s.run({ pauses }, paused.state);
    expect(resumed.records.map(r => r.body)).toEqual(["[我] 关闭前\n\n[AI] 恢复时"]);
    const replay = await s.run({ since: base, pauses });
    expect(replay.records.map(r => r.body).join("")).not.toContain("关闭时");
  } finally { s.close(); }
});

test("短会话时间损坏也按工具报告，无改动时保留，恢复可读后消退", async () => {
  const s = sessionFixture();
  try {
    const file = s.file("workbuddy/projects/example/a.jsonl");
    s.write(file, [user("合成问题", { timestamp: "invalid" })]);
    const onScan = (scan: unknown) => expect(scan).toEqual({ "workbuddy.session": "unrecognized" });
    const first = await s.run({ since: base, onScan });
    const again = await s.run({ onScan }, first.state);
    s.write(file, [reply("已恢复", 3)], true);
    await s.run({ onScan: scan => expect(scan).toEqual({ "workbuddy.session": "found" }) }, again.state);
  } finally { s.close(); }
});

test("关闭时留住之前等回复的输入，恢复后只发一次", async () => {
  const s = sessionFixture();
  try {
    const file = s.file("workbuddy/projects/example/queued.jsonl");
    s.write(file, [user("关闭前的提问")]);
    const pending = await s.run({ since: base, now: Date.parse(at(2)), onScan: scan => expect(scan).toEqual({ "workbuddy.session": "waiting" }) });
    expect(pending.records).toEqual([]);
    const pauses = { "workbuddy.session": [Date.parse(at(3))] };
    s.write(file, [reply("关闭期间的回答", 4)], true);
    const off = await s.run({ pauses }, pending.state);
    expect(off.records).toEqual([]);
    pauses["workbuddy.session"].push(Date.parse(at(5)));
    const on = await s.run({ pauses }, off.state);
    expect(on.records.map(r => r.body)).toEqual(["[我] 关闭前的提问"]);
    expect((await s.run({ pauses }, on.state)).records).toEqual([]);
  } finally { s.close(); }
});
