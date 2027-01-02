import { lstatSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isCommandOperation } from "../agent-operations.ts";
import { readHubBinding } from "../hub-binding.ts";
import { dataDirOf, hubModeOf, resolvePort } from "../hub-json.ts";

import { DeviceTransportError, type DeviceClient } from "../devices/client.ts";
import { object } from "../devices/envelope.ts";
import { ContextCache } from "./context-cache.ts";
import { agentSecrets, linkedClient, readBoundAgentLink, type AgentClientOptions } from "./identity.ts";

export class AgentError extends Error {
  constructor(message: string, readonly unavailable = false) { super(message); }
}

const localUnreachable = "Unable to reach the Tacit background service. Open Tacit to start it, then retry.";
const remoteUnreachable = "Unable to reach the remote Tacit background service directly. Check the remote connection in Tacit, then retry.";
const timedOut = "The Tacit request timed out. Check the connection in Tacit, then retry.";
const outdated = "Tacit's background service is older than this command and does not support it yet. Update Tacit where the service runs, then retry. Nothing was changed.";
const tokenUnavailable = "The Tacit AI query token is unavailable. Open Tacit to finish setup or check the AI tool connection, then retry.";

function httpFailure(status: number) {
  if (status === 503) return "Tacit is temporarily unavailable. Try again shortly (HTTP 503).";
  const message = `Tacit request failed (HTTP ${status})`;
  if (status >= 500) return `${message}. Try again shortly. If the problem persists, check the background service in Tacit.`;
  return message;
}

// Older hubs use fixed strings for cursor failures and HTTP 400 for all invalid inputs.
// Recognize only these exact values and keep the response body out of the MCP result.
const cursorErrors = new Set(["cursor 无效", "cursor 超出原文范围", "cursor 过长", "cursor 只用于原始记录续读", "cursor 需要 detail 或 evidence"]);

export function responseError(kind: string, status: number, body?: unknown, hasCursor = false, unavailable = status >= 500) {
  if (kind === "import" && (status === 429 || status === 400 && object(body)?.error === "import_busy"))
    return new AgentError("The local media queue is full. Retry this file once pending imports finish.");
  // A hub from before the tacit command knows none of these operations: its device protocol answers with this
  // fixed string, and its token route refuses the path.
  if (isCommandOperation(kind) && (status === 403 || status === 400 && object(body)?.error === "设备操作无效")) return new AgentError(outdated);
  if (status === 400) {
    const code = object(body)?.error;
    if (hasCursor && typeof code === "string" && cursorErrors.has(code)) {
      return new AgentError("Tacit rejected the cursor. Call the tool again without cursor to start at the first page.");
    }
    if (isCommandOperation(kind)) return new AgentError("Tacit rejected the arguments. Check them against the command's help, then retry. Nothing was changed.");
    if (kind === "append") return new AgentError("Tacit rejected the record. Check the supplied fields (HTTP 400).");
    return new AgentError("Tacit rejected the tool parameters. Check the tool's input schema and try again.");
  }
  if (kind === "get" && status === 409) {
    return new AgentError("The record was corrected. Call get again without cursor to start at the first page.");
  }
  return new AgentError(httpFailure(status), unavailable);
}

function readBinding(dir: string, localOnly = false) {
  try { return readHubBinding(dir, localOnly); }
  catch { throw new AgentError("Unable to read the Tacit background service configuration"); }
}

const localOnly = "Media import requires a local Tacit library. Finish switching to local mode in Tacit before importing.";

/** Pin a batch to one local library, including while a remote connection is being prepared. */
export function localImportTarget(env = process.env) {
  const dir = dataDirOf(env);
  function snapshot() {
    try {
      const { generation } = readHubBinding(dir, true);
      const { port } = resolvePort(env, dir);
      if (port && hubModeOf(env) === "mac") return { generation, port };
    } catch { /* A missing or damaged remote connection must never fall back to a local token. */ }
    throw new AgentError(localOnly);
  }
  const { generation, port } = snapshot();
  return {
    generation,
    origin: `http://127.0.0.1:${port}`,
    check() {
      const current = snapshot();
      if (current.generation !== generation || current.port !== port) throw new AgentError(localOnly);
    },
  };
}
type LocalImport = ReturnType<typeof localImportTarget>;

async function connection(tool: string | null, signal: AbortSignal, options: AgentClientOptions, local?: LocalImport) {
  const env = options.env ?? process.env, dir = dataDirOf(env);
  const binding = readBinding(dir, !!local);
  const { remote } = binding;
  const checkBinding = () => {
    if (local) return local.check();
    if (remote && lstatSync(join(dir, remote.dir, "repair-transaction.json"), { throwIfNoEntry: false })) {
      throw new AgentError("Tacit is restoring the remote connection. Try again shortly.");
    }
    const current = readBinding(dir);
    if (current.generation !== binding.generation || current.remote?.hub_id !== remote?.hub_id) {
      throw new AgentError("The Tacit background service changed. Try again.");
    }
  };
  checkBinding();
  if (tool === "claude-desktop") {
    if (remote) throw new AgentError("The local Claude Desktop connection is unavailable in remote mode");
    return { linked: null, checkBinding };
  }
  const link = await readBoundAgentLink(dir, signal, remote).catch(() => {
    throw new AgentError(remote ? "Unable to read the remote AI tool connection. Check the connection in Tacit." : "Unable to read the AI tool connection");
  });
  if (!link) return { linked: null, checkBinding };
  if (local && !/^http:\/\/127\.0\.0\.1(?::\d+)?$/.test(link.address)) throw new AgentError(localOnly);
  const secrets = options.secrets ?? agentSecrets(dir, env);
  return {
    checkBinding, remote,
    linked: {
      cache: new ContextCache(dir, link, secrets, remote),
      async client(signal: AbortSignal) {
        try { return await linkedClient(link, env, dir, secrets, signal, remote); }
        catch { throw new AgentError(remote ? "Unable to read the remote AI tool private key. Check the connection in Tacit." : "Unable to read the AI tool private key or address"); }
      },
    },
  };
}

async function request(client: DeviceClient, kind: string, body: object, signal: AbortSignal, remote = false) {
  let reply: Awaited<ReturnType<DeviceClient["send"]>>;
  try { reply = await client.send(`agent.${kind}`, body, { signal }); }
  catch (error) {
    if (signal.aborted) throw new AgentError(timedOut, true);
    if (error instanceof DeviceTransportError) {
      throw responseError(kind, error.status);
    }
    if (error instanceof TypeError) {
      throw new AgentError(remote ? remoteUnreachable : localUnreachable, true);
    }
    throw new AgentError("Unable to verify the response from Tacit");
  }
  if (reply.status === 200) return reply.body;
  throw responseError(kind, reply.status, reply.body, Object.hasOwn(body, "cursor"));
}

export async function readHub(kind: string, params: URLSearchParams, signal: AbortSignal, body?: unknown, options: AgentClientOptions & { launchedTool?: string; localImport?: LocalImport } = {}) {
  // Only the originating machine can tell a redundant POSIX slash from a UNC share.
  const cwd = params.get("cwd");
  if (process.platform !== "win32" && cwd?.startsWith("//")) {
    params = new URLSearchParams(params);
    params.set("cwd", cwd.replace(/^\/+/, "/"));
  }
  // MCP 的自报名只用于请求标识，不能切换 Claude Desktop 的本地连接方式。
  const local = kind === "import" ? options.localImport ?? localImportTarget(options.env) : undefined;
  const { linked, checkBinding, remote } = await connection(options.launchedTool ?? params.get("tool"), signal, options, local);
  if (!linked) {
    checkBinding();
    return legacy(kind, params, signal, body, options.env, local);
  }
  const client = await linked.client(signal);
  checkBinding();
  if (local) {
    if (client.origin !== local.origin) throw new AgentError(localOnly);
    // This client belongs to this call. Bun can send even 127.0.0.1 through HTTP_PROXY by default.
    client.post = (envelope, signal) => {
      local.check();
      return fetch(local.origin + "/v1/device", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(envelope),
        signal, redirect: "error", proxy: false,
      });
    };
  }
  const result = await request(client, kind, { ...object(body), ...Object.fromEntries(params) }, signal, !!remote);
  // A slow audit upload must not hold the interactive tool call open.
  await linked.cache.syncAudit(client, AbortSignal.any([signal, AbortSignal.timeout(300)])).catch(() => {});
  return result;
}

/** 传 body 时用 POST 写入，否则 GET 读取。 */
async function legacy(kind: string, params: URLSearchParams, signal: AbortSignal, body?: unknown, env = process.env, local?: LocalImport): Promise<unknown> {
  const dir = dataDirOf(env);
  let port: number;
  try { port = resolvePort(env, dir).port; } catch { throw new AgentError("Invalid Tacit port configuration"); }
  if (port < 1) throw new AgentError("RA_PORT must be an integer from 1 to 65535");
  let token: string;
  try { token = (await readFile(join(dir, "agent-token"), { encoding: "utf8", signal })).trim(); }
  catch { throw new AgentError(signal.aborted ? timedOut : tokenUnavailable); }
  if (!token) throw new AgentError(tokenUnavailable);
  local?.check();
  const origin = local?.origin ?? `http://127.0.0.1:${port}`;
  let response: Response;
  try {
    response = await fetch(`${origin}/v1/agent/${kind}?${params}`, {
      method: body === undefined ? "GET" : "POST",
      ...(local && { proxy: false as const }),
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal, redirect: "error",
    });
  } catch {
    throw new AgentError(signal.aborted ? timedOut : localUnreachable);
  }
  if (!response.ok) {
    const hasCursor = params.has("cursor");
    if (response.status === 400 && (hasCursor || kind === "import")) {
      throw responseError(kind, response.status, await response.json().catch(() => undefined), hasCursor);
    }
    await response.body?.cancel();
    throw responseError(kind, response.status, undefined, false, response.status === 503);
  }
  try { return await response.json(); }
  catch { throw new AgentError(signal.aborted ? timedOut : "Tacit returned invalid JSON"); }
}

export function reason(error: unknown): string {
  return error instanceof AgentError ? error.message : "The Tacit request failed";
}
