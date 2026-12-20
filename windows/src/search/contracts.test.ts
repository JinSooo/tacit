import { expect, test } from "bun:test";
import quotes from "../../../schema/fixtures/ask-quote-lines.json";
import citations from "../../../schema/fixtures/citation-focus.json";
import replies from "../../../schema/fixtures/reply-text.json";
import { askQuoteLead, askQuoteTurns } from "./askText";
import { citationRange } from "./focus";
import { replyRuns } from "../ui/ReplyText";
import { recordSnippet, withoutSpeakerMarkers } from "./snippet";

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
