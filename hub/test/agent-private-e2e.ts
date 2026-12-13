// Run from the repository root: bun hub/test/agent-private-e2e.ts
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ulid, type RecordV1 } from "../../packages/record/index.ts";
import { ensureAgentIdentity, fileAgentSecrets, linkedClient } from "../src/agent-cli/identity.ts";
import { loadConfig } from "../src/config.ts";
import { HubDB } from "../src/db.ts";
import { DistillStore } from "../src/distill/store.ts";
import { jsonLines } from "../src/jsonl.ts";
import { fixture } from "./helpers.ts";

const tmp = mkdtempSync(join(tmpdir(), "tacit-agent-private-"));
const dataDir = join(tmp, "hub"), masterKey = join(tmp, "master"), cwd = join(tmp, "orchard");
const env = { PATH: process.env.PATH, HOME: tmp, TZ: "Asia/Shanghai", RA_HUB_MODE: "mac",
  RA_DATA_DIR: dataDir, RA_PORT: "0", RA_LAN_PORT: "0", RA_SECRET_BACKEND: "sealed-file", RA_MASTER_KEY_FILE: masterKey };
const cli = [process.execPath, join(import.meta.dir, "../src/cli.ts")];
const date = "2026-04-06", query = "opalmill";
const sample = (minute: number, fields: Partial<RecordV1> = {}) => fixture({
  source: "manual.note", t_start: `${date}T09:${String(minute).padStart(2, "0")}:00+08:00`,
  title: `Synthetic orchard ${minute}`, body: `${query} lantern sample-${minute}-end`, ...fields,
});
const first = sample(1), second = sample(3);
const otherDate = "2026-04-05";
const unassigned = fixture({ source: "mac.audio", t_start: otherDate + "T09:00:00+08:00",
  title: "Synthetic family meal", body: "Family picnic at the lake." });
const hidden = sample(2, { sensitivity: "private" });
const recording = sample(4, { source: "mac.audio", sensitivity: "private" });
const chat = sample(5, { source: "mac.wechat", sensitivity: "private" });
const inherited = sample(6, { source: "manual.correction", corrects: hidden.id });
const long = sample(7, { body: `${query} lantern ` + "withdrawn-text ".repeat(4000) });
const correction = sample(8, { source: "manual.correction", corrects: long.id, sensitivity: "private" });
const blocked = [hidden, recording, chat, inherited, long, correction];
const project = ulid(), task = ulid();
const factProject = ulid(), factTask = ulid(), factText = "Saffron seedlings need water.";
const privateMessage = "This record is private. Tacit does not share private records with AI tools.";
function check(value: unknown) {
  const text = JSON.stringify(value);
  for (const row of blocked) {
    for (const marker of [row.id, row.title, row.body.slice(-12)]) assert.ok(!text.includes(marker), "private data in response or audit");
  }
}

function seed(key: string) {
  const db = new HubDB(join(dataDir, "history.db"), key);
  try {
    const store = new DistillStore(db);
    const records = [first, second, hidden, recording, chat, inherited, long, unassigned];
    assert.equal(db.ingest(records).accepted, records.length);
    store.upsertProject({ id: factProject, name: "Synthetic garden", keys: { repos: [], hosts: [], chats: [] } });
    store.upsertThread({ id: factTask, project_id: factProject, title: "Planting", status: "active" });
    store.upsertProject({ id: project, name: "Synthetic orchard", keys: { repos: [cwd], hosts: [], chats: [] } });
    store.upsertThread({ id: task, title: "Lantern test", project_id: project, status: "active", domain: "work",
      brief: "Lanterns checked.", last_ms: Date.now() - 60_000, updated_at: new Date().toISOString() });
    for (const row of [first, second, hidden, recording, chat]) {
      const id = ulid(), at = Date.parse(row.t_start);
      store.createFrame({ id, key: "manual:fixture", record_ids: [row.id], t_start_ms: at, t_end_ms: at,
        chars: row.body.length, private: Number(row.sensitivity === "private"), status: "new" });
      store.assign(id, task, "user", 1);
    }
    store.writeFact({ id: ulid(), thread_id: task, project_id: project, origin: "user", kind: "open",
      text: "Check the lamp.", evidence: [first.id], valid_at: first.t_start, created_at: first.t_start });
  } finally { db.close(); }
}

function startHub() {
  return Bun.spawn([...cli, "serve"], { env, cwd, stdout: "pipe", stderr: "inherit", timeout: 60_000 });
}
function startMcp(port: string) {
  return Bun.spawn([...cli, "mcp", "--tool", "privacy-e2e"], {
    env: { ...env, RA_PORT: port }, cwd, stdin: "pipe", stdout: "pipe", stderr: "inherit", timeout: 45_000,
  });
}
let hub: ReturnType<typeof startHub> | undefined, mcp: ReturnType<typeof startMcp> | undefined;

try {
  mkdirSync(cwd, { mode: 0o700 });
  writeFileSync(masterKey, randomBytes(32), { mode: 0o600 });
  const config = loadConfig(env);
  seed(config.dbKey);
  hub = startHub();
  let origin: string | undefined;
  for await (const line of jsonLines(hub.stdout)) {
    origin = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    if (origin) break;
  }
  assert.ok(origin, "hub did not start");
  const port = new URL(origin).port;
  const admin = async (path: string, body?: object) => {
    const response = await fetch(origin + path, { method: body ? "POST" : "GET",
      headers: { Authorization: "Bearer " + config.token, "Content-Type": "application/json" },
      body: body && JSON.stringify(body) });
    assert.equal(response.status, 200);
    return response.json();
  };

  // No agent-link.json exists during the stdio test. The CLI uses only the temporary
  // query token. Test the encrypted device transport separately with file-only keys.
  mcp = startMcp(port);
  const lines = jsonLines(mcp.stdout);
  let sequence = 0;
  const rpc = async (method: string, params: object) => {
    const id = ++sequence;
    mcp!.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    await mcp!.stdin.flush();
    const reply = await lines.next();
    assert.ok(!reply.done, "MCP exited early");
    const message = JSON.parse(reply.value);
    assert.equal(message.id, id);
    assert.equal(message.error, undefined);
    return message.result;
  };
  const hello = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "privacy-e2e", version: "1" } });
  assert.equal(hello.serverInfo.name, "tacit");
  mcp.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  console.log("Hub started on a random loopback port with sealed-file storage. MCP stdio initialized.");
  const invoke = (name: string, args: object) => rpc("tools/call", { name, arguments: args });
  await admin("/v1/facts", { kind: "decision", text: factText, thread_id: factTask, evidence: [long.id] });
  const before = JSON.parse((await invoke("get", { id: long.id, level: "detail" })).content[0].text);
  assert.ok(before.next_cursor && before.item.body.includes("withdrawn-text"));
  const previous = (await admin("/v1/audit")).reads[0];
  assert.deepEqual(previous.result_ids, [long.id]);
  assert.equal((await admin("/v1/ingest", { device: correction.device, records: [correction] })).accepted, 1);
  const db = new HubDB(join(dataDir, "history.db"), config.dbKey);
  try {
    const activity = (r: RecordV1) => ({ id: r.id, title: r.title, description: r.body, t_start: r.t_start, t_end: r.t_start,
      active_seconds: 60, project_id: project, record_ids: [r.id], sources: [r.source], apps: [],
      evidence: [{ id: r.id, title: r.title, at: r.t_start, source: r.source }] });
    const store = new DistillStore(db);
    assert.deepEqual(store.facts("thread_id", factTask).map(f => f.text), [factText]);
    assert.equal(store.facts("project_id", factProject).length, 0);
    store.upsertProject({ ...store.project(factProject)!, brief: factText, detail: { goal: factText } });
    store.upsertDay({ date, brief: hidden.body, detail: { summary: hidden.body,
      items: [activity(first), activity(hidden), activity(second)] } });
    store.upsertDay({ date: otherDate, brief: unassigned.body, detail: { summary: unassigned.body,
      items: [{ ...activity(unassigned), project_id: null }] } });
  } finally { db.close(); }

  const ok = async (name: string, args = {}) => {
    const result = await invoke(name, args);
    check(result);
    assert.ok(!result.isError, result.content[0].text);
    return name === "project" ? result.content[0].text : JSON.parse(result.content[0].text);
  };
  const denied = async (args: object) => {
    const result = await invoke("get", { level: "detail", ...args });
    check(result);
    assert.deepEqual(result, { isError: true, content: [{ type: "text", text: privateMessage }] });
  };
  assert.deepEqual((await ok("search", { query: "saffron" })).projects, []);
  const withheld = await ok("get", { id: factProject, level: "detail" });
  assert.equal(withheld.item.id, factProject);
  assert.ok(!JSON.stringify(withheld).includes(factText));
  console.log("Project search and get withheld a regenerated summary based on a task-only fact after a private correction.");
  await denied({ id: long.id, cursor: before.next_cursor });
  for (const row of blocked) {
    await denied({ id: row.id });
    await denied({ id: "v:" + row.id });
    await denied({ id: row.corrects ?? row.id, version_id: row.id });
  }
  const missing = await invoke("get", { id: ulid() });
  assert.ok(missing.isError && missing.content[0].text.includes("404"));
  console.log("get: 6 protected versions × 3 ID forms and a mid-read withdrawal rejected. Missing ID returned 404.");
  console.log(privateMessage);

  const expected = [second, first].map(row => "v:" + row.id);
  for (const args of [{ query }, { query, cwd }, { from: date, to: date, scope: "all" }, { source: first.source, scope: "all" }]) {
    const page = await ok("search", { ...args, limit: 1 });
    assert.ok(page.next_cursor);
    const next = await ok("search", { ...args, limit: 1, cursor: page.next_cursor });
    assert.deepEqual([page.records[0].id, next.records[0].id], expected);
    assert.equal(next.next_cursor, null);
  }
  const near = await ok("search", { query: query + " lantern missing", cwd });
  assert.deepEqual(near.records, []);
  assert.deepEqual(near.approximate_records.map((r: { id: string }) => r.id).sort(), expected.slice().sort());
  assert.equal((await ok("get", { id: expected[0], level: "detail" })).item.body, second.body);
  console.log("search: strict, approximate, date, source, project and pagination returned only the 2 public records.");

  for (const scope of [{ scope: "all" }, { cwd }]) {
    const timeline = await ok("timeline", { from: date, to: date, ...scope });
    assert.equal(timeline.days[0].segments.length, 2);
    for (const segment of timeline.days[0].segments) {
      const page = await ok("get", { id: segment.id, level: "evidence" });
      assert.ok(expected.includes(page.evidence[0].id));
    }
  }
  assert.equal((await ok("get", { id: date, level: "detail" })).item.detail.items.length, 2);
  for (const id of [task, project]) {
    const page = await ok("get", { id, level: "evidence" });
    assert.equal(page.item.records.length, 2);
    assert.deepEqual(page.item.facts[0].evidence, [first.id]);
  }
  assert.equal((await ok("now")).now.brief.includes("Lanterns checked."), true);
  assert.ok((await ok("project", { cwd })).includes("Lanterns checked."));
  console.log("timeline, segment, day, task, project and now returned public content without private titles, passages or IDs.");
  const range = { from: otherDate, to: otherDate };
  assert.deepEqual((await ok("timeline", range)).days, []);
  assert.equal((await ok("timeline", { ...range, scope: "all" })).days[0].segments.length, 1);
  assert.deepEqual((await ok("search", { query: "picnic" })).records, []);
  assert.equal((await ok("search", { query: "picnic", scope: "all" })).records[0].id, "v:" + unassigned.id);
  assert.deepEqual((await ok("timeline", range)).days, []);
  console.log("Omitting cwd kept the unassigned activity out of search and timeline, even after an explicit library-wide read.");
  await mcp.stdin.end();
  assert.equal(await mcp.exited, 0);

  const deviceEnv = { ...env, RA_PORT: port }, secrets = fileAgentSecrets(dataDir);
  const link = await ensureAgentIdentity({ env: deviceEnv, secrets });
  const device = await linkedClient(link, deviceEnv, dataDir, secrets, AbortSignal.timeout(3000));
  const found = await device.send<{ records: { id: string }[] }>("agent.search", { tool: "privacy-e2e", q: query });
  check(found);
  assert.deepEqual(found.body.records.map(r => r.id), expected);
  assert.deepEqual(await device.send("agent.get", { tool: "privacy-e2e", id: "v:" + long.id }),
    { status: 200, body: { kind: "private_record" } });
  console.log("Encrypted device search and pinned get enforced the same visibility.");
  const audit = await admin("/v1/audit?limit=100");
  assert.equal(audit.next_cursor, null);
  assert.equal(audit.reads.length, sequence - 1 + 2); // Exclude initialize and include the two device reads.
  for (const row of audit.reads) {
    if (row.id === previous.id) continue;
    check([row.result_ids, row.result_versions, row.args.approximate_result_ids]);
  }
  console.log(`Audit: ${audit.reads.length - 1} reads after withdrawal, no private result or version IDs.`);
} finally {
  for (const child of [mcp, hub]) if (child && child.exitCode === null) {
    child.kill("SIGTERM");
    await child.exited;
  }
  rmSync(tmp, { recursive: true, force: true });
}
