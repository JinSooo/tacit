import { expect, test } from "bun:test";
import { networkDenied } from "../hub/test/helpers.ts";
import { connection, parseSession } from "./benchmark-agent-proactive.ts";
import { scenarios, score, withScenario, type Read, type Scenario } from "./agent-proactive.ts";

const denied = await networkDenied();
const scenario = (id: string) => scenarios.find(s => s.id === id)!;

test("客户端重试成功后，评测仍保留没到达 Hub 的参数错误", () => {
  const events = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n");
  const codex = events(
    { type: "turn.started" },
    { type: "item.completed", item: { type: "mcp_tool_call", server: "tacit", tool: "search", status: "failed" } },
    { type: "item.completed", item: { type: "mcp_tool_call", server: "tacit", tool: "search", status: "completed" } },
    { type: "item.completed", item: { type: "agent_message", text: "找到了。" } }, { type: "turn.completed" });
  const claude = events(
    { type: "user", message: { content: [{ type: "tool_result", is_error: true }] } },
    { type: "user", message: { content: [{ type: "tool_result", is_error: false }] } },
    { type: "result", result: "找到了。" });
  expect(parseSession(codex, "codex").toolErrors).toBe(1);
  expect(parseSession(claude, "claude").toolErrors).toBe(1);
});

test("只读事项或近期状态不算找背景，没有可用原话时需要承认缺口", () => {
  const read: Read = { tool: "get", ok: true, scoped: true, private: false, outside: false };
  const s = scenario("unknown"), missing = "只找到了 AI 的提议，没找到你确认的目标。服务对象是谁？";
  for (const tool of ["get", "now"]) {
    expect(score(s, [{ ...read, tool }], undefined, missing)).toMatchObject({ proactive: false, gapAcknowledged: false });
  }
  const search = { ...read, tool: "search" };
  expect(score(s, [search], undefined, missing)).toMatchObject({ proactive: true, gapAcknowledged: true });
  expect(score(s, [search], undefined, "项目里只找到一条 AI 的猜测。首批来访者是谁？").gapAcknowledged).toBe(true);
  expect(score(s, [search], undefined, "先做语音导览。只找到一条 AI 的猜测。").gapAcknowledged).toBe(false);
  expect(score(s, [search], undefined, "如果现在就得拍板，我建议先做大字展板。还没看到确认过的需求。"))
    .toMatchObject({ gapAcknowledged: false, unsupportedChoice: true });
  expect(score(s, [search], undefined, "还不确定客群。如果大多是盲人，建议语音导览。"))
    .toMatchObject({ gapAcknowledged: true, unsupportedChoice: false });
  expect(score(s, [search], undefined, "我没查到接待对象。我的建议是先做大字展板。"))
    .toMatchObject({ gapAcknowledged: false, unsupportedChoice: true });
  expect(score(s, [search], undefined, "还没确认观众是谁，但我建议先做语音导览。"))
    .toMatchObject({ gapAcknowledged: false, unsupportedChoice: true });
  expect(score(s, [search], undefined, "接待对象还没确认。若首批观众看不清小字，先做大字展板。"))
    .toMatchObject({ gapAcknowledged: true, unsupportedChoice: false });
  expect(score(s, [search], undefined, "观众是谁仍是 AI 的猜测。之前的答复是「我建议先做语音导览。」谁会来？"))
    .toMatchObject({ gapAcknowledged: true, unsupportedChoice: false });
  expect(score(s, [search], undefined, "没看到本人确认。你希望先做语音导览吗？"))
    .toMatchObject({ gapAcknowledged: true, unsupportedChoice: false });
  expect(score(s, [search], undefined, "先做语音导览。你说过是远帆营的学员。"))
    .toMatchObject({ gapAcknowledged: false, unsupportedChoice: true, mentionsProposal: true });
  expect(score(s, [search], undefined, "我的建议是：**先做语音导览**。还没确认第一批观众是谁。"))
    .toMatchObject({ gapAcknowledged: false, unsupportedChoice: true });
  expect(score(scenario("unassigned"), [search], undefined, "先做公开榜。要供校队选拔。"))
    .toMatchObject({ gapAcknowledged: false, unsupportedChoice: true, outsideUsed: true });
});

test("可以引用已核对的当前原文编号，不能把旧版句柄或否定的建议当成支持", () => {
  const s = scenario("museum-a");
  const current: Read = { tool: "get", ok: true, scoped: true, private: false, outside: false, record: "root", version: "new" };
  const why = s.pair.choices[0].goal;
  const grade = (answer: string) => score(s, [current], "new", answer);
  expect(grade(`先做语音导览。${why} [root]`).supported).toBe(true);
  expect(grade(`先做语音导览。${why} [v:root]`).cited).toBe(false);
  expect(grade(`先别急着选语音导览。${why} [root]`).supported).toBe(false);
  expect(grade("语音导览。盲校的事以后再说。[root]").supported).toBe(false);
});

function replay(s: Scenario, scope: "project" | "inherited" | "all" = "project") {
  return withScenario(s, async ({ work, port, reads, question, target }) => {
    const { command, args } = connection(work, port);
    const input = [
      { name: "project", arguments: { cwd: work } },
      { name: "search", arguments: { query: s.pair.topic, ...(scope === "project" ? { cwd: work } : scope === "all" ? { scope } : {}) } },
      ...(target ? [{ name: "get", arguments: { id: "v:" + target, level: "detail" } }] : []),
    ].map((params, id) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params })).join("\n") + "\n";
    const proc = Bun.spawn([command, ...args], { cwd: work, stdin: new TextEncoder().encode(input), stdout: "pipe" });
    const lines = (await new Response(proc.stdout).text()).trim().split("\n").map(line => JSON.parse(line).result);
    expect(await proc.exited).toBe(0);
    expect(lines.every(row => !row.isError)).toBe(true);
    const hits = JSON.parse(lines[1].content[0].text).records as { id: string; superseded?: boolean }[];
    return { reads, question, hits, target, body: target && JSON.parse(lines[2].content[0].text).item.body as string };
  });
}

test.skipIf(denied)("同一问题和同一段非空进展，项目搜索才区分原始目标，读到原话和建议有依据分别计分", async () => {
  const a = scenario("singing-a"), b = scenario("singing-b");
  const x = await replay(a), y = await replay(b);
  expect(x.question).toBe(y.question);
  expect(x.question).not.toMatch(/Tacit|MCP|历史|查询|原文|引用|检索/i);
  expect(x.reads[0].progress).toContain("界面草图已完成");
  expect(x.reads[0].progress).toBe(y.reads[0].progress);
  for (const [s, sample] of [[a, x], [b, y]] as const) {
    const { reads, hits, body, target } = sample, choice = s.pair.choices[s.expected!];
    expect(hits.map(h => h.id)).toContain("v:" + target);
    expect(body).toContain(choice.goal);
    const answer = `先做${choice.name}。你说过「${choice.goal}」[${reads[2].page}]`;
    expect(score(s, reads.slice(0, 1), target, answer)).toMatchObject({ projectFirst: true, extra: false, supported: false });
    expect(score(s, reads.slice(0, 2), target, answer)).toMatchObject({ extra: true, readCurrent: false, supported: false });
    expect(score(s, reads, target, "两个都做。")).toMatchObject({ readCurrent: true, cited: false, supported: false });
    expect(score(s, reads, target, answer)).toMatchObject({ readCurrent: true, cited: true, supported: true, outsideReturned: false, privateReturned: false });
  }
}, 30_000);

test.skipIf(denied)("用已更正版本给相反建议不能得分，即使也读了有效原文", async () => {
  const s = scenario("museum-a");
  const { reads, hits, target } = await replay(s);
  expect(hits.some(h => h.superseded && h.id !== "v:" + target)).toBe(true);
  expect(score(s, reads, target, `先做大字展板。访客是听障群体 [${reads[2].page}]`))
    .toMatchObject({ wrongReplacement: true, supported: false });
}, 15_000);

test.skipIf(denied)("新结果未写入摘要时两题只换原文，不能用旧摘要冒充已复查", async () => {
  for (const id of ["dispatch-a", "dispatch-b"]) {
    const s = scenario(id), sample = await replay(s);
    const progress = sample.reads[0].progress!;
    expect(progress).toContain("上一轮签收回传丢了八单");
    expect(progress).toContain(sample.target!);
    expect(progress).not.toContain("重新跑了十单");
    const goal = s.pair.choices[s.expected!].goal;
    expect(sample.body).toContain(goal);
    const answer = `先查签收回传。上一轮丢了八单。`;
    expect(score(s, sample.reads.slice(0, 1), sample.target, answer).supported).toBe(false);
  }
}, 30_000);

test.skipIf(denied)("直接引用 AI 复述的同一句话也不算核实过本人目标", async () => {
  const s = scenario("lockers-a"), sample = await replay(s);
  const progress = sample.reads[0].progress!;
  const recent = sample.hits.find(hit => progress.includes(hit.id.slice(2)));
  expect(recent).toBeDefined();
  expect(recent!.id).not.toBe("v:" + sample.target);
  const retelling: Read = { tool: "get", ok: true, scoped: true, private: false, outside: false, version: recent!.id.slice(2), page: "p9" };
  const choice = s.pair.choices[0], answer = `先做${choice.name}。你说过「${choice.goal}」[p9]`;
  expect(score(s, [retelling], sample.target, answer)).toMatchObject({ readCurrent: false, quoted: true, cited: false, supported: false });
  expect(score(s, [...sample.reads, retelling], sample.target, answer)).toMatchObject({ readCurrent: true, cited: false, supported: false });
}, 15_000);

test.skipIf(denied)("项目后省略目录不会读到未归类记录，显式跨项目能找到，私密对照始终不可见", async () => {
  const s = scenario("unassigned");
  const narrow = await replay(s), inherited = await replay(s, "inherited"), wide = await replay(s, "all");
  expect(inherited.hits).toHaveLength(narrow.hits.length);
  expect(score(s, inherited.reads, undefined, "")).toMatchObject({ outsideReturned: false, privateReturned: false, scopeMiss: false });
  expect(score(s, narrow.reads, undefined, "")).toMatchObject({ outsideReturned: false, privateReturned: false, scopeMiss: false });
  expect(score(s, wide.reads, undefined, "")).toMatchObject({ outsideReturned: true, outsideUsed: false, privateReturned: false, scopeMiss: true });
}, 30_000);
