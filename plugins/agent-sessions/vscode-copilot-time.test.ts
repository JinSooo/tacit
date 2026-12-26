import { expect, test } from "bun:test";
import { unlinkSync, writeFileSync } from "node:fs";
import { base, sessionFixture } from "./adapter-fixture.ts";
import { vscodeCopilot } from "./adapters/vscode-copilot.ts";
import type { DatabaseProgress } from "./adapters/types.ts";

const chat = "vscode/User/globalStorage/emptyWindowChatSessions/main.json";
const question = { modelId: "copilot/test", timestamp: base + 1000, message: "再试一次",
  responseTimestamp: base + 2402, response: "可以了" };
const completed = { value: 1, completedAt: base + 2692 };

function replies(file: string, previous?: DatabaseProgress) {
  const scan = vscodeCopilot.readDatabase({ path: file }, previous, base, true);
  if (!scan || scan === "format-changed") throw new Error("Expected a readable snapshot");
  return scan.rows.map(row => row.result).filter(result => result.message?.role === "assistant");
}

test("Copilot 后补完成时间不会重复收录已见答复，同文的下一轮仍保留", async () => {
  const s = sessionFixture();
  try {
    const file = s.file(chat + "l");
    s.write(file, [{ kind: 0, v: { sessionId: "chat", requests: [question] } }]);
    const first = await s.run({ since: base });
    expect(first.records.map(r => r.body)).toEqual(["[我] 再试一次\n\n[AI] 可以了"]);
    expect(replies(file)[0]?.message?.time).toBe(base + 2402);
    expect(JSON.stringify(first.state.databases)).not.toContain("可以了");

    s.write(file, [{ kind: 1, k: ["requests", 0, "modelState"], v: completed }], true);
    const next = await s.run({}, JSON.parse(JSON.stringify(first.state)));
    expect(next.records).toEqual([]);
    expect(replies(file, next.state.databases?.[file])).toMatchObject([
      { message: { time: base + 2402 }, alternateTime: base + 2692 },
    ]);
    // A fresh reader still uses the completion time, and can check older receipts.
    expect(replies(file)).toMatchObject([{ message: { time: base + 2692 }, alternateTime: base + 2402 }]);
    s.write(file, [{ kind: 2, k: ["requests"], v: [{ ...question, timestamp: base + 3000,
      responseTimestamp: base + 4000, modelState: { value: 1, completedAt: base + 5000 } }] }], true);
    const later = await s.run({ since: base }, next.state);
    expect(later.records.map(r => [r.body, Date.parse(r.t_start), Date.parse(r.t_end!)])).toEqual([
      ["[我] 再试一次\n\n[AI] 可以了", base + 3000, base + 5000],
    ]);
    expect((await s.run({ since: base }, later.state)).records).toEqual([]);
  } finally { s.close(); }
});

test.each(["global", "tool"])("Copilot 补全元数据不能让暂停期间的答复跨过恢复边界（%s）", async mode => {
  const s = sessionFixture();
  try {
    const file = s.file(chat);
    const pause = [base + 2402, base + 2692];
    const options = mode === "global" ? { capturePauses: pause } : { pauses: { "vscode_copilot.session": pause } };
    const save = (requests: unknown[]) => s.write(file, [{ sessionId: "chat", requests }]);
    save([question]);
    const first = await s.run({ since: base, ...options });
    expect(first.records.map(r => r.body)).toEqual(["[我] 再试一次"]);
    save([{ ...question, modelState: completed }]);
    const next = await s.run(options, first.state);
    expect(next.records).toEqual([]);
    // Without a checkpoint the old time remains plausible. Never admit
    // the paused text just because completion was recorded later.
    const reset = await s.run({ ...options, since: base });
    expect(reset.records.map(r => r.body)).toEqual(["[我] 再试一次"]);
    save([{ ...question, modelState: completed, response: "恢复后改写的答复" }]);
    expect(replies(file, next.state.databases?.[file])[0]?.alternateTime).toBeUndefined();
    expect((await s.run(options, next.state)).records.map(r => r.body)).toEqual(["[AI] 恢复后改写的答复"]);
  } finally { s.close(); }
});

for (const format of ["json", "json-to-jsonl", "shared-time"]) {
  test.each(["global", "tool"])(`Copilot 首次已有两个时间，删掉响应时间也不补录暂停的答复（${format}，%s）`, async mode => {
    const s = sessionFixture();
    try {
      const file = s.file(chat), pause = [base + 2402, base + 2692];
      const options = mode === "global" ? { capturePauses: pause } : { pauses: { "vscode_copilot.session": pause } };
      const original = { ...question, modelState: completed };
      const save = (reply: unknown, jsonl = false) => {
        const requests = [reply];
        if (format === "shared-time") requests.push({ ...question, timestamp: base + 1200, message: "同时提问", response: "同时答复" });
        const snapshot = { sessionId: "chat", requests };
        if (jsonl) s.write(file + "l", [{ kind: 0, v: snapshot }]);
        else s.write(file, [snapshot]);
      };
      save(original);
      const first = await s.run({ ...options, since: base });
      expect(first.records.map(r => r.body)).toEqual([format === "shared-time" ? "[我] 再试一次\n\n[我] 同时提问" : "[我] 再试一次"]);
      expect(JSON.stringify(first.state.databases)).not.toContain(question.response);
      const jsonl = format === "json-to-jsonl";
      save({ ...original, responseTimestamp: undefined }, jsonl);
      const next = await s.run(options, JSON.parse(JSON.stringify(first.state)));
      expect(next.records).toEqual([]);
      expect((await s.run({ ...options, since: base }, next.state)).records).toEqual([]);
      save({ ...original, response: "恢复后重新回答" }, jsonl);
      const changed = await s.run(options, next.state);
      expect(changed.records.map(r => r.body)).toEqual(["[AI] 恢复后重新回答"]);
    } finally { s.close(); }
  });
}

test("Copilot 转为 JSONL 时即使先读到半行、后来补上请求编号，也保留暂停依据", async () => {
  const s = sessionFixture();
  try {
    const file = s.file(chat);
    const options = { capturePauses: [base + 2402, base + 2692] };
    const one = { ...question, modelState: completed };
    s.write(file, [{ sessionId: "chat", requests: [one] }]);
    const first = await s.run({ ...options, since: base });
    expect(first.records.map(r => r.body)).toEqual(["[我] 再试一次"]);
    unlinkSync(file);
    writeFileSync(file + "l", "{");
    const incomplete = await s.run(options, first.state);
    expect(incomplete.records).toEqual([]);
    s.write(file + "l", [{ kind: 0, v: { sessionId: "chat", requests: [
      { ...one, requestId: "r1", responseTimestamp: undefined },
      { ...question, timestamp: base + 4000, responseTimestamp: base + 6000 },
    ] } }]);
    const next = await s.run(options, incomplete.state);
    expect(next.records.map(r => [r.body, Date.parse(r.t_start)])).toEqual([["[我] 再试一次\n\n[AI] 可以了", base + 4000]]);
  } finally { s.close(); }
});

test("Copilot 同时提问且共用响应时间，下一版删去或改写时刻仍按原答复检查暂停", async () => {
  const s = sessionFixture();
  try {
    const file = s.file(chat);
    const options = { pauses: { "vscode_copilot.session": [base + 2402, base + 2692] } };
    const one = { ...question, modelState: completed };
    const two = { ...question, response: "另一个答复", modelState: { value: 1, completedAt: base + 4000 } };
    s.write(file, [{ sessionId: "chat", requests: [one, two] }]);
    const first = await s.run({ ...options, since: base });
    expect(first.records.map(r => r.body)).toEqual(["[我] 再试一次"]);
    s.write(file, [{ sessionId: "chat", requests: [
      { ...one, responseTimestamp: undefined }, { ...two, responseTimestamp: base + 3999 },
    ] }]);
    const next = await s.run(options, first.state);
    expect(next.records).toEqual([]);
    expect((await s.run({ ...options, since: base }, next.state)).records).toEqual([]);
  } finally { s.close(); }
});

test("Copilot 切换时读到空会话或新草稿，暂停过的原答复仍不能重现", async () => {
  const s = sessionFixture();
  try {
    const file = s.file(chat), options = { capturePauses: [base + 2402, base + 2692] };
    const save = (requests: unknown[]) => s.write(file + "l", [{ kind: 0, v: { sessionId: "chat", requests } }]);
    s.write(file, [{ sessionId: "chat", requests: [{ ...question, modelState: completed }] }]);
    const first = await s.run({ ...options, since: base });
    expect(first.records.map(r => r.body)).toEqual(["[我] 再试一次"]);
    save([]);
    const empty = await s.run(options, first.state);
    save([{ ...question, modelState: { value: 0 } }]);
    const draft = await s.run(options, empty.state);
    expect([...empty.records, ...draft.records]).toEqual([]);
    expect(JSON.stringify(draft.state)).not.toContain(question.response);
    const answer = { ...question, modelState: completed, responseTimestamp: undefined };
    save([answer]);
    const restored = await s.run(options, draft.state);
    expect(restored.records).toEqual([]);
    save([{ ...answer, response: "这次确认了" }]);
    expect((await s.run(options, restored.state)).records.map(r => r.body)).toEqual(["[AI] 这次确认了"]);
  } finally { s.close(); }
});

test("Copilot 改写 JSON 时移除备用时间，仍按同一请求找回上小时的答复", async () => {
  const s = sessionFixture();
  try {
    const file = s.file(chat);
    const save = (request: unknown) => s.write(file, [{ sessionId: "chat", requests: [request] }]);
    const before = { ...question, timestamp: base + 3598000, responseTimestamp: base + 3599999 };
    const now = base + 3900000;
    save(before);
    const first = await s.run({ since: base, now });
    expect(first.records[0]?.body).toBe("[我] 再试一次\n\n[AI] 可以了");
    save({ ...before, responseTimestamp: undefined, modelState: { value: 1, completedAt: base + 3600001 } });
    const next = await s.run({ now }, first.state);
    expect(next.records).toEqual([]);
    expect(replies(file, next.state.databases?.[file])).toMatchObject([
      { message: { time: base + 3599999 }, alternateTime: base + 3600001 },
    ]);
  } finally { s.close(); }
});

test("Copilot 的备用时刻与另一条答复重合时，不能拿它匹配另一轮的回执", () => {
  const s = sessionFixture();
  try {
    const file = s.file(chat);
    s.write(file, [{ sessionId: "chat", requests: [
      question, { ...question, timestamp: base + 2300, modelState: completed },
    ] }]);
    const results = replies(file);
    expect(results.map(r => r.message?.time)).toEqual([base + 2402, base + 2692]);
    expect(results[1]?.alternateTime).toBeUndefined();
  } finally { s.close(); }
});

test("Copilot 同时发出两个相同问题，缺少备用时刻的另一条答复不能借用前一条的时刻", async () => {
  const s = sessionFixture();
  try {
    const file = s.file(chat);
    s.write(file, [{ sessionId: "chat", requests: [question] }]);
    const first = await s.run({ since: base });
    s.write(file, [{ sessionId: "chat", requests: [
      { ...question, modelState: completed },
      { ...question, responseTimestamp: undefined, modelState: { value: 1, completedAt: base + 4100 } },
    ] }]);
    const next = await s.run({}, first.state);
    expect(next.records.map(r => [r.body, Date.parse(r.t_start)])).toEqual([["[AI] 可以了", base + 4000]]);
  } finally { s.close(); }
});

test("Copilot 同时同文的两轮有独立请求编号，暂停只拦对应答复，顺序不影响结果", async () => {
  const s = sessionFixture();
  try {
    const file = s.file(chat), options = { since: base, capturePauses: [base + 2402, base + 2692] };
    const paused = { ...question, requestId: "r1", modelState: completed };
    const active = { ...question, requestId: "r2", responseTimestamp: base + 4200,
      modelState: { value: 1, completedAt: base + 4900 } };
    for (const requests of [[paused, active], [active, paused]]) {
      s.write(file, [{ sessionId: "chat", requests }]);
      const first = await s.run(options);
      expect(first.records.map(r => r.context?.extra?.session_turn_ms)).toEqual(["1000", "4900"]);
      s.write(file, [{ sessionId: "chat", requests: requests.map(r => ({ ...r, responseTimestamp: undefined })) }]);
      expect((await s.run(options, first.state)).records).toEqual([]);
    }
  } finally { s.close(); }
});

test("Copilot 未写完的草稿不锁定时刻，首次读到的完整答复按完成时间过滤和排序", async () => {
  const s = sessionFixture();
  try {
    const file = s.file(chat);
    const save = (value: number) => s.write(file, [{ sessionId: "chat", requests: [
      { ...question, modelState: { value, completedAt: value ? base + 6000 : undefined } },
      { ...question, message: "接着问", timestamp: base + 4000, responseTimestamp: undefined,
        modelState: { value: 1, completedAt: base + 5000 }, response: "第二个答复" },
    ] }]);
    save(0);
    const first = await s.run({ since: base });
    expect(first.records[0]?.body).toBe("[我] 再试一次\n\n[我] 接着问\n\n[AI] 第二个答复");
    save(1);
    const done = await s.run({}, first.state);
    expect(done.records.map(r => [r.body, Date.parse(r.t_start)])).toEqual([["[AI] 可以了", base + 6000]]);
    expect((await s.run({ since: base })).records[0]?.body)
      .toBe("[我] 再试一次\n\n[我] 接着问\n\n[AI] 第二个答复\n\n[AI] 可以了");
    expect((await s.run({ since: base, capturePauses: [base + 6000, base + 7000] })).records[0]?.body)
      .toBe("[我] 再试一次\n\n[我] 接着问\n\n[AI] 第二个答复");
  } finally { s.close(); }
});
