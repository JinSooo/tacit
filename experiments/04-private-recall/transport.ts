// Lab only. No profile, credentials, backup namespace or endpoints from Tacit.
import { AwsClient } from "aws4fetch";
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloudTarget, type CloudTarget } from "../../hub/src/backup-cloud.ts";

export const maxObject = 5 * 1024 * 1024 + 28;
export const randomID = () => randomBytes(24).toString("hex");
export const digest = (body: Buffer) => createHash("sha256").update(body).digest("hex");
export type Span = { first: number; end: number; total: number }; // end is exclusive
export type Packet = { body: Buffer; offset: number; retried?: boolean; ranged?: boolean };
export type ReadProgress = (received: number, expected: number) => void;
export interface Store {
  // Separate local, disposable state. Never place it under the served directory.
  local: string;
  readonly wholeOnly?: boolean;
  put(name: string, bytes: Buffer, signal: AbortSignal): Promise<void>;
  read(name: string, span: Span, signal: AbortSignal, progress?: ReadProgress): Promise<Packet>;
  discard(name: string, signal: AbortSignal): Promise<boolean>;
}

// Bound the caller's wait even if the underlying operation ignores abort.
// This does not prove a pending write has stopped.
export async function interruptible<T>(signal: AbortSignal, operation: () => Promise<T> | T) {
  signal.throwIfAborted();
  let cancel!: () => void;
  try {
    return await new Promise<T>((resolve, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      Promise.resolve(operation()).then(resolve, reject);
    });
  } finally { signal.removeEventListener("abort", cancel); }
}

export async function withLocalState<T>(run: (local: string) => Promise<T>) {
  const local = await mkdtemp(join(tmpdir(), "tacit-local-receipts-"));
  try { return await run(local); }
  finally { await rm(local, { recursive: true, force: true }); }
}

export async function absent(path: string) {
  try { await lstat(path); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
}

function check(name: string, { first, end, total }: Span) {
  if (!/^[a-f0-9]{48}$/.test(name) || ![first, end, total].every(Number.isSafeInteger) ||
      first < 0 || first >= end || end > total || total > maxObject) throw Error("invalid span");
}
function whole(bytes: Buffer) {
  return { first: 0, end: bytes.length, total: bytes.length };
}

// Only a disposable directory created by this process, even for the local-volume test.
export async function withFolder<T>(run: (store: Store, root: string) => Promise<T>) {
  const root = await mkdtemp(join(tmpdir(), "tacit-recall-"));
  const store: Omit<Store, "local"> = {
    wholeOnly: false,
    async discard(name, signal) {
      if (!/^[a-f0-9]{48}$/.test(name)) throw Error("invalid name");
      signal.throwIfAborted();
      const path = join(root, name);
      await rm(path, { force: true });
      return absent(path);
    },
    async put(name, bytes, signal) {
      check(name, whole(bytes));
      signal.throwIfAborted();
      const file = await open(join(root, name), "wx", 0o600);
      try {
        await file.writeFile(bytes, { signal });
        await file.sync();
      } finally { await file.close(); }
    },
    async read(name, span, signal) {
      check(name, span);
      signal.throwIfAborted();
      const file = await open(join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size !== span.total) throw Error("object changed");
        const body = Buffer.alloc(span.end - span.first);
        let at = 0;
        while (at < body.length) {
          signal.throwIfAborted();
          const { bytesRead } = await file.read(body, at, body.length - at, span.first + at);
          if (!bytesRead) throw Error("short read");
          at += bytesRead;
        }
        return { body, offset: span.first, ranged: true };
      } finally { await file.close(); }
    },
  };
  try { return await withLocalState(local => run({ ...store, local }, root)); }
  finally { await rm(root, { recursive: true, force: true }); }
}

// Accept exactly the requested slice, or a known, bounded whole object if Range was ignored.
// Do not rely on a declared size alone. Abort chunked overflow before allocating another buffer.
async function receive(response: Response, span: Span, progress?: ReadProgress): Promise<Packet> {
  const { status, headers } = response;
  const partial = status === 206;
  const expected = partial ? span.end - span.first : span.total;
  const range = "bytes " + span.first + "-" + (span.end - 1) + "/" + span.total;
  const reader = response.body?.getReader();
  if (!reader) throw Error("missing body");
  try {
    if ((partial ? headers.get("content-range") !== range : status !== 200 || headers.has("content-range")) ||
        (headers.has("content-length") && headers.get("content-length") !== String(expected)) ||
        !["identity", null].includes(headers.get("content-encoding"))) throw Error("invalid response");
    const body = Buffer.alloc(expected);
    let at = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (at + value.byteLength > expected) throw Error("oversized response");
      body.set(value, at);
      at += value.byteLength;
      if (at < expected) progress?.(at, expected);
    }
    if (at !== expected) throw Error("short response");
    return { body, offset: partial ? span.first : 0, ranged: partial };
  } finally { await reader.cancel().catch(() => {}); }
}

export function loopback(input: CloudTarget, local: string, gone: (name: string) => Promise<boolean>): Store {
  const target = cloudTarget(input);
  const base = new URL(target.endpoint);
  if (base.hostname !== "127.0.0.1" || base.protocol !== "http:" || !base.port)
    throw Error("this experiment accepts only a local test service");
  const client = target.provider === "s3" ? new AwsClient({
    accessKeyId: target.username, secretAccessKey: target.password, region: target.region, service: "s3",
  }) : null;
  if (client) base.pathname = "/" + target.bucket + "/";
  let wholeOnly: boolean | undefined;
  async function request(name: string, signal: AbortSignal, span: Span, put?: Buffer, range = true, remove = false) {
    check(name, span);
    signal.throwIfAborted();
    const headers: Record<string, string> = { "accept-encoding": "identity" };
    if (!put && range) headers.range = "bytes=" + span.first + "-" + (span.end - 1);
    if (client) headers["x-amz-content-sha256"] = digest(put ?? Buffer.alloc(0));
    else headers.authorization = "Basic " + Buffer.from(target.username + ":" + target.password).toString("base64");
    const url = new URL(name, base);
    const init = { method: remove ? "DELETE" : put ? "PUT" : "GET", headers, body: put && new Uint8Array(put) };
    const signed = client ? await client.sign(url, init) : new Request(url, init);
    return fetch(signed, { signal, redirect: "manual" });
  }
  return {
    local,
    get wholeOnly() { return wholeOnly; },
    async discard(name, signal) {
      const response = await request(name, signal, { first: 0, end: 1, total: 1 }, undefined, false, true);
      await response.body?.cancel();
      // A provider's 404 alone is not proof. Only the disposable test owner
      // can account for in-flight writes and all versions.
      return [200, 204, 404].includes(response.status) && await gone(name);
    },
    async put(name, bytes, signal) {
      const response = await request(name, signal, whole(bytes), bytes);
      await response.body?.cancel();
      if (![200, 201, 204].includes(response.status)) throw Error("upload failed");
    },
    async read(name, span, signal, progress) {
      const all = { first: 0, end: span.total, total: span.total };
      if (wholeOnly) {
        check(name, span);
        return receive(await request(name, signal, all, undefined, false), all, progress);
      }
      const response = await request(name, signal, span);
      // Some S3-compatible servers return a slice labelled 200. Discard it.
      // Retry once without Range and require the entire known object and digest.
      if (response.status === 200 && response.headers.has("content-range")) {
        await response.body?.cancel();
        const packet = await receive(await request(name, signal, all, undefined, false), all, progress);
        wholeOnly = true;
        return { ...packet, retried: true };
      }
      const packet = await receive(response, span, progress);
      if (span.end - span.first !== span.total) wholeOnly = response.status === 200;
      return packet;
    },
  };
}
