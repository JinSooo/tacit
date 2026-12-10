import { expect, test } from "bun:test";
import { summarize } from "./agent-metrics.ts";

const from = Date.parse("2026-11-16T12:00:00Z");
const context = (tool: string, project = "project-a", session = tool + "-mcp") => ({
  id: tool + "-context", at: new Date(from).toISOString(), tool, kind: "context",
  args: { session, cwd: "/synthetic/project", project }, result_ids: ["context-source"], ok: 1 as const,
});
const search = (tool: string, result_ids: string[], session = tool + "-mcp") => ({
  id: tool + "-search", at: new Date(from + 1000).toISOString(), tool, kind: "search",
  args: { session, cwd: "/synthetic/project", q: "synthetic search" }, result_ids, ok: 1 as const,
});

test("响应大小按 MCP 工具汇总，旧行只用已有字节数估算", () => {
  const row = search("codex", []);
  const report = summarize([
    { ...row, bytes: 180, args: { ...row.args, response_tokens_est: 90 } },
    { ...row, bytes: 120 },
    { ...row, bytes: 0 },
    { ...row, bytes: 80, kind: "timeline" },
    { ...row, bytes: 900, kind: "append" },
    { ...row, bytes: 1000, tool: "accuracy-eval" },
    { ...context("codex"), bytes: 60 },
  ], new Set());
  expect(report.response_sizes.tools).toEqual([
    { tool: "project", responses: 1, average_bytes: 60, average_tokens_est: 15, tokens_estimated_from_bytes: 1 },
    { tool: "search", responses: 2, average_bytes: 150, average_tokens_est: 60, tokens_estimated_from_bytes: 1 },
    { tool: "timeline", responses: 1, average_bytes: 80, average_tokens_est: 20, tokens_estimated_from_bytes: 1 },
  ]);
});

test("默认排除评测和发布检查，排除工具不参与利用率或命中率", () => {
  const reads = [search("accuracy-eval", []), search("release-check", []), search("codex", ["result"]),
    context("accuracy-eval"), context("release-check"), context("codex")];
  const report = summarize(reads, new Set());
  expect(report.utilization.overall).toEqual({
    sessions_with_reads: 1, sessions_with_project: 1, sessions_with_search_get_or_timeline: 1,
    sessions_with_followup_after_nonempty_project: 1, actual_ai_sessions: null, rate: null,
  });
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
  const read = search("claude-code", []);
  const reads = [search("fixture-agent", []), { ...read, args: { ...read.args, project: "skipped-project" } },
    context("claude-code", "skipped-project"), context("codex")];
  const report = summarize(reads, new Set(["skipped-project"]), new Set(["fixture-agent"]));
  expect(report.excluded_tools).toEqual([{ tool: "fixture-agent", reads: 1 }]);
  expect(report.utilization.overall).toMatchObject({
    sessions_with_reads: 1, sessions_with_project: 1, sessions_with_search_get_or_timeline: 0,
    sessions_with_followup_after_nonempty_project: 0, rate: null,
  });
  expect(report.retrieval.search).toMatchObject({ calls: 0, hits: 0, empty: 0 });
});

test("同目录并行会话各算各的，project-only 和没调 project 的会话都计入", () => {
  const tool = "codex";
  const onlyProject = context(tool, "project-a", "project-only");
  const onlySearch = search(tool, [], "search-only");
  const report = summarize([onlySearch, onlyProject], new Set()).utilization;
  expect(report.overall).toEqual({
    sessions_with_reads: 2, sessions_with_project: 1, sessions_with_search_get_or_timeline: 1,
    sessions_with_followup_after_nonempty_project: 0, actual_ai_sessions: null, rate: null,
  });
  expect(report.projects.map(row => [row.project, row.sessions_with_reads])).toEqual([["project-a", 1], [null, 1]]);
});

test("续查按会话和调用先后判断，MCP 启动目录不会覆盖 project 的目录", () => {
  const tool = "claude-code";
  const matched = context(tool, "project-a", "matched");
  const unmatched = { ...context(tool, undefined, "wrong-directory"),
    args: { session: "wrong-directory", cwd: "/synthetic/nonrepository" }, result_ids: [] };
  const get = search(tool, [], "matched"), timeline = search(tool, [], "wrong-directory");
  const before = context(tool, "project-a", "read-before-project");
  const priorSearch = search(tool, ["source"], "read-before-project");
  const report = summarize([
    { ...get, kind: "get", args: { ...get.args, cwd: "/synthetic/launch-directory", project: "wrong-project" } },
    { ...timeline, kind: "timeline", args: { session: timeline.args.session, project: "wrong-project" } },
    { ...before, at: new Date(from + 1000).toISOString() },
    unmatched, matched,
    { ...priorSearch, at: new Date(from - 1000).toISOString() },
  ], new Set()).utilization;
  expect(report.overall).toMatchObject({
    sessions_with_reads: 3, sessions_with_project: 3, sessions_with_search_get_or_timeline: 3,
    sessions_with_followup_after_nonempty_project: 1,
  });
  expect(report.projects.map(row => [row.project, row.sessions_with_reads, row.sessions_with_followup_after_nonempty_project]))
    .toEqual([["project-a", 2, 1], [null, 1, 0]]);
});

test("旧钩子、写入和缺会话标识的旧行不会假造会话，now 仍是读取", () => {
  const tool = "codex";
  const lookup = search(tool, []);
  const hook = context(tool);
  const report = summarize([
    { ...lookup, args: { q: lookup.args.q } },
    { ...lookup, kind: "now", args: { session: "without-directory" } },
    { ...lookup, kind: "append", args: { session: "writer" } },
    { ...hook, args: { ...hook.args, event: "startup" } },
  ], new Set()).utilization;
  expect(report.overall).toMatchObject({
    sessions_with_reads: 1, sessions_with_project: 0, sessions_with_search_get_or_timeline: 0,
    sessions_with_followup_after_nonempty_project: 0,
  });
  expect(report.coverage).toEqual({ read_events_missing_session: 1 });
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
    { ...row, id: "approximate", args: { ...row.args, record_result_count: 0, approximate_result_ids: ["near"] }, result_ids: ["near"] },
  ];
  const { keyword_first_pages, review_candidates, search: searches } = summarize(reads, new Set()).retrieval;
  expect(keyword_first_pages).toEqual({ total: 5, no_results: 1, summaries_only: 1, approximate_only: 1, with_records: 1, unclassified: 1 });
  const before = summarize(reads.slice(0, -1), new Set()).retrieval.search;
  expect(searches).toMatchObject({ hits: before.hits, empty: before.empty + 1 });
  expect(review_candidates.map(c => c.id)).toEqual(["summaries", "expired-term", "approximate"]);
  expect(review_candidates[2]).toMatchObject({ reason: "approximate_only" });
  expect(review_candidates[0]).toMatchObject({ source: "manual.note", has_more: true, reason: "summaries_only" });
  expect(review_candidates[1]?.q).toBeUndefined();
});
