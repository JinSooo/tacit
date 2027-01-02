import { expect, test } from "bun:test";
import chapters from "../../../schema/fixtures/conversation-chapters.json";
import lineEdits from "../../../schema/fixtures/conversation-line-correction.json";
import names from "../../../schema/fixtures/conversation-name-spelling.json";
import aliases from "../../../schema/fixtures/conversation-participant-alias.json";
import readable from "../../../schema/fixtures/conversation-readable.json";
import pauses from "../../../schema/fixtures/conversation-reading-pauses.json";
import repeats from "../../../schema/fixtures/conversation-reading-repeats.json";
import shares from "../../../schema/fixtures/conversation-share.json";
import speakers from "../../../schema/fixtures/conversation-speaker-correction.json";
import voices from "../../../schema/fixtures/speaker-recognition.json";
import { voiceDirectory, voiceSearchStartsAt } from "./voiceDirectory";
import summaries from "../../../schema/fixtures/conversation-summary-preview.json";
import { chapterStarts, readingOmissions, readingText, summaryPreview } from "../../../packages/record/conversation-reading";
import { replaceLine, replaceSpeaker, speakerChoices } from "../../../packages/record/conversation-line";
import { normalizeParticipantName, numberedParticipant } from "../../../packages/record/conversation-participant";
import { sharePreview, shareText } from "./shareText";
import { originalDisplay, originalRows, indexConversation, rawCopy, sourceKey, speakerTitles } from "./transcript";

test("chapter offsets stay relative to the first utterance, including across midnight", () => {
  for (const { starts, indices } of chapters) expect(chapterStarts(starts)).toEqual(indices);
});

test("summary preview cuts at a full sentence before falling back to whole characters", () => {
  for (const [full, short] of summaries) expect(summaryPreview(full!, true)).toBe(short!);
  expect(summaryPreview(summaries[1]![0]!, false)).toBe(summaries[1]![0]!);
});

test("sentence submissions preserve surrounding lines and use exact version and text coordinates", () => {
  for (const row of lineEdits) {
    const result = replaceLine({ id: row.revision_id, body: row.body }, row, row.new_text);
    expect<number>(result.status).toBe(row.status);
    if (result.status === 200) expect(result.body).toBe(row.result!);
  }
});

test("changing or restoring the speaker preserves wording and clocks and only offers speakers from this recording", () => {
  for (const row of speakers.edits) {
    const result = replaceSpeaker({ id: row.revision_id, body: row.body }, row, row.new_speaker);
    expect<number>(result.status).toBe(row.status);
    if (result.status === 200) expect(result.body).toBe(row.result!);
  }
  for (const row of speakers.candidates) {
    expect(speakerChoices(row.body, row.line_index, row.aliases as Record<string, string>, row.original_speaker))
      .toEqual({ candidates: row.candidates, restore: row.restore });
  }
});

test("participant names are validated and only replace the matching numbered marker", () => {
  for (const row of aliases.labels) expect(numberedParticipant(row.line) ?? null).toBe(row.number);
  for (const row of aliases.validation) expect(normalizeParticipantName(row.input) ?? null).toBe(row.normalized);
  for (const row of aliases.edits) {
    const normal = normalizeParticipantName(row.input);
    expect(normal !== undefined && normal !== row.original).toBe(row.save);
  }
  const [person, other] = originalRows([{ id: "sample", t_start: "2026-12-10T09:00:00Z", t_end: null,
    body: "[09:00:00] 对方 1：白色\n[09:00:01] 对方 2：蓝色",
    participant_aliases: [{ participant: "1", name: "纸鸢", alias_revision: "named" }] }]);
  expect(originalDisplay(person!, "en")).toBe("[09:00:00] 纸鸢：白色");
  expect(originalDisplay(other!, "en")).toBe("[09:00:01] Speaker 2：蓝色");
});

test("summary sources resolve against the exact raw row, even for same-clock or filtered lines", () => {
  for (const detail of readable) {
    const rows = originalRows(detail.records);
    const { bySource, byTurn, hasText } = indexConversation(detail, rows);
    for (const [index, sources] of detail.point_sources.entries()) {
      expect(sources.map(source => bySource.get(sourceKey(source)))).toEqual(detail.raw_rows[index]!);
      expect(sources.every(source => hasText(sourceKey(source)))).toBe(true);
      expect(sources.some(source => hasText(sourceKey({ ...source, revision_id: "stale" })))).toBe(false);
    }
    for (const [i, turn] of detail.turns.entries())
      expect(turn.sources.every(source => byTurn.get(sourceKey(source)) === i)).toBe(true);
  }
});

test("midnight clocks skip unclocked lines without losing CRLF, selection coordinates or aliases", () => {
  const body = "[23:59:55] 我：第一行\r\n\r\n续行🌿\n对方 1：接着看\n[00:00:03] 我：下一页";
  const plain = { id: "paper", t_start: "2026-12-20T23:59:50+08:00", t_end: null, body };
  const records = [{ ...plain, participant_aliases: [{ participant: "1", name: "松果", alias_revision: "a" }] }];
  const rows = originalRows(records);
  const { bySource, hasText } = indexConversation({ records, turns: [] }, rows);
  expect(rows.map(row => row.clock)).toEqual([
    Date.parse("2026-12-20T23:59:55+08:00"), undefined, undefined, undefined, Date.parse("2026-12-21T00:00:03+08:00"),
  ]);
  expect(bySource.get(rows[1]!.key)).toBe(1);
  expect(hasText(rows[1]!.key)).toBe(false);
  expect(hasText(rows[2]!.key)).toBe(true);
  expect(rows.map(row => body.slice(row.start, row.end)).join("\n")).toBe(body);
  expect(rawCopy({ records: [plain] })).toBe(body);
  expect(rawCopy({ records })).toBe(body.replace("对方 1", "松果"));
});

for (const [label, fixtures] of [["pauses", pauses], ["repeats", repeats]] as const) {
  test(`reading removes only the specified ${label} within an unedited sentence`, () => {
    for (const [text, expected] of fixtures) {
      const source = { record_id: "original", revision_id: "original", line_index: 0, start: 0, end: text!.length };
      const turn = { at: "", speaker: "我", text: text!, sources: [source] };
      expect(readingText(turn)).toBe(expected!);
      expect(readingText({ ...turn, sources: [{ ...source, revision_id: "edited" }] })).toBe(text!);
    }
  });
}

test("known spelling annotations mark their UTF-16 span without changing the original", () => {
  const { wire, original_text } = names.display;
  const turn = wire.turns[0]!;
  const mark = turn.spellings[0]!;
  expect(original_text.slice(mark.start, mark.end)).toBe(mark.original);
  expect(readingText(turn)).toBe(turn.text);
  expect(readingOmissions(turn)).toEqual([]);
  expect(originalRows(wire.records)[0]?.text).toBe(original_text);
});

test("share previews expose exactly the summary or the first nonblank paragraph", () => {
  for (const { summary, turns, preview } of shares) {
    const detail = { state: "ready" as const, summary, turns: turns.map(turn => ({ ...turn, at: "" })) };
    expect(sharePreview(detail)?.brief ?? null).toBe(preview);
    expect(sharePreview({ ...detail, state: "excluded" })).toBeUndefined();
    expect(sharePreview({ ...detail, state: "private" })).toBeUndefined();
    expect(shareText(detail, "zh")?.brief ?? null).toBe(preview);
    expect(shareText({ ...detail, state: "private" }, "zh")).toBeUndefined();
  }
});

test("a paragraph is heard up to the next one, and only where both places are certain", () => {
  const at = (time: string) => Date.parse(`2026-12-10T${time}Z`);
  const record = (id: string, start: string, end: string, body: string) => ({ id, t_start: `2026-12-10T${start}Z`, t_end: `2026-12-10T${end}Z`, body });
  const turn = (time: string, text: string, ...sources: [string, number, number, number][]) => ({ at: `2026-12-10T${time}Z`, speaker: "我", text,
    sources: sources.map(([record_id, line_index, start, end]) => ({ record_id, revision_id: record_id, line_index, start, end })) });
  const read = (turns: ReturnType<typeof turn>[], records: ReturnType<typeof record>[]) => indexConversation({ turns, records }, originalRows(records)).paragraphs;

  const first = record("a", "09:00:00.400", "09:00:30", "[09:00:00] 我：先看纸样。\n[09:00:05] 我：再定颜色。\n[09:00:12] 对方：好。");
  const second = record("b", "09:01:00", "09:01:20", "[09:01:00] 我：颜色定了。");
  const turns = [turn("09:00:00", "先看纸样。再定颜色。", ["a", 0, 0, 5], ["a", 1, 5, 10]), turn("09:00:12", "好。", ["a", 2, 0, 2]), turn("09:01:00", "颜色定了。", ["b", 0, 0, 5])];
  const parts = read(turns, [first, second]);
  expect(parts.map(part => part.audio.map(({ id, from, to }) => [id, from, to]))).toEqual([
    [["a", at("09:00:00.400"), at("09:00:12")]],
    // The pause between two recordings of one conversation has no sound.
    [["a", at("09:00:12"), at("09:00:30")]],
    [["b", at("09:01:00"), at("09:01:20")]],
  ]);
  expect(parts[0]!.cues.map(cue => [cue.at, cue.source.start])).toEqual([[at("09:00:00"), 0], [at("09:00:05"), 5]]);

  // A phone recorded the same minute: whose words are heard would be a guess.
  const phone = record("p", "09:00:02", "09:00:20", "[09:00:13] 对方：好。");
  expect(read(turns.slice(0, 1), [first, phone])[0]!.audio).toEqual([]);
  // The next paragraph does not start where it says, so this one has no known end.
  expect(read([turns[0]!, { ...turns[1]!, text: "那好。" }], [first])[0]!.audio).toEqual([]);
  // Two sentences at the same second: the paragraph is played, no sentence is marked.
  const same = record("s", "09:00:00", "09:00:09", "[09:00:00] 我：先看纸样。\n[09:00:00] 我：再定颜色。");
  const [both] = read([turn("09:00:00", "先看纸样。再定颜色。", ["s", 0, 0, 5], ["s", 1, 5, 10])], [same]);
  expect(both!.audio).toHaveLength(1);
  expect(both!.cues).toEqual([]);
});

test("shared speaker-title examples disambiguate people who have the same alias", () => {
  for (const { choices, titles } of speakers.titles) expect(speakerTitles(choices, "zh")).toEqual(titles);
});

test("voice directory preserves distinct names, source order and duplicate samples", () => {
  const samples = voices.directory.namesNewestFirst.map((name, id) => ({ name, id }));
  expect(voiceSearchStartsAt).toBe(voices.directory.searchStartsAt);
  for (const { query, indices } of voices.directory.queries) {
    expect(voiceDirectory(samples, query).map(group => group.samples.map(row => row.id))).toEqual(indices);
  }
});
