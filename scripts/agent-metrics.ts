import { DEFAULT_EXCLUDED_TOOLS } from "../hub/src/distill/session-purpose.ts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { dataDirOf, resolvePort } from "../hub/src/hub-json.ts";

type AuditRead = {
  id: string;
  at: string;
  tool: string;
  kind: string;
  args: { session?: string; cwd?: string; project?: string; event?: string; q?: string; q_length?: number; record_result_count?: number; approximate_result_ids?: string[];
    has_more?: boolean; cursor?: string; source?: string; device?: string; from?: string; to?: string; limit?: string; response_tokens_est?: number };
  result_ids: string[];
  bytes?: number;
  ok: 0 | 1;
};
type AuditPage = { reads: AuditRead[]; next_cursor: string | null };
type Session = {
  projectCalls: boolean;
  historyCalls: boolean;
  nonemptyProject: boolean;
  followup: boolean;
  projectMatches: Set<string>;
  readProjects: Set<string>;
};
type Counts = ReturnType<typeof emptyCounts>;
type Hits = { calls: number; hits: number; empty: number; errors: number };

const DAYS = 7;
const historyReads = new Set(["search", "get", "timeline"]);
const defaultExcludedTools = DEFAULT_EXCLUDED_TOOLS;
const usage = "bun scripts/agent-metrics.ts [--exclude-project <项目 ID>]... [--exclude-tool <工具名>]... [--include-test-tools]";
const ratio = (count: number, total: number) => total ? count / total : null;
const emptyCounts = () => ({
  sessions_with_reads: 0,
  sessions_with_project: 0,
  sessions_with_search_get_or_timeline: 0,
  sessions_with_followup_after_nonempty_project: 0,
});

function countSession(counts: Counts, session: Session) {
  counts.sessions_with_reads++;
  if (session.projectCalls) counts.sessions_with_project++;
  if (session.historyCalls) counts.sessions_with_search_get_or_timeline++;
  if (session.followup) counts.sessions_with_followup_after_nonempty_project++;
}

async function readAudit(from: number, to: number): Promise<AuditRead[]> {
  const dir = dataDirOf(), port = resolvePort(process.env, dir).port;
  if (port < 1) throw new Error("需要正在运行的本机 Tacit 端口");
  const token = (await readFile(join(dir, "token"), "utf8")).trim();
  const url = new URL(`http://127.0.0.1:${port}/v1/audit?limit=100`);
  const reads: AuditRead[] = [];
  while (true) {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
    });
    if (!response.ok) throw new Error(`/v1/audit 返回 HTTP ${response.status}`);
    const page = await response.json() as AuditPage;
    for (const row of page.reads) {
      const at = Date.parse(row.at);
      if (at < from) return reads;
      if (at <= to) reads.push(row);
    }
    if (!page.next_cursor) return reads;
    url.searchParams.set("cursor", page.next_cursor);
  }
}

export function summarize(reads: AuditRead[], excludedProjects: ReadonlySet<string>, excludedTools: ReadonlySet<string> = defaultExcludedTools) {
  const sessions = new Map<string, Session>();
  const coverage = { read_events_missing_session: 0 };
  const hits = {
    search: { calls: 0, hits: 0, empty: 0, errors: 0 },
    get: { calls: 0, hits: 0, empty: 0, errors: 0 },
  };
  const keywordPages = { total: 0, with_records: 0, summaries_only: 0, approximate_only: 0, no_results: 0, unclassified: 0 };
  type Candidate = Pick<AuditRead, "id" | "at" | "tool"> & Pick<AuditRead["args"], "source" | "device" | "from" | "to" | "limit" | "q" | "has_more">
    & { reason: "no_results" | "summaries_only" | "approximate_only" };
  const candidates: Candidate[] = [];
  const emptyTerms = new Map<string, number>();
  let emptyWithoutTerm = 0;
  const excludedRows = new Map([...excludedTools].map(tool => [tool, 0]));
  const responseSizes = new Map<string, { count: number; bytes: number; tokens: number; tokens_from_bytes: number }>();

  // 接口按时间和 ID 倒序分页。逆序走同一会话才能判断查询是否发生在项目响应之后。
  for (const read of reads.toReversed()) {
    const { args, kind } = read;
    if (args.project && excludedProjects.has(args.project)) continue;
    const excludedCount = excludedRows.get(read.tool);
    if (excludedCount !== undefined) {
      excludedRows.set(read.tool, excludedCount + 1);
      continue;
    }
    // 近似结果不算命中：严格匹配一条没有时，这次查询仍按漏找线索统计。
    const approximate = kind === "search" ? args.approximate_result_ids?.length ?? 0 : 0;
    const empty = read.result_ids.length - approximate <= 0;
    if (kind === "search" || kind === "get") {
      const counts = hits[kind];
      counts.calls++;
      if (empty) counts.empty++;
      if (!read.ok) counts.errors++;
      if (!empty && read.ok) counts.hits++;
      if (kind === "search" && read.ok && empty) {
        if (args.q) emptyTerms.set(args.q, (emptyTerms.get(args.q) ?? 0) + 1);
        else emptyWithoutTerm++;
      }
    }
    if (kind === "search" && read.ok && args.cursor === undefined && (args.q?.trim().length ?? args.q_length ?? 0) > 0) {
      keywordPages.total++;
      const outcome = empty ? (approximate ? "approximate_only" : "no_results") : args.record_result_count === 0 ? "summaries_only"
        : args.record_result_count === undefined ? "unclassified" : "with_records";
      keywordPages[outcome]++;
      if (outcome !== "with_records" && outcome !== "unclassified") {
        const { q, source, device, from, to, limit, has_more } = args;
        candidates.push({ id: read.id, at: read.at, tool: read.tool, reason: outcome, q, source, device, from, to, limit, has_more });
        if (candidates.length > 10) candidates.shift();
      }
    }
    const project = kind === "context" && args.event === undefined;
    const history = historyReads.has(kind);
    if (!project && !history && kind !== "now") continue;
    if (read.bytes !== undefined && read.bytes > 0) {
      const tool = project ? "project" : kind;
      const size = responseSizes.get(tool) ?? { count: 0, bytes: 0, tokens: 0, tokens_from_bytes: 0 };
      size.count++;
      size.bytes += read.bytes;
      size.tokens += args.response_tokens_est ?? Math.ceil(read.bytes / 4);
      if (args.response_tokens_est === undefined) size.tokens_from_bytes++;
      responseSizes.set(tool, size);
    }
    if (!args.session) { coverage.read_events_missing_session++; continue; }
    const key = JSON.stringify([read.tool, args.session]);
    let session = sessions.get(key);
    if (!session) {
      session = { projectCalls: false, historyCalls: false, nonemptyProject: false, followup: false,
        projectMatches: new Set(), readProjects: new Set() };
      sessions.set(key, session);
    }
    if (project) {
      session.projectCalls = true;
      if (read.ok && args.project) session.projectMatches.add(args.project);
      if (read.ok && !empty) session.nonemptyProject = true;
    } else {
      if (args.project) session.readProjects.add(args.project);
      if (history) {
        session.historyCalls = true;
        if (session.nonemptyProject) session.followup = true;
      }
    }
  }

  const projects = new Map<string | null, Counts>();
  const overall = emptyCounts();
  for (const session of sessions.values()) {
    // project 收的是客户端显式传入的目录。其他读取只知道 MCP 的启动目录。
    const matches = session.projectCalls ? session.projectMatches : session.readProjects;
    const project = matches.size === 1 ? matches.values().next().value ?? null : null;
    const group = projects.get(project) ?? emptyCounts();
    countSession(group, session);
    countSession(overall, session);
    projects.set(project, group);
  }
  const hitRates = (counts: Hits) => ({
    ...counts, hit_rate: ratio(counts.hits, counts.calls), empty_rate: ratio(counts.empty, counts.calls),
  });
  return {
    excluded_tools: [...excludedRows].map(([tool, reads]) => ({ tool, reads })),
    response_sizes: {
      definition: "按 MCP 读取工具统计有大小记录的 Hub JSON 响应。旧审计缺少 token 估算时，用每 4 字节约 1 token。",
      tools: [...responseSizes].sort(([a], [b]) => a.localeCompare(b)).map(([tool, size]) => ({
        tool, responses: size.count, average_bytes: size.bytes / size.count, average_tokens_est: size.tokens / size.count,
        tokens_estimated_from_bytes: size.tokens_from_bytes,
      })),
    },
    utilization: {
      overall: { ...overall, actual_ai_sessions: null, rate: null },
      projects: [...projects].map(([project, counts]) => ({ project, ...counts })),
      coverage,
      definition: "按审计中的工具名和会话 ID 去重。project 对应不带旧钩子事件的 context。后续查询指同一审计会话在 project 成功返回非空后调用 search、get 或 timeline，包含未找到原文的调用。项目归属优先取 project 匹配结果，未调用 project 时使用其他读取的项目标记。无法唯一归属记为 null。项目排除按审计行中已知的项目生效。",
      rate_unavailable_reason: "审计会话 ID 标识 MCP 进程，History 的 *.session 记录使用客户端原生会话 ID。现有数据无法可靠关联进程重启、共享进程和未采集的客户端会话，也无法识别所有未调用 Tacit 的会话，因此无法计算同一口径的利用率。",
    },
    retrieval: {
      search: hitRates(hits.search),
      get: hitRates(hits.get),
      keyword_first_pages: keywordPages,
      review_candidates: candidates.reverse(),
      empty_searches: [...emptyTerms].sort((a, b) => b[1] - a[1]).map(([query, count]) => ({ query, count })),
      empty_searches_without_term: emptyWithoutTerm,
    },
  };
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") { console.log(usage); return; }
  const excludedProjects = new Set<string>(), excludedTools = new Set<string>();
  let includeTestTools = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--include-test-tools") { includeTestTools = true; continue; }
    if (flag !== "--exclude-project" && flag !== "--exclude-tool") throw new Error(usage);
    const value = args[++i];
    if (!value || value.startsWith("--")) throw new Error(usage);
    (flag === "--exclude-project" ? excludedProjects : excludedTools).add(value);
  }
  if (!includeTestTools) for (const tool of defaultExcludedTools) excludedTools.add(tool);
  const to = Date.now(), from = to - DAYS * 86_400_000;
  const reads = await readAudit(from, to);
  console.log(JSON.stringify({
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    excluded_projects: [...excludedProjects],
    retrieval_definition: "空结果指 result_ids 为空，包含失败调用。现有审计无法区分 get 的 404 和其他失败。搜索词列表仅展示成功但无结果的查询，按审计中尚未清除的脱敏词汇总。keyword_first_pages 仅统计成功的关键词搜索首页。近似结果（approximate_result_ids）不算命中：严格匹配为空、只返回近似结果的首页计入 approximate_only 和空结果。旧审计无法区分结果类型时计入 unclassified。review_candidates 列出最近十次没有返回原文的首页；先检查续页，再用同时间、来源和设备条件查原文，确认目标原文在查询当时已入库后才记为漏找。",
    ...summarize(reads, excludedProjects, excludedTools),
  }, null, 2));
}

if (import.meta.main) {
  try { await main(process.argv.slice(2)); }
  catch (error) { console.error(error instanceof Error ? error.message : "无法统计本机 Agent 审计"); process.exitCode = 1; }
}
