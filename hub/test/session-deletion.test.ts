import { describe, expect, test } from "bun:test";
import { HubDB } from "../src/db.ts";
import { historyImport } from "../src/devices/history-import.ts";
import { reconcileHistory } from "../src/history-reconcile.ts";
import { appendTurnClock, recoverySessionName } from "../../packages/record/session-delivery.ts";
import { toLocalIso, type RecordV1 } from "../../packages/record/index.ts";
import { fixture, setup } from "./helpers.ts";

const hour = Date.parse("2026-02-03T15:00:00Z");
const stamp = new Date(hour).toISOString();
const name = "fictional-session";
const previous = name + "#" + stamp;
const replay = name + "#r" + "a".repeat(32) + "#" + stamp;
const phrase = "[我] 晴山站北门";
function batch(ref: string, messages: [number, string][], overrides: Partial<RecordV1> = {}): RecordV1 {
  const clock: number[] = [];
  for (const [ms, message] of messages) appendTurnClock(clock, ms, message);
  return fixture({ source: "codex.session", source_ref: ref, t_start: toLocalIso(hour + messages[0]![0]),
    t_end: toLocalIso(hour + messages.at(-1)![0]), title: messages[0]![1].split("\n")[0]!, kind: "span",
    body: messages.map(([, text]) => text).join("\n\n"), capture: { method: "file" },
    context: { app: "codex", extra: { session_turn_ms: clock.join(","), provider: "fixture" } }, ...overrides });
}

describe("deleted AI session turns", () => {
  test.each(["forward", "reverse"])("consecutive old batches may touch in the same second, %s", order => {
    const s = setup();
    try {
      const old = { context: { app: "codex" } };
      const a = batch(previous, [[1000, phrase], [2500, "[AI] 整理路线"]], old);
      const b = batch(previous + "#2", [[2800, "[AI] 步行即可"], [3800, "[AI] 带水"]], old);
      const c = batch(previous + "#3", [[3900, "[我] 换乘地点呢？"]], old);
      expect(s.db.ingest(order === "reverse" ? [c, b, a] : [a, b, c])).toMatchObject({ accepted: 3, duplicates: 0 });
      expect(s.db.stored(b.id)?.body).toBe(b.body);
      expect(s.db.ingest([b, a, c])).toMatchObject({ accepted: 0, duplicates: 3 });
    } finally { s.cleanup(); }
  });

  test.each(["identical", "repacked", "overlap", "damaged", "private", "corrected", "deleted", "recovery"] as const)(
    "ordinary legacy batch boundaries cannot override %s", scenario => {
    const s = setup();
    try {
      const old = { context: { app: "codex" } };
      const a = batch(previous, [[1000, phrase], [3000, "[AI] 整理路线"]], {
        ...old, sensitivity: scenario === "private" ? "private" : "normal",
      });
      expect(s.db.ingest([a]).accepted).toBe(1);
      if (scenario === "corrected") {
        const edit = fixture({ source: "manual.correction", corrects: a.id, sensitivity: "private",
          body: "仅本人可见", capture: { method: "manual" } });
        expect(s.db.ingest([edit]).accepted).toBe(1);
      }
      if (scenario === "deleted") expect(s.db.delete(a.id)).toBeTrue();
      const at = scenario === "overlap" ? 2000 : 3000;
      const text = scenario === "identical" ? "[AI] 整理路线" : scenario === "repacked" ? phrase : "[AI] 步行即可";
      const b = batch((scenario === "recovery" ? replay : previous) + "#2", [[at, text], [4300, "[AI] 带水"]],
        scenario === "damaged" ? { context: { extra: { session_turn_ms: "bad" } } } : old);
      expect(s.db.ingest([b])).toMatchObject({ accepted: 0, duplicates: 1 });
      expect(s.db.stored(b.id)).toBeNull();
    } finally { s.cleanup(); }
  });

  test("keep independent turns with the same author, text or timestamp, including a second repack after restart", () => {
    const s = setup();
    try {
      const quote = phrase + "\n\n[AI] 这是引用的材料";
      const original = batch(previous, [[1200, quote], [1245, "[AI] 收到了"]]);
      expect(s.db.ingest([original]).accepted).toBe(1);
      expect(s.db.delete(original.id)).toBe(true);
      const markers = s.db.db.prepare("SELECT * FROM session_deleted_turns").all();
      expect(markers).toHaveLength(1);
      expect(JSON.stringify(markers)).not.toMatch(/晴山|引用|收到了/);
      s.db.close();
      s.db = new HubDB(s.file, s.config.dbKey);
      const next = batch(replay, [[1200, quote], [1200, "[我] 另存这个方案"], [1245, "[AI] 收到了"], [1660, "[AI] 收到了"]]);
      expect(s.db.ingest([next]).accepted).toBe(1);
      expect(s.db.stored(next.id)).toMatchObject({ body: "[我] 另存这个方案\n\n[AI] 收到了",
        context: { extra: { session_turn_ms: "1200,1660", provider: "fixture" } } });
      expect(JSON.stringify(s.db.stored(next.id))).not.toContain("晴山");
      expect(s.db.list(new URLSearchParams({ q: "晴山站" })).records).toEqual([]);
      expect(s.db.delete(next.id)).toBe(true);
      const last = batch(replay + "#2", [[1200, quote], [1245, "[AI] 收到了"], [1660, "[AI] 收到了"], [4_000, phrase]]);
      expect(s.db.ingest([last]).accepted).toBe(1);
      expect(s.db.stored(last.id)).toMatchObject({ t_start: toLocalIso(hour + 4000), body: phrase });
    } finally { s.cleanup(); }
  });

  test("an upgraded database with only an hour and a deletion time shields that hour until deletion", () => {
    const s = setup();
    try {
      const old = batch(previous + "#2", [[1000, phrase]]);
      s.db.db.prepare("INSERT INTO tombstones VALUES(?,?,?,?,?)").run(old.id, old.source, old.source_ref, "opaque", new Date(hour + 3000).toISOString());
      s.db.db.exec("DROP TABLE session_deleted_turns");
      s.db.close();
      s.db = new HubDB(s.file, s.config.dbKey);
      const adjacent = batch(replay, [[1000, phrase], [3001, "[我] 改在南门"]]);
      const otherTool = batch(replay, [[1000, phrase]], { source: "claude_code.session" });
      const otherSession = batch(replay.replace(name, name + "#different"), [[1000, phrase]]);
      const nextHour = batch(replay.replace(stamp, new Date(hour + 3600000).toISOString()), [[1000, phrase]],
        { t_start: toLocalIso(hour + 3601000), t_end: toLocalIso(hour + 3601000) });
      expect(s.db.ingest([adjacent, otherTool, otherSession, nextHour]).accepted).toBe(4);
      expect(s.db.stored(adjacent.id)?.body).toBe("[我] 改在南门");
      for (const r of [otherTool, otherSession, nextHour]) expect(s.db.stored(r.id)?.body).toBe(phrase);
    } finally { s.cleanup(); }
  });

  test("a record from an older collector only blocks its own interval, malformed overlapping batches are withheld", () => {
    const s = setup();
    try {
      const plain = batch(previous, [[2100, phrase], [3400, "[AI] 到了"]], { context: { app: "codex" } });
      expect(s.db.ingest([plain]).accepted).toBe(1);
      expect(s.db.delete(plain.id)).toBe(true);
      const invalid = ["-1", "2100,3500", "x", "3600000", "1000", "0.3"].map((clock, i) =>
        batch(replay + "#" + (i + 2), [[2100, phrase]], { context: { extra: { session_turn_ms: clock } } }));
      expect(s.db.ingest(invalid)).toMatchObject({ duplicates: invalid.length, accepted: 0, rejected: [] });
      const mixed = batch(replay, [[1500, "[我] 甲"], [2100, phrase], [3400, "[AI] 到了"], [4500, "[我] 乙"]]);
      expect(s.db.ingest([mixed]).accepted).toBe(1);
      expect(s.db.stored(mixed.id)?.body).toBe("[我] 甲\n\n[我] 乙");
    } finally { s.cleanup(); }
  });

  test("long unicode names use the same deletion guard in either direction with no cross-session match", () => {
    const s = setup();
    try {
      const long = "虚构🐚".repeat(150);
      const old = batch(long + "#" + stamp, [[20, phrase]]);
      const compact = recoverySessionName(long);
      expect(s.db.ingest([old]).accepted).toBe(1);
      expect(s.db.delete(old.id)).toBe(true);
      const recovered = batch(replay.replace(name, compact), [[20, phrase], [60, "[我] 接着说"]]);
      const different = batch(replay.replace(name, recoverySessionName(long + "x")), [[20, phrase]]);
      expect(s.db.ingest([recovered, different]).accepted).toBe(2);
      expect(s.db.stored(recovered.id)?.body).toBe("[我] 接着说");
      expect(s.db.stored(different.id)?.body).toBe(phrase);
      expect(s.db.delete(recovered.id)).toBe(true);
      expect(s.db.ingest([batch(old.source_ref + "#2", [[60, "[我] 接着说"]])]).duplicates).toBe(1);
    } finally { s.cleanup(); }
  });

  test("a conflicting history import rejects the whole source and its cross-batch correction", () => {
    const s = setup();
    try {
      const prior = batch(previous, [[1200, phrase]]);
      s.db.ingest([prior]);
      s.db.delete(prior.id);
      const mixed = batch(replay, [[1200, phrase], [5100, "[我] 海棠馆"]]);
      const patch = fixture({ source: "manual.correction", corrects: mixed.id,
        body: mixed.body + "，稍后再去", capture: { method: "manual" } });
      const send = (op: string, body: Record<string, unknown>) =>
        historyImport(s.db, "fixture-admin", "fixture", hour, "history.import." + op, body);
      const start = send("begin", { hub_id: "fixture", snapshot_id: "a".repeat(64),
        identities: [{ device: "mac", kind: "mac", sources: [mixed.source, patch.source] }] });
      expect(start.status).toBe(200);
      const session_id = (start.body as { session_id: string }).session_id;
      const write = (batch_number: number, record: RecordV1) => send("batch",
        { session_id, batch_number, records: [{ distill_excluded: false, ...record }] });
      expect(write(1, mixed).body).toMatchObject({ items: [{ status: "rejected", code: "needs_review" }] });
      expect(write(2, patch).body).toMatchObject({ items: [{ status: "rejected", code: "correction_target" }] });
      expect(s.db.ingest([mixed], undefined, undefined, { cutImport: "file" }))
        .toMatchObject({ accepted: 0, rejected: [{ status: 409, errors: ["needs_review"] }] });
      expect(s.db.stored(mixed.id)).toBeNull();
      expect(s.db.stored(patch.id)).toBeNull();
      expect(s.db.list(new URLSearchParams({ q: "晴山站" })).records).toEqual([]);
    } finally { s.cleanup(); }
  });

  test("a frozen reconciliation preserves turn markers when the table exists", () => {
    const s = setup();
    try {
      const removed = batch(previous, [[1200, phrase]]);
      s.db.ingest([removed]);
      s.db.close();
      expect(reconcileHistory(s.file, s.config.dbKey, [{ id: removed.id, kind: "deleted" }]))
        .toMatchObject({ items: [{ id: removed.id, status: "applied" }] });
      s.db = new HubDB(s.file, s.config.dbKey);
      const mixed = batch(replay, [[1200, phrase], [1256, "[我] 留下这条"]]);
      expect(s.db.ingest([mixed]).accepted).toBe(1);
      expect(s.db.stored(mixed.id)?.body).toBe("[我] 留下这条");
    } finally { s.cleanup(); }
  });

  test("a natural session name ending in a recovery-like suffix remains distinct", () => {
    const s = setup();
    try {
      const literal = name + "#r" + "a".repeat(32);
      const other = batch(replay, [[1000, phrase]], { context: { extra: { session_ref_literal: true, session_turn_ms: "1000" } } });
      s.db.ingest([other]);
      s.db.delete(other.id);
      const same = batch(replay.replace(name, literal), [[1000, phrase]]);
      const independent = batch(previous, [[1000, phrase]]);
      expect(s.db.ingest([same, independent])).toMatchObject({ accepted: 1, duplicates: 1 });
      expect(s.db.stored(same.id)).toBeNull();
      expect(s.db.stored(independent.id)?.body).toBe(phrase);
    } finally { s.cleanup(); }
  });

  test("a time alias across an hour boundary does not suppress a later unrelated message", () => {
    const s = setup();
    try {
      const key = "b".repeat(32), other = "c".repeat(32);
      const source = "vscode_copilot.session";
      const before = batch(previous, [[3599900, phrase]], {
        source, context: { extra: { session_turn_ms: "3599900", session_turn_keys: key } }
      });
      s.db.ingest([before]);
      s.db.delete(before.id);
      const after = batch(replay.replace(stamp, new Date(hour + 3600000).toISOString()), [[45, phrase], [80, phrase]], {
        source, t_start: toLocalIso(hour + 3600045), t_end: toLocalIso(hour + 3600080),
        context: { extra: { session_turn_ms: "45,80", session_turn_keys: other + ":v:" + key + "," + "d".repeat(32) } }
      });
      expect(s.db.ingest([after]).accepted).toBe(1);
      expect(s.db.stored(after.id)).toMatchObject({ body: phrase, context: { extra: { session_turn_ms: "80" } } });
    } finally { s.cleanup(); }
  });

  test("a QwenWork store switch only suppresses matching copies visible by the original scan", () => {
    const s = setup();
    try {
      const source = "qwenwork.session", content = "a".repeat(32);
      const desktop = batch(previous, [[1000, phrase]], { source, context: { extra: {
        session_turn_ms: "1000", session_turn_keys: "b".repeat(32) + ":d:" + content + ":" + (hour + 300000)
      } } });
      s.db.ingest([desktop]);
      s.db.delete(desktop.id);
      const engine = batch(replay, [[180000, phrase], [360000, phrase]], { source, context: { extra: {
        session_turn_ms: "180000,360000",
        session_turn_keys: ["c", "d"].map(c => c.repeat(32) + ":e:" + content + ":" + (hour + 600000)).join(",")
      } } });
      expect(s.db.ingest([engine]).accepted).toBe(1);
      expect(s.db.stored(engine.id)).toMatchObject({ body: phrase, t_start: toLocalIso(hour + 360000) });
    } finally { s.cleanup(); }
  });

  test("the alias lookup includes prior rows of this transaction and is rebuilt after a rollback", () => {
    const s = setup();
    try {
      const source = "vscode_copilot.session";
      const response = (hours: number, tag: string, content: string) => {
        const at = hour + hours * 3_600_000;
        return batch(previous.replace(stamp, new Date(at).toISOString()), [[1200, content]], {
          source, t_start: toLocalIso(at + 1200), t_end: toLocalIso(at + 1200),
          context: { extra: { session_turn_ms: "1200", session_turn_keys: tag.repeat(32) + ":c:" + "a".repeat(32) } }
        });
      };
      const first = response(0, "1", "[AI] 合成答复");
      const alias = response(1, "2", "[AI] 合成答复");
      // An interrupted batch must not create a negative cache outside its transaction.
      expect(() => s.db.db.transaction(() => {
        expect(s.db.ingest([first, alias])).toMatchObject({ accepted: 1, duplicates: 1 });
        throw new Error("rollback fixture");
      })()).toThrow("rollback fixture");
      expect(s.db.ingest([alias, first])).toMatchObject({ accepted: 1, duplicates: 1 });
      expect(s.db.stored(first.id)).toBeNull();
      expect(s.db.stored(alias.id)?.body).toBe("[AI] 合成答复");
      expect(s.db.delete(alias.id)).toBe(true);
      expect(s.db.ingest([first]).duplicates).toBe(1);
    } finally { s.cleanup(); }
  });

  test("a failed delete rolls back the new marker with the original and its search row", () => {
    const s = setup();
    try {
      const source = batch(previous, [[2, phrase]]);
      expect(s.db.ingest([source]).accepted).toBe(1);
      s.db.db.exec("CREATE TRIGGER fail_session_delete BEFORE DELETE ON records BEGIN SELECT RAISE(ABORT, 'fixture'); END");
      expect(() => s.db.delete(source.id)).toThrow("fixture");
      expect(s.db.stored(source.id)?.body).toBe(phrase);
      expect(s.db.db.prepare("SELECT * FROM session_deleted_turns").all()).toHaveLength(0);
      expect(s.db.db.prepare("SELECT * FROM tombstones").all()).toHaveLength(0);
      expect(s.db.list(new URLSearchParams({ q: "晴山站" })).records).toHaveLength(1);
    } finally { s.cleanup(); }
  });
});
