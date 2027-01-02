import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { mobileStyleFiles } from "./mobile-style";
import { AGENT_SESSIONS } from "../packages/record/agent-tools";
import { colorsFor } from "../packages/tacit-ui/theme/colors";
import { fragments, inlineMeasurements, sourceMark, sourceTint } from "../packages/tacit-ui/mobile/model";
import sourceMarks from "../schema/fixtures/source-marks.json";
import manifest from "../packages/tacit-ui/mobile/nsh.json";

test("first complete geometry is usable now and recycled pages cannot replay a deferred reflow", () => {
  let live = true;
  const frames: (() => void)[] = [];
  const sent: number[][] = [];
  const measure = inlineMeasurements(3, () => live, value => sent.push(value), run => frames.push(run));
  measure("2", 45);
  measure("0", 66);
  measure("0", 68);
  measure("3", 14);
  measure("1", NaN);
  measure("1", 0);
  expect(sent).toEqual([]);
  expect(frames).toHaveLength(0);
  measure("1", 54);
  expect(sent).toEqual([[68, 54, 45]]);
  measure("0", 68);
  expect(frames).toHaveLength(0);
  measure("1", 72);
  measure("2", 52);
  expect(frames).toHaveLength(1);
  frames.shift()!();
  expect(sent).toEqual([[68, 54, 45], [68, 72, 52]]);
  measure("0", 59);
  live = false;
  frames.shift()!();
  measure("1", 52);
  expect(sent).toHaveLength(2);
  expect(frames).toHaveLength(0);
});

test("native layouts and fallback artwork match the mobile reader", () => {
  for (const [path, expected] of Object.entries(mobileStyleFiles))
    expect(readFileSync(join(import.meta.dir, "..", path), "utf8")).toBe(expected);
});

test("mobile content can only send display events to its host", () => {
  expect(manifest.capabilities).toEqual({ host: ["reader"] });
});

test("brand artwork follows the actual source ids and remains visible at night", () => {
  for (const source of ["mac.wechat", "windows.wechat", "android.wechat", "ios.wechat"]) {
    expect(sourceMark(source)).toBe("wechat");
    expect(sourceTint(source, true, colorsFor(true, null))).toBeUndefined();
  }
  expect(sourceMark("claude_code.session")).toBe("claudecode");
  expect(sourceMark("codex.session")).toBe("codex");
  expect(sourceMark("watch.audio")).toBe("watch-wave");
  expect(sourceMark("manual.correction")).toBe("fix");
  expect(sourceMark("unrecognised.session")).toBe("squares-four");
  expect(sourceTint("cursor.session", true, colorsFor(true, null))).toBe(colorsFor(true, null).ink);
  expect(sourceTint("android.audio", false, colorsFor(false, "jade"))).toBe(colorsFor(false, "jade").accent);
  for (const { source } of AGENT_SESSIONS) {
    const path = join(import.meta.dir, "../windows/src/assets/logos", sourceMark(source));
    expect(existsSync(path + ".svg") || existsSync(path + ".png")).toBe(true);
  }
});

test("non-brand sources use the same marks as the desktop and phone hosts", () => {
  const brands = new Set(AGENT_SESSIONS.map(tool => tool.source));
  for (const { source, glyph } of sourceMarks.cases) {
    if (brands.has(source) || source.endsWith(".wechat")) continue;
    expect(sourceMark(source)).toBe(glyph);
  }
  expect(sourceMark("manual.media")).toBe("pen");
  const dark = colorsFor(true, null);
  expect(sourceTint("android.usage", true, dark)).toBe(sourceTint("mac.screen", true, dark));
  expect(sourceTint("android.notification", true, dark)).not.toBe(dark.body);
});

test("UTF-16 offsets preserve emoji, combining marks, line breaks and repeated matches", () => {
  const text = "🧭北门\ne\u0301北门";
  const parts = fragments(text, [[2, 4], [7, 9]]);
  expect(parts.map(part => part.text).join("")).toBe(text);
  expect(parts.filter(part => part.match).map(part => part.text)).toEqual(["北门", "北门"]);
  expect(fragments(text, [[2, 4], [3, 6], [7, 10]])).toEqual([
    { text: "🧭", match: false }, { text: "北门", match: true }, { text: "\ne\u0301北门", match: false },
  ]);
});

test("a clipped search preview loses only the leading context and never its hit", () => {
  const context = "沿河口步道，".repeat(100);
  const text = context + "临时证。";
  const matches: [number, number][] = [[context.length, context.length + 3]];
  expect(fragments(text, matches, true).map(part => part.text).join("")).toBe("…临时证。");
  expect(fragments(text, matches).map(part => part.text).join("")).toBe(text);
});
