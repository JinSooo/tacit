import { expect, test } from "bun:test";
import quiet from "../../../schema/fixtures/android-quiet-reply.json";
import { speakerDisplayName } from "../audioWords";
import { originalDisplay, originalRows } from "../record/transcript";
import quotes from "../../../schema/fixtures/ask-quote-lines.json";
import citations from "../../../schema/fixtures/citation-focus.json";
import replies from "../../../schema/fixtures/reply-text.json";
import { askQuoteLead, askQuoteTurns } from "./askText";
import { citationRange } from "./focus";
import { replyRuns } from "../ui/replyRuns";
import { browsingSnippet, recordSnippet, withoutSpeakerMarkers } from "./snippet";

test("a quiet phone reply keeps the neutral label on screen and in quotes", () => {
  const record = { id: "reply", t_end: null, body: quiet.line, t_start: "2026-12-01T10:12:18+08:00" };
  const row = originalRows([record])[0]!;
  expect(row.participant).toBeUndefined();
  expect(originalDisplay(row, "zh")).toBe(quiet.line);
  expect(originalDisplay(row, "en")).toBe(quiet.line.replace(quiet.speaker, quiet.english));
  expect(speakerDisplayName(quiet.speaker, "en")).toBe(quiet.english);
  expect(askQuoteTurns(quiet.line, quiet.source)).toEqual([{ speaker: quiet.speaker, text: quiet.words }]);
});

for (const example of quotes) {
  test(example.name, () => {
    expect(askQuoteLead(example.text, example.quote)).toBe(example.lead);
    expect(askQuoteTurns(example.quote, example.source).map(({ speaker, text }) => [speaker, text])).toEqual(example.turns);
  });
}
for (const example of replies) {
  test(example.name, () => {
    expect(replyRuns(example.text).map(({ text, style, link }) => link ? [text, style, link] : style ? [text, style] : [text])).toEqual(example.runs);
  });
}
for (const example of citations) {
  test(`citation focus | ${example.quote || "empty"} | ${example.body}`, () => {
    const range = citationRange(example.quote, example.body);
    expect(range ? example.body.slice(range.start, range.end) : null).toBe(example.match);
  });
}

test("record snippets show the speaker who matched and keep adjacent words from that same speaker", () => {
  const body = "[09:00:00] 对方 2：Which one?\n[09:00:03] 我：The purple kettle.\n[09:00:08] 我：By the door.\n[09:00:12] 对方 2：Fine.";
  const result = recordSnippet({ body, source: "mac.audio", id: "test", title: "", t_start: "2026-02-03T09:00:00Z" }, "kettle");
  expect(result?.map(item => item.text).join("")).toBe("The purple kettle. By the door.");
  expect(result?.filter(item => item.isMatch).map(item => item.text)).toEqual(["kettle"]);
});

test("a name match still previews a single turn and a hand-edited correction keeps literal speaker-like text", () => {
  const record = { source: "mac.audio", id: "test", title: "", t_start: "2026-02-03T09:00:00Z" };
  const snippet = (fields: Partial<Parameters<typeof recordSnippet>[0]>, query: string) =>
    recordSnippet({ ...record, ...fields }, query)?.map(item => item.text).join("");
  expect(snippet({ body: "[09:00:00] 林店长：The purple kettle.\n[09:00:01] 我：Fine." }, "林店长")).toBe("The purple kettle.");
  expect(snippet({ body: "[我] 检查 kettle", source: "manual.correction", corrects: "original" }, "kettle")).toBe("[我] 检查 kettle");
  const session = { source: "workbuddy.session", body: "[AI] 上一次的回答。\n\n[我] 核对清单。\n\n[AI] 两根横杆都已装箱。" };
  expect(snippet(session, "")).toBe("核对清单。");
  expect(snippet(session, "横杆")).toBe("两根横杆都已装箱。");
  expect(snippet({ source: "codex.session", search_snippet: { before: "…] Put the purple ", match: "kettle", after: " by the door. [A…" } },
    "kettle")).toBe("…Put the purple kettle by the door. …");
});

test("a screen-text snippet shows only the line that matched", () => {
  const screen = { source: "windows.screen", id: "test", title: "", t_start: "2026-02-03T09:00:00Z" };
  const snippet = (fields: Partial<Parameters<typeof recordSnippet>[0]>, query: string) =>
    recordSnippet({ ...screen, ...fields }, query)?.map(item => item.text).join("");
  const body = "目录\r\nPurple kettle guide\nPhotos\nSettings";
  expect(snippet({ body }, "kettle")).toBe("Purple kettle guide");
  expect(snippet({ body, source: "mac.screen" }, "Photos")).toBe("Photos");
  expect(snippet({ search_snippet: { before: "Index ", match: "kettle", after: " Photos Settings" } }, "kettle")).toBe("kettle");
  expect(snippet({ title: "Kettle guide", search_snippet: { before: "Index ", match: "kettle", after: " Photos" } }, "kettle")).toBe("Kettle guide");
  expect(snippet({ body, corrects: "original" }, "kettle")).toBe("目录 Purple kettle guide Photos Settings");
});

test("a marked fragment starting mid-turn keeps literal bracketed text", () => {
  const text = "[AI] was the caption.";
  expect(withoutSpeakerMarkers(text, "codex.session", false, false, false)).toBe(text);
});

test("previews stop at 120 complete graphemes and only longer text gets an ellipsis", () => {
  const sample = "👩🏽‍🔬e\u0301".repeat(60);
  expect(browsingSnippet(" \n ")).toBeUndefined();
  expect(browsingSnippet("  " + sample + "\n")).toEqual([{ text: sample, isMatch: false }]);
  expect(browsingSnippet(sample + "后文".repeat(10_000))).toEqual([{ text: sample + "…", isMatch: false }]);
  const record = { source: "windows.audio", id: "speaker", title: "", t_start: "2026-02-03T09:00:00Z" };
  expect(recordSnippet({ ...record, body: "[09:00:00] 我：第一行\n[09:00:01] 其他人：第二行" }, ""))
    .toEqual([{ text: "第一行 第二行", isMatch: false }]);
});

test("spoken hits keep 24 leading graphemes, then show only the nearest 18", () => {
  const glyph = "🧑🏽‍🌾";
  const snippet = (count: number) => recordSnippet({
    id: "speaker", source: "windows.audio", title: "", t_start: "2026-02-03T09:00:00Z",
    body: "[09:00:00] 我：" + glyph.repeat(count) + "展品\n[09:00:01] 其他人：说明",
  }, "展品")?.map(part => part.text).join("");
  expect(snippet(24)).toBe(glyph.repeat(24) + "展品");
  expect(snippet(25)).toBe("…" + glyph.repeat(18) + "展品");
  expect(snippet(5_000)).toBe(snippet(25));
});

test("a later complete phrase outranks an earlier word and keeps the rest of its speaker's turn", () => {
  const record = {
    id: "garden", source: "windows.audio", title: "", t_start: "2026-02-03T09:00:00Z",
    body: [
      "[09:00:00] 我：先收起种子。",
      "[09:00:01] 对方 1：请准备种子",
      "",
      "[09:00:02] 对方 1：标签",
      "和备用的笔。",
      "[09:00:03] 我：还需要纸袋吗？",
    ].join("\r\n"),
  };
  const preview = (query: string) => recordSnippet(record, query)?.map(part => part.text).join("");
  expect(preview("种子 标签")).toBe("请准备种子 标签 和备用的笔。");
  expect(preview("种子 纸袋")).toBe("先收起种子。");
  expect(preview("对方 1")).toBe("请准备种子 标签 和备用的笔。");
  expect(preview("水壶")).toBeUndefined();
});
