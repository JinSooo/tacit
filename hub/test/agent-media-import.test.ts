import { afterEach, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import fixture from "../../schema/fixtures/media-import.json";
import { callTool } from "../src/agent-cli/mcp.ts";
import { identityFromRaw, openRequest, readEnvelope, responseSealer } from "../src/devices/envelope.ts";
import { jsonLines } from "../src/jsonl.ts";
import { networkDenied } from "./helpers.ts";

const cli = resolve(import.meta.dir, "../src/cli.ts"), chunk = 1_048_576;
const token = "synthetic-media-agent", secret = "synthetic-private-file-contents";
const demo = fixture.info.items[0]!;
const saved = { id: demo.id, kind: demo.kind, state: "processing", duplicate: false };
const ticket = (i: number) => ({ upload: i.toString(16).padStart(64, "a"), chunk_size: chunk });
const local = test.skipIf(await networkDenied());
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

type Upload = { path: string; offset: number; bytes: Buffer; bearer: boolean; type: string | null };
function setup(response?: (request: Request, url: URL) => Response | Promise<Response> | undefined) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tacit-media-")));
  cleanup.push(() => rmSync(root, { force: true, recursive: true }));
  const data = join(root, "data"), cwd = join(root, "synthetic project"), other = cwd + "-outside";
  for (const dir of [data, cwd, other]) mkdirSync(dir);
  writeFileSync(join(data, "agent-token"), token);
  const metadata: Record<string, any>[] = [], uploads: Upload[] = [], requests: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const url = new URL(request.url);
    requests.push(request.method + " " + url.pathname + url.search);
    const custom = await response?.(request, url);
    if (custom) return custom;
    if (url.pathname === "/v1/agent/import" && request.method === "POST" && request.headers.get("Authorization") === "Bearer " + token) {
      metadata.push(await request.json() as Record<string, unknown>);
      return Response.json(ticket(metadata.length));
    }
    if (url.pathname.startsWith("/v1/media/upload/") && request.method === "PUT") {
      const offset = Number(url.searchParams.get("offset")), bytes = Buffer.from(await request.arrayBuffer());
      uploads.push({ path: url.pathname, offset, bytes, bearer: request.headers.has("Authorization"), type: request.headers.get("Content-Type") });
      const next = offset + bytes.length;
      if (next < metadata.at(-1)?.size) return Response.json({ offset: next }, { status: 202 });
      return Response.json({ ...saved, ...(metadata.length === 2 && { id: "second", state: "ready", kind: "image", duplicate: true }),
        path: root, original: secret, upload: ticket(1).upload });
    }
    if (url.pathname === "/v1/agent/search") return Response.json(Object.fromEntries(url.searchParams));
    if (url.pathname === "/v1/agent/get") return Response.json({ kind: "record", item: { record_id: url.searchParams.get("id") } });
    return new Response(secret + root, { status: 403 });
  } });
  cleanup.push(() => server.stop(true));
  const env = { PATH: process.env.PATH!, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, RA_HUB_MODE: "mac",
    RA_PORT: String(server.port), RA_DATA_DIR: data, TACIT_CWD: cwd, LC_ALL: "en_US.UTF-8" };
  const start = [process.execPath, process.platform === "win32" ? "--config=NUL" : "--config=/dev/null", "--no-env-file", cli];
  const run = async (args: string[], extra: Record<string, string> = {}, input = "") => {
    const child = Bun.spawn([...start, ...args], { env: { ...env, ...extra }, cwd: args[0] === "agent" ? root : cwd,
      stdin: new TextEncoder().encode(input), stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { stdout, stderr, code };
  };
  return { root, cwd, other, data, env, start, run, metadata, uploads, requests };
}

function proxyTrap() {
  let contacted = false;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { contacted = true; return new Response("denied", { status: 403 }); } });
  cleanup.push(() => server.stop(true));
  return { env: { HTTP_PROXY: server.url.href, http_proxy: server.url.href, NO_PROXY: "", no_proxy: "" }, called: () => contacted };
}

function noLeaks(text: string, root: string) {
  for (const value of [root, secret, token, ticket(1).upload, "demo.mp4"]) expect(text).not.toContain(value);
}
const rpc = (id: number, method: string, params: unknown) => ({ jsonrpc: "2.0", id, method, params });
const call = (id: number, files: string[], fields = {}) =>
  rpc(id, "tools/call", { name: "history_import", arguments: { files, ...fields } });
const readItems = (message: any) => JSON.parse(message.result.content[0].text).items;

local("CLI uses the launch directory, uploads exact chunks in order and retains individual failures", async () => {
  const ctx = setup();
  const video = Buffer.concat([Buffer.alloc(chunk, 12), Buffer.alloc(chunk, 198), Buffer.from(secret)]);
  writeFileSync(join(ctx.cwd, "demo.mp4"), video);
  const second = join(ctx.other, "第二幅 图.JPG");
  writeFileSync(second, Buffer.alloc(chunk, 7));
  const { title, body } = fixture.metadata;
  const args = ["agent", "import", "demo.mp4", "missing.png", second, "--title", title, "--body", body,
    "--tag", "样例", "--tag", "第二版", "--private", "--project", "样品馆", "--to", demo.id, "--at", "2026-12-01T01:02:03Z", "--ref", "sample:1"];
  const bypass = proxyTrap();
  const result = await ctx.run(args, bypass.env);
  expect(bypass.called()).toBe(false);
  expect(result).toMatchObject({ code: 1, stderr: "" });
  noLeaks(result.stdout, ctx.root);
  expect(JSON.parse(result.stdout).items).toEqual([saved, { state: "rejected", error: expect.any(String) },
    { id: "second", kind: "image", state: "ready", duplicate: true }]);
  const group_id = ctx.metadata[0]!.group_id;
  expect(group_id).toMatch(/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[a-f\d]{4}-[a-f\d]{12}$/);
  const fields = { group_id, channel: "cli", title, body, tags: ["样例", "第二版"], project: "样品馆", sensitivity: "private",
    attach_to: demo.id, occurred_at: "2026-12-01T01:02:03Z", source_ref: "sample:1" };
  expect(ctx.metadata).toEqual([{ ...fields, file_name: "demo.mp4", size: video.length }, { ...fields, file_name: "第二幅 图.JPG", size: chunk }]);
  expect(ctx.requests.filter(r => r.startsWith("POST"))).toEqual(Array(2).fill("POST /v1/agent/import?tool=cli"));
  expect(ctx.uploads.map(x => [x.offset, x.bytes.length])).toEqual([[0, chunk], [chunk, chunk], [2 * chunk, Buffer.byteLength(secret)], [0, chunk]]);
  expect(ctx.uploads.every((x, i) => !x.bearer && x.type === "application/octet-stream" && x.path === "/v1/media/upload/" + ticket(i < 3 ? 1 : 2).upload)).toBe(true);
  expect(Buffer.concat(ctx.uploads.slice(0, 3).map(u => u.bytes)).equals(video)).toBe(true);
  expect(ctx.uploads[3]!.bytes.equals(Buffer.alloc(chunk, 7))).toBe(true);
  expect(JSON.parse((await ctx.run(["agent", "get", demo.id])).stdout).item.record_id).toBe(demo.id);
});

local("MCP without roots honors only the startup project. Query cwd and client names cannot grant access", async () => {
  const ctx = setup(), inside = join(ctx.cwd, "demo.mp4"), outside = join(ctx.other, "sibling.jpg");
  writeFileSync(inside, secret); writeFileSync(outside, secret);
  const messages = [rpc(1, "tools/call", { name: "project", arguments: { cwd: ctx.other } }),
    call(2, [outside, "demo.mp4", inside]), call(3, []), call(4, [inside], { sensitivity: "public" }),
    call(5, [inside], { url: "https://invalid.example" }), call(6, [inside], { channel: "cli" })];
  const result = await ctx.run(["mcp", "--tool", "cli"], {}, messages.map(m => JSON.stringify(m)).join("\n"));
  expect(result).toMatchObject({ code: 0, stderr: "" });
  noLeaks(result.stdout, ctx.root);
  const replies = result.stdout.trim().split("\n").map(s => JSON.parse(s));
  expect(readItems(replies[1])).toEqual([{ state: "rejected", error: expect.stringContaining("tacit import FILE") },
    { state: "rejected", error: expect.stringContaining("absolute") }, saved]);
  expect(replies.slice(2).map(r => r.error.code)).toEqual([-32602, -32602, -32602, -32602]);
  expect(ctx.metadata).toHaveLength(1);
  expect(ctx.metadata[0]).toMatchObject({ channel: "mcp", file_name: "demo.mp4", size: Buffer.byteLength(secret) });
  expect(ctx.uploads[0]!.bytes.toString()).toBe(secret);
});

local("starting MCP in the home directory does not grant access to its files", async () => {
  const ctx = setup(), file = join(ctx.cwd, "demo.mp4");
  writeFileSync(file, secret);
  const result = await ctx.run(["mcp", "--tool", "cli"], { HOME: ctx.cwd, USERPROFILE: ctx.cwd },
    JSON.stringify(call(1, [file])) + "\n");
  expect(result).toMatchObject({ code: 0, stderr: "" });
  noLeaks(result.stdout, ctx.root);
  expect(readItems(JSON.parse(result.stdout))).toEqual([{ state: "rejected", error: expect.stringContaining("tacit import FILE") }]);
  expect(ctx.metadata).toHaveLength(0);
  expect(ctx.uploads).toHaveLength(0);
});

local("MCP asks for current roots, fails closed on an invalid grant, and never treats a directory list as model input", async () => {
  const ctx = setup(), inside = join(ctx.cwd, "demo.mp4"), outside = join(ctx.other, "selected.jpeg");
  writeFileSync(inside, secret); writeFileSync(outside, secret);
  const child = Bun.spawn([...ctx.start, "mcp", "--tool", "mcp"], { env: ctx.env, cwd: ctx.cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const next = jsonLines(child.stdout);
  const receive = async () => {
    const line = (await next.next()).value as string;
    noLeaks(line, ctx.root);
    return JSON.parse(line);
  };
  const send = async (request: unknown) => {
    child.stdin.write(JSON.stringify(request) + "\n");
    await child.stdin.flush();
  };
  try {
    await send(rpc(1, "initialize", { capabilities: { roots: { listChanged: true } }, clientInfo: { name: "Sample Viewer" } }));
    expect((await receive()).id).toBe(1);
    const fields = { title: "示例", body: "测试描述", tags: ["手动"], occurred_at: "2026-10-01T00:00:00Z", project: "样品馆",
      sensitivity: "normal", attach_to: demo.id, source_ref: "synthetic:2" };
    await send(call(2, [inside, outside], fields));
    const request = await receive();
    expect(request.method).toBe("roots/list");
    await send({ jsonrpc: "2.0", id: request.id, result: { roots: [{ uri: pathToFileURL(ctx.other).href }] } });
    expect(readItems(await receive())).toEqual([{ state: "rejected", error: expect.stringContaining("workspace root") }, saved]);
    expect(ctx.metadata[0]).toEqual({ ...fields, file_name: "selected.jpeg", channel: "mcp", group_id: expect.any(String), size: Buffer.byteLength(secret) });
    expect(ctx.requests[0]).toBe("POST /v1/agent/import?tool=sample-viewer");
    for (const response of [{ result: { roots: [] } }, { result: { roots: [{ uri: "file://host/share" }, { uri: "https://invalid.example" }] } },
        { error: { code: -32601, message: secret } }]) {
      await send(call(3, [inside, outside]));
      const ask = await receive();
      expect(ask.method).toBe("roots/list");
      await send({ jsonrpc: "2.0", id: ask.id, ...response });
      expect(readItems(await receive()).map((item: any) => item.state)).toEqual(["rejected", "rejected"]);
    }
    await send(call(4, [outside]));
    const stale = await receive();
    await send({ jsonrpc: "2.0", method: "notifications/roots/list_changed" });
    await send({ jsonrpc: "2.0", id: stale.id, result: { roots: [{ uri: pathToFileURL(ctx.other).href }] } });
    expect(readItems(await receive())[0].state).toBe("rejected");
    expect(ctx.uploads).toHaveLength(1);
  } finally {
    await child.stdin.end();
    expect(await child.exited).toBe(0);
    expect(await new Response(child.stderr).text()).toBe("");
  }
}, 20_000);

local("the shared fixture's media types import and search accepts just a media kind without widening scope", async () => {
  const ctx = setup();
  const files = Object.values(fixture.extensions).flat().map(ext => "sample." + ext);
  for (const file of files) writeFileSync(join(ctx.cwd, file), secret);
  const result = await ctx.run(["agent", "import", ...files]);
  expect(result).toMatchObject({ code: 0, stderr: "" });
  expect(ctx.metadata.map(x => x.file_name)).toEqual(files);
  const moments = new Set(ctx.metadata.map(x => x.occurred_at));
  expect(moments.size).toBe(1);
  expect(ctx.metadata[0]!.occurred_at).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
  expect(ctx.uploads).toHaveLength(files.length);
  const search = await ctx.run(["agent", "search", "--media", "image"]);
  expect(JSON.parse(search.stdout)).toMatchObject({ media: "image", cwd: ctx.cwd, scope: "project" });
  const input = ["video", "audio", "other"].map((media, id) => rpc(id, "tools/call", { name: "search", arguments: { media } }));
  input.push(rpc(4, "tools/call", { name: "timeline", arguments: { media: "image" } }));
  const mcp = await ctx.run(["mcp", "--tool", "mcp"], {}, input.map(x => JSON.stringify(x)).join("\n"));
  const replies = mcp.stdout.trim().split("\n").map(line => JSON.parse(line));
  expect(replies.slice(0, 2).map(r => JSON.parse(r.result.content[0].text).media)).toEqual(["video", "audio"]);
  expect(replies.slice(2).map(r => r.error.code)).toEqual([-32602, -32602]);
});

local("rejects URLs, devices, directories, sensitive data, aliases and invalid sizes before requesting a ticket", async () => {
  const ctx = setup();
  const blocked = ["https://invalid.example/x.png", "file:///demo.mp4", "//invalid.example/share/x.jpg", "\\\\invalid.example\\share\\x.jpg",
    "/dev/null", "folder.jpg", "empty.wav", "key.txt", ".ssh/secret.png", "Library/Keychains/sample.jpg", join(ctx.data, "sample.jpg")];
  for (const dir of ["folder.jpg", ".ssh", "Library/Keychains"]) mkdirSync(join(ctx.cwd, dir), { recursive: true });
  for (const name of ["key.txt", ".ssh/secret.png", "Library/Keychains/sample.jpg", "../data/sample.jpg"]) writeFileSync(join(ctx.cwd, name), secret);
  writeFileSync(join(ctx.cwd, "empty.wav"), "");
  if (process.platform !== "win32") {
    const other = join(ctx.other, "other.jpg");
    writeFileSync(other, secret);
    symlinkSync(other, join(ctx.cwd, "link.jpg"));
    symlinkSync(ctx.other, join(ctx.cwd, "alias"));
    linkSync(other, join(ctx.cwd, "hardlink.jpg"));
    const large = join(ctx.cwd, "large.mp4");
    writeFileSync(large, "");
    truncateSync(large, 8_589_934_593);
    blocked.push("link.jpg", "alias/other.jpg", "hardlink.jpg", large);
  }
  const result = await ctx.run(["agent", "import", ...blocked]);
  expect(result).toMatchObject({ code: 1, stderr: "" });
  noLeaks(result.stdout, ctx.root);
  expect(JSON.parse(result.stdout).items.map((item: any) => item.state)).toEqual(blocked.map(() => "rejected"));
  expect(ctx.requests).toEqual([]);
  const bad = await ctx.run(["agent", "import", "--" + ctx.root + "/demo.mp4"]);
  expect(bad.code).toBe(2);
  noLeaks(bad.stderr, ctx.root);
});

local("a replacement between authorization and read, or a write between chunks, cannot supply new bytes", async () => {
  const ctx = setup((request, url) => {
    if (url.pathname === "/v1/agent/import" && ctx.metadata.length === 0) {
      renameSync(join(ctx.cwd, "first.jpeg"), join(ctx.cwd, "old.jpeg"));
      writeFileSync(join(ctx.cwd, "first.jpeg"), secret);
    }
    if (request.method === "PUT") writeFileSync(join(ctx.cwd, "next.mp4"), secret);
    return undefined;
  });
  writeFileSync(join(ctx.cwd, "first.jpeg"), Buffer.alloc(Buffer.byteLength(secret), 33));
  writeFileSync(join(ctx.cwd, "next.mp4"), Buffer.alloc(chunk + 42, 11));
  const result = await ctx.run(["agent", "import", "first.jpeg", "next.mp4"]);
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout).items.map((x: any) => x.state)).toEqual(["rejected", "rejected"]);
  expect(ctx.metadata).toHaveLength(2);
  expect(ctx.uploads).toHaveLength(1);
  expect(ctx.uploads[0]!.bytes.equals(Buffer.alloc(chunk, 11))).toBe(true);
});

local("rejects redirects, noncanonical tickets, unexpected offsets and unsafe response bodies without retrying", async () => {
  let count = 0;
  const ctx = setup((request, url) => {
    if (request.method === "POST") {
      count++;
      if (count === 1) return Response.redirect(url.origin + "/redirect", 307);
      if (count === 2) return Response.json({ ...ticket(count), upload: "../" + secret });
      if (count === 3) return Response.json({ ...ticket(count), chunk_size: 4 });
      return Response.json(ticket(count));
    }
    if (count === 4) return Response.redirect(url.origin + "/redirect", 307);
    if (count === 5) return Response.json({ offset: chunk + 1 });
    if (count === 6) return Response.json({ ...saved, id: ctx.root });
    if (count === 7) return new Response(ctx.root + secret, { status: 503 });
    if (count === 8) return Response.json({ ...saved, id: ticket(count).upload });
    return Response.json({ ...saved, state: "failed" });
  });
  const names = Array.from({ length: 9 }, (_, index) => "file" + index + ".wav");
  for (const [i, name] of names.entries()) writeFileSync(join(ctx.cwd, name), i === 4 ? Buffer.alloc(chunk + 1) : secret);
  const result = await ctx.run(["agent", "import", ...names]);
  expect(result.code).toBe(1);
  noLeaks(result.stdout + result.stderr, ctx.root);
  expect(result.stdout).not.toContain(ticket(8).upload);
  const items = JSON.parse(result.stdout).items;
  expect(items.slice(0, -1).map((x: any) => x.state)).toEqual(Array(8).fill("rejected"));
  expect(items.at(-1)).toEqual({ ...saved, state: "failed" });
  expect(ctx.requests.some(path => path.includes("/redirect"))).toBe(false);
  expect(ctx.requests.filter(path => path.startsWith("PUT"))).toHaveLength(6);
});

local("never imports via a server, a remote binding, a damaged binding, or a different local generation", async () => {
  const hub = await identityFromRaw("72".repeat(32));
  const remote = { hub_id: hub.hubID, hub_pk: hub.publicKey.toString("base64url"), dir: "remote-" + hub.hubID };
  const ctx = setup(request => {
    if (request.method === "PUT") bind({ target: "local", phase: "local", generation: 8 });
    return undefined;
  });
  const binding = join(ctx.data, "hub-binding.json");
  const bind = (row: object) => writeFileSync(binding, JSON.stringify({ version: 1, ...row }), { mode: 0o600 });
  writeFileSync(join(ctx.cwd, "demo.mp4"), Buffer.alloc(chunk + 17));
  const run = (env?: Record<string, string>) => ctx.run(["agent", "import", "demo.mp4", "demo.mp4"], env);
  expect((await run({ RA_HUB_MODE: "server" })).code).toBe(1);
  writeFileSync(binding, "{broken", { mode: 0o600 });
  expect((await run()).code).toBe(1);
  for (const phase of ["preparing", "committed", "switching_back"]) {
    bind({ phase, target: "remote", generation: 5, remote });
    const refused = await run();
    expect(refused.stdout).toContain("local Tacit library");
    expect(refused.code).toBe(1);
  }
  expect(ctx.requests).toEqual([]);
  bind({ target: "local", phase: "local", generation: 7 });
  const switched = await run();
  expect(switched.code).toBe(1);
  expect(JSON.parse(switched.stdout).items.map((x: any) => x.state)).toEqual(["rejected", "rejected"]);
  expect(ctx.metadata).toHaveLength(1);
  expect(ctx.uploads).toHaveLength(1);
});

local("local device enrollment uses agent.import and never falls back to the token on a nonlocal link or missing key", async () => {
  const hub = await identityFromRaw("65".repeat(32)), agent = await identityFromRaw("67".repeat(32));
  const received: any[] = [];
  const ctx = setup((request, url) => {
    if (url.pathname !== "/v1/device") return undefined;
    return (async () => {
      const envelope = await readEnvelope(request, false);
      const input = await openRequest(envelope, hub.keys, agent.keys.publicKey);
      received.push(input);
      const seal = await responseSealer(hub.keys, agent.keys.publicKey, input!.nonce as string);
      return Response.json(await seal({ status: 200, body: ticket(1) }));
    })();
  });
  const file = join(ctx.cwd, "demo.mp4");
  writeFileSync(file, secret);
  const link = (address: string) => writeFileSync(join(ctx.data, "agent-link.json"), JSON.stringify({
    hub_id: hub.hubID, hub_pk: hub.publicKey.toString("base64url"), device_id: "agent-aaaaaaaa", address,
  }));
  const run = (key: string | null) => callTool({ name: "history_import", arguments: { files: [file] } }, "synthetic",
    { id: "session", cwd: ctx.cwd }, "mcp", "p1", { env: ctx.env, secrets: { async read() { return key; }, async create() { throw Error(); } } });
  link("https://remote.invalid");
  expect(await run("67".repeat(32))).toMatchObject({ result: { isError: true } });
  link("http://127.0.0.1:" + ctx.env.RA_PORT);
  expect(await run(null)).toMatchObject({ result: { isError: true } });
  expect(ctx.requests).toEqual([]);
  const bypass = proxyTrap();
  const child = Bun.spawn([process.execPath, "-e", `
    import { callTool } from ${JSON.stringify(resolve(import.meta.dir, "../src/agent-cli/mcp.ts"))};
    const reply = await callTool({ name: "history_import", arguments: { files: [process.env.TEST_MEDIA] } }, "synthetic",
      { id: "session", cwd: process.cwd() }, "mcp", "p1", { secrets: { async read() { return "67".repeat(32); } } });
    console.log(JSON.stringify(reply));
  `], { env: { ...ctx.env, ...bypass.env, TEST_MEDIA: file }, cwd: ctx.cwd, stdout: "pipe", stderr: "pipe" });
  const reply = JSON.parse(await new Response(child.stdout).text());
  expect(await child.exited).toBe(0);
  expect(await new Response(child.stderr).text()).toBe("");
  expect(bypass.called()).toBe(false);
  expect(readItems(reply)).toEqual([saved]);
  expect(received[0]).toMatchObject({ op: "agent.import", body: { tool: "synthetic", channel: "mcp", file_name: "demo.mp4", size: Buffer.byteLength(secret) } });
  expect(JSON.stringify(received)).not.toContain(ctx.root);
  expect(ctx.uploads[0]!.bytes.toString()).toBe(secret);
  expect(ctx.requests).toEqual(["POST /v1/device", "PUT /v1/media/upload/" + ticket(1).upload + "?offset=0"]);
});

local("a disconnected managed tool cannot write via MCP or CLI, even with a valid local token", async () => {
  const ctx = setup(), path = join(ctx.cwd, "demo.mp4");
  writeFileSync(path, secret);
  const invoke = () => ctx.run(["mcp", "--tool", "codex"], {}, JSON.stringify(call(1, [path])));
  const paused = await invoke();
  expect(JSON.parse(paused.stdout).result.isError).toBe(true);
  expect(paused.stdout).toContain("not connected");
  const refused = await ctx.run(["agent", "import", path], { CODEX_THREAD_ID: "synthetic" });
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain("not connected");
  expect(ctx.requests).toEqual([]);
  const config = join(ctx.root, ".codex");
  mkdirSync(config);
  writeFileSync(join(config, "config.toml"), `[mcp_servers.tacit]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify([...ctx.start.slice(1), "mcp", "--tool", "codex"])}\n`);
  expect(readItems(JSON.parse((await invoke()).stdout))).toEqual([saved]);
  expect(ctx.requests[0]).toBe("POST /v1/agent/import?tool=codex");
  expect((await ctx.run(["agent", "import", path], { CODEX_THREAD_ID: "synthetic" })).code).toBe(0);
  expect(ctx.metadata.map(row => row.channel)).toEqual(["mcp", "cli"]);
});

local("CLI and MCP return safe waiting receipts only for their own ticket and a bounded retry delay",async () => {
  const pending = {id:demo.id,kind:demo.kind,state:"saving"};
  const valid = {...pending,reason:"rate_limited",retry_after_s:598};
  let count = 0;
  const ctx = setup((request) => {
    if (request.method === "POST") return Response.json({...pending,...ticket(++count)});
    if (request.method !== "PUT") return;
    const change = [{},{},{retry_after_s:0},{id:"01K6400000000000000000000C"},{reason:secret},{retry_after_s:86400}];
    return Response.json({...valid,...change[count - 1],path:secret,upload:ticket(count).upload},{status:202});
  });
  const path = join(ctx.cwd,"demo.mp4");
  writeFileSync(path,secret);
  const cli = await ctx.run(["agent","import",path]);
  expect(cli.code).toBe(0);
  expect(JSON.parse(cli.stdout).items).toEqual([valid]);
  const mcp = await ctx.run(["mcp","--tool","cli"],{},JSON.stringify(call(1,Array(5).fill(path))));
  noLeaks(cli.stdout + mcp.stdout,ctx.root);
  const items = readItems(JSON.parse(mcp.stdout));
  expect(items[0]).toEqual(valid);
  expect(items.slice(1).map((i:any) => i.state)).toEqual(Array(4).fill("rejected"));
});

local("a busy upload moves to the CLI background queue and checks file identity again before retry",async () => {
  const pending = {id:demo.id,kind:demo.kind,state:"saving"};
  let attempts = 0, cancelled = false;
  const ctx = setup((request) => {
    if (request.method === "POST") return Response.json({...pending,...ticket(1)});
    if (request.method === "DELETE") { cancelled = true; return Response.json({cancelled}); }
    attempts++;
    return Response.json({error:"import_busy",retry_after_s:1,path:secret},{status:429});
  });
  const path = join(ctx.cwd,"demo.mp4");
  writeFileSync(path,secret);
  const cli = await ctx.run(["agent","import",path]);
  expect(cli.code).toBe(0);
  noLeaks(cli.stdout,ctx.root);
  expect(JSON.parse(cli.stdout).items).toEqual([{...pending,reason:"import_busy",retry_after_s:1}]);
  writeFileSync(path,"changed selection");
  for (let i=0; i<150 && !cancelled; i++) await Bun.sleep(20);
  expect(cancelled).toBeTrue();
  expect(attempts).toBe(1);
});

local("files waiting for the same slot release do not each sleep through another retry window",async () => {
  let count = 0;
  const tried = new Set<string>(), resumed:number[] = [];
  const ctx = setup((request,url) => {
    if (request.method === "POST") {
      count++;
      return Response.json({...ticket(count),id:demo.id.slice(0,-1)+count,kind:demo.kind,state:"saving"});
    }
    if (request.method !== "PUT") return;
    if (!tried.has(url.pathname)) {
      tried.add(url.pathname);
      return Response.json({error:"import_busy",retry_after_s:1},{status:429});
    }
    resumed.push(Date.now());
    return Response.json(saved);
  });
  const path = join(ctx.cwd,"demo.mp4");
  writeFileSync(path,secret);
  const result = await ctx.run(["agent","import",path,path,path,path]);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout).items.map((i:any) => i.reason)).toEqual(Array(4).fill("import_busy"));
  for (let n=0;n<280 && resumed.length<4;n++) await Bun.sleep(20);
  expect(resumed).toHaveLength(4);
  expect(resumed[3]! - resumed[0]!).toBeLessThan(2000);
},10_000);

local("a long mixed MCP batch preserves every receipt within the text limit", async () => {
  const ctx = setup(), path = join(ctx.cwd, "demo.mp4");
  writeFileSync(path, secret);
  const files = Array<string>(410).fill(join(ctx.other, "blocked.jpg"));
  files[208] = path;
  const result = await ctx.run(["mcp", "--tool", "mcp"], {}, JSON.stringify(call(1, files)));
  const content = JSON.parse(result.stdout).result.content as { text: string }[];
  expect(content.every(page => Buffer.byteLength(page.text) <= 40_000)).toBe(true);
  const items = content.flatMap(page => JSON.parse(page.text).items);
  expect(items).toHaveLength(files.length);
  expect(items[208]).toEqual(saved);
  expect(items.filter(item => item.state === "rejected")).toHaveLength(files.length - 1);
  expect(ctx.uploads).toHaveLength(1);
});
