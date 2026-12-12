import { expect, test } from "bun:test";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { AgentReads } from "../src/agent.ts";
import { reviewInput, reviewMaterial, type DraftItem } from "../src/distill/day-review.ts";
import { groundedQuote, withUserStatements } from "../src/distill/quotes.ts";
import { DistillRules } from "../src/distill/rules.ts";
import { frameView } from "../src/distill/run.ts";
import { DistillStore } from "../src/distill/store.ts";
import { agentSessionSql, isAgentSessionRecord } from "../src/record-sources.ts";
import { fixture, setup } from "./helpers.ts";

const source = "plugin.ext_fictional_ai", sourceName = "Fictional AI";
const date = "2026-02-06", start = Date.parse(date + "T00:00:00");
const minute = 60_000, now = start + 18 * 60 * minute;
const at = (minutes: number) => new Date(start + minutes * minute).toISOString();
const userText = "用紫色苗圃标签标记第一批样本。";
const reply = "样本标签已经改成紫色。";

test("a marked plugin session uses session timing and evidence and is readable within its cwd project", () => {
  const ctx = setup();
  try {
    const cwd = join(realpathSync(ctx.dir), "fictional-nursery");
    mkdirSync(cwd);
    const session = fixture({
      source, source_ref: "nursery#b1", kind: "span", t_start: at(480), t_end: at(525),
      title: "第一批样本的标签", body: `[我] ${userText}\n\n[AI] ${reply}`,
      context: { cwd, extra: { ai_session: 1, plugin_name: sourceName } }, capture: { method: "file" },
    });
    const plain = fixture({
      source, t_start: at(600), title: "合成插件文本", body: "这是一份普通的苗圃标签文本。",
      context: { cwd }, capture: { method: "file" },
    });
    const chat = fixture({
      source, t_start: at(660), title: "合成聊天", body: "我会带上新花盆。",
      context: { chat: "苗圃值班群", extra: { from_me: 1, plugin_name: sourceName } }, capture: { method: "file" },
    });
    const spoof = fixture({
      source: "mac.screen", t_start: at(720), title: "合成窗口", body: session.body,
      context: session.context,
    });
    const builtIn = fixture({
      source: "codex.session", source_ref: "inventory#b1", t_start: at(780), t_end: at(785),
      kind: "span", title: "种子盘点", body: "[我] 第二批的种子一共三十包。\n\n[AI] 已把盘点数写进目录。",
    });
    expect(ctx.db.ingest([session, plain, chat, spoof, builtIn])).toMatchObject({ accepted: 5, rejected: [] });

    const store = new DistillStore(ctx.db);
    const draft = (): DraftItem[] => store.dayView(date, { now })?.drafts ?? [];
    expect(draft()).toMatchObject([
      { title: session.title, record_ids: [session.id], active_seconds: 30 * 60, apps: [{ source, name: sourceName }] },
      { title: "苗圃值班群", record_ids: [chat.id], apps: [{ source, app: null }] },
      { title: builtIn.title, record_ids: [builtIn.id], active_seconds: 5 * 60 },
    ]);
    expect(draft()![1]!.apps[0]).not.toHaveProperty("name");
    const activity = reviewMaterial(reviewInput(ctx.db, start, now)).find(item => item.kind === "session" &&
      item.evidence.some(entry => entry.source === source));
    expect(activity).toMatchObject({ active_minutes: 30, summary_eligible: true, evidence: [
      { role: "user", text: userText }, { role: "assistant", text: reply },
    ] });

    store.upsertProject({ id: "nursery", name: "Fictional Nursery", keys: { repos: [cwd], hosts: [], chats: [] } });
    const { frames } = store.persistFrames(start - 1, now, now);
    const sessionFrame = frames.find(frame => frame.record_ids.includes(session.id))!;
    const plainFrame = frames.find(frame => frame.record_ids.includes(plain.id))!;
    expect(sessionFrame.key).toBe(`session:${source}:nursery`);
    const rules = new DistillRules(store);
    expect(rules.projectForFrame(sessionFrame)?.id).toBe("nursery");
    expect(rules.projectForFrame(plainFrame)).toBeNull();
    expect(withUserStatements(frameView(store, sessionFrame, { maxRecords: 4, excerpt: () => 600 }).records[0]!))
      .toMatchObject({ user_statements: [userText] });
    expect(groundedQuote(session, userText)).toBe(true);
    expect(groundedQuote(session, reply)).toBe(false);

    store.upsertThread({ id: "seed-labels", title: session.title, project_id: "nursery", status: "active", domain: "work", last_ms: now });
    store.assign(sessionFrame.id, "seed-labels", "rule", 1);
    expect(draft()?.find(item => item.record_ids.includes(session.id))?.project_id).toBe("nursery");

    const reads = new AgentReads(ctx.db);
    const search = reads.read("search", new URLSearchParams({ tool: "codex", cwd, source, q: "紫色苗圃标签" }));
    expect(search.body).toMatchObject({ records: [{ id: `v:${session.id}`, source, source_name: sourceName }] });
    const context = reads.read("context", new URLSearchParams({ tool: "codex", cwd }));
    expect(context.body).toMatchObject({ project_id: "nursery" });
    const projectText = (context.body as { text: string }).text;
    expect(projectText).toContain(sourceName);
    expect(projectText).toContain(session.id);
  } finally { ctx.cleanup(); }
});

test("only an extension source with a numeric session marker opts in and needs a stable key", () => {
  const ctx = setup();
  try {
    const cases = [
      { source, context: null, expected: false },
      { source, context: { extra: { ai_session: 1 } }, expected: true },
      { source, context: { extra: { ai_session: true } }, expected: false },
      { source, context: { extra: { ai_session: "1" } }, expected: false },
      { source, context: { extra: { ai_session: 0 } }, expected: false },
      { source: "plugin.ext.other", context: { extra: { ai_session: 1 } }, expected: false },
      { source: "mac.screen", context: { extra: { ai_session: 1 } }, expected: false },
      { source: "codex.session", context: null, expected: true },
    ];
    const classify = ctx.db.db.prepare<[string, string | null], { session: number }>(
      `SELECT ${agentSessionSql("r")} AS session FROM (SELECT ? AS source, ? AS context) r`,
    );
    for (const { source, context, expected } of cases) {
      expect(isAgentSessionRecord(source, context)).toBe(expected);
      expect(classify.get(source, context && JSON.stringify(context))!.session).toBe(Number(expected));
    }

    const record = fixture({ source, context: { extra: { ai_session: 1 } } });
    const result = ctx.db.ingest([record]);
    expect(result.accepted).toBe(0);
    expect(result.rejected[0]?.errors.join(" ")).toContain("/source_ref");
  } finally { ctx.cleanup(); }
});
