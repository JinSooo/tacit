import { AwsClient } from "aws4fetch";
import { createHash } from "node:crypto";
import { WebDavRetry, WebDavTransient } from "./backup-cloud-retry.ts";
import { unsafeCleanup } from "./backup-space.ts";

/** Private, user-selected storage. The only object names come from the backup writer. */
export type CloudTarget = {
  provider: "s3" | "webdav"; endpoint: string; username: string; password: string;
  bucket?: string; region?: string;
};
type CloudError = "backup_cloud_config" | "backup_cloud_access" | "backup_cloud_quota" |
  "backup_cloud_network" | "backup_cloud_rate_limited" | "backup_file_changed" | "backup_file_missing" | "backup_bundle_invalid";
export const cloudError = (code: CloudError) => Object.assign(new Error(code), { code });

export function cloudTarget(input: unknown): CloudTarget {
  const bad = () => cloudError("backup_cloud_config");
  const { provider, endpoint, username, password, bucket, region } = (input ?? {}) as CloudTarget;
  const valid = (s: unknown, max: number): s is string =>
    typeof s === "string" && !!s.trim() && s.length <= max && !/[\x00-\x1f\x7f]/.test(s);
  if (!valid(endpoint, 2048) || !valid(username, 512) || !valid(password, 2048)) throw bad();
  let url: URL;
  try { url = new URL(endpoint.trim()); } catch { throw bad(); }
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(loopback && url.protocol === "http:")) ||
      !url.hostname || url.username || url.password || /[?#\\]/.test(endpoint)) throw bad();
  if (provider === "s3") {
    if (url.pathname !== "/" || !valid(bucket, 63) || !/^[a-z0-9][a-z0-9.-]+[a-z0-9]$/.test(bucket) ||
        bucket.includes("..") || !valid(region, 63) || !/^[a-z0-9-]+$/.test(region)) throw bad();
    return { provider, endpoint: url.origin, username, password, bucket, region };
  }
  if (provider !== "webdav" || username.includes(":")) throw bad();
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return { provider, endpoint: url.href, username, password };
}

const root = "tacit-backups/";
export const ledgerObject = "deletions.enc";
type CloudObject = { bytes: Buffer; tag: string | null; version: string | null };
type Method = "GET" | "HEAD" | "PUT" | "MKCOL" | "PROPFIND" | "DELETE";
type Transfer = {
  body?: Buffer;
  headers?: Record<string, string>;
  query?: URLSearchParams;
  beforeSend?: () => (() => void) | undefined;
  recheck?: () => Promise<void>;
};
const invalid = () => cloudError("backup_bundle_invalid");
function httpError(status: number) {
  if (status === 401 || status === 403) return cloudError("backup_cloud_access");
  if (status === 409 || status === 412) return cloudError("backup_file_changed");
  if (status === 507 || status === 413) return cloudError("backup_cloud_quota");
  if (status === 404 || status === 405 || (status >= 300 && status < 400)) return cloudError("backup_cloud_config");
  return cloudError("backup_cloud_network");
}
const rejected = (status: number) => (status >= 400 && status < 500 && status !== 408) || status === 507;
const temporaryDavStatus = (status: number) => [408, 429, 500, 502, 503, 504].includes(status);

async function limited(response: Response, limit: number) {
  const parts: Buffer[] = [];
  let length = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      length += chunk.length;
      if (length > limit) throw invalid();
      parts.push(Buffer.from(chunk));
    }
  }
  return Buffer.concat(parts, length);
}

// Only a strong validator from a byte-verified GET may save a future download.
function strongTag(res: Response) {
  const tag = res.headers.get("etag");
  return tag && /^"[!#-~]{1,256}"$/.test(tag) ? tag : null;
}

// A missing optional property alongside a successful propstat is normal.
// A failed member or collection (notably a 507 listing cap) is not.
function checkDavResponse(body: string, retryAfter: string | null) {
  let missing = false, found = false;
  const check = (part: string, property: boolean) => {
    const statuses = part.matchAll(/<(?:[\w.-]+:)?status\b[^>]*>\s*HTTP\/\d+(?:\.\d+)?\s+(\d{3})(?:\s[^<]*)?<\/(?:[\w.-]+:)?status\s*>/gi);
    let checked = 0;
    for (const [, value] of statuses) {
      const code = Number(value);
      if (temporaryDavStatus(code)) throw new WebDavTransient(code, retryAfter);
      if (property && code === 404) missing = true;
      else if (code < 200 || code >= 300) throw httpError(code);
      else if (property) found = true;
      checked++;
    }
    if (checked !== (part.match(/<(?:[\w.-]+:)?status\b/gi) ?? []).length) throw invalid();
  };
  const direct = body.replace(/<(?:[\w.-]+:)?propstat\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?propstat\s*>/gi, (_, part) => {
    check(part, true);
    return "";
  });
  check(direct, false);
  if (missing && !found) throw invalid();
}

// An active DELETE may be unversioned (null). After an explicit retry, a
// later 404 cannot establish which request won. Keep older If-Match values
// fenced even if an identical block would get the same content ETag again.
export type PendingDelete = { tag?: string | null; version?: string; earlier: string[]; legacy?: true };

export class CloudStorage {
  uploaded = 0;
  // An archive can be stopped during signing, rate-limit backoff or a
  // previous block. Deletion watermarks still need to reach the target.
  beforePublish?: () => void;
  private readonly s3?: AwsClient;
  private readonly dav?: WebDavRetry;
  private readonly authorization?: string;
  private readonly base: URL;
  private deletes = new Map<string, PendingDelete>();
  private legacyAliases: ReadonlySet<string> = new Set();
  private persistDeletes?: () => void;

  trackDeletes(pending: Map<string, PendingDelete>, persist: () => void, legacyAliases: ReadonlySet<string>) {
    this.deletes = pending;
    this.persistDeletes = persist;
    this.legacyAliases = legacyAliases;
  }

  private recordDelete(hash: string, pending?: PendingDelete) {
    if (pending) this.deletes.set(hash, pending);
    else this.deletes.delete(hash);
    this.persistDeletes?.();
  }

  private confirmedAbsent(hash: string) {
    const pending = this.deletes.get(hash);
    if (pending?.tag !== undefined && !pending.legacy) {
      this.recordDelete(hash, pending.earlier.length ? { earlier: pending.earlier } : undefined);
    }
  }

  private checkBlock(hash: string, tag: string | null) {
    const pending = this.deletes.get(hash);
    if (pending && (pending.tag === null || !tag || tag === pending.tag || pending.earlier.includes(tag))) throw unsafeCleanup();
  }

  async checkRetained(retained: ReadonlyMap<string, unknown>) {
    for (const hash of this.legacyAliases) if (retained.has(hash)) throw unsafeCleanup();
    for (const hash of this.deletes.keys()) {
      if (!retained.has(hash)) continue;
      const info = await this.blockInfo(hash);
      if (!info) throw unsafeCleanup();
      this.checkBlock(hash, info.tag);
    }
  }

  constructor(target: CloudTarget) {
    this.base = new URL(target.endpoint);
    if (target.provider === "s3") {
      const bucket = target.bucket!;
      if (!this.base.hostname.startsWith(bucket + ".")) {
        if (this.base.hostname.endsWith(".aliyuncs.com")) this.base.hostname = bucket + "." + this.base.hostname;
        else this.base.pathname = "/" + bucket + "/";
      }
      this.s3 = new AwsClient({ service: "s3", region: target.region, accessKeyId: target.username, secretAccessKey: target.password });
    } else {
      this.dav = new WebDavRetry();
      this.authorization = "Basic " + Buffer.from(target.username + ":" + target.password).toString("base64");
    }
  }

  private request(method: Method, name: string, options: Transfer = {}) {
    return this.transfer(method, name, options, res => res);
  }

  private async transfer<T>(method: Method, name: string, { body, headers = {}, query, beforeSend, recheck }: Transfer,
    receive: (response: Response) => T | Promise<T>): Promise<T> {
    const url = new URL(query && !name ? "" : root + name, this.base);
    if (query) url.search = query.toString();
    if (this.authorization) headers.Authorization = this.authorization;
    const read = method === "GET" || method === "HEAD" || method === "PROPFIND";
    const send = async (signal?: AbortSignal) => {
      // Register receipts only after the shared cooldown, before sending bytes.
      const refused = beforeSend?.();
      let res: Response, request: Request;
      try {
        // Sign the exact destination, including the listing query. Do not send
        // credentials to a redirect target, even on the same host.
        if (this.s3) headers["x-amz-content-sha256"] = createHash("sha256").update(body ?? "").digest("hex");
        const init: RequestInit = { method, headers, body: body && new Uint8Array(body) };
        request = this.s3 ? await this.s3.sign(url, init) : new Request(url, init);
      } catch { throw cloudError("backup_cloud_network"); }
      if (method === "PUT" && (name.startsWith("blocks/") || name.startsWith("points/"))) {
        try { this.beforePublish?.(); }
        catch (error) { refused?.(); throw error; }
      }
      try {
        // Bun can silently replay a request if a pooled socket closes after
        // delivery. Keep WebDAV writes single-shot and reads inside our budget.
        res = await fetch(request, { redirect: "manual", signal: signal ?? AbortSignal.timeout(60_000),
          ...(this.dav ? { keepalive: false } : {}) });
      } catch {
        if (this.dav) throw new WebDavTransient();
        throw cloudError("backup_cloud_network");
      }
      // A 429 explicitly refused the write. Timeouts, gateway errors and
      // missing acknowledgements cannot rule out a late commit.
      if (this.dav && temporaryDavStatus(res.status)) {
        if (res.status === 429) refused?.();
        await res.body?.cancel().catch(() => {});
        throw new WebDavTransient(res.status, res.headers.get("Retry-After"));
      }
      return receive(res);
    };
    return this.dav ? this.dav.run(read, send, recheck) : send();
  }

  async prepare() {
    if (!this.s3) for (const directory of ["", "blocks/", "points/"]) {
      const res = await this.request("MKCOL", directory);
      await res.body?.cancel();
      if (res.status !== 201 && res.status !== 405) throw httpError(res.status);
    }
    // A write-only account cannot recover a library.
    await this.points();
  }

  async get(name: string, limit: number, optional = false): Promise<Buffer | null> {
    return (await this.read(name, limit, optional))?.bytes ?? null;
  }

  async read(name: string, limit: number, optional = false): Promise<CloudObject | null> {
    return this.transfer("GET", name, {}, async res => {
      if (res.status === 200) return {
        bytes: await this.download(res, limit), tag: strongTag(res), version: res.headers.get("x-amz-version-id"),
      };
      await res.body?.cancel();
      if (res.status === 404) {
        if (optional) return null;
        throw cloudError("backup_file_missing");
      }
      throw httpError(res.status);
    });
  }

  private async download(res: Response, limit: number) {
    try { return await limited(res, limit); }
    catch (error) {
      if (!this.dav || (error as { code?: string })?.code === "backup_bundle_invalid") throw error;
      throw new WebDavTransient();
    }
  }

  async put(name: string, bytes: Buffer, condition: boolean | string = false,
    beforeWrite?: (bytes: Buffer, conditional: boolean) => (() => void) | undefined, priorLedger?: CloudObject | null) {
    const headers: Record<string, string> = {};
    if (condition === true) headers["If-None-Match"] = "*";
    else if (condition) headers["If-Match"] = condition;
    let settled: (() => void) | undefined;
    // A weak validator cannot enforce If-Match. After waiting, don't replace
    // a deletion ledger that has changed since the caller authenticated it.
    const recheck = !condition && name === ledgerObject && priorLedger ? async () => {
      const current = await this.read(name, priorLedger.bytes.length, true);
      if (current?.tag !== priorLedger.tag || current.version !== priorLedger.version ||
          !current.bytes.equals(priorLedger.bytes)) throw cloudError("backup_file_changed");
    } : undefined;
    let res = await this.request("PUT", name, { body: bytes, headers, recheck,
      beforeSend: () => settled = beforeWrite?.(bytes, !!condition) });
    await res.body?.cancel();
    // B2 can explicitly reject both conditional headers. A conflict or a
    // lost response must never turn a conditional write into an overwrite.
    if (res.status === 501 && condition && this.s3 && this.base.hostname.endsWith(".backblazeb2.com")) {
      if (condition === true) {
        settled?.();
        const prior = await this.request("HEAD", name);
        await prior.body?.cancel();
        if (prior.status !== 404) throw cloudError("backup_file_changed");
      } else {
        // Only the single writer's ledger can fall back to replacement. Bind
        // the recheck to the authenticated GET, including B2's version ID.
        if (name !== ledgerObject || !beforeWrite || priorLedger?.tag !== condition) throw httpError(res.status);
        const current = await this.read(name, priorLedger.bytes.length, true);
        if (current?.tag !== condition || current.version !== priorLedger.version ||
            !current.bytes.equals(priorLedger.bytes)) throw cloudError("backup_file_changed");
      }
      settled = beforeWrite?.(bytes, false);
      if (condition !== true && !settled) throw cloudError("backup_file_changed");
      res = await this.request("PUT", name, { body: bytes });
      await res.body?.cancel();
    }
    if (![200, 201, 204].includes(res.status)) {
      if (rejected(res.status)) settled?.();
      throw httpError(res.status);
    }
    this.uploaded += bytes.length;
    const verified = await this.read(name, bytes.length);
    if (!verified?.bytes.equals(bytes)) throw cloudError("backup_file_changed");
    settled?.();
    return verified.tag;
  }

  async saveBlock(hash: string, bytes: Buffer, previousTag?: string, matches = (old: Buffer) => old.equals(bytes)) {
    // No number of 404s proves that an unversioned pre-upgrade retry
    // was the last DELETE. Never recreate such a name, even transiently.
    if (this.deletes.get(hash)?.legacy || this.legacyAliases.has(hash)) throw unsafeCleanup();
    const name = "blocks/" + hash;
    const info = await this.blockInfo(hash);
    const safe = (tag: string | null, written: number) => {
      this.checkBlock(hash, tag);
      return { tag, written };
    };
    let condition: boolean | string = info ? info.tag ?? false : true;
    if (info && (info.size === null || info.size === bytes.length)) {
      if (previousTag && previousTag === info.tag) return safe(previousTag, 0);
      const current = await this.read(name, bytes.length, true);
      if (current && matches(current.bytes)) return safe(current.tag, 0);
      condition = current ? current.tag ?? false : true;
    }
    if (info && this.deletes.has(hash)) throw unsafeCleanup();
    return safe(await this.put(name, bytes, condition), bytes.length);
  }

  async blockInfo(hash: string) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw invalid();
    const res = await this.request("HEAD", "blocks/" + hash);
    await res.body?.cancel();
    if (res.status === 404) {
      this.confirmedAbsent(hash);
      return null;
    }
    if (res.status !== 200) throw httpError(res.status);
    return { tag: strongTag(res), size: res.headers.has("content-length") ? Number(res.headers.get("content-length")) : null };
  }

  /** No collection, store descriptor, deletion ledger or arbitrary server-supplied name is removable. */
  async removeBackupObject(name: string, size: number, matches: (bytes: Buffer) => boolean,
    check?: () => Promise<void>) {
    if (!/^(?:blocks\/[a-f0-9]{64}|points\/\d{17}-[a-f0-9-]{36}-[ds]\.json)$/.test(name)) throw invalid();
    const current = await this.read(name, size);
    if (!current || current.bytes.length !== size || !matches(current.bytes)) throw cloudError("backup_file_changed");
    // A plain B2 DELETE only creates a hide marker. Never enumerate or purge
    // other versions. Address exactly the one we just authenticated.
    let query: URLSearchParams | undefined;
    if (this.s3 && this.base.hostname.endsWith(".backblazeb2.com")) {
      if (!current.version || !/^[A-Za-z0-9_-]{1,256}$/.test(current.version)) throw cloudError("backup_file_changed");
      query = new URLSearchParams({ versionId: current.version });
    }
    await check?.();
    const hash = name.startsWith("blocks/") ? name.slice(7) : undefined;
    const pending = hash ? this.deletes.get(hash) : undefined;
    const beforeSend = () => {
      if (!hash) return;
      if (pending?.legacy || this.legacyAliases.has(hash)) throw unsafeCleanup();
      // An unguarded DELETE cannot safely be repeated. A version-addressed
      // B2 retry must still target exactly the original version.
      if (pending?.tag === null && (!query || pending.version !== current.version)) throw unsafeCleanup();
      if (pending && !query && !current.tag) throw unsafeCleanup();
      const earlier = new Set(pending?.earlier);
      if (pending?.tag) earlier.add(pending.tag);
      this.recordDelete(hash, { tag: query ? null : current.tag, version: query ? current.version! : undefined, earlier: [...earlier] });
      return () => this.recordDelete(hash, pending);
    };
    const recheck = async () => {
      const next = await this.read(name, size);
      if (!next || next.tag !== current.tag || !next.bytes.equals(current.bytes) || !matches(next.bytes)) throw cloudError("backup_file_changed");
      await check?.();
    };
    const res = await this.request("DELETE", name, { headers: current.tag && !query ? { "If-Match": current.tag } : {},
      query, beforeSend, recheck });
    await res.body?.cancel();
    if (res.status !== 200 && res.status !== 204) {
      if (hash && rejected(res.status)) this.recordDelete(hash, pending);
      throw httpError(res.status);
    }
    const after = await this.request("HEAD", name);
    await after.body?.cancel();
    if (after.status !== 404) throw cloudError("backup_file_changed");
    if (hash) this.confirmedAbsent(hash);
  }

  async points(): Promise<string[]> {
    const prefix = root + "points/";
    if (this.s3) {
      const names: string[] = [];
      const query = new URLSearchParams({ "list-type": "2", prefix });
      const seen = new Set<string>();
      for (;;) {
        const res = await this.request("GET", "", { query });
        if (res.status !== 200) {
          await res.body?.cancel();
          throw httpError(res.status);
        }
        const xml = (await limited(res, 4 * 1024 * 1024)).toString("utf8");
        if (!/<\/ListBucketResult\s*>/.test(xml)) throw invalid();
        const page = [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)];
        const count = /<KeyCount>\s*(\d+)\s*<\/KeyCount>/.exec(xml);
        if (page.length !== (xml.match(/<Contents\b/g) ?? []).length || (count && Number(count[1]) !== page.length)) throw invalid();
        for (const [, key] of page) {
          if (!key?.startsWith(prefix)) throw invalid();
          if (key !== prefix) names.push(key.slice(prefix.length));
        }
        if (names.length > 100_000) throw invalid();
        if (/<IsTruncated>\s*false\s*<\/IsTruncated>/.test(xml)) return names;
        const token = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1]?.replaceAll("&amp;", "&");
        if (!token || seen.has(token) || token.length > 8192 || seen.size >= 1000 || names.length > 100_000) throw invalid();
        seen.add(token);
        query.set("continuation-token", token);
      }
    }
    return this.transfer("PROPFIND", "points/", { headers: { Depth: "1" } }, res => this.davPoints(res, prefix));
  }

  private async davPoints(res: Response, prefix: string) {
    if (res.status !== 207) {
      await res.body?.cancel();
      throw httpError(res.status);
    }
    const xml = (await this.download(res, 32 * 1024 * 1024)).toString("utf8");
    const retryAfter = res.headers.get("Retry-After");
    // Only consume the ASCII leaf names. Never dereference or join server-provided URLs.
    if (!/<\/(?:[\w.-]+:)?multistatus\s*>/i.test(xml)) throw invalid();
    const names = [];
    const responses = xml.matchAll(/<(?:[\w.-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?response\s*>/gi);
    let seen = 0;
    for (const response of responses) {
      // DAV:response's first child is its href. Properties like DAV:owner
      // have their own nested href, which is not a directory member.
      const href = /^\s*<(?:[\w.-]+:)?href\b[^>]*>([^<]+)<\/(?:[\w.-]+:)?href\s*>/i.exec(response[1]!)?.[1]?.trim();
      if (!href || ++seen > 100_001) throw invalid();
      checkDavResponse(response[1]!, retryAfter);
      if (href.endsWith("/" + prefix) || href.endsWith("/" + prefix.slice(0, -1))) continue;
      const leaf = href.split("/").pop()!;
      if (!leaf) throw invalid();
      names.push(leaf);
    }
    if (seen !== (xml.match(/<(?:[\w.-]+:)?response\b/gi) ?? []).length ||
        /<(?:[\w.-]+:)?number-of-matches-within-limits\b/i.test(xml)) throw invalid();
    return names;
  }
}
