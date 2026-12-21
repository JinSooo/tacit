import { AwsClient } from "aws4fetch";
import { createHash } from "node:crypto";

/** Private, user-selected storage. The only object names come from the backup writer. */
export type CloudTarget = {
  provider: "s3" | "webdav"; endpoint: string; username: string; password: string;
  bucket?: string; region?: string;
};
type CloudError = "backup_cloud_config" | "backup_cloud_access" | "backup_cloud_quota" |
  "backup_cloud_network" | "backup_file_changed" | "backup_file_missing" | "backup_bundle_invalid";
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
const invalid = () => cloudError("backup_bundle_invalid");
function httpError(status: number) {
  if (status === 401 || status === 403) return cloudError("backup_cloud_access");
  if (status === 507 || status === 413) return cloudError("backup_cloud_quota");
  if (status === 404 || status === 405 || (status >= 300 && status < 400)) return cloudError("backup_cloud_config");
  return cloudError("backup_cloud_network");
}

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

export class CloudStorage {
  private readonly s3?: AwsClient;
  private readonly authorization?: string;
  private readonly base: URL;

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
      this.authorization = "Basic " + Buffer.from(target.username + ":" + target.password).toString("base64");
    }
  }

  private async request(method: "GET" | "HEAD" | "PUT" | "MKCOL" | "PROPFIND", name: string,
    body?: Buffer, headers: Record<string, string> = {}, list?: URLSearchParams) {
    const url = new URL(list ? "" : root + name, this.base);
    if (list) url.search = list.toString();
    if (this.authorization) headers.Authorization = this.authorization;
    try {
      // Sign the exact destination, including the listing query. Do not send
      // credentials to a redirect target, even on the same host.
      if (this.s3) headers["x-amz-content-sha256"] = createHash("sha256").update(body ?? "").digest("hex");
      const init: RequestInit = { method, headers, body: body && new Uint8Array(body) };
      const request = this.s3 ? await this.s3.sign(url, init) : new Request(url, init);
      return await fetch(request, { redirect: "manual", signal: AbortSignal.timeout(60_000) });
    } catch { throw cloudError("backup_cloud_network"); }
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

  private async read(name: string, limit: number, optional = false) {
    const res = await this.request("GET", name);
    if (res.status === 200) return { bytes: await limited(res, limit), tag: strongTag(res) };
    await res.body?.cancel();
    if (res.status === 404) {
      if (optional) return null;
      throw cloudError("backup_file_missing");
    }
    throw httpError(res.status);
  }

  async put(name: string, bytes: Buffer, create = false) {
    const res = await this.request("PUT", name, bytes, create ? { "If-None-Match": "*" } : {});
    await res.body?.cancel();
    if (!res.ok) throw httpError(res.status);
    const verified = await this.read(name, bytes.length);
    if (!verified?.bytes.equals(bytes)) throw cloudError("backup_file_changed");
    return verified.tag;
  }

  async saveBlock(hash: string, bytes: Buffer, previousTag?: string, matches = (old: Buffer) => old.equals(bytes)) {
    const name = "blocks/" + hash;
    const res = await this.request("HEAD", name);
    await res.body?.cancel();
    if (res.status !== 200 && res.status !== 404) throw httpError(res.status);
    if (res.status === 200 && (!res.headers.has("content-length") || Number(res.headers.get("content-length")) === bytes.length)) {
      if (previousTag && previousTag === strongTag(res)) return { tag: previousTag, written: 0 };
      const current = await this.read(name, bytes.length, true);
      if (current && matches(current.bytes)) return { tag: current.tag, written: 0 };
    }
    return { tag: await this.put(name, bytes), written: bytes.length };
  }

  async points(): Promise<string[]> {
    const prefix = root + "points/";
    if (this.s3) {
      const names: string[] = [];
      const query = new URLSearchParams({ "list-type": "2", prefix });
      const seen = new Set<string>();
      for (;;) {
        const res = await this.request("GET", "", undefined, {}, query);
        if (res.status !== 200) {
          await res.body?.cancel();
          throw httpError(res.status);
        }
        const xml = (await limited(res, 4 * 1024 * 1024)).toString("utf8");
        if (!/<\/ListBucketResult\s*>/.test(xml)) throw invalid();
        for (const [, key] of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) {
          if (key?.startsWith(prefix)) names.push(key.slice(prefix.length));
        }
        if (/<IsTruncated>\s*false\s*<\/IsTruncated>/.test(xml)) return names;
        const token = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1]?.replaceAll("&amp;", "&");
        if (!token || seen.has(token) || token.length > 8192 || seen.size >= 1000 || names.length > 100_000) throw invalid();
        seen.add(token);
        query.set("continuation-token", token);
      }
    }
    const res = await this.request("PROPFIND", "points/", undefined, { Depth: "1" });
    if (res.status !== 207) {
      await res.body?.cancel();
      throw httpError(res.status);
    }
    const xml = (await limited(res, 32 * 1024 * 1024)).toString("utf8");
    // Only consume the ASCII leaf names. Never dereference or join server-provided URLs.
    if (!/<\/(?:[\w.-]+:)?multistatus\s*>/i.test(xml)) throw invalid();
    const names = [];
    for (const match of xml.matchAll(/<(?:[\w.-]+:)?href\b[^>]*>([^<]+)<\/(?:[\w.-]+:)?href\s*>/gi)) {
      names.push(match[1]!.trim().split("/").pop()!);
    }
    return names;
  }
}
