import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { recordingFile, validSlot, type writeRecordings } from "./linked-archive.ts";

export type Message = Record<string, unknown>;
export type Send = (request: Message) => Promise<Message>;
export type FileReceipt = { bytes: number; tag: string };
type Pack = ReturnType<typeof writeRecordings>;
const failed = () => new Error("backup_failed");
const chunkBytes = 524288;

async function readPack(pack: Pack, chunk?: (offset: number, data: Buffer) => Promise<void>) {
  const fd = openSync(pack.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd), bytes = pack.written_bytes;
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== bytes) throw failed();
    const hash = createHash("sha256"), buffer = Buffer.allocUnsafe(chunkBytes);
    let offset = 0;
    while (offset < bytes) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, bytes - offset), offset);
      if (!count) throw failed();
      const data = buffer.subarray(0, count);
      hash.update(data);
      if (chunk) await chunk(offset, data);
      offset += count;
    }
    const end = fstatSync(fd);
    if (end.mtimeMs !== stat.mtimeMs || end.ctimeMs !== stat.ctimeMs || end.size !== bytes) throw failed();
    return hash.digest("hex");
  } finally { closeSync(fd); }
}

export async function uploadLinked(pack: Pack, slot: string, revision: string, send: Send,
  archive?: { name: string; beforeFinish(receipt: FileReceipt): void }) {
  const { written_bytes: bytes, recordings, pending } = pack;
  const prefix = archive ? "archive-" : "";
  const expected = archive && await readPack(pack);
  pack.check();
  const begin = await send({ action: prefix + "begin", slot, revision,
    ...(archive ? { name: archive.name, bytes, sha256: expected, create: true } : {}) });
  if (!validSlot(begin.upload)) throw failed();
  const upload = begin.upload;
  let finished = false;
  try {
    if (begin.chunk_bytes !== chunkBytes) throw failed();
    const sha256 = await readPack(pack, async (offset, data) => {
      if (archive) pack.check();
      const { next } = await send({ action: prefix + "chunk", slot, upload, offset, data: data.toString("base64url") });
      if (next !== offset + data.length) throw failed();
    });
    if (archive) {
      if (sha256 !== expected) throw failed();
      // The receiver may publish even if its acknowledgement never gets here.
      // Make the exact ciphertext verifiable before allowing publication.
      archive.beforeFinish({ bytes, tag: sha256 });
    }
    pack.check();
    const receipt = await send({ action: prefix + "finish", slot, upload, revision, bytes, sha256,
      ...(!archive ? { recordings, pending } : {}) });
    if (receipt.bytes !== bytes) throw failed();
    if (archive) {
      if (receipt.tag !== sha256) throw failed();
    } else if (receipt.slot !== slot || receipt.sha256 !== sha256 || receipt.file !== recordingFile(slot) ||
        typeof receipt.last !== "string" || !Number.isFinite(Date.parse(receipt.last)) ||
        new Date(receipt.last).toISOString() !== receipt.last || receipt.recordings !== recordings || receipt.pending !== pending) {
      throw failed();
    }
    finished = true;
    return { last: receipt.last as string | undefined, bytes, tag: sha256 };
  } finally {
    if (!finished) try { await send({ action: prefix + "abort", slot, upload }); } catch {}
  }
}
