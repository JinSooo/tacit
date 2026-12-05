// Fictional documentation data only. The server is loopback-only and owns its temporary database.
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as hold } from "node:timers/promises";
import { loadConfig } from "../hub/src/config.ts";
import { conversationsIn, saveSummary } from "../hub/src/conversations.ts";
import { HubDB } from "../hub/src/db.ts";
import type { ReviewDetail, ReviewItem } from "../hub/src/distill/day-review.ts";
import { DistillStore } from "../hub/src/distill/store.ts";
import { updateGeneral } from "../hub/src/general-settings.ts";
import { localDayBounds, localDayStart } from "../hub/src/local-date.ts";
import { startServer, type MacRunningServer } from "../hub/src/server.ts";
import { toLocalIso, type RecordV1 } from "../packages/record/index.ts";
import demo from "../schema/fixtures/docs-demo/day.json";

type Language = "en" | "zh";
type Activity = (typeof demo.activities)[number];
const root = resolve(import.meta.dir, "..");
const port = 48231;
const instant = (time: string) => toLocalIso(new Date(`${demo.date}T${time}:00`).getTime());
const source = {
  claude: "claude_code.session", codex: "codex.session", chat: "mac.wechat",
  audio: "mac.audio", screen: "mac.screen", note: "manual.note",
} as const;
const method = {
  claude: "file", codex: "file", chat: "ax", audio: "asr", screen: "ax", note: "manual",
} as const;
const speakerNames = { self: { en: "Me", zh: "我" }, teammate: { en: "Map teammate", zh: "地图组同事" } };
const chatName = { en: "Lighthouse map team", zh: "灯塔地图组" };

function requireDemo(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function recordsFor(activity: Activity, language: Language): RecordV1[] {
  const kind = activity.kind as keyof typeof source;
  const project = demo.projects.find(item => item.id === activity.project);
  const title = activity.title[language];
  const lines = activity.lines.map(line => ({
    ...line, text: line.text[language],
    name: speakerNames[line.speaker as keyof typeof speakerNames]?.[language],
  }));
  const make = (id: string, time: string, body: string, overrides: Partial<RecordV1> = {}): RecordV1 => ({
    id, schema: 1, device: demo.device.id, source: source[kind], sensitivity: "normal",
    capture: { method: method[kind] }, title, body, kind: "event", t_start: instant(time), ...overrides,
  });
  const id = activity.recordIds[0]!;
  const span = { kind: "span", t_end: instant(activity.end) } as const;
  requireDemo(activity.recordIds.length === (kind === "chat" ? lines.length : 1), `Record IDs for ${activity.id}`);
  switch (kind) {
    case "claude":
    case "codex": {
      requireDemo(project, `Missing project for ${activity.id}`);
      const tool = kind === "claude" ? "Claude Code" : "Codex";
      // Session labels and separators are the capture format in both UI languages.
      const body = lines.map(line => `[${line.speaker === "self" ? "我" : "AI"}] ${line.text}`).join("\n\n");
      return [make(id, activity.start, body, {
        ...span, title: `${tool} · ${project.repo.split("/").at(-1)} · ${lines[0]!.text}`,
        source_ref: `${activity.id}#0`, context: { app: kind === "claude" ? "claude-code" : "codex", repo: project.repo },
      })];
    }
    case "chat":
      return lines.map((line, i) => make(activity.recordIds[i]!, line.time, line.text, {
        title: `WeChat · ${chatName[language]} · ${line.name}`, source_ref: `fp:${activity.id}-${i}`,
        context: { app: "com.tencent.xinWeChat", chat: chatName[language],
          extra: { sender: line.name, from_me: Number(line.speaker === "self"), group: 1 } },
      }));
    case "audio":
      return [make(id, activity.start, lines.map(line => `[${line.time}:00] ${line.name}：${line.text}`).join("\n"), {
        ...span, source_ref: `conv:${activity.id}`, capture: { method: "asr", confidence: 0.96 },
      })];
    case "screen":
      return [make(id, activity.start, lines[0]!.text, { ...span, context: { app: activity.app, window: title } })];
    case "note":
      return [make(id, activity.start, lines[0]!.text)];
  }
}

function seed(db: HubDB, language: Language, setup: boolean) {
  const store = new DistillStore(db);
  updateGeneral(db, { language });
  const bounds = localDayBounds(localDayStart(demo.date)!);
  const items: ReviewItem[] = [];
  const covered: string[] = [];
  for (const project of demo.projects) {
    const activities = demo.activities.filter(activity => activity.project === project.id);
    const first = Math.min(...activities.map(activity => Date.parse(instant(activity.start))));
    const last = Math.max(...activities.map(activity => Date.parse(instant(activity.end))));
    store.upsertProject({
      id: project.id, name: project.name[language], brief: project.brief[language], confirmed: 1,
      keys: { repos: [project.repo], hosts: [], chats: [] }, last_ms: last, needs_regen: 0,
    });
    store.upsertThread({
      id: project.thread.id, project_id: project.id, title: project.thread.title[language],
      brief: project.thread.brief[language], domain: "work", status: "active",
      first_ms: first, last_ms: last, sessions: activities.length, needs_regen: 0,
    });
  }
  for (const activity of demo.activities) {
    const records = recordsFor(activity, language);
    const ingested = db.ingest(records); // Also maintains the production full-text index.
    requireDemo(ingested.accepted === records.length, `Demo records rejected: ${activity.id} ${JSON.stringify(ingested)}`);
    const project = demo.projects.find(item => item.id === activity.project);
    const t_start = instant(activity.start), t_end = instant(activity.end);
    const start = Date.parse(t_start), end = Date.parse(t_end);
    if (project && activity.summary) {
      const frame = `frame-${activity.id}`;
      store.createFrame({
        id: frame, key: frame, t_start_ms: start, t_end_ms: end, record_ids: activity.recordIds,
        chars: records.reduce((count, record) => count + record.body.length, 0), private: 0, status: "new",
      });
      store.assign(frame, project.thread.id, "rule", 1);
      items.push({
        id: activity.id, title: activity.title[language], description: activity.summary[language],
        t_start, t_end, active_seconds: (end - start) / 1000, active_intervals: [{ start: t_start, end: t_end }],
        sources: [...new Set(records.map(record => record.source))], apps: [],
        evidence: records.map(record => ({ id: record.id, at: record.t_start, title: record.title, source: record.source })),
        record_ids: activity.recordIds, project_id: project.id,
      });
    }
    if (activity.kind === "audio" && activity.summary) {
      const [conversation] = conversationsIn(db, start, end);
      requireDemo(conversation, "Missing demo conversation");
      saveSummary(db, conversation, { title: activity.title[language], summary: activity.summary[language], points: [] }, t_end);
    }
    // Leave the historical manual note outside the saved summary so the real day route returns it as a draft.
    if (activity.kind !== "note") covered.push(...activity.recordIds);
  }
  for (const project of demo.projects) {
    if (project.thread.open) {
      const fact = project.thread.open;
      store.writeFact({
        id: fact.id, kind: "open", thread_id: project.thread.id, project_id: project.id,
        text: fact.text[language], evidence: [fact.record], origin: "llm",
        valid_at: instant("11:34"), created_at: instant("11:34"),
      });
    }
  }
  const overview = demo.summary[language];
  const cutoff = instant("13:17");
  const detail: ReviewDetail = {
    ...bounds, summary: overview, cutoff, items,
    timeline: items.map(item => ({ start: item.t_start.slice(11, 16), end: item.t_end.slice(11, 16), text: item.title })),
    record_ids: covered, omitted_record_ids: covered.filter(id => !items.some(item => item.record_ids.includes(id))),
  };
  store.upsertDay({ date: demo.date, brief: overview, detail, updated_at: cutoff, needs_regen: 0 });

  if (!setup) {
    db.db.prepare(`INSERT INTO llm_usage(id,at,tier,provider,model,input_chars,output_chars,ms,ok,task)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run("01KBEAC0000000000000000012", cutoff, "day", "claude-cli", "sonnet", 800, 180, 20, 1, "day_brief");
    store.setState("last_round_at", cutoff);
  }
}

async function withDemo(language: Language, setup: boolean, run: (server: MacRunningServer, token: string, agentToken: string) => Promise<void>) {
  const temp = mkdtempSync(join(tmpdir(), "tacit-docs-hub-"));
  let db: HubDB | undefined;
  let server: MacRunningServer | undefined;
  try {
    process.env.TZ = demo.timeZone;
    const dataDir = join(temp, "data");
    const home = join(temp, "home");
    mkdirSync(home, { mode: 0o700 });
    const env = { RA_DATA_DIR: dataDir, RA_PORT: String(port), RA_DB_KEY: randomBytes(32).toString("hex"), TZ: demo.timeZone };
    const config = loadConfig(env);
    db = new HubDB(join(dataDir, "history.db"), config.dbKey);
    seed(db, language, setup);
    if (!setup) {
      writeFileSync(join(home, ".claude.json"), JSON.stringify({
        mcpServers: { tacit: { type: "stdio", command: process.execPath,
          args: [join(root, "hub/src/cli.ts"), "mcp", "--tool", "claude-code"] } },
      }), { mode: 0o600 });
    }
    server = startServer({
      db, port, token: config.token, agentToken: config.agentToken,
      settings: { dataDir, env, mode: "mac",
        keychain: { has: async () => false, set: async () => { throw new Error("Demo keys are disabled"); }, remove: async () => false },
        agents: { home, repo: root, variables: {}, which: cmd => ["claude", "codex"].includes(cmd) ? `/demo/bin/${cmd}` : null,
          isFile: () => false, appExists: () => false, run: () => { throw new Error("Demo agents are read-only"); } },
      },
      deviceDeps: { name: demo.device.name[language], addresses: () => ["127.0.0.1"],
        keys: { read: () => null, write: () => { throw new Error("Pairing is disabled in the docs demo"); } } },
    });
    await run(server, config.token, config.agentToken);
  } finally {
    try { await server?.stop(true); }
    finally {
      db?.close();
      rmSync(temp, { recursive: true, force: true });
    }
  }
}

async function check(language: Language) {
  await withDemo(language, false, async (server, token, agentToken) => {
    async function get<T>(path: string, params: Record<string, string> = {}, agent = false): Promise<T> {
      const url = new URL(path, server.url);
      url.search = new URLSearchParams(params).toString();
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${agent ? agentToken : token}` }, signal: AbortSignal.timeout(3000), redirect: "error",
      });
      requireDemo(response.ok, `${path}: HTTP ${response.status}`);
      return await response.json() as T;
    }
    const diary = await get<{ date: string; brief: string; detail: ReviewDetail; drafts?: { record_ids: string[] }[] }>(`/v1/days/${demo.date}`);
    const expected = demo.activities.filter(activity => activity.summary).map(activity => activity.id);
    requireDemo(diary.date === demo.date && diary.brief === demo.summary[language] &&
      JSON.stringify(diary.detail.items.map(item => item.id)) === JSON.stringify(expected), "Wrong day summary or segment IDs");
    const draft = demo.activities.find(activity => activity.kind === "note")!.recordIds[0]!;
    requireDemo(diary.drafts?.some(item => item.record_ids.includes(draft)), "Missing demo draft");
    console.log(`[${language}] day ${diary.date}: ${expected.join(", ")}; draft ${draft}`);

    for (const project of demo.projects) {
      const context = await get<{ project_id: string; text: string }>("/v1/agent/context", { cwd: project.repo, tool: "docs-demo" }, true);
      requireDemo(context.project_id === project.id && context.text.includes(project.thread.id), `Wrong project context: ${project.id}`);
      if (project.thread.open) requireDemo(context.text.includes(project.thread.open.text[language]), "Missing open question");
      console.log(`[${language}] project ${context.project_id}: ${project.thread.id}`);
    }

    const q = demo.search.query[language], id = demo.search.record;
    const search = await get<{ records: { id: string }[] }>("/v1/agent/search", { q, tool: "docs-demo" }, true);
    requireDemo(search.records.some(record => record.id === id), `Missing search hit for ${q}`);
    console.log(`[${language}] search "${q}": ${id}`);
    const citation = await get<{ item: { record_id: string; version_id: string; body: string } }>(
      "/v1/agent/get", { id, level: "detail", tool: "docs-demo" }, true,
    );
    const original = recordsFor(demo.activities.find(activity => activity.recordIds.includes(id))!, language)[0]!;
    requireDemo(citation.item.record_id === id && citation.item.version_id === id && citation.item.body === original.body, "Wrong original text or version");
    console.log(`[${language}] get ${id}: version ${citation.item.version_id}; original text matches`);
  });
}

const [mode, readyFile, language, profile, ...extra] = process.argv.slice(2);
if (mode === "--check" && !readyFile) {
  await check("en");
  await check("zh");
  console.log("Docs demo check passed. Temporary databases removed.");
} else if (mode === "--serve" && readyFile && (language === "en" || language === "zh") && (profile === "ready" || profile === "setup") && !extra.length) {
  const quit = new AbortController();
  process.once("SIGINT", () => quit.abort());
  process.once("SIGTERM", () => quit.abort());
  await withDemo(language, profile === "setup", async (server, token) => {
    writeFileSync(readyFile, JSON.stringify({ origin: server.url.origin, token, date: demo.date, timeZone: demo.timeZone,
      device: demo.device.id, query: demo.search.query[language], record: demo.search.record, project: demo.projects[0]!.id,
      summary: demo.summary[language], setup: profile === "setup" }), { mode: 0o600, flag: "wx" });
    try { await hold(600_000, undefined, { signal: quit.signal }); }
    catch (error) { if (!quit.signal.aborted) throw error; }
  });
} else {
  console.error("Usage: bun scripts/docs-demo-seed.ts --check | --serve <ready-file> <en|zh> <ready|setup>");
  process.exitCode = 2;
}
