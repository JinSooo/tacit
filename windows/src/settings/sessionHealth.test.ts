import { expect, test } from "bun:test";
import fixture from "../../../schema/fixtures/session-scan-health.json";
import { findSessionTools, sessionOverview, sessionRow, toolWasScanned } from "./sessionHealth";
import type { SessionScan, SessionState, SourceHealth } from "./SourceTypes";

const health = fixture.source_health as SourceHealth;
const codex = findSessionTools("codex").find((row) => row.id === "codex")!;
const state = (scan: SessionScan | null, enabled = true): SessionState => ({
  scanned: scan != null,
  tools: [{ source: codex.source, enabled, scan }],
});

for (const lang of ["zh", "en"] as const) {
  test("session read failures keep the last received time, respecting pause and tool switches (" + lang + ")", () => {
    for (const sample of fixture.cases) {
      const row = sessionRow(
        codex,
        state(sample.scan as SessionScan | null, !sample.disabled),
        { ...health, issues: [] },
        lang,
        !sample.paused,
      );
      expect(row.status).toContain(lang === "zh" ? "最近入库" : "Last saved");
      expect(row.warning).toBe(sample[lang]);
    }
  });
}
test("waiting and disabled tools suppress silence, verified failures take priority", () => {
  expect(sessionOverview(state("waiting"), health, "en")).toBeUndefined();
  expect(sessionOverview(state("no_transcript", false), health, "zh")).toBeUndefined();
  expect(sessionOverview(state("found"), health, "zh")).toContain("Codex（约 1 小时 30 分钟）");
  expect(sessionOverview(state("unrecognized"), health, "zh")).toContain("Codex 有会话未能读取");
  expect(sessionRow(codex, state("no_transcript"), health, "zh", true).warning).toBe("本机没有可读取的对话正文");
  expect(sessionRow(codex, state("waiting"), health, "zh", true).detail).toBe("有新对话等待保存");
  expect(sessionRow(codex, state("found"), health, "en", true).warning).toContain("1 hr 30 min");
});
test("a one-tool scan does not mark other tools scanned or reorder them", () => {
  const tools = findSessionTools("");
  expect(tools.slice(0, 3).map((tool) => tool.id)).toEqual(["claude-code", "codex", "antigravity"]);
  const data = state(null),
    tool = data.tools[0];
  expect(toolWasScanned(data, tool)).toBe(false);
  expect(toolWasScanned(data, { ...tool, scanned: true })).toBe(true);
  expect(toolWasScanned({ ...data, scanned: true }, { ...tool, scanned: false })).toBe(false);
  expect(findSessionTools("  CoDeX   codeX ").map((row) => row.id)).toContain("codex");
});
