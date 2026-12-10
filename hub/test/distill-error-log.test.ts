import { afterEach, beforeEach, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { exceptionLocation } from "../src/diagnostics.ts";
import { distillTick, type Deps, type LoopState } from "../src/distill/run.ts";
import { DistillRequests } from "../src/distill/requests.ts";
import { ModelError } from "../src/llm/error-category.ts";
import { fixture, setup, ingestMacCapture } from "./helpers.ts";

const now = Date.parse("2026-11-08T12:00:00+08:00");
const minute = 60_000;
let ctx: ReturnType<typeof setup>, lines: string[], deps: Deps, state: LoopState;

beforeEach(() => {
  ctx = setup();
  lines = [];
  deps = {
    db: ctx.db, now: () => now, log: line => lines.push(line),
    llm: { async complete() { return { ok: false, error: "合成模型失败", ms: 1 }; } },
  };
  state = { lastRound: 0, enabledDefault: now - 60 * minute };
});
afterEach(() => ctx.cleanup());

function addConversation() {
  ingestMacCapture(ctx.db, [fixture({
    source: "mac.audio", kind: "span", capture: { method: "asr" },
    t_start: new Date(now - 30 * minute).toISOString(), t_end: new Date(now - 20 * minute).toISOString(),
    body: `[11:30:00] 我：${"这是合成的展板试排讨论。".repeat(30)}`,
  })]);
}

test("源码的本机路径和文件网址只留下相对位置，忽略异常消息和源码外的帧", () => {
  const source = new URL("../src/distill/run.ts", import.meta.url);
  const outside = new URL("../src-other/private.ts", import.meta.url);
  for (const file of [source.href, fileURLToPath(source)]) {
    const error = new TypeError(`合成消息\n    at ${file}:9:3`);
    error.stack = `TypeError: ${error.message}\n    at other (${fileURLToPath(outside)}:7:2)`;
    expect(exceptionLocation(error)).toEqual({ name: "TypeError" });
    error.stack += `\n    at distill (${file}:42:3)`;
    expect(exceptionLocation(error)).toEqual({ name: "TypeError", frame: "distill/run.ts:42" });
  }
});

test("常规整理中断记录实际步骤、异常类型和仓库相对位置", async () => {
  addConversation();
  deps.llm = {
    async complete<T>() {
      const data = { get title() { throw Object.assign(new TypeError("合成私密异常消息"), { code: "invalid-code" }); } };
      return { ok: true, data: data as T, ms: 1 };
    },
  };
  expect(await distillTick(deps, state)).toBe("round");
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0]!)).toEqual({
    error: "unknown", step: "conversations", name: "TypeError", frame: expect.stringMatching(/^distill\/run\.ts:\d+$/),
  });
  expect(lines[0]).not.toContain("合成私密异常消息");
});

test("两轮之间的对话总结中断记录 SQLite 固定错误码", async () => {
  addConversation();
  ctx.db.db.exec("DROP TABLE conversation_summaries");
  state.lastRound = now - minute;
  expect(await distillTick(deps, state)).toBe("round");
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0]!)).toEqual({
    error: "unknown", step: "conversations", name: "SqliteError", code: "SQLITE_ERROR",
    frame: expect.stringMatching(/^conversations\.ts:\d+$/),
  });
});

test("排队请求中断时 ModelError 仍只记录错误类别", async () => {
  const { request } = new DistillRequests(ctx.db).create({ kind: "round" }, now);
  let checks = 0;
  deps.checkModelConfig = () => {
    if (++checks === 2) throw new ModelError("auth");
    return null;
  };
  expect(await distillTick(deps, state)).toBe("request");
  expect(lines.map(line => JSON.parse(line))).toEqual([{ request: request.id, error: "auth" }]);
});

test("非模型异常能认出类别时保留类别，并附上步骤与位置", async () => {
  addConversation();
  deps.llm = {
    async complete<T>() {
      const data = { get title() { throw new DOMException("合成超时说明", "TimeoutError"); } };
      return { ok: true, data: data as T, ms: 1 };
    },
  };
  expect(await distillTick(deps, state)).toBe("round");
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0]!)).toMatchObject({ error: "timeout", step: "conversations" });
  expect(lines[0]).not.toContain("合成超时说明");
});
