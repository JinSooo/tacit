import { randomInt, randomUUID } from "node:crypto";
import { AgentReads } from "./agent.ts";
import { responseError } from "./agent-cli/client.ts";
import { clientToolName, dispatch, mcpInfo, type AgentSession, type HttpQuery } from "./agent-cli/mcp.ts";
import type { HubDB } from "./db.ts";
import { object } from "./devices/envelope.ts";
import { InputError } from "./input-error.ts";
import { redactString } from "./redact.ts";

// Streamable HTTP has two lifecycles. Never use a shared key, TCP connection or
// client-reported name as the project scope of a conversation.
const legacy = ["2025-11-25", "2025-06-18", "2025-03-26"];
const current = "2026-07-28";
const supportedVersions = [current, ...legacy];
const prefix = "io.modelcontextprotocol/";
const ttl = 30 * 60_000;
// Each grant has its own budget, so a reconnecting client cannot lock out others.
const sessionsPerKey = 16;
type Session = {
  owner: string; tool: string; version: string; agent: AgentSession; used: number;
};
const privateCache = { ttlMs: 0, cacheScope: "private" };
const noStore = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const empty = (status: number, headers = {}) => new Response(null, { status, headers: { ...noStore, ...headers } });
const failure = (status: number, code: number, message: string, id: unknown = null, data?: unknown) =>
  Response.json({ jsonrpc: "2.0", id, error: { code, message, data } }, { status, headers: noStore });

function auditName(client: unknown) {
  const info = object(client);
  if (!info || typeof info.name !== "string" || redactString(info.name).count) return "mcp-http";
  // Keep remote lookups distinct from the status of an auto-installed local tool.
  return ("mcp-" + clientToolName({ clientInfo: info })).slice(0, 32);
}

function nameMatches(header: string | null, expected: unknown) {
  if (!header?.startsWith("=?base64?") || !header.endsWith("?=")) return header === expected;
  // Compare canonical bytes. A malformed encoding must not look like an absent header.
  return typeof expected === "string" && header.slice(9, -2) === Buffer.from(expected).toString("base64");
}

function rpcMessage(value: unknown) {
  const message = object(value);
  if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string" || !message.method ||
      ("id" in message && typeof message.id !== "string" && !Number.isSafeInteger(message.id)) ||
      ("params" in message && !object(message.params))) return null;
  return { method: message.method, id: message.id, params: object(message.params) };
}

/** Only used on the dedicated loopback listener. No general HTTP router, files, or CLI fallback. */
export class McpHttp {
  private readonly sessions = new Map<string, Session>();
  // A client may transparently reconnect mid-conversation. Keep citation
  // numbers distinct across handshakes and randomize the start on Hub restart.
  private page = randomInt(1, 2 ** 40);

  constructor(private readonly db: HubDB, private readonly clock = Date.now) {}

  revoke(owner: string) {
    for (const [id, session] of this.sessions) if (session.owner === owner) this.sessions.delete(id);
  }

  private expire() {
    const now = this.clock();
    for (const [key, item] of this.sessions) if (now - item.used >= ttl) this.sessions.delete(key);
    return now;
  }

  private query(owner: string, stateless: boolean): HttpQuery {
    return {
      stateless,
      read: (kind, params) => {
        try {
          const result = new AgentReads(this.db, owner).read(kind, params);
          if (result.status !== 200) throw responseError(kind, result.status, result.body, params.has("cursor"));
          return result.body;
        } catch (error) {
          if (error instanceof InputError) throw responseError(kind, 400, { error: error.message }, params.has("cursor"));
          throw error;
        }
      },
    };
  }

  async handle(request: Request, port: number, authorize: () => string | undefined, sharedHost?: () => string | undefined) {
    const url = new URL(request.url), headers = request.headers;
    const host = headers.get("host"), forwarded = headers.get("x-forwarded-host");
    if (headers.has("tailscale-funnel-request")) return empty(403);
    // Serve preserves Host and sets both headers. A stopped or stale proxy
    // must not become a local connection even if it rewrites the Host header.
    const local = host === "127.0.0.1:" + port || host === "localhost:" + port;
    const proxied = !local || ["x-forwarded-host", "x-forwarded-proto", "x-forwarded-for"].some(name => headers.has(name));
    const connected = () => !proxied || (!!forwarded && forwarded === sharedHost?.() && (local || host === forwarded)
      && headers.get("x-forwarded-proto") === "https");
    if (!connected()) return empty(421);
    // The endpoint is for native clients, with no browser origins or CORS exceptions.
    if (headers.has("origin")) return empty(403);
    if (url.pathname !== "/mcp" || url.search) return empty(404);
    const owner = authorize();
    const denied = () => empty(401, { "WWW-Authenticate": 'Bearer realm="Tacit MCP"' });
    if (!owner) return denied();
    if (request.method !== "POST" && request.method !== "DELETE") return empty(405, { Allow: "POST, DELETE" });

    const version = headers.get("mcp-protocol-version"), sid = headers.get("mcp-session-id");
    const unsupported = (id: unknown) => failure(400, -32022, "Unsupported protocol version", id,
      { supported: supportedVersions, requested: version });
    if (request.method === "DELETE") {
      if (version && !supportedVersions.includes(version)) return unsupported(null);
      if (version === current) return empty(405, { Allow: "POST" });
      if (!sid) return empty(400);
      this.expire();
      if (this.sessions.get(sid)?.owner !== owner) return empty(404);
      this.sessions.delete(sid);
      return empty(204);
    }
    if (headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return empty(415);
    const accept = headers.get("accept")?.split(",").map(type => type.split(";")[0]?.trim().toLowerCase());
    if (accept && !accept.includes("*/*") && !accept.includes("application/json")) return empty(406);

    let body: unknown;
    try { body = await request.json(); }
    catch { return failure(400, -32700, "Parse error"); }
    // A user may have revoked this key or switched libraries during a slow upload.
    if (!connected() || authorize() !== owner) return denied();
    const now = this.expire();
    if (Array.isArray(body)) {
      if (!sid || !body.length) return failure(400, -32600, "Invalid batch");
      const session = this.sessions.get(sid);
      if (!session || session.owner !== owner) return empty(404);
      if (session.version !== "2025-03-26" || (version && version !== session.version) ||
          body.some(item => object(item)?.method === "initialize")) return failure(400, -32600, "Invalid batch");
      // A small request can expand into many separate source pages.
      if (body.length > 32) return empty(413);
      session.used = now;
      const response = await this.batch(body, session);
      return connected() && authorize() === owner ? response : denied();
    }
    const message = rpcMessage(body);
    if (!message) return failure(400, -32600, "Invalid request");
    const { method, id, params } = message;
    const meta = object(params?._meta);
    const declared = meta?.[prefix + "protocolVersion"];
    if (declared !== undefined && version !== declared) {
      return failure(400, -32020, "Header mismatch", id);
    }
    if (version && !supportedVersions.includes(version)) return unsupported(id);
    const modern = version === current || declared !== undefined;
    let tool: string, agent: AgentSession;
    const query = this.query(owner, modern);
    const { serverInfo, capabilities, instructions } = mcpInfo(null, query);
    if (modern) {
      const name = method === "tools/call" || method === "prompts/get" ? params?.name : method === "resources/read" ? params?.uri : null;
      if (declared !== current || headers.get("mcp-method") !== method ||
          !nameMatches(headers.get("mcp-name"), name) || sid !== null) return failure(400, -32020, "Header mismatch", id);
      if (!meta || !object(meta[prefix + "clientCapabilities"])) return failure(400, -32602, "Missing client capabilities", id);
      agent = { id: "", cwd: "" };
      tool = auditName(meta[prefix + "clientInfo"]);
    } else if (method === "initialize") {
      if (sid !== null || id === undefined || typeof params?.protocolVersion !== "string") return failure(400, -32600, "Invalid initialization", id);
      const owned = [...this.sessions].filter(([, session]) => session.owner === owner);
      if (owned.length >= sessionsPerKey) {
        const [oldest] = owned.reduce((a, b) => a[1].used <= b[1].used ? a : b);
        this.sessions.delete(oldest);
      }
      const sessionId = randomUUID();
      const protocolVersion = legacy.includes(params.protocolVersion) ? params.protocolVersion : legacy[0]!;
      this.sessions.set(sessionId, {
        owner, tool: auditName(params.clientInfo), version: protocolVersion, used: now,
        agent: { id: randomUUID(), cwd: "" },
      });
      return Response.json({ jsonrpc: "2.0", id, result: { protocolVersion, capabilities, serverInfo, instructions } },
        { headers: { ...noStore, "Mcp-Session-Id": sessionId } });
    } else {
      if (!sid) return failure(400, -32600, "Initialize a session first", id);
      const session = this.sessions.get(sid);
      if (!session || session.owner !== owner) return empty(404);
      if (version && version !== session.version) return failure(400, -32600, "Protocol version changed", id);
      session.used = now;
      agent = session.agent;
      tool = session.tool;
    }
    if (id === undefined) return method.startsWith("notifications/") ? empty(202) : failure(400, -32600, "Request ID required");
    try {
      const reply = modern && method === "server/discover"
        ? { result: { supportedVersions, capabilities, instructions } }
        : await dispatch(method, params, tool, agent, "mcp", "p" + ++this.page, query);
      if (!connected() || authorize() !== owner) return denied();
      if ("error" in reply) {
        const { code, message } = reply.error;
        return failure(modern && code === -32601 ? 404 : 200, code, message, id);
      }
      const cacheable = method === "server/discover" || method === "tools/list" || method === "prompts/list";
      const result = modern
        ? { ...reply.result, ...(cacheable && privateCache), resultType: "complete", _meta: { [prefix + "serverInfo"]: serverInfo } }
        : reply.result;
      return Response.json({ jsonrpc: "2.0", id, result }, { headers: noStore });
    } catch { return failure(500, -32603, "Internal error", id); }
  }

  // March 2025 alone negotiated batches. Process in order so a project
  // selection governs subsequent searches, and never reply to notifications.
  private async batch(items: unknown[], session: Session) {
    const query = this.query(session.owner, false), replies = [];
    for (const value of items) {
      const item = rpcMessage(value);
      if (!item || (item.id === undefined && !item.method.startsWith("notifications/")) ||
          object(item.params?._meta)?.[prefix + "protocolVersion"] !== undefined) {
        replies.push({ jsonrpc: "2.0", id: item?.id ?? null, error: { code: -32600, message: "Invalid request" } });
        continue;
      }
      if (item.id === undefined) continue;
      const envelope = { jsonrpc: "2.0", id: item.id };
      try {
        const reply = await dispatch(item.method, item.params, session.tool, session.agent, "mcp", "p" + ++this.page, query);
        replies.push({ ...envelope, ...reply });
      } catch {
        replies.push({ ...envelope, error: { code: -32603, message: "Internal error" } });
      }
    }
    return replies.length ? Response.json(replies, { headers: noStore }) : empty(202);
  }
}
