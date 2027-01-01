import { createHash } from "node:crypto";
import { createReadStream, lstatSync, mkdtempSync, statfsSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fullSync, removeFile, replaceFile, syncDirectory } from "./file-operations.ts";

export type WeightDigest = { bytes: number; sha256: string };

// Only the pinned 0.6B export has been checked for tied embeddings. The decoder
// reads embed_tokens for both input and output. Keep the original header length
// and tensor alignment, and require the exact expected digest after repacking.
function compactHeader(header: Buffer, removed: number) {
  const info = JSON.parse(header.toString("utf8", 8));
  const [start, end] = info["thinker.lm_head.weight"].data_offsets;
  const [next, last] = info["thinker.model.embed_tokens.weight"].data_offsets;
  if (!(start >= 0 && end - start === removed && next === end && last - next === removed)) throw Error("weights layout");
  delete info["thinker.lm_head.weight"];
  for (const [key, value] of Object.entries(info)) {
    if (key === "__metadata__") continue;
    const tensor = value as { data_offsets: [number, number] };
    const [a, b] = tensor.data_offsets;
    if (a >= end) tensor.data_offsets = [a - removed, b - removed];
    else if (b > start) throw Error("weights overlap");
  }
  const json = Buffer.from(JSON.stringify(info));
  if (json.length > header.length - 8) throw Error("weights header");
  header.fill(32, 8);
  json.copy(header, 8);
  return start + header.length;
}

/** Best effort. Either the verified original or the verified compact file remains installed.
 * An open mmap keeps its original inode until that worker closes. */
export async function compactTiedWeights(file: string, source: WeightDigest, target: WeightDigest, stage?: string) {
  const dir = dirname(file);
  let work: string | undefined;
  try {
    const before = lstatSync(file);
    if (!before.isFile() || before.nlink !== 1 || before.size !== source.bytes || !lstatSync(dir).isDirectory()) return false;
    const { bavail, bsize } = statfsSync(dir);
    if (bavail * bsize < target.bytes + 128 * 1024 ** 2) return false;
    const removed = source.bytes - target.bytes;
    work = stage ?? mkdtempSync(join(dir, ".tied-"));
    const path = join(work, "weights");
    const input = await open(file, "r");
    const hash = createHash("sha256");
    try {
      const length = Buffer.alloc(8);
      if ((await input.read(length, 0, 8, 0)).bytesRead !== 8) return false;
      const n = Number(length.readBigUInt64LE());
      if (n < 1 || n > 1024 * 1024) return false;
      const header = Buffer.alloc(n + 8);
      if ((await input.read(header, 0, header.length, 0)).bytesRead !== header.length) return false;
      hash.update(header);
      const skip = compactHeader(header, removed);
      const out = await open(path, "wx", 0o600);
      try {
        await out.writeFile(header);
        const block = Buffer.allocUnsafe(1024 * 1024);
        for (let pos = header.length; pos < source.bytes;) {
          const boundary = pos < skip ? skip : pos < skip + removed ? skip + removed : source.bytes;
          const { bytesRead } = await input.read(block, 0, Math.min(block.length, boundary - pos), pos);
          if (!bytesRead) return false;
          const bytes = block.subarray(0, bytesRead);
          hash.update(bytes);
          if (pos < skip || pos >= skip + removed) await out.writeFile(bytes);
          pos += bytesRead;
        }
        if (hash.digest("hex") !== source.sha256 || (await out.stat()).size !== target.bytes) return false;
        fullSync(out.fd);
      } finally { await out.close(); }
    } finally { await input.close(); }
    const verified = createHash("sha256");
    for await (const bytes of createReadStream(path, { highWaterMark: 1024 * 1024 })) verified.update(bytes);
    if (verified.digest("hex") !== target.sha256) return false;
    const now = lstatSync(file);
    if (before.ino !== now.ino || before.dev !== now.dev || before.ctimeMs !== now.ctimeMs) return false;
    replaceFile(path, file);
    syncDirectory(dir);
    return true;
  } catch { return false; }
  finally {
    if (work && !stage) {
      try { removeFile(work, { recursive: true, force: true }); }
      catch { /* Retry stale staging on the next maintenance pass. */ }
    }
  }
}
