import { expect, test } from "bun:test";
import { utimesSync } from "node:fs";
import sample from "../../schema/fixtures/capture-pauses.json";
import { at, base, sessionFixture } from "./adapter-fixture.ts";

const note = (minute: number) => ({
  type: "user", sessionId: "demo", timestamp: at(minute), message: { role: "user", content: "虚构留言" + minute },
});

test("全局暂停与单工具停用取并集，重读和迟到追加均按消息时间过滤", async () => {
  const f = sessionFixture();
  try {
    const file = f.file("claude/projects/demo/demo.jsonl");
    const options = { now: base + 130 * 60_000, capturePauses: sample.intervals,
      pauses: { "claude_code.session": [Date.parse(at(76)), Date.parse(at(77))] } };
    f.write(file, [1, 15, 74, 75, 76, 77, 85, 87].map(note));
    const first = await f.run({ ...options, since: base });
    expect(first.records.map(r => r.body)).toEqual(["[我] 虚构留言1", "[我] 虚构留言75\n\n[我] 虚构留言77", "[我] 虚构留言87"]);
    f.write(file, [note(38), note(90)], true);
    const next = await f.run(options, first.state);
    expect(next.records.map(r => r.body)).toEqual(["[我] 虚构留言90"]);
    const replay = await f.run({ ...options, since: base }, next.state);
    expect(replay.records).toEqual([]);
  } finally { f.close(); }
});

test("重启重新检查待合并消息，不丢弃暂停前尚未提交的文字", async () => {
  const f = sessionFixture();
  try {
    const file = f.file("claude/projects/demo/demo.jsonl");
    f.write(file, [note(14), note(15)]);
    const now = Date.parse(at(15)) + 1000;
    utimesSync(file, now / 1000, now / 1000);
    const pending = await f.run({ since: base, now });
    expect(pending.records).toEqual([]);
    const result = await f.run({ now: Date.parse(at(90)), capturePauses: sample.intervals }, pending.state);
    expect(result.records.map(r => r.body)).toEqual(["[我] 虚构留言14"]);
    expect(JSON.stringify(result.state)).not.toContain("虚构留言15");
  } finally { f.close(); }
});

test.each(["global", "tool"])("跨过八天重读窗口，分支再开分支也不补录暂停期的原话（%s）", async mode => {
  const f = sessionFixture();
  try {
    const options = mode === "global" ? { capturePauses: sample.intervals }
      : { pauses: { "claude_code.session": sample.intervals } };
    const save = (id: string, minute: number, from?: string) => {
      const file = f.file(`claude/projects/demo/${id}.jsonl`);
      f.write(file, [{ ...note(15), sessionId: id, uuid: id, timestamp: at(minute),
        ...(from ? { forkedFrom: { sessionId: from, messageUuid: from } } : {}) }]);
      utimesSync(file, new Date(at(minute)), new Date(at(minute)));
      return file;
    };
    save("root", 15);
    const first = await f.run({ ...options, since: base, now: Date.parse(at(75)) });
    expect(first.records).toEqual([]);
    save("middle", 75, "root");
    const middle = await f.run({ ...options, now: Date.parse(at(90)) }, first.state);
    const later = 10 * 24 * 60;
    const expired = await f.run({ ...options, now: Date.parse(at(later)) }, middle.state);
    expect(expired.state.replaySince).toBeGreaterThan(Date.parse(at(75)));
    const fork = save("leaf", later + 1, "middle");
    // A distinct message with the same text and a changed copy must both survive.
    f.write(fork, [
      { ...note(15), timestamp: at(later + 2), sessionId: "leaf", uuid: "own" },
      { ...note(later + 3), sessionId: "leaf", uuid: "edited", forkedFrom: { sessionId: "root", messageUuid: "root" } },
    ], true);
    utimesSync(fork, new Date(at(later + 3)), new Date(at(later + 3)));
    const result = await f.run({ ...options, now: Date.parse(at(later + 12)) }, expired.state);
    expect(result.records.map(r => r.body)).toEqual([`[我] 虚构留言15\n\n[我] 虚构留言${later + 3}`]);
    expect(middle.records).toEqual([]);
  } finally { f.close(); }
});
