import { Database } from "bun:sqlite";
import { createHash, createHmac } from "node:crypto";
import { constants, lstatSync, type Stats } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { sameStagedFile } from "./backup-archive.ts";
import { WireError } from "./devices/envelope.ts";
import { isSafeWindowsChild } from "./file-operations.ts";

export const chunkBytes = 512 * 1024;
export const maxBytes = 64 * 1024 ** 3 + 24 * 1024 ** 2;
export const conflict = () => new WireError(409, "备份位置或文件已变化，请重新确认");
export const invalid = () => new WireError(400, "备份传输参数无效");
export const unavailable = () => new WireError(503, "请检查主电脑的网盘文件夹");
export const validHash = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

export function objectLimit(name: string, computer: boolean) {
  if (computer) {
    if (!/^[a-f0-9]{64}\.tacit-backup$/.test(name)) throw invalid();
    return maxBytes;
  }
  const type = /^tacit-phone-v1-[a-f0-9]{32}-(?:index|(point|lines|pcm|text)-[a-f0-9]{64})$/.exec(name);
  if (!type) throw invalid();
  return (type[1] === "text" || type[1] === "pcm" ? 1 : 16) * 1024 ** 2 + 28;
}

export function same(a: Stats, b?: Stats) {
  return b && sameStagedFile(a, b) && a.ctimeMs === b.ctimeMs;
}

export type ObjectWrite = {
  name: string; session: string; bytes: number; sha256: string; previous?: Stats;
};
type Checked = {
  path: string; slot: string; session: string; stamp: Stats; tag: string; offset?: number; data?: string;
};

// The directory is mutable by a sync client. A valid-looking name alone must
// never turn a paired phone into a file reader. Both columns are keyed digests,
// not object names, device IDs or recovery secrets. Restoring the original
// files offline does not depend on this installation or its receipts.
export class DriveObjects {
  private db?: Database;
  private readonly ready = new WeakMap<object, Checked>();
  private readonly reading = new Map<string, object>();
  private last?: { path: string; slot: string; session: string; stamp: Stats; tag: string };

  constructor(private readonly work: string, private readonly key: string) {}

  private database() {
    if (this.db) return this.db;
    const path = join(this.work, "backup-device-objects.db");
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      const file = path + suffix;
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.nlink !== 1 ||
          (process.platform === "win32" && !isSafeWindowsChild(this.work, file)))) throw conflict();
    }
    const db = new Database(path);
    try {
      db.exec("CREATE TABLE IF NOT EXISTS receipts (id BLOB PRIMARY KEY, mark BLOB NOT NULL) WITHOUT ROWID");
      return this.db = db;
    } catch (error) { db.close(); throw error; }
  }

  private digest(slot: string, name: string, tag?: string) {
    return createHmac("sha256", this.key).update(JSON.stringify(["drive-object/v1", slot, name, tag])).digest();
  }

  record(slot: string, name: string, tag: string) {
    this.database().query("INSERT OR REPLACE INTO receipts VALUES (?,?)").run(this.digest(slot, name), this.digest(slot, name, tag));
  }

  has(slot: string, name: string, tag?: string) {
    const row = this.database().query<{ mark: Uint8Array }, [Buffer]>("SELECT mark FROM receipts WHERE id=?").get(this.digest(slot, name));
    return !!row && (tag === undefined || this.digest(slot, name, tag).equals(row.mark));
  }

  stop() {
    this.reading.clear();
    this.last = undefined;
    this.db?.close();
    this.db = undefined;
  }

  cancel(slot: string) {
    this.reading.delete(slot);
    if (this.last?.slot === slot) this.last = undefined;
  }

  // Read outside the history writer. The caller dispatches the same request
  // once more with fresh pairing, target, proof and filesystem checks.
  inspect(request: object, slot: string, session: string, path: string, name: string, stamp: Stats, offset?: number) {
    const result = this.ready.get(request);
    if (result) {
      this.ready.delete(request);
      if (result.slot !== slot || result.session !== session || result.path !== path || result.offset !== offset ||
          !same(result.stamp, stamp)) throw conflict();
      if (!this.has(slot, name, result.tag)) {
        // Only an immutable phone audio block, read in full against a
        // known local receipt, can be classified as corrupt. A stale
        // session, an unowned file or a competing writer stays a conflict.
        if (offset === undefined && name.includes("-pcm-") && this.has(slot, name)) {
          throw new WireError(422, "录音块与接收时不一致");
        }
        throw conflict();
      }
      return result;
    }
    if (!this.has(slot, name)) throw conflict();
    return async () => {
      if (this.reading.has(slot)) throw conflict();
      this.reading.set(slot, request);
      try {
        const current = () => {
          if (this.reading.get(slot) !== request) throw conflict();
        };
        const input = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          current();
          if (!same(stamp, await input.stat())) throw conflict();
          const page = Buffer.allocUnsafe(Math.min(chunkBytes, stamp.size));
          const read = async (pos: number) => {
            const length = Math.min(page.length, stamp.size - pos);
            for (let done = 0; done < length;) {
              current();
              const { bytesRead } = await input.read(page, done, length - done, pos + done);
              if (!bytesRead) throw conflict();
              done += bytesRead;
            }
            return page.subarray(0, length);
          };
          let tag: string, data: string | undefined;
          const prior = this.last;
          if (offset && prior?.path === path && prior.slot === slot && prior.session === session && same(prior.stamp, stamp)) {
            tag = prior.tag;
            data = (await read(offset)).toString("base64url");
          } else {
            const digest = createHash("sha256");
            for (let pos = 0; pos < stamp.size; pos += page.length) {
              const bytes = await read(pos);
              digest.update(bytes);
              if (offset === pos) data = bytes.toString("base64url");
            }
            tag = digest.digest("hex");
          }
          if (!same(stamp, await input.stat())) throw conflict();
          current();
          if (offset !== undefined) this.last = { slot, session, path, stamp, tag };
          this.ready.set(request, { slot, session, path, stamp, tag, offset, data });
        } finally { await input.close(); }
      } catch (error) {
        if (error instanceof WireError) throw error;
        throw unavailable();
      } finally { if (this.reading.get(slot) === request) this.reading.delete(slot); }
    };
  }
}
