import { expect, test } from "bun:test";
import { chapterLabel } from "./lanes";

test("lane titles use the available width without squeezing glyphs or splitting an emoji", () => {
  const chars = new Intl.Segmenter();
  const measure = (s: string) => Array.from(chars.segment(s)).length * 12;
  expect(chapterLabel("地图", 32, measure)).toBe("");
  expect(chapterLabel("核对地图", 60, measure)).toBe("核对地图");
  expect(chapterLabel("核对地图标注", 60, measure)).toBe("");
  expect(chapterLabel("核对👩🏽‍💻地图标注", 72, measure)).toBe("核对👩🏽‍💻地…");
  expect(chapterLabel("宽窄不同的字", 70, (s) => s.length * 20)).toBe("");
});
