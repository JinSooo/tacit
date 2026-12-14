import { expect, test } from "bun:test";
import samples from "../../schema/fixtures/conversation-name-spelling.json";
import { acceptedSpellingPairs, currentNameSpellings, nameSpellingProposals, resolveNameSpellings, spellReadableTurn,
  spellSummaryText } from "../src/conversation-name-spelling.ts";
import type { LLMRequest } from "../src/llm/types.ts";
import { conversationDetail } from "../src/conversations.ts";
import { DistillStore } from "../src/distill/store.ts";
import { conversationStep, type LLM } from "../src/distill/run.ts";
import { updateGeneral } from "../src/general-settings.ts";
import { fixture, ingestMacCapture, setup } from "./helpers.ts";

for (const sample of samples.checks) {
  test(`name spelling: ${sample.name}`, () => {
    const lines = new Map(sample.rows.map((text, line_index) => [line_index + 1,
      { text, source: { record_id: "kite", revision_id: sample.edited ? "edited" : "kite", line_index } }] as const));
    const proposals = nameSpellingProposals(sample.proposals, new Set(lines.keys()));
    const result = resolveNameSpellings(proposals, sample.terms, lines, !sample.private && !sample.excluded);
    expect(result).toHaveLength(sample.expected_ranges);
    if (sample.stale) expect(currentNameSpellings(result, () => undefined)).toEqual([]);
    if (sample.recheck_cached) {
      const { original, term } = proposals[0]!;
      const { text, source } = lines.get(1)!;
      const start = text.indexOf(original);
      const cached = { ...source, start, end: start + original.length, term };
      expect(currentNameSpellings([cached], () => text)).toEqual([]);
    }
  });
}

for (const sample of samples.summary_text) {
  test(`summary wording: ${sample.name}`, () => {
    expect(spellSummaryText(sample.text, new Map(Object.entries(sample.pairs)))).toBe(sample.expected);
  });
}

test("accepted ranges yield the original-to-name pairs used for the summary wording", () => {
  const sample = samples.checks[0]!;
  const lines = new Map(sample.rows.map((text, line_index) => [line_index + 1,
    { text, source: { record_id: "kite", revision_id: "kite", line_index } }] as const));
  const result = resolveNameSpellings(nameSpellingProposals(sample.proposals, new Set(lines.keys())), sample.terms, lines);
  const proposal = (sample.proposals as { original: string; term: string }[])[0]!;
  expect(acceptedSpellingPairs(result, lines)).toEqual(new Map([[proposal.original, proposal.term]]));
});

test("readable display keeps the raw text and uses UTF-16 ranges", () => {
  const { wire, original_text, stored } = samples.display;
  const { spellings, ...turn } = wire.turns[0]!;
  expect(spellReadableTurn({ ...turn, text: original_text }, stored)).toEqual({ ...turn, spellings });
});

test("one model call attaches marks to the current summary and deletion withdraws them", async () => {
  const ctx = setup();
  try {
    updateGeneral(ctx.db, { language: "zh" });
    const project = fixture({ body: "请核对展柜档案。", t_start: "2026-12-09T10:00:00+08:00", context: { repo: "/virtual/纸鸢档案" } });
    expect(ctx.db.ingest([project]).accepted).toBe(1);
    const store = new DistillStore(ctx.db);
    store.upsertProject({ id: "kite", name: "纸鸢档案", keys: { repos: ["/virtual/纸鸢档案"], chats: [], hosts: [] } });
    const time = "2026-12-10T10:00:00+08:00";
    const first = fixture({ source: "mac.audio", kind: "span", capture: { method: "asr" }, t_start: time,
      t_end: "2026-12-10T10:00:25+08:00", body: "[10:00:03] 我：" + samples.display.original_text });
    const second = fixture({ source: "mac.audio", kind: "span", capture: { method: "asr" }, t_start: "2026-12-10T10:00:30+08:00",
      t_end: "2026-12-10T10:01:00+08:00", body: "[10:00:31] 对方 1：" + "展柜的侧面记得留出一截空隙。".repeat(20) });
    ingestMacCapture(ctx.db, [first, second]);
    const now = Date.parse("2026-12-10T10:15:00+08:00");
    const requests: LLMRequest[] = [];
    const llm: LLM = { async complete<T>(request: LLMRequest) {
      requests.push(request);
      // The model fixes the transcript but keeps the misheard name in its own title (seen with a real small model).
      return { ok: true, ms: 0, data: {
        title: "纸园档案的展柜位置", summary: "先核对档案，再把档案移到左侧。", points: [],
        name_spellings: [null, { line: 1, original: "纸园档案", term: "纸鸢档案" }],
      } as T };
    } };
    expect(await conversationStep({ db: ctx.db, llm }, now)).toMatchObject({ calls: 1, done: 1 });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.prompt).toContain("name_spellings");
    expect(requests[0]!.prompt).toContain('"纸鸢档案"');
    expect(requests[0]!.schema).toMatchObject({ properties: { name_spellings: { type: "array" } } });
    const detail = conversationDetail(ctx.db, first.id, now);
    expect(detail.title).toBe("纸鸢档案的展柜位置");
    expect(detail.turns[0]?.text).toBe(samples.display.wire.turns[0]!.text);
    expect(detail.turns[0]?.spellings).toEqual(samples.display.wire.turns[0]!.spellings);
    expect(detail.records[0]?.body).toBe(first.body);
    expect(ctx.db.delete(second.id)).toBe(true);
    const after = conversationDetail(ctx.db, first.id, now);
    expect(after.summary).toBeNull();
    expect(after.turns[0]?.text).toBe(samples.display.original_text);
    expect(after.turns[0]?.spellings).toBeUndefined();
    expect(ctx.db.db.prepare("SELECT count(*) n FROM conversation_name_spellings").get()).toEqual({ n: 0 });
  } finally { ctx.cleanup(); }
});
