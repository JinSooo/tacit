import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { identityFromRaw } from "../src/devices/envelope.ts";
import * as files from "../src/file-operations.ts";
import { McpHttp } from "../src/mcp-http.ts";
import { startServer } from "../src/server.ts";
import { fixture, networkDenied, setup } from "./helpers.ts";

const access = "/v1/settings/mcp", version = "2025-11-25", stateless = "2026-07-28";
const rpc = (method: string, params: unknown = {}) => ({ jsonrpc: "2.0", id: 1, method, params });
const initialize = rpc("initialize", { protocolVersion: version, clientInfo: { name: "Test app", version: "1" }, capabilities: {} });
const call = (name: string, args: unknown = {}) => rpc("tools/call", { name, arguments: args });
const type = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const auth = (secret: string) => ({ authorization: "Bearer " + secret });
const request = (url: string, secret: string, method: string, body?: unknown, extra?: Record<string, string>) =>
  fetch(url, { method, headers: { ...type, ...auth(secret), ...extra }, body: JSON.stringify(body), proxy: false });

describe.skipIf(await networkDenied())("desktop MCP over Streamable HTTP", () => {
  let ctx: ReturnType<typeof setup>, server: ReturnType<typeof start>, base: string;
  const start = (lanPort = 0) => startServer({ db: ctx.db, token: ctx.config.token, agentToken: ctx.config.agentToken,
    port: 0, lanPort, mode: "mac", settings: { dataDir: ctx.dir } });
  const restart = async (lanPort = 0) => {
    await server.stop(true);
    server = start(lanPort);
    base = "http://127.0.0.1:" + server.port;
  };
  beforeEach(() => {
    ctx = setup();
    server = start();
    base = "http://127.0.0.1:" + server.port;
  });
  afterEach(async () => { await server.stop(true); ctx.cleanup(); });
  const manage = (method = "GET", path = "", body?: unknown) => request(base + access + path, ctx.config.token, method, body);
  const state = async () => (await manage()).json() as Promise<{ url?: string; keys: { name: string; id: string }[]; sharing: { url?: string } }>;
  const grant = async (name = "Study laptop") => {
    const response = await manage("POST", "/keys", { name });
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { secret, id } = await response.json() as { secret: string; id: string };
    const url = (await state()).url!;
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const post = (data: unknown, other?: Record<string, string>) => request(url, secret, "POST", data, other);
    const begin = async () => {
      const res = await post(initialize);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ result: { protocolVersion: version, serverInfo: { name: "tacit" } } });
      const sid = res.headers.get("mcp-session-id")!;
      expect(sid).toBeTruthy();
      const headers = { "mcp-session-id": sid, "mcp-protocol-version": version };
      const send = (data: unknown) => post(data, headers);
      const message = async (data: unknown) => {
        const reply = await send(data);
        expect(reply.status).toBe(200);
        return (await reply.json() as any).result;
      };
      return { headers, send, message };
    };
    return { url, id, secret, post, begin, revoke: () => manage("DELETE", "/keys/" + id) };
  };

  test("starts on first grant only, distinct from Hub and AI tokens, no browser, admin or web routes", async () => {
    expect(await state()).toMatchObject({ keys: [] });
    expect((await state()).url).toBeUndefined();
    expect((await manage("PUT", "/sharing", { enabled: true })).status).toBe(409);
    expect((await request(base + access, ctx.config.agentToken, "GET")).status).toBe(403);
    expect((await request(base + access, ctx.config.token, "GET", undefined, { origin: "https://example.org" })).status).toBe(403);
    for (const name of ["", "\n ", "a\nb", "a".repeat(41)]) expect((await manage("POST", "/keys", { name })).status).toBe(400);
    const { secret, url, id, post } = await grant();
    expect((await manage("POST", "/keys", { name: secret })).status).toBe(400);
    expect((await manage("POST", "/keys", { name: "Study laptop " })).status).toBe(409);
    const info = await state();
    expect(info.keys).toMatchObject([{ id, name: "Study laptop" }]);
    expect(JSON.stringify(info).includes(secret)).toBeFalse();
    expect(info.keys[0]).not.toHaveProperty("digest");
    const path = join(ctx.dir, "mcp-access.enc");
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    const file = readFileSync(path, "utf8");
    expect(file.includes(secret) || file.includes("Study laptop")).toBeFalse();
    expect(new URL(url).origin).not.toBe(base);
    expect((await request(base + access, secret, "GET")).status).toBe(401);
    for (const token of [ctx.config.token, ctx.config.agentToken, "invalid"]) {
      expect((await request(url, token, "POST", initialize)).status).toBe(401);
    }
    for (const other of ["/", "/v1/health", "/v1/records", access, "/v1/agent/append", "/mcp?token=none"]) {
      expect((await request(new URL(other, url).href, secret, "GET")).status).toBe(404);
    }
    expect((await post(initialize, { origin: "null" })).status).toBe(403);
    expect((await post(initialize, { host: "example.org" })).status).toBe(421);
    expect((await post(initialize, { "content-type": "text/plain" })).status).toBe(415);
    expect((await post(initialize, { accept: "text/html" })).status).toBe(406);
    expect((await post(rpc("tools/list"))).status).toBe(400);
    expect((await request(url, secret, "GET")).status).toBe(405);
    expect((await fetch(url)).headers.get("www-authenticate")).toContain("Bearer");
  });

  test("six prompts, five read tools, real source citations, private record filtering and no write path", async () => {
    const note = fixture({ source: "manual.note", body: "orchard lantern" });
    const hidden = fixture({ source: "manual.note", body: "orchard hidden-plum", sensitivity: "private" });
    expect(ctx.db.ingest([note, hidden]).accepted).toBe(2);
    const key = await grant(), { message, send } = await key.begin();
    expect((await send({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    const list = await message(rpc("tools/list"));
    expect(list.tools.map((item: any) => item.name)).toEqual(["project", "now", "get", "search", "timeline"]);
    expect((await message(rpc("prompts/list"))).prompts).toHaveLength(6);
    for (const name of ["history_append", "history_import", "append", "delete"]) {
      expect(await message(call(name, { title: "Never written", body: "never_saved" }))).toMatchObject({ isError: true });
    }
    const hit = await message(call("search", { query: "orchard", scope: "all" }));
    expect(hit.content[0].text).toContain(note.id);
    expect(hit.content[0].text).not.toContain(hidden.id);
    const detail = await message(call("get", { id: note.id, level: "detail" }));
    expect(JSON.parse(detail.content[0].text)).toMatchObject({ item: { body: note.body } });
    expect(JSON.parse(detail.content[0].text).citation_ref).toMatch(/^p\d+$/);
    const denied = await message(call("get", { id: hidden.id, level: "detail" }));
    expect(denied.isError).toBeTrue();
    expect(JSON.stringify(denied)).not.toContain("hidden-plum");
    expect(JSON.parse((await message(call("search", { query: "never_saved", scope: "all" }))).content[0].text).records).toEqual([]);
    // An accidental paste into a tool argument must not put a bearer key in the audit log.
    await message(call("project", { cwd: "/fictional/" + key.secret }));
    const audit = ctx.db.db.prepare("SELECT tool,kind,args FROM agent_reads").all() as any[];
    expect(audit.length).toBeGreaterThan(0);
    expect(audit.every(row => row.tool === "mcp-test-app" && JSON.parse(row.args).mcp_connection === key.id)).toBeTrue();
    expect(JSON.stringify(audit).includes(key.secret)).toBeFalse();
  });

  test("sessions cannot cross grants, project scopes or revocation. The last revoke closes the port", async () => {
    const record = fixture({ source: "manual.note", body: "nectarine" });
    ctx.db.ingest([record]);
    const [first, second] = await Promise.all([grant("Laptop"), grant("Tablet")]);
    const a = await first.begin(), b = await first.begin(), c = await second.begin();
    expect((await second.post(rpc("ping"), a.headers)).status).toBe(404);
    expect((await request(first.url, second.secret, "DELETE", undefined, a.headers)).status).toBe(404);
    const find = call("search", { query: "nectarine" });
    expect((await a.message(call("project", { cwd: "/fictional/unknown" }))).content[0].text).toContain("No Tacit project");
    expect(JSON.stringify(await a.message(find))).not.toContain(record.id);
    expect(await b.message(find)).toMatchObject({ isError: true });
    expect(JSON.stringify(await a.message(call("search", { query: "nectarine", scope: "all" })))).toContain(record.id);
    expect(JSON.stringify(await a.message(find))).not.toContain(record.id);
    expect((await request(first.url, first.secret, "DELETE", undefined, a.headers)).status).toBe(204);
    expect((await a.send(find)).status).toBe(404);
    expect((await first.revoke()).status).toBe(200);
    expect((await b.send(find)).status).toBe(401);
    expect((await first.post(initialize)).status).toBe(401);
    expect(JSON.stringify(await c.message(call("search", { query: "nectarine", scope: "all" })))).toContain(record.id);
    expect((await second.revoke()).status).toBe(200);
    expect((await state()).url).toBeUndefined();
    await expect(fetch(second.url)).rejects.toThrow();
    expect((await fetch(base + "/v1/health")).status).toBe(200);
  });

  test("only March 2025 sessions accept batches, preserving request IDs, order and project scope", async () => {
    const note = fixture({ source: "manual.note", body: "garden plums" });
    expect(ctx.db.ingest([note]).accepted).toBe(1);
    const key = await grant(), other = await grant("Other");
    const init = await key.post(rpc("initialize", { protocolVersion: "2025-03-26" }));
    const headers = { "mcp-session-id": init.headers.get("mcp-session-id")! };
    const notification = { jsonrpc: "2.0", method: "notifications/initialized" };
    const input = [notification, { ...rpc("ping"), id: 0 }, { ...rpc("tools/list"), id: "tools" },
      { ...call("project", { cwd: "/synthetic/unmatched" }), id: 2 },
      { ...call("search", { query: "plums" }), id: 3 }, { ...call("history_append"), id: 4 },
      { ...rpc("unknown"), id: 5 }];
    expect((await other.post(input, headers)).status).toBe(404);
    const result = await key.post(input, headers);
    expect(result.status).toBe(200);
    const replies = await result.json() as any[];
    expect(replies.map(reply => reply.id)).toEqual([0, "tools", 2, 3, 4, 5]);
    expect(replies[1].result.tools).toHaveLength(5);
    expect(JSON.parse(replies[3].result.content[0].text).records).toEqual([]);
    expect(replies[4].result.isError).toBeTrue();
    expect(replies[5].error.code).toBe(-32601);
    const notify = await key.post([notification], headers);
    expect(notify.status).toBe(202);
    expect(await notify.text()).toBe("");
    expect((await key.post([], headers)).status).toBe(400);
    expect((await key.post(Array(33).fill(notification), headers)).status).toBe(413);
    expect((await key.post([initialize], headers)).status).toBe(400);
    expect((await key.post(input, { ...headers, "mcp-protocol-version": version })).status).toBe(400);
    expect((await (await key.begin()).send(input)).status).toBe(400);
  });

  test("clients reconnecting repeatedly can expire only their own least recently used sessions", async () => {
    const first = await grant(), other = await grant("Desktop");
    const stable = await other.begin(), oldest = await first.begin();
    for (let i = 0; i < 16; i++) await first.begin();
    expect((await oldest.send(rpc("ping"))).status).toBe(404);
    expect((await stable.send(rpc("ping"))).status).toBe(200);
  });

  test("restart retains grants and port, never sessions or implicit sharing. A new binding invalidates grants", async () => {
    const key = await grant(), session = await key.begin();
    await restart();
    expect((await state()).url).toBe(key.url);
    expect((await state()).sharing.url).toBeUndefined();
    expect((await session.send(rpc("ping"))).status).toBe(404);
    const current = await key.begin();
    writeFileSync(join(ctx.dir, "hub-binding.json"), JSON.stringify({ version: 1, phase: "local", target: "local", generation: 1 }), { mode: 0o600 });
    expect((await current.send(rpc("ping"))).status).toBe(401);
    expect((await manage()).status).toBe(403);
    await restart();
    expect((await state()).keys).toHaveLength(0);
    expect((await state()).url).toBeUndefined();
  });

  test("only one Hub manages the directory, and a successor reads the latest grants", async () => {
    const a = await grant("Original");
    const other = start();
    const manageOther = (method = "GET", path = "", body?: unknown) =>
      request("http://127.0.0.1:" + other.port + access + path, ctx.config.token, method, body);
    try {
      for (const response of [await manageOther(), await manageOther("DELETE", "/keys/" + a.id),
        await manageOther("POST", "/keys", { name: "Second" })]) {
        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({ error: "mcp_in_use" });
      }
      const b = await grant("Current");
      expect((await a.revoke()).status).toBe(200);
      expect((await a.post(initialize)).status).toBe(401);
      await server.stop(true);
      const current = await manageOther();
      expect(current.status).toBe(200);
      expect(await current.json()).toMatchObject({ url: b.url, keys: [{ id: b.id }] });
      expect((await a.post(initialize)).status).toBe(401);
      expect((await b.post(initialize)).status).toBe(200);
    } finally { await other.stop(true); }
  });

  test("a Hub started during return only loads grants after local binding is committed", async () => {
    const old = await grant();
    const hub = await identityFromRaw(randomBytes(32).toString("hex"));
    const file = join(ctx.dir, "hub-binding.json");
    writeFileSync(file, JSON.stringify({ version: 1, target: "remote", phase: "switching_back", generation: 1,
      remote: { hub_id: hub.hubID, hub_pk: hub.publicKey.toString("base64url"), dir: "remote-" + hub.hubID } }), { mode: 0o600 });
    await restart();
    expect((await manage()).status).toBe(403);
    await expect(fetch(old.url)).rejects.toThrow();
    writeFileSync(file, JSON.stringify({ version: 1, target: "local", phase: "local", generation: 2 }));
    expect(await state()).toMatchObject({ keys: [] });
    expect((await state()).url).toBeUndefined();
    const current = await grant();
    expect((await request(current.url, old.secret, "POST", initialize)).status).toBe(401);
    expect((await current.post(initialize)).status).toBe(200);
  });

  test("a changed device port wins even before pairing. Reissuing all grants can move MCP", async () => {
    const key = await grant();
    await restart(Number(new URL(key.url).port));
    expect((await state()).url).toBeUndefined();
    expect((await manage("POST", "/retry", {})).status).toBe(409);
    expect((await key.revoke()).status).toBe(200);
    expect((await grant()).url).not.toBe(key.url);
  });

  test("damaged grants or a busy port never block Hub. Retry cannot switch ports silently", async () => {
    const key = await grant();
    await server.stop(true);
    const blocker = Bun.serve({ hostname: "127.0.0.1", port: Number(new URL(key.url).port), fetch: () => new Response() });
    try {
      server = start();
      base = "http://127.0.0.1:" + server.port;
      expect((await state()).url).toBeUndefined();
      expect((await manage("POST", "/retry", {})).status).toBe(409);
    } finally { await blocker.stop(true); }
    expect((await manage("POST", "/retry", {})).status).toBe(200);
    expect((await state()).url).toBe(key.url);
    writeFileSync(join(ctx.dir, "mcp-access.enc"), "broken");
    await restart();
    expect((await manage()).status).toBe(409);
    expect((await fetch(base + "/v1/health")).status).toBe(200);
    await expect(fetch(key.url)).rejects.toThrow();
  });

  test("a creation that cannot be confirmed leaves no unusable key and can be retried", async () => {
    const sync = spyOn(files, "syncDirectory").mockImplementationOnce(() => { throw new Error("sync failed"); });
    try {
      const failed = await manage("POST", "/keys", { name: "Example" });
      expect(failed.status).toBe(500);
      expect(await failed.json()).toEqual({ error: "mcp_save_failed" });
    } finally { sync.mockRestore(); }
    expect((await state()).url).toBeUndefined();
    await restart();
    expect((await state()).keys).toHaveLength(0);
    const earlier = await grant("Example");
    const second = spyOn(files, "syncDirectory").mockImplementation(() => { throw new Error("sync failed"); });
    try { expect((await manage("POST", "/keys", { name: "Later" })).status).toBe(500); }
    finally { second.mockRestore(); }
    await restart();
    expect((await state()).keys.map(k => k.name)).toEqual(["Example"]);
    expect((await earlier.post(initialize)).status).toBe(200);
    await grant("Later");
  });

  test("revocation follows the atomic replacement even if directory sync fails afterwards", async () => {
    const key = await grant();
    // Before replacement a failed write must leave both the current key and its listener intact.
    const replace = spyOn(files, "replaceFile").mockImplementationOnce(() => { throw new Error("rename failed"); });
    try {
      const response = await key.revoke();
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "mcp_save_failed" });
    }
    finally { replace.mockRestore(); }
    expect((await key.post(initialize)).status).toBe(200);

    const sync = spyOn(files, "syncDirectory").mockImplementationOnce(() => { throw new Error("sync failed"); });
    try {
      const response = await key.revoke();
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "mcp_revoked_unconfirmed" });
    }
    finally { sync.mockRestore(); }
    expect((await state()).keys).toHaveLength(0);
    expect((await state()).url).toBeUndefined();
    await expect(fetch(key.url)).rejects.toThrow();
    await restart();
    expect((await state()).url).toBeUndefined();
  });

  test("a failed rollback reports the remaining grant without disclosing its secret", async () => {
    const replace = spyOn(files, "replaceFile").mockImplementationOnce(renameSync)
      .mockImplementationOnce(() => { throw new Error("cannot restore old file"); });
    const sync = spyOn(files, "syncDirectory").mockImplementationOnce(() => { throw new Error("sync failed"); });
    try {
      const response = await manage("POST", "/keys", { name: "Example" });
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "mcp_created_unconfirmed" });
    } finally { replace.mockRestore(); sync.mockRestore(); }
    await restart();
    const remaining = (await state()).keys;
    expect(remaining.map(key => key.name)).toEqual(["Example"]);
    expect((await manage("DELETE", "/keys/" + remaining[0]!.id)).status).toBe(200);
    await grant("Example");
  });

  test("stateless MCP mirrors required headers, requires explicit search scope, shares no session", async () => {
    const key = await grant();
    const meta = { "io.modelcontextprotocol/protocolVersion": stateless, "io.modelcontextprotocol/clientCapabilities": {} };
    const send = (method: string, args = {}, headers = {}) => key.post(rpc(method, { _meta: meta, ...args }),
      { "mcp-protocol-version": stateless, "mcp-method": method, ...headers });
    const discover = await send("server/discover");
    expect(discover.headers.has("mcp-session-id")).toBeFalse();
    expect(await discover.json()).toMatchObject({ result: { resultType: "complete", ttlMs: 0, cacheScope: "private",
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "tacit" } } } });
    for (const method of ["tools/list", "prompts/list"]) {
      expect(await (await send(method)).json()).toMatchObject({ result: { ttlMs: 0, cacheScope: "private" } });
    }
    const future = "2099-01-01";
    const unsupported = await send("server/discover", { _meta: { ...meta, "io.modelcontextprotocol/protocolVersion": future } },
      { "mcp-protocol-version": future });
    expect(await unsupported.json()).toMatchObject({ id: 1, error: { code: -32022 } });
    const args = { name: "search", arguments: { query: "seed" } };
    expect((await send("tools/call", args)).status).toBe(400);
    expect(await (await send("tools/call", args, { "mcp-name": "search" })).json()).toMatchObject({ error: { code: -32602 } });
    const lookup = await (await send("tools/call", { ...args, arguments: { query: "seed", scope: "all" } },
      { "mcp-name": "search" })).json() as any;
    expect(lookup).toMatchObject({ result: { resultType: "complete" } });
    expect(lookup.result).not.toHaveProperty("ttlMs");
    const audit = ctx.db.db.prepare("SELECT args FROM agent_reads").get() as { args: string };
    expect(JSON.parse(audit.args)).not.toHaveProperty("session");
    expect(JSON.parse(audit.args)).toMatchObject({ mcp_connection: key.id });
    expect((await send("tools/list", {}, { "mcp-method": "prompts/list" })).status).toBe(400);
    const mismatch = await send("tools/list", {}, { "mcp-protocol-version": future });
    expect(mismatch.status).toBe(400);
    expect(await mismatch.json()).toMatchObject({ id: 1, error: { code: -32020 } });
    expect((await send("tools/list", {}, { "mcp-name": "=?base64?%%%?=" })).status).toBe(400);
    expect((await send("tools/call", { name: "now" }, { "mcp-name": "=?base64?bm93?=" })).status).toBe(200);
    expect((await send("tools/call", { name: "now" }, { "mcp-name": "=?base64?Z2V0?=" })).status).toBe(400);
  });
});

test("transparent reinitialization cannot broaden a project lookup or reuse a source citation", async () => {
  const ctx = setup();
  try {
    const rows = [fixture({ source: "manual.note", body: "plums in spring" }),
      fixture({ source: "manual.note", body: "plums in autumn" })];
    expect(ctx.db.ingest(rows).accepted).toBe(2);
    let now = 0;
    const http = new McpHttp(ctx.db, () => now);
    const run = (body: unknown, sid?: string) => http.handle(new Request("http://127.0.0.1:44899/mcp", { method: "POST",
      headers: { ...type, host: "127.0.0.1:44899", ...(sid && { "mcp-session-id": sid }) },
      body: JSON.stringify(body) }), 44899, () => "example");
    const start = async () => (await run(initialize)).headers.get("mcp-session-id")!;
    const read = async (sid: string, body: unknown) => (await (await run(body, sid)).json() as any).result;
    const page = async (sid: string, id: string) =>
      JSON.parse((await read(sid, call("get", { id, level: "detail" }))).content[0].text).citation_ref;
    const first = await start(), ref = await page(first, rows[0]!.id);
    const find = call("search", { query: "plums" });
    await read(first, call("project", { cwd: "/synthetic/unmatched" }));
    expect(JSON.stringify(await read(first, find))).not.toContain(rows[0]!.id);
    now += 31 * 60_000;
    expect((await run(find, first)).status).toBe(404);
    const next = await start();
    const nextRef = await page(next, rows[1]!.id);
    expect(nextRef).toMatch(/^p[1-9]\d{0,15}$/);
    expect(nextRef).not.toBe(ref);
    for (const lookup of [find, call("timeline"), call("search", { query: "plums", cursor: "page" })]) {
      expect(await read(next, lookup)).toMatchObject({ isError: true });
    }
    expect(JSON.stringify(await read(next, call("search", { query: "plums", scope: "all" })))).toContain(rows[0]!.id);
    expect(await read(next, find)).toMatchObject({ isError: true });
  } finally { ctx.cleanup(); }
});

test("recheck the grant after a request body arrives, and expire idle sessions", async () => {
  const ctx = setup();
  try {
    let now = 0, owner: string | undefined = "fictional";
    const http = new McpHttp(ctx.db, () => now);
    const run = (body: unknown, extra = {}) => http.handle(new Request("http://127.0.0.1:44899/mcp", { method: "POST",
      headers: { ...type, host: "127.0.0.1:44899", ...extra }, body: JSON.stringify(body) }), 44899, () => owner);
    const started = await run(initialize);
    const headers = { "mcp-session-id": started.headers.get("mcp-session-id")! };
    const pending = run(call("now"), headers);
    owner = undefined;
    expect((await pending).status).toBe(401);
    owner = "fictional";
    now += 30 * 60_000;
    expect((await http.handle(new Request("http://127.0.0.1:44899/mcp", { method: "DELETE",
      headers: { host: "127.0.0.1:44899", ...headers } }), 44899, () => owner)).status).toBe(404);
    expect((await run(rpc("ping"), headers)).status).toBe(404);
  } finally { ctx.cleanup(); }
});
