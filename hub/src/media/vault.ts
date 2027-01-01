import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fullSync, isSafeWindowsChild, removeFile, syncDirectory } from "../file-operations.ts";
import { CHUNK, recordId } from "./types.ts";

export type Original = { blob: string; size: number; mime: string };
const overhead = 12 + 16;
const storedSize = (size: number) => size + Math.ceil(size / CHUNK) * overhead;
function fileStamp(fd: number) {
  const { dev, ino, ctimeNs, mtimeNs } = fstatSync(fd, { bigint:true });
  return [dev, ino, ctimeNs, mtimeNs].join(":");
}

// Files never contain a name, digest, or plaintext header. A random blob id separates
// retries. Each block authenticates its position and the length of the whole original.
export class MediaVault {
  readonly directory: string;
  readonly #key: Buffer;
  readonly #namespace: Buffer;
  readonly #checks = new Map<string,{stamp:string; readable:boolean}>();
  constructor(root: string, key: string, libraryNamespace: Buffer) {
    this.directory = join(root, "imported-media");
    this.#key = createHmac("sha256", key).update("tacit.media.v1").digest();
    this.#namespace = libraryNamespace;
  }

  identity(scope: string) {
    return createHmac("sha256", this.#namespace).update("identity\0" + scope + "\0");
  }

  private encryptionKey(id: string) {
    return createHmac("sha256", this.#key).update("original\0" + id).digest();
  }

  private path(id: string, create = false) {
    if (!recordId.test(id)) throw new Error("bad_original");
    const dir = this.directory;
    if (create && !lstatSync(dir, { throwIfNoEntry: false })) {
      mkdirSync(dir, { mode: 0o700 });
      syncDirectory(dirname(dir));
    }
    if (!lstatSync(dir).isDirectory() || process.platform === "win32" && !isSafeWindowsChild(dirname(dir), dir))
      throw new Error("unsafe_media_directory");
    return join(dir, id + ".tmedia");
  }

  private open(id: string, flags: number, expected: number) {
    const path = this.path(id, !!(flags & constants.O_CREAT));
    if (!(flags & constants.O_CREAT)) {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.nlink !== 1 || process.platform === "win32" && !isSafeWindowsChild(this.directory, path))
        throw new Error("unsafe_media_file");
    }
    const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size !== expected) throw new Error("original_changed");
      return fd;
    } catch (error) { closeSync(fd); throw error; }
  }

  write({ blob, size }: Original, offset: number, data: Buffer) {
    if (offset % CHUNK || offset >= size || data.length !== Math.min(CHUNK, size - offset)) throw new Error("bad_chunk");
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.encryptionKey(blob), iv);
    cipher.setAAD(Buffer.from([size,offset].join(":")));
    const ciphertext = Buffer.concat([iv, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
    const flags = constants.O_WRONLY | (offset === 0 ? constants.O_CREAT | constants.O_EXCL : constants.O_APPEND);
    const fd = this.open(blob, flags, storedSize(offset));
    const complete = offset + data.length === size;
    try {
      writeFileSync(fd, ciphertext);
      if (complete) fullSync(fd);
    } finally { closeSync(fd); }
    if (complete) syncDirectory(this.directory);
  }

  private remember(blob:string, stamp:string, readable:boolean) {
    if (this.#checks.size >= 512 && !this.#checks.has(blob)) this.#checks.delete(this.#checks.keys().next().value!);
    this.#checks.set(blob,{stamp,readable});
  }

  private block(fd: number, { blob, size }: Original, index: number) {
    const offset = index * CHUNK;
    const block = Buffer.allocUnsafe(Math.min(CHUNK, size - offset) + overhead);
    for (let n = 0; n < block.length;) {
      const read = readSync(fd, block, n, block.length - n, index * (CHUNK + overhead) + n);
      if (!read) throw new Error("original_truncated");
      n += read;
    }
    const decipher = createDecipheriv("aes-256-gcm", this.encryptionKey(blob), block.subarray(0,12));
    decipher.setAAD(Buffer.from([size,offset].join(":")));
    decipher.setAuthTag(block.subarray(-16));
    const data = decipher.update(block.subarray(12,-16));
    try { decipher.final(); }
    catch (error) {
      // A later block can fail during playback. Allow reselection to repair
      // that copy, without caching transient filesystem errors or plaintext.
      this.remember(blob, fileStamp(fd), false);
      throw error;
    }
    return data;
  }

  available(file: Original) {
    try {
      // A transfer of the whole data directory may leave a correctly sized
      // file encrypted by the old computer. Confirm this vault can open it
      // before advertising it or discarding a newly supplied replacement.
      const fd = this.open(file.blob, constants.O_RDONLY, storedSize(file.size));
      try {
        const stamp = fileStamp(fd);
        const check = this.#checks.get(file.blob);
        if (check?.stamp === stamp) return check.readable;
        this.block(fd, file, 0);
        this.remember(file.blob, stamp, true);
        return true;
      } finally { closeSync(fd); }
    } catch { return false; }
  }

  remove(id: string) {
    this.#checks.delete(id);
    if (!lstatSync(this.directory, { throwIfNoEntry: false })) return;
    const path = this.path(id);
    removeFile(path, { force: true });
    syncDirectory(this.directory);
  }

  response(file: Original, request: Request) {
    const { size, mime } = file;
    const headers = new Headers({ "Content-Type": mime, "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff", "Accept-Ranges": "bytes", "Content-Security-Policy": "default-src 'none'" });
    if (!this.available(file)) return new Response(null, { status: 404 });
    const range = request.headers.get("Range");
    let start = 0, end = size - 1;
    if (range !== null) {
      const match = /^bytes=(\d*)-(\d*)$/i.exec(range);
      if (match) {
        start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
        if (match[1] && match[2]) end = Math.min(end, Number(match[2]));
      }
      if (!match || start > end || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
        headers.set("Content-Range", "bytes */" + size);
        return new Response(null, { status: 416, headers });
      }
      headers.set("Content-Range", "bytes " + start + "-" + end + "/" + size);
    }
    headers.set("Content-Length", String(end - start + 1));
    const body = request.method === "HEAD" ? null : new ReadableStream<Uint8Array>({
      pull: controller => {
        try {
          const index = Math.floor(start / CHUNK);
          const fd = this.open(file.blob, constants.O_RDONLY, storedSize(size));
          try {
            const block = this.block(fd, file, index);
            const next = Math.min(end + 1, (index + 1) * CHUNK);
            controller.enqueue(block.subarray(start % CHUNK, next - index * CHUNK));
            start = next;
          } finally { closeSync(fd); }
          if (start > end) controller.close();
        } catch { controller.error(new Error("original_unavailable")); }
      },
    });
    return new Response(body, { status: range === null ? 200 : 206, headers });
  }
}
