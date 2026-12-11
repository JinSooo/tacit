import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { ulid } from "../packages/record/index.ts";

// 假的 codex 是带 shebang 的脚本，Windows 不认；评测工具只在 Mac 上跑，不随安装包发出。
test.skipIf(process.platform === "win32")("评测用 Codex 作答，沿用默认模型且不加载用户其他配置", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tacit-accuracy-config-"));
  try {
    const model = "synthetic-codex-model";
    writeFileSync(join(dir, "config.toml"), `model = "${model}"\nmodel_reasoning_effort = "low"\n\n[mcp_servers.personal]\ncommand = "ignored"\n`);
    writeFileSync(join(dir, "codex"), `#!${process.execPath}
const args = process.argv.slice(2);
const value = flag => args[args.indexOf(flag) + 1];
const configs = args.flatMap((arg, i) => arg === "-c" ? [args[i + 1]] : []);
const emit = item => console.log(JSON.stringify({ type: "item.completed", item }));
if (!configs.some(c => c.startsWith("mcp_servers."))) {
  // 判分调用：不带任何 MCP；答案里有“天空”算意思一致，其余不一致。
  const input = require("node:fs").readFileSync(0, "utf8");
  if (process.env.FAKE_JUDGE_FAIL) process.exit(1);
  if (!input.includes("可接受说法") || value("-m") !== ${JSON.stringify(model)}) process.exit(3);
  const same = /答案：“[^”]*天空/.test(input);
  emit({ id: "j1", type: "agent_message", text: JSON.stringify({ same, reason: same ? "同一颜色" : "罗列多种分组碰运气" }) });
  process.exit(0);
}
if (args[0] !== "exec" || value("-m") !== ${JSON.stringify(model)} || !args.includes("--ignore-user-config")
    || !args.includes("--ephemeral") || value("-s") !== "read-only" || value("--disable") !== "shell_tool"
    || !configs.includes('model_reasoning_effort="low"') || !configs.some(c => c.startsWith("mcp_servers.tacit_eval.enabled_tools="))
    || configs.some(c => c.includes("personal"))) process.exit(2);
if (JSON.parse(require("node:fs").readFileSync(value("--output-schema"), "utf8")).properties.evidence_ids) {
  const id = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  emit({ id: "old-get", type: "mcp_tool_call", server: "tacit_eval", tool: "get", arguments: {},
    result: { content: [{ type: "text", text: JSON.stringify({ kind:"record", item:{ id, body:"蓝色铅笔归文具组" } }) }] } });
  emit({ id: "old-answer", type: "agent_message", text: JSON.stringify({ facts: { 颜色: "蓝色", 分组: "文具组" }, evidence_ids: [id] }) });
  process.exit(0);
}
emit({ id: "i1", type: "mcp_tool_call", server: "tacit_eval", tool: "now", arguments: {}, result: { content: [{ type: "text", text: "{}" }] }, error: null });
emit({ id: "i2", type: "agent_message", text: JSON.stringify({ facts: { 颜色: "铅笔是蓝色的", 分组: "可能是文具组、画材组、办公组、收纳组、礼品组、耗材组、教具组、工具组、杂项组、样品组、赠品组、备用组、展示组、包装组、试用组、旧品组、新品组、外借组" }, citations: { 颜色: [], 分组: [] } }) });
`, { mode: 0o700 });

    const child = Bun.spawn([process.execPath, join(import.meta.dir, "agent-accuracy.ts"),
      join(import.meta.dir, "fixtures/agent-accuracy.example.json")], {
      env: { ...process.env, PATH: dir + delimiter + process.env.PATH, CODEX_HOME: dir, RA_PORT: "47823" },
      stdout: "pipe",
    });
    const [output, status] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    expect(status).toBe(0);
    const result = JSON.parse(output.split("\n")[0]!);
    expect(result).toMatchObject({ id: "q-example", model, error: null });
    // 换个说法但包含可接受答案算对；把多种说法堆成长答案不算对；原答案留在结果里供核对。
    expect(result.facts).toEqual({ 颜色: true, 分组: false });
    expect(result.answers.颜色).toBe("铅笔是蓝色的");
    // 原话命中不再判；没命中的交给判分模型，理由留在结果里。
    expect(result.judged).toEqual({ 分组: { same: false, reason: "罗列多种分组碰运气" } });

    // 意思一致就算对（2026-11-18 用户确认）：按现行规则重判已保存的答案。
    const saved = join(dir, "saved.jsonl");
    writeFileSync(saved, JSON.stringify({ type: "question", id: result.id, model, calls: result.calls, answers: { 颜色: "和晴天的天空一个颜色", 分组: "文具组" },
      verified_evidence: ["01ARZ3NDEKTSV4RRFFQ69G5FAV"] }) + "\n");
    const again = Bun.spawn([process.execPath, join(import.meta.dir, "agent-accuracy.ts"),
      join(import.meta.dir, "fixtures/agent-accuracy.example.json"), "--regrade", saved], {
      env: { ...process.env, PATH: dir + delimiter + process.env.PATH, CODEX_HOME: dir, RA_PORT: "47823" }, stdout: "pipe",
    });
    const [regraded] = await Promise.all([new Response(again.stdout).text(), again.exited]);
    const row = JSON.parse(regraded.split("\n")[0]!);
    expect(row.facts).toEqual({ 颜色: true, 分组: true });
    expect(row.judged.颜色).toEqual({ same: true, reason: "同一颜色" });
    expect(row.correct).toBe(true);
    expect(row.scoring_version).toBe(1);
    expect(row.citation_supported).toBeNull();

    // 判分调用一直失败时记为 judge_failed，不算答错也不算答对（2026-11-18 codex 间歇无返回）。
    const failing = Bun.spawn([process.execPath, join(import.meta.dir, "agent-accuracy.ts"),
      join(import.meta.dir, "fixtures/agent-accuracy.example.json"), "--regrade", saved], {
      env: { ...process.env, PATH: dir + delimiter + process.env.PATH, CODEX_HOME: dir, RA_PORT: "47823", FAKE_JUDGE_FAIL: "1" }, stdout: "pipe",
    });
    const [failedOut] = await Promise.all([new Response(failing.stdout).text(), failing.exited]);
    const failedRow = JSON.parse(failedOut.split("\n")[0]!);
    expect(failedRow).toMatchObject({ error: "judge_failed", correct: false });
    expect(failedRow.judged.颜色).toBeNull();
    // Retrying an unanswered v1 question must not mix v2 citation grades into a historical run.
    writeFileSync(saved, JSON.stringify({ type: "question", id: result.id, error: "timeout", answers: null, calls: [] }));
    const retry = Bun.spawn([process.execPath, join(import.meta.dir, "agent-accuracy.ts"),
      join(import.meta.dir, "fixtures/agent-accuracy.example.json"), "--regrade", saved], {
      env: { ...process.env, PATH: dir + delimiter + process.env.PATH, CODEX_HOME: dir, RA_PORT: "47823" }, stdout: "pipe",
    });
    const [retried, exit] = await Promise.all([new Response(retry.stdout).text(), retry.exited]);
    expect(exit).toBe(0);
    expect(JSON.parse(retried.split("\n")[0]!)).toMatchObject({ scoring_version: 1, correct: true, citation_supported: null });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("blind scoring separates retrieval from cited support and regrades the saved trace", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tacit-accuracy-citations-"));
  try {
    const reference = ulid(), alternative = ulid();
    const examples = [
      { prompt: "核查哪两盆？", answer: "两盆兰花", body: "本次只核查两盆兰花。", id: reference, quote: "" },
      { prompt: "苗圃先浇哪里？", answer: "东区", body: "两次独立复验都先浇东区。", id: alternative, quote: "两次独立复验都先浇东区" },
      { prompt: "展牌最终用哪种材料？", answer: "木材", body: "负责人最终确认全部展牌使用木材。", id: alternative, quote: "负责人最终确认全部展牌使用木材" },
      { prompt: "泵站实测关了什么？", answer: "旁路阀", body: "验收完成，实测关闭了旁路阀。", id: alternative, quote: "验收完成，实测关闭了旁路阀" },
      { prompt: "泵站第二次实测关了什么？", answer: "旁路阀", body: "明天计划关闭旁路阀，验收尚未开始。", id: reference, quote: "计划关闭旁路阀" },
      { prompt: "第二批展牌最终用哪种材料？", answer: "木材", body: "如果石材缺货，才考虑木材。", id: reference, quote: "如果石材缺货，才考虑木材" },
      { prompt: "苗圃先浇哪里，用的什么工具？", answer: "东区", body: "复验记载先浇东区。", id: alternative, quote: "复验记载先浇东区" },
    ];
    const day = "2026-01-02";
    const data = { version: 1, status: "synthetic", as_of: day + "T20:00:00Z", utc_offset: "+00:00",
      questions: examples.map((e, i) => ({ id: "q" + i, date: day, category: "decision", prompt: e.prompt, lookup: "search",
        facts: i === 6 ? { 结果: [e.answer], 工具: ["喷壶"] } : { 结果: [e.answer] }, evidence_ids: [reference] })) };
    const dataset = join(dir, "questions.json"), saved = join(dir, "saved.jsonl");
    writeFileSync(dataset, JSON.stringify(data));
    writeFileSync(join(dir, "cases.json"), JSON.stringify(examples));
    writeFileSync(join(dir, "codex"), `#!${process.execPath}
const fs = require("node:fs");
const input = fs.readFileSync(0, "utf8"), cases = JSON.parse(fs.readFileSync(process.env.CASES, "utf8"));
const args = process.argv.slice(2), isAgent = args.some(arg => arg.startsWith("mcp_servers."));
const emit = item => console.log(JSON.stringify({ type: "item.completed", item }));
const answer = data => emit({ id: "answer", type: "agent_message", text: JSON.stringify(data) });
if (!isAgent) {
  // The independent reader sees the question and checked passages, never the preselected IDs or answers.
  if (input.includes("可接受说法") || cases.some(c => input.includes(c.id))) process.exit(3);
  const fields = JSON.parse(input.split("\\n").at(-1)).fields;
  answer(Object.fromEntries(fields.map(f => {
    const candidates = f.candidates.filter(c => !/尚未开始|如果石材缺货/.test(c.context));
    return [f.field, { accepted: process.env.BAD_VERDICT ? [99] : candidates.map(c => c.number),
      reason: candidates.length ? "引文报告了确认或复验结果" : "只有条件或计划" }];
  })));
} else {
  if (process.env.REPLAY_ONLY) process.exit(4);
  const e = cases.find(e => input.split("\\n").includes(e.prompt));
  const record = { id: e.id, record_id: e.id, version_id: e.id, content_hash: "e".repeat(64),
    title: "合成记录", source: "manual.note", t_start: "2026-01-02T10:00:00Z", body: e.body,
    body_range: { start: 0, end: Array.from(e.body).length, total: Array.from(e.body).length } };
  const call = (id, tool, value) => emit({ id, type: "mcp_tool_call", server: "tacit_eval", tool, arguments: {},
    result: { content: [{ type: "text", text: JSON.stringify(value) }] } });
  const hits = e === cases[2] ? [cases[0].id, e.id] : [e.id];
  call("s","search",{ records: hits.map(version_id => e === cases[2] ? { id: "v:" + version_id } : { version_id }) });
  call("g","get",{ kind:"record", citation_ref:"p4", item: record });
  const facts = { 结果: e.answer }, citations = { 结果: e.quote ? [{ ref:"p4", quote:e.quote }] : [] };
  if (e.prompt.includes("工具")) { facts.工具 = "喷壶"; citations.工具 = [{ ref:"p4", quote:"喷壶" }]; }
  answer({ facts, citations });
}
`, { mode: 0o700 });
    const run = async (replay = false, extra = {}) => {
      const child = Bun.spawn([process.execPath, join(import.meta.dir, "agent-accuracy.ts"), dataset, ...(replay ? ["--regrade", saved] : [])],
        { env: { ...process.env, CODEX_HOME: dir, RA_DATA_DIR: dir, RA_PORT: replay ? "0" : "1", CASES: join(dir, "cases.json"),
          PATH: dir + delimiter + process.env.PATH, ...(replay ? { REPLAY_ONLY: "1" } : {}), ...extra }, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect(stderr).toBe(""); expect(code).toBe(0);
      return { stdout, rows: stdout.trim().split("\n").map(line => JSON.parse(line)) };
    };
    const { rows, stdout } = await run();
    expect(rows.slice(0, 7).map(r => r.correct)).toEqual([false, true, true, true, false, false, false]);
    expect(rows[0].evidence.read_pages[0].version_id).toBe(reference);
    expect(rows[0].evidence.citations.结果).toEqual([]);
    expect(rows[6].facts).toEqual({ 结果: true, 工具: true });
    expect(rows[1].verified_evidence).toEqual([alternative]);
    expect(rows[6].evidence.citations.工具[0].check).toBe("quote_not_on_page");
    expect(rows[1].evidence.found_reference_ids).toEqual([]);
    expect(rows[2].evidence.found_reference_ids).toEqual([reference]);
    expect(rows[2].evidence.read_pages.map((p: { version_id: string }) => p.version_id)).toEqual([alternative]);
    expect(rows[3].citation_reviews.结果.accepted).toEqual([1]);
    expect(rows[4].evidence.citations.结果[0].check).toBe("matched");
    expect(rows[4].citation_reviews.结果.accepted).toEqual([]);
    expect(rows[7].evidence).toEqual({ questions: 7, reference_found: 4, reference_read: 3, citation_supported: 3, citation_assessed: 7, legacy_questions: 0 });
    writeFileSync(saved, stdout);
    expect((await run(true)).rows).toEqual(rows);
    const failed = (await run(true, { BAD_VERDICT: "1" })).rows;
    expect(failed[2]).toMatchObject({ error: "judge_failed", citation_supported: null, correct: false, verified_evidence: [] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 20_000);
