import { expect, test } from "bun:test";
import { collectEvidence, sourcePage } from "./accuracy-evidence.ts";

const root = "01ARZ3NDEKTSV4RRFFQ69G5FAV", version = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const page = (ref: string, body: string, start = 0) => sourcePage({ kind: "record", citation_ref: ref,
  item: { id: root, record_id: root, version_id: version, content_hash: "d".repeat(64), body,
    body_range: { start, end: start + Array.from(body).length, total: 1000 } } })!;

test("quotes belong to the submitted page and immutable version, with Unicode offsets", () => {
  const pages = [page("p3", "旧稿只提议。"), page("p7", "🪴𠀀最终确认使用陶盆。", 20)];
  const quotes = [
    { ref: "p7", quote: "最终确认使用陶盆" }, { ref: "p3", quote: "最终确认使用陶盆" },
    { ref: "p9", quote: "最终确认使用陶盆" }, { ref: "p7", quote: " " },
  ];
  const e = collectEvidence(["材料", "尺寸"], { 材料: quotes }, pages, new Set([version]), [root, version]);
  expect(e.read_pages.map(p => [p.ref, p.record_id, p.version_id])).toEqual([["p3", root, version], ["p7", root, version]]);
  expect(e.read_pages.every(p => !("body" in p))).toBe(true);
  expect(e.found_reference_ids).toEqual([version]);
  expect(e.citations.材料!.map(c => c.check)).toEqual(["matched", "quote_not_on_page", "unread_ref", "invalid_quote"]);
  expect(e.citations.材料![0]!.quote_range).toEqual({ start: 22, end: 30 });
  expect(e.citations.尺寸).toEqual([]);
  expect(sourcePage({ kind: "record", item: { id: root, brief: "最终确认使用陶盆" } })).toBeNull();
  expect(sourcePage({ kind: "thread", item: pages[0] })).toBeNull();
});

test("reused page labels or ambiguous wording cannot silently select another passage", () => {
  const pages = [page("p1", "方案获准。"), page("p1", "后改为延期。"), page("p2", "初稿红色。定稿红色。")];
  const quotes = [{ ref: "p1", quote: "方案获准" }, { ref: "p2", quote: "红色" }, { ref: "p2", quote: "定稿红色" }];
  const e = collectEvidence(["决定"], { 决定: quotes }, pages, new Set(), [root]);
  expect(e.citations.决定!.map(c => c.check)).toEqual(["ambiguous_ref", "matched", "matched"]);
  expect(e.citations.决定![1]!.occurrences).toBe(2);
  expect(e.citations.决定![1]!.quote_range).toBeUndefined();
  const oldPage = page("", "旧版已读正文", 10);
  expect(oldPage.ref).toBe(`${version}@10`);
  expect(collectEvidence(["决定"], { 决定: [{ ref: oldPage.ref, quote: "已读正文" }] }, [oldPage],
    new Set(), [root]).citations.决定![0]!.check).toBe("matched");
});
