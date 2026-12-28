// bun scripts/benchmark-agent-recall-offline.ts
// Scripted MCP queries against a temporary loopback Hub. No model or installed Tacit.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ulid, type RecordV1 } from "../packages/record/index.ts";
import { callTool, type AgentSession } from "../hub/src/agent-cli/mcp.ts";
import { DistillStore } from "../hub/src/distill/store.ts";
import { createHandler } from "../hub/src/server.ts";
import { fixture, setup } from "../hub/test/helpers.ts";

const cases = [
  ["芦苇票夹", "第一批已经签收。", "仅第二批签收。"],
  ["苔原标牌", "照明用暖白。", "照明用冷白。"],
  ["沙纹纸盒", "每箱放两张隔板。", "每箱放一张隔板。"],
  ["岩蓝布景", "最终采用亚麻面料。", "最终采用棉布。"],
  ["薄霜地图", "确认北门交接。", "确认西门交接。"],
  ["银杏样册", "印刷前仍缺页码。", "印刷前仍缺装订线。"],
] as const;
const ctx = setup();
const store = new DistillStore(ctx.db);
const work = join(ctx.dir, "work"), other = join(ctx.dir, "other");
const projectName = "合成展品交接";
const hitId = (row: RecordV1) => "v:" + row.id;
const at = (hour: number) => `2026-11-15T${String(hour).padStart(2, "0")}:00:00+08:00`;
const searchFilters = { from: at(9), to: at(19), source: "manual.note" };
const counts = { found: 0, openedExact: 0, sameNameExcluded: 0, foreignControls: 0, validCitations: 0, wrongCitationsRejected: 0 };

type Hit = { id: string };
type Search = { records: Hit[]; approximate_records?: Hit[]; next_cursor: string | null };
type Page = { notice: string; citation_ref?: string; item: {
  record_id: string; version_id: string; content_hash: string; body: string;
} };

function assign(id: string, cwd: string, row: RecordV1) {
  assert.equal(ctx.db.ingest([row]).accepted, 1);
  const frame = ulid(), ms = Date.parse(row.t_start);
  store.createFrame({ id: frame, key: "repo:" + cwd, record_ids: [row.id], t_start_ms: ms,
    t_end_ms: ms, chars: row.body.length, private: 0, status: "new" });
  store.assign(frame, id, "user", 1);
}

try {
  for (const [id, cwd] of [["here", work], ["there", other]] as const) {
    mkdirSync(cwd);
    store.upsertProject({ id, name: projectName, confirmed: 1, keys: { repos: [cwd], hosts: [], chats: [] } });
    store.upsertThread({ id: id + "-task", project_id: id, title: projectName, status: "active", domain: "work" });
  }
  let handler: ReturnType<typeof createHandler>;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => handler(request) });
  // Keep the synthetic trace for diagnosing failures without flooding successful runs.
  const trace: { call: number; name: string; args: Record<string, string>; reply: unknown; ms: number }[] = [];
  try {
    handler = createHandler({ db: ctx.db, token: ctx.config.token, agentToken: ctx.config.agentToken,
      port: server.port, env: { RA_DATA_DIR: ctx.dir } });
    const session: AgentSession = { id: ulid(), cwd: work };
    const env = { RA_DATA_DIR: ctx.dir, RA_PORT: String(server.port) };
    let sequence = 0;
    async function mcp<T>(name: string, args: Record<string, string>): Promise<T> {
      const start = performance.now();
      const reply = await callTool({ name, arguments: args }, "accuracy-eval", session, "accuracy-eval", `p${++sequence}`, { env });
      trace.push({ call: sequence, name, args, reply, ms: performance.now() - start });
      assert("result" in reply && !reply.result.isError);
      const text = reply.result.content[0]!.text;
      return (name === "project" ? text : JSON.parse(text)) as T;
    }

    await mcp<string>("project", { cwd: work });
    assert.equal(session.projectDir, work);
    for (const [topic, quote, wrong] of cases) {
      const target = fixture({ source: "manual.note", title: "现场记录", body: topic + "。" + quote, t_start: at(10) });
      // The other project is newer and has the same display name and search keyword.
      const distractor = fixture({ ...target, id: ulid(), body: topic + "。" + wrong, t_start: at(18) });
      assign("here-task", work, target);
      assign("there-task", other, distractor);
      const args = { ...searchFilters, query: topic };
      const scoped = await mcp<Search>("search", args);
      const all = await mcp<Search>("search", { ...args, scope: "all" });
      const repeated = await mcp<Search>("search", args);
      const hits = (page: Search) => [...page.records, ...page.approximate_records ?? []].map(hit => hit.id);
      counts.foreignControls += Number(hits(all).includes(hitId(distractor)));
      counts.sameNameExcluded += Number([scoped, repeated].every(page =>
        !page.next_cursor && !hits(page).includes(hitId(distractor)) && hits(page).includes(hitId(target))));
      const match = scoped.records.find(row => row.id === hitId(target));
      if (!match) continue;
      counts.found++;
      const read = (id: string) => mcp<Page>("get", { id, level: "detail" });
      const page = await read(match.id);
      const foreignHit = all.records.find(row => row.id === hitId(distractor));
      assert(foreignHit, "Cross-project control must retrieve the distractor");
      const foreign = await read(foreignHit.id);
      const digest = createHash("sha256").update(JSON.stringify([target.title, target.body])).digest("hex");
      counts.openedExact += Number(page.item.record_id === target.id && page.item.version_id === target.id &&
        page.item.content_hash === digest && page.item.body === target.body);
      // Fixed evidence check for this synthetic corpus. Same topic alone is insufficient.
      const supports = (candidate: Page, ref: string | undefined, text: string) =>
        !!ref && candidate.citation_ref === ref && candidate.item.record_id === target.id &&
        candidate.item.version_id === target.id && candidate.item.body.includes(text) && text === quote;
      counts.validCitations += Number(supports(page, page.citation_ref, quote));
      counts.wrongCitationsRejected += Number(!supports(foreign, foreign.citation_ref, wrong)) +
        Number(!supports(page, foreign.citation_ref, quote)) + Number(!supports(page, page.citation_ref, wrong));
    }

    const original = fixture({ source: "manual.note", title: "丝绒幕布", body: "幕布采用暖灰。", t_start: at(11) });
    const fixed = fixture({ source: "manual.correction", corrects: original.id, title: original.title,
      body: "幕布最终采用墨绿。", t_start: at(12) });
    assign("here-task", work, original);
    const before = await mcp<Search>("search", { query: original.title, ...searchFilters });
    assert.equal(before.records[0]?.id, hitId(original));
    assert.equal(ctx.db.ingest([fixed]).accepted, 1);
    const historical = await mcp<Page>("get", { id: before.records[0]!.id, level: "detail" });
    const current = await mcp<Page>("get", { id: historical.item.record_id, level: "detail" });
    const correction = {
      historical: historical.item.version_id === original.id && historical.item.body === original.body,
      warning: historical.notice.includes("a newer correction"),
      current: current.item.version_id === fixed.id && current.item.body === fixed.body,
    };
    for (const [metric, count] of Object.entries(counts)) {
      assert.equal(count, cases.length * (metric === "wrongCitationsRejected" ? 3 : 1), metric);
    }
    assert.deepEqual(correction, { historical: true, warning: true, current: true });
    const tools = Object.fromEntries(["project", "search", "get"].map(name => {
      const times = trace.filter(row => row.name === name).map(row => row.ms).sort((a, b) => a - b);
      const percentile = (p: number) => +times[Math.ceil(times.length * p) - 1]!.toFixed(2);
      return [name, { calls: times.length, p50_ms: percentile(.5), p95_ms: percentile(.95) }];
    }));
    console.log(JSON.stringify({ cases: cases.length, wrongCitationCases: cases.length * 3, ...counts, correction, tools }));
  } catch (error) {
    for (const row of trace) console.error(JSON.stringify(row));
    throw error;
  } finally {
    await server.stop(true);
  }
} finally {
  ctx.cleanup();
}
