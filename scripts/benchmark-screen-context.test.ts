import { expect, test } from "bun:test";
import { expireAuditQueries } from "../hub/src/agent-audit.ts";
import { receiptTransaction } from "../hub/src/history-durability.ts";
import { expireScreenTextBatch, screenTextRetentionMs } from "../hub/src/screen-text-retention.ts";
import { fixture, setup } from "../hub/test/helpers.ts";
import { benchmark, compare, ScreenLookup } from "./benchmark-screen-context.ts";

const start = Date.parse("2027-02-05T14:00:00+08:00"), device = "mac-aaaaaaaa";
const at = (s: number) => new Date(start + s * 1000).toISOString();
const scope = { from: start - 120_000, to: start + 600_000, device, cue: "双色船帆", term: "工艺要求", who: "self" as const };
const screen = (body = "双色船帆  帆布袋") => fixture({ device, title: "样式", t_start: at(0), body, capture: { method: "ocr" } });
const audio = (s: number, text = "帆布袋用双线缝。", speaker = "我") => fixture({ device, source: "mac.audio",
  kind: "span", title: "合成录音", t_start: at(s), t_end: at(s + 2), capture: { method: "asr" },
  body: `[${at(s + 8 * 3600).slice(11, 19)}] ${speaker}：${text}` });
let ctx: ReturnType<typeof setup>;
function example(name: string, check: () => void) {
  test(name, () => {
    ctx = setup(() => start);
    try { receiptTransaction(ctx.db.db, check); } finally { ctx.cleanup(); }
  }, 20_000);
}
const lookup = (now = start + 600_000) => new ScreenLookup(ctx.db, scope, now);

example("only the requested speaker can supply a quote, and only the visible matching line supplies the hint", () => {
  const visual = screen("双色船帆  帆布袋\n旁边栏  笔记本");
  const self = audio(29), other = audio(10, "帆布袋得手缝。", "对方 2");
  const mixed = audio(15);
  mixed.body += "\n[14:00:16] 对方 1：帆布袋要绣花。";
  const unknown = audio(20, "帆布袋加口袋。", "未标记");
  const staleClock = { ...audio(5), body: audio(300).body };
  expect(ctx.db.ingest([visual, self, other, mixed, unknown, staleClock]).accepted).toBe(6);
  const report = compare(lookup());
  expect(report.screen?.line).toBe("双色船帆  帆布袋");
  expect(report.groups.nearWord.map(s => s.quote)).toEqual([self.body]);
  const peer = compare(new ScreenLookup(ctx.db, { ...scope, who: "other" }, start + 600_000));
  expect(peer.groups.nearWord.map(s => s.quote)).toEqual([other.body]);
});

example("clamp both edges to the requested day and device, then enforce the time window", () => {
  const atEdge = audio(60);
  expect(ctx.db.ingest([screen(), audio(-1), atEdge, audio(61), { ...audio(8), device: "mac-bbbbbbbb" }]).accepted).toBe(5);
  const check = (to: number) => compare(new ScreenLookup(ctx.db, { ...scope, from: start, to: start + to }, start + 600_000));
  expect(check(59_999).groups.near).toEqual([]);
  expect(check(61_000).groups.nearWord.map(r => r.record_id)).toEqual([atEdge.id]);
  expect(check(61_000).groups.wordUnique).toEqual([]);
});

example("ordinary titles cannot impersonate a stored visual description or a speech turn", () => {
  const fake = { ...screen(""), title: "图板 · 画面推测 · 双色船帆 帆布袋" };
  expect(ctx.db.ingest([fake, audio(6)]).accepted).toBe(2);
  const report = compare(lookup());
  expect(report.screens).toEqual([fake.id]);
  expect(report.screen).toBeUndefined();
  expect(report.groups.near).toEqual([]);
});

example("a screen-only quote is not speech, and expired body hits cannot be reused", () => {
  const visual = screen("双色船帆  帆布袋  [我] 工艺要求是双线缝。");
  expect(ctx.db.ingest([visual]).accepted).toBe(1);
  const reader = lookup();
  const [hit] = reader.search(scope.cue).strict;
  expect(reader.anchor(hit!)?.record_id).toBe(visual.id);
  expect(compare(reader).groups.near).toEqual([]);
  const after = start + screenTextRetentionMs + 1;
  expect(lookup(after).anchor(hit!)).toBeUndefined();
  expect(expireScreenTextBatch(ctx.db, after)).toBe(1);
  expect(reader.anchor(hit!)).toBeUndefined();
  expect(lookup(after).search(scope.cue).strict).toEqual([]);
});

example("diagnostic control: a derived OCR search term can outlive the source in ordinary query audit", () => {
  const visual = screen("双色船帆  松木桨");
  expect(ctx.db.ingest([visual]).accepted).toBe(1);
  const { screen: anchor } = compare(lookup());
  expect(anchor?.pivot).toBe("松木桨");
  // The word appeared only on screen. The question and the recording corpus do not contain it.
  const audit = () => ctx.db.db.prepare<[string], { at: string }>(
    "SELECT at FROM agent_reads WHERE kind='search' AND json_extract(args,'$.q')=?").get(anchor!.pivot!);
  const queryTime = Date.parse(audit()!.at);
  const day = 86_400_000;
  expect(expireScreenTextBatch(ctx.db, start + 3 * day)).toBe(1);
  expect(ctx.db.stored(visual.id)?.body).toBe("");
  expireAuditQueries(ctx.db, queryTime + 3 * day);
  expect(audit()).toBeDefined();
  expireAuditQueries(ctx.db, queryTime + 7 * day);
  expect(audit()).toBeUndefined();
});

example("a correction must keep the recording's source and time, and later withdrawal cancels the hit", () => {
  const visual = screen(), original = audio(9);
  const edit = fixture({ device, source: "manual.correction", corrects: original.id, t_start: at(150),
    title: original.title, body: audio(9, "帆布袋用单线缝。").body, capture: { method: "manual" } });
  expect(ctx.db.ingest([visual, original]).accepted).toBe(2);
  const reader = lookup();
  const [old] = reader.search("帆布袋", reader.audio).strict;
  expect(reader.voice(old!)?.version_id).toBe(original.id);
  expect(ctx.db.ingest([edit]).accepted).toBe(1);
  expect(reader.voice(old!)).toBeUndefined();
  const report = compare(lookup());
  for (const result of [report.groups.word, report.groups.nearWord]) {
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ record_id: original.id, version_id: edit.id, quote: edit.body,
      source: original.source, t_start: original.t_start });
  }
  ctx.db.withdrawHistoryPrivacy(original.id, ctx.db.effective(original.id)!);
  expect(reader.voice(old!, true)).toBeUndefined();
  expect(compare(lookup()).groups.near).toEqual([]);
});

example("deletion or a private correction invalidates an earlier visible screen handle", () => {
  for (const mode of ["delete", "private"]) {
    const row = screen();
    expect(ctx.db.ingest([row]).accepted).toBe(1);
    const reader = lookup();
    const [hit] = reader.search(scope.cue).strict;
    expect(reader.anchor(hit!)?.record_id).toBe(row.id);
    if (mode === "delete") expect(ctx.db.delete(row.id)).toBeTrue();
    else ctx.db.withdrawHistoryPrivacy(row.id, ctx.db.effective(row.id)!);
    expect(reader.anchor(hit!)).toBeUndefined();
    expect(reader.search(scope.cue).strict).toEqual([]);
  }
});

example("a truncated time page never establishes uniqueness even if only one matching voice is visible", () => {
  const many = Array.from({ length: 9 }, (_, i) => audio(i + 1, "帆布袋加内衬。", i === 8 || i === 0 ? "我" : "对方 1"));
  expect(ctx.db.ingest([screen(), ...many]).accepted).toBe(10);
  const { groups } = compare(lookup());
  expect(groups.near).toHaveLength(1);
  expect(groups.nearUnique).toEqual([]);
  expect(groups.nearWord).toEqual([]);
  expect(groups.wordUnique).toEqual([]);
});

test("the locked development set distinguishes recovered quotes from wrong links and obsolete claims", () => {
  const { results, traces } = benchmark("development");
  expect(results.split).toMatchObject({ found: 1, falseQuestions: 0 });
  expect(results.near).toMatchObject({ found: 5, falseQuestions: 1, links: 6, badLinks: 2, obsolete: 1 });
  expect(results.nearWord).toMatchObject({ found: 3, links: 2, badLinks: 0 });
  expect(traces.find(t => t.id === "D07")!.hits.near).toEqual(["D07.1", "D07.2"]);
}, 20_000);

test("frozen holdout separates visible descriptions, speaker evidence, and misleading screen associations", () => {
  const { traces, results } = benchmark("holdout");
  const find = (id: string) => traces.find(t => t.id === id)!;
  expect(find("H05").anchor?.via).toBe("description");
  expect(find("H05").evidence["H05.1"]!.source).toBe("windows.audio");
  expect(find("H18").anchor?.via).toBe("body");
  for (const id of ["H19", "H20", "H24", "H25", "H26", "H27", "H40"]) {
    expect(find(id).anchor).toBeUndefined();
  }
  for (const id of ["H21", "H22", "H23", "H28", "H29", "H30", "H31", "H32", "H33", "H34"]) {
    expect(find(id).evidence).toEqual({});
  }
  expect(find("H09").rightScreen).toBeFalse();
  expect(find("H13").hits.nearWord).toEqual(find("H13").old);
  expect(find("H13").hits.wordUnique).toEqual([]);
  expect(find("H44").gold).toEqual([]);
  expect(results.nearWord.badLinks).toBeGreaterThan(results.nearWord.falseQuestions);
  expect(results.nearWord.vsSplit.lost).toEqual([]);
}, 20_000);
