import { expect, test } from "bun:test";
import { summarize } from "./agent-metrics.ts";

const from = Date.parse("2026-11-16T12:00:00Z");
const context = (tool: string, project = "project-a") => ({
  id: tool + "-context", at: new Date(from).toISOString(), tool, kind: "context",
  args: { session: tool + "-hook", cwd: "/synthetic/project", project }, result_ids: ["context-source"], ok: 1 as const,
});
const search = (tool: string, result_ids: string[]) => ({
  id: tool + "-search", at: new Date(from + 1000).toISOString(), tool, kind: "search",
  args: { session: tool + "-mcp", cwd: "/synthetic/project", q: "synthetic search" }, result_ids, ok: 1 as const,
});

test("默认排除评测和发布检查，排除工具不参与利用率或命中率", () => {
  const reads = [search("accuracy-eval", []), search("release-check", []), search("codex", ["result"]),
    context("accuracy-eval"), context("release-check"), context("codex")];
  const report = summarize(reads, new Set());
  expect(report.utilization.overall).toEqual({ injected: 1, queried: 1, rate: 1 });
  expect(report.retrieval.search).toMatchObject({ calls: 1, hits: 1, empty: 0, empty_rate: 0 });
  expect(report.retrieval.empty_searches).toEqual([]);
  expect(report.excluded_tools).toEqual([
    { tool: "accuracy-eval", reads: 2 }, { tool: "release-check", reads: 2 },
    { tool: "qa-readonly", reads: 0 }, { tool: "test", reads: 0 },
  ]);
  const all = summarize(reads, new Set(), new Set());
  expect(all.retrieval.search).toMatchObject({ calls: 3, hits: 1, empty: 2 });
});

test("自定义工具和项目排除可同时生效", () => {
  const reads = [search("fixture-agent", []), search("claude-code", []), context("claude-code", "skipped-project"), context("codex")];
  const report = summarize(reads, new Set(["skipped-project"]), new Set(["fixture-agent"]));
  expect(report.excluded_tools).toEqual([{ tool: "fixture-agent", reads: 1 }]);
  expect(report.utilization.overall).toEqual({ injected: 1, queried: 0, rate: 0 });
  expect(report.retrieval.search).toMatchObject({ calls: 1, hits: 0, empty: 1 });
});

test("漏找线索只取成功的关键词首页，保留筛选条件，旧结果类型不明时单列", () => {
  const row = search("codex", []);
  const reads = [
    { ...row, id: "filtered", args: { source: "manual.note" } },
    { ...row, id: "failed", ok: 0 as const },
    { ...row, id: "continuation", args: { ...row.args, cursor: "synthetic-cursor" } },
    { ...row, id: "summaries", args: { ...row.args, source: "manual.note", record_result_count: 0, has_more: true }, result_ids: ["thread"] },
    { ...row, id: "old-result", result_ids: ["unknown"] },
    { ...row, id: "expired-term", args: { q_length: 4 }, result_ids: [] },
    { ...row, id: "record", args: { ...row.args, record_result_count: 1 }, result_ids: ["record"] },
  ];
  const { keyword_first_pages, review_candidates } = summarize(reads, new Set()).retrieval;
  expect(keyword_first_pages).toEqual({ total: 4, no_results: 1, summaries_only: 1, with_records: 1, unclassified: 1 });
  expect(review_candidates.map(c => c.id)).toEqual(["summaries", "expired-term"]);
  expect(review_candidates[0]).toMatchObject({ source: "manual.note", has_more: true, reason: "summaries_only" });
  expect(review_candidates[1]?.q).toBeUndefined();
});
