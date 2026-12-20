// Local backend for the Rust pairing test. EOF on stdin shuts down the fixture.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DistillStore } from "../../src/distill/store.ts";
import { localDateString } from "../../src/local-date.ts";
import { startServer } from "../../src/server.ts";
import { fixture, setup } from "../helpers.ts";

const ctx = setup();
const now = Date.now() - 60_000;
const date = localDateString(now);
const record = fixture({
  source: "manual.note", title: "Lighthouse project", body: "The lighthouse opening is next Friday.",
  t_start: new Date(now).toISOString(),
});
const store = new DistillStore(ctx.db);
ctx.db.ingest([record]);
store.upsertProject({ id: "lighthouse", name: "Lighthouse", confirmed: 1, keys: { repos: [], hosts: [], chats: [] } });
store.upsertDay({ date, detail: {
  summary: "The lighthouse opening was scheduled.",
  record_ids: [record.id],
  items: [{
    id: "segment:lighthouse", kind: "focus", title: record.title, description: record.body, t_start: record.t_start,
    t_end: record.t_start, active_seconds: 1, sources: [record.source], apps: [], project_id: "lighthouse",
    record_ids: [record.id], evidence: [{ id: record.id, source: record.source, title: record.title, at: record.t_start }],
  }],
} });

const modelOrigin = "https://model-fixture.invalid";
writeFileSync(join(ctx.dir, "models.json"), JSON.stringify({ tiers: Object.fromEntries(["minute", "hour", "day"].map(tier => [
  tier, { provider: "openai-compatible", model: "fixture-model", base_url: modelOrigin + "/v1" },
])) }));
const modelReplies = [
  { queries: [{ keywords: "lighthouse", from: null, to: null, source: null }], date_range: null },
  { status: "answer", sentences: [{ text: "It opens next Friday.", cites: [1] }], queries: [] },
];
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (url, init) => {
  if (String(url).startsWith(modelOrigin + "/")) {
    const reply = modelReplies.shift();
    if (!reply) throw new Error("Unexpected fixture model call");
    return Response.json({
      choices: [{ finish_reason: "stop", message: { content: JSON.stringify(reply) } }],
      usage: { prompt_tokens: 5, completion_tokens: 3 },
    });
  }
  return originalFetch(url, init);
}) as typeof fetch;

const probe = Bun.serve({ hostname: "0.0.0.0", port: 0, fetch: () => new Response() });
const lanPort = probe.port!;
await probe.stop(true);
let key: string | null = null;
const backend = startServer({
  db: ctx.db, token: ctx.config.token, port: 0, lanPort, mode: "mac", env: {},
  settings: { dataDir: ctx.dir, env: {}, llm: { readKey: () => "fixture-model-key" } },
  deviceDeps: { name: "Fixture Hub", addresses: () => ["127.0.0.1"], keys: { read: () => key, write: value => { key = value; } } },
});
try {
  if (!backend.url) throw new Error("The fixture has no local management listener");
  const reply = await fetch(new URL("/v1/settings/devices/pairing", backend.url), {
    method: "POST", headers: { authorization: `Bearer ${ctx.config.token}`, "content-type": "application/json" },
    body: JSON.stringify({ role: "admin" }),
  });
  if (!reply.ok) throw new Error(`Fixture pairing invitation failed with ${reply.status}`);
  const { uri } = await reply.json() as { uri: string };
  console.log(JSON.stringify({ uri, origin: `http://127.0.0.1:${lanPort}`, date, record: record.id }));
  for await (const _ of Bun.stdin.stream()) { /* wait for the test to close stdin */ }
  if (modelReplies.length) throw new Error("The test did not finish Ask");
} finally {
  await backend.stop(true);
  ctx.cleanup();
}
