import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { seal, unseal } from "./backup-envelope.ts";
import type { HubDB } from "./db.ts";
import { object } from "./devices/envelope.ts";
import { fullSync, removeFile, replaceFile, syncDirectory } from "./file-operations.ts";
import { acquireHistoryAccess, mcpAccessFile } from "./history-access.ts";
import { readBindingFile, readHubBinding } from "./hub-binding.ts";
import { McpHttp } from "./mcp-http.ts";
import { McpShare } from "./mcp-share.ts";
import { redactString } from "./redact.ts";

type Grant = { id: string; name: string; created_at: string; digest: string };
// Absent in older files and until a user has actually started a verified route.
type Access = { generation: number; port: number; keys: Grant[]; shareHost?: string };
const restoreDelays = [1_000, 3_000, 10_000, 30_000, 60_000];
const digest = (secret: string) => createHash("sha256").update(secret).digest();
const reply = (value: unknown, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
const fail = (status: number, error: string) => reply({ error }, status);
const purpose = "mcp-access-v1";
const maxKeys = 32;
const validName = (name: string) => name.length > 0 && [...name].length <= 40 &&
  !/[\p{Cc}\p{Cf}]/u.test(name) && !redactString(name).count;

/** Owned by the desktop Hub. This file, unlike the history DB, never travels
 * in a backup. It is sealed for this installation and contains no bearer keys. */
export class McpAccess {
  private readonly file: string;
  private readonly http: McpHttp;
  private access: Access;
  private listener?: Bun.Server<unknown>;
  private stopped = false;
  private releaseOwner?: () => void;
  private readonly sharing: McpShare;
  private shareError?: string;
  private retry?: ReturnType<typeof setTimeout>;
  private shareEpoch = 0;

  constructor(db: HubDB, private readonly directory: string, private readonly localToken: string,
              private readonly options: { lanPort?: number; sharing?: McpShare } = {}) {
    this.sharing = options.sharing ?? new McpShare();
    this.http = new McpHttp(db);
    this.file = join(directory, mcpAccessFile);
    this.access = { generation: 0, port: 0, keys: [] };
    this.open();
  }

  // A return from a remote Hub starts local services before publishing the
  // new binding. Retry on management requests, never from a bearer request.
  private open() {
    if (this.stopped) return "local_only";
    let generation: number;
    try { generation = readHubBinding(this.directory, true).generation; }
    catch { return "local_only"; }
    if (this.releaseOwner) return generation === this.access.generation ? undefined : "local_only";
    // Keep the lock across reads, writes and the listener's lifetime. Another
    // Hub can keep recording but cannot publish an out-of-date set of keys.
    try { this.releaseOwner = acquireHistoryAccess(this.directory, true, ".mcp-owner", false); }
    catch (error) {
      return (error as NodeJS.ErrnoException).code === "backup_database_in_use" ? "mcp_in_use" : "mcp_access_unreadable";
    }
    try {
      this.access.generation = generation;
      const text = readBindingFile(this.file);
      if (text === null) return;
      const saved = unseal(text, this.localToken, purpose, purpose) as Access;
      if (!Number.isSafeInteger(saved.generation) || !Number.isInteger(saved.port) || saved.port < 1024 || saved.port > 65535 ||
          !Array.isArray(saved.keys) || saved.keys.length > maxKeys || !saved.keys.every(key =>
            /^[0-9a-f]{16}$/.test(key.id) && /^[0-9a-f]{64}$/.test(key.digest) && typeof key.name === "string" &&
            validName(key.name) && Number.isFinite(Date.parse(key.created_at)))) throw new Error("invalid_mcp_access");
      // A new binding must never inherit access to a different library.
      if (saved.generation === generation) {
        if (saved.shareHost !== undefined && (!saved.keys.length || typeof saved.shareHost !== "string" ||
            !/^[a-z0-9.-]+\.ts\.net:\d+$/.test(saved.shareHost) || !saved.shareHost.endsWith(":" + saved.port))) {
          throw new Error("invalid_mcp_share");
        }
        this.access = saved;
      }
    } catch {
      this.releaseOwner();
      this.releaseOwner = undefined;
      return "mcp_access_unreadable";
    }
    if (this.access.keys.length && this.listen() && this.access.shareHost) void this.startSharing();
  }

  private local() {
    if (this.stopped || !this.releaseOwner) return false;
    try { return readHubBinding(this.directory, true).generation === this.access.generation; }
    catch { return false; }
  }

  private authorize(header: string | null) {
    const match = /^Bearer (tacit_mcp_[A-Za-z0-9_-]{43})$/i.exec(header ?? "");
    if (!match) return;
    const actual = digest(match[1]!);
    const grant = this.access.keys.find(key => timingSafeEqual(Buffer.from(key.digest, "hex"), actual));
    return grant && this.local() ? grant.id : undefined;
  }

  private listen() {
    if (this.listener) return true;
    // A configured device port stays reserved even while there are no paired
    // devices. Never occupy it before the device service gets a chance to bind.
    const port = this.access.keys.length ? this.access.port : 0;
    if (port && port === this.options.lanPort) return false;
    try {
      const listener = Bun.serve({
        hostname: "127.0.0.1", port, development: false, maxRequestBodySize: 64 * 1024,
        fetch: (request, server) => this.http.handle(request, server.port!,
          () => this.authorize(request.headers.get("authorization")), () => this.activeHost()),
        error: () => fail(500, "internal_error"),
      });
      if (listener.port === this.options.lanPort) { void listener.stop(true); return false; }
      this.listener = listener;
      return true;
    } catch { return false; } // An occupied MCP port must not prevent recording.
  }

  private activeHost() {
    return this.sharing.host === this.access.shareHost ? this.access.shareHost : undefined;
  }

  // A login item can beat Tailscale to startup. Retry briefly without keeping
  // the Hub alive or ever changing which network the user authorized.
  private retrySharing(attempt: number) {
    const delay = restoreDelays[attempt];
    if (delay === undefined || !this.access.shareHost || !this.listener || !this.local()) return;
    clearTimeout(this.retry);
    this.retry = setTimeout(() => {
      this.retry = undefined;
      if (this.access.shareHost && this.local()) void this.startSharing(attempt + 1);
    }, delay);
    this.retry.unref();
  }

  private stopForwarding() {
    this.shareEpoch++;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.shareError = undefined;
    this.sharing.onInterrupted = undefined;
    return this.sharing.stop();
  }

  private async startSharing(attempt = 0) {
    if (!this.listener || !this.access.keys.length || !this.local()) return "local_only";
    if (this.sharing.status().starting) return "share_starting";
    if (this.activeHost()) return;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.shareError = undefined;
    const epoch = ++this.shareEpoch, expected = this.access.shareHost;
    const error = await this.sharing.start(this.listener.port!, expected);
    // Stop, last-key revocation or shutdown may have completed while awaiting
    // the CLI. Never persist that stale result or stop a newer request.
    if (epoch !== this.shareEpoch) return "share_unavailable";
    if (!this.local()) { await this.stopForwarding(); return "local_only"; }
    const host = this.sharing.host;
    if (error || !host) {
      const reason = error ?? "share_unavailable";
      if (expected) {
        this.shareError = reason;
        if (reason === "share_offline" || reason === "share_unavailable") this.retrySharing(attempt);
      }
      return reason;
    }
    if (!expected) {
      try { this.save(this.access.keys, host); }
      catch {
        const stopped = this.stopForwarding();
        // A directory flush can fail *after* replacement. Undo an opt-in that
        // we couldn't confirm before the user leaves the settings page.
        if (this.access.shareHost) {
          try { this.save(this.access.keys, null); }
          catch { await stopped; return "share_stop_unconfirmed"; }
        }
        await stopped;
        return "share_save_failed";
      }
    }
    // A forwarder which repeatedly exits just after verification must also
    // exhaust the retry budget. A stable connection starts a new budget.
    const connectedAt = performance.now();
    this.sharing.onInterrupted = () => {
      const stable = performance.now() - connectedAt >= restoreDelays.at(-1)!;
      this.retrySharing(stable ? 0 : attempt);
    };
  }

  private async closeListener() {
    const listener = this.listener;
    this.listener = undefined;
    await Promise.all([this.stopForwarding(), listener?.stop(true)]);
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    try { await this.closeListener(); }
    finally { this.releaseOwner?.(); this.releaseOwner = undefined; }
  }

  // No await between reading the current set, replacing the encrypted file
  // and publishing the new set. Concurrent create/revoke requests cannot race.
  private save(keys: Grant[], shareHost: string | null = this.access.shareHost ?? null) {
    const next = { ...this.access, port: this.listener?.port ?? this.access.port, keys,
      shareHost: keys.length ? shareHost ?? undefined : undefined };
    const temp = this.file + "." + randomUUID() + ".tmp";
    try {
      const fd = openSync(temp, "wx", 0o600);
      try { writeFileSync(fd, seal(next, this.localToken, purpose, purpose)); fullSync(fd); }
      finally { closeSync(fd); }
      replaceFile(temp, this.file);
      this.access = next;
      syncDirectory(this.directory);
    } finally { removeFile(temp, { force: true }); }
  }

  private state() {
    return {
      url: this.listener && "http://127.0.0.1:" + this.listener.port + "/mcp",
      keys: this.access.keys.map(({ id, name, created_at }) => ({ id, name, created_at })),
      sharing: { ...this.sharing.status(), enabled: !!this.access.shareHost, error: this.shareError },
    };
  }

  /** Called only by the authenticated local management router, never by a device or the MCP listener. */
  async manage(request: Request, path: string) {
    if (request.headers.has("origin")) return fail(403, "local_only");
    const { method } = request;
    if ((method === "POST" || method === "PUT") && request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      return fail(415, "json_required");
    }
    const body = method === "POST" || method === "PUT" ? object(await request.json().catch(() => null)) : null;
    const unavailable = this.open();
    if (unavailable) return fail(unavailable === "local_only" ? 403 : 409, unavailable);
    if (method === "GET" && path === "/v1/settings/mcp") return reply(this.state());
    if (method === "POST" && path === "/v1/settings/mcp/keys") {
      const name = typeof body?.name === "string" ? body.name.trim() : "";
      if (!validName(name)) return fail(400, "invalid_key_name");
      if (this.access.keys.some(key => key.name === name)) return fail(409, "duplicate_key_name");
      if (this.access.keys.length >= maxKeys) return fail(409, "key_limit");
      if (!this.listen()) return fail(409, "mcp_port_busy");
      const secret = "tacit_mcp_" + randomBytes(32).toString("base64url");
      const grant = { id: randomBytes(8).toString("hex"), name, created_at: new Date().toISOString(), digest: digest(secret).toString("hex") };
      const previous = this.access.keys;
      try { this.save([...previous, grant]); }
      catch {
        // If rename succeeded but the directory flush failed, nobody got the
        // secret. Restore the previous set while we still own the directory.
        if (this.access.keys !== previous) {
          try { this.save(previous); }
          catch {
            if (this.access.keys !== previous) return fail(500, "mcp_created_unconfirmed");
          }
        }
        if (!this.access.keys.length) await this.closeListener();
        return fail(500, "mcp_save_failed");
      }
      return reply({ id: grant.id, secret }, 201);
    }
    const id = /^\/v1\/settings\/mcp\/keys\/([a-f0-9]{16})$/.exec(path)?.[1];
    if (method === "DELETE" && id) {
      const keys = this.access.keys.filter(key => key.id !== id);
      if (keys.length === this.access.keys.length) return fail(404, "key_missing");
      try { this.save(keys); }
      catch { return fail(500, this.access.keys === keys ? "mcp_revoked_unconfirmed" : "mcp_save_failed"); }
      finally {
        // A directory flush may fail after the atomic replacement. Still
        // enforce the published revocation, even when we report a save error.
        if (this.access.keys === keys) {
          this.http.revoke(id);
          if (!keys.length) await this.closeListener();
        }
      }
      return reply(this.state());
    }
    if (method === "PUT" && path === "/v1/settings/mcp/sharing" && typeof body?.enabled === "boolean") {
      if (!body.enabled) {
        const stopped = this.stopForwarding();
        try { if (this.access.shareHost) this.save(this.access.keys, null); }
        catch { return fail(500, "share_stop_unconfirmed"); }
        finally { await stopped; }
      } else {
        if (!this.access.keys.length) return fail(409, "key_required");
        if (!this.listen()) return fail(409, "mcp_port_busy");
        const error = await this.startSharing();
        if (error) return fail(error === "local_only" ? 403 :
          error === "share_save_failed" || error === "share_stop_unconfirmed" ? 500 : 409, error);
      }
      return reply(this.state());
    }
    if (method === "POST" && path === "/v1/settings/mcp/retry" && this.access.keys.length) {
      if (!this.listen()) return fail(409, "mcp_port_busy");
      if (this.access.shareHost) void this.startSharing();
      return reply(this.state());
    }
    return fail(404, "not_found");
  }
}
