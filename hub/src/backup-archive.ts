import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, read as readFd, readSync, realpathSync, writeFileSync, type Stats } from "node:fs";
import { join, parse } from "node:path";
import { promisify } from "node:util";
import { backupError } from "./backup.ts";
import { fullSync, removeFile, replaceFile, syncDirectory } from "./file-operations.ts";

// One desktop snapshot, not a general-purpose filesystem archive. Store only
// ciphertext in the body. The existing authenticated point fixes block order,
// sizes, hashes and the media index. No names are taken from an archive header.
const magic = Buffer.from("Tacit/desktop/1\n", "ascii");
const trailerSize = 4 + magic.length;
const indexLimit = 128 * 1024 * 1024;
const invalid = () => backupError("backup_bundle_invalid");
const changed = () => backupError("backup_file_changed");
const readAsync = promisify(readFd);

function sameFile(before: Stats, after: Stats) {
  if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw changed();
}

function ownsFile(created: Stats, file: Stats) {
  return file.isFile() && file.nlink === 1 && created.dev === file.dev && created.ino === file.ino &&
    created.birthtimeMs === file.birthtimeMs;
}

// A sync client can set its own extended attributes while we hold the
// file. A ctime change alone is a reason to re-read, never proof of equality.
export function sameStagedFile(before: Stats, file: Stats) {
  return ownsFile(before, file) && before.size === file.size && before.mtimeMs === file.mtimeMs &&
    before.mode === file.mode && before.uid === file.uid && before.gid === file.gid;
}

type Range = { at: number; length: number };

function verifyContents(fd: number, ranges: Range[], expected: Buffer) {
  const check = createHash("sha256");
  const buffer = Buffer.allocUnsafe(Math.min(ranges.reduce((max, r) => Math.max(max, r.length), 0), 1024 * 1024));
  for (const { at, length } of ranges) {
    for (let offset = 0; offset < length;) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, length - offset), at + offset);
      if (!count) throw changed();
      check.update(buffer.subarray(0, count));
      offset += count;
    }
  }
  if (!expected.equals(check.digest())) throw changed();
}

// A cloud placeholder may download the footer first and the selected audio
// later. Only track ranges on partially allocated files. If more blocks appear,
// verify every byte already used without fetching any of the unrequested ones.
function openInput(path: string, initial: Stats) {
  let before = initial;
  const ranges: Range[] = [];
  const hash = initial.blocks * 512 < initial.size ? createHash("sha256") : null;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const check = () => {
    const file = fstatSync(fd);
    if (hash && file.blocks > before.blocks && sameStagedFile(before, file)) {
      verifyContents(fd, ranges, hash.copy().digest());
      sameFile(file, fstatSync(fd));
      before = file;
    } else sameFile(before, file);
    sameFile(before, lstatSync(path));
  };
  const remember = (at: number, result: Buffer) => {
    if (hash) {
      hash.update(result);
      const length = result.length;
      const last = ranges.at(-1);
      if (last && last.at + last.length === at) last.length += length;
      else ranges.push({ at, length });
    }
    return result;
  };
  const read = (at: number, length: number) => {
    const result = Buffer.allocUnsafe(length);
    for (let n = 0; n < length;) {
      const count = readSync(fd, result, n, length - n, at + n);
      if (!count) throw changed();
      n += count;
    }
    return remember(at, result);
  };
  const block = async () => {
    if (!hash) return read(0, initial.size);
    const bytes = Buffer.allocUnsafe(initial.size);
    for (let n = 0; n < bytes.length;) {
      const { bytesRead } = await readAsync(fd, bytes, n, bytes.length - n, n);
      if (!bytesRead) throw changed();
      n += bytesRead;
    }
    return remember(0, bytes);
  };
  try { check(); }
  catch (error) { closeSync(fd); throw error; }
  return { size: initial.size, check, read, block, close: () => closeSync(fd) };
}

function openRegular(path: string, limit: number) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) throw backupError("backup_file_missing");
  if (!stat.isFile() || !Number.isSafeInteger(stat.size) || stat.size < 0 || stat.size > limit) throw invalid();
  return openInput(path, stat);
}

export function readRegular(path: string, limit: number): Buffer {
  const input = openRegular(path, limit);
  try {
    const bytes = input.read(0, input.size);
    input.check();
    return bytes;
  } finally { input.close(); }
}

export async function readBackupBlock(path: string, limit: number) {
  const input = openRegular(path, limit);
  try {
    const bytes = await input.block();
    input.check();
    return bytes;
  } finally { input.close(); }
}

export function openArchive(path: string) {
  const before = lstatSync(path);
  if (!before.isFile() || !Number.isSafeInteger(before.size) || before.size <= trailerSize) throw invalid();
  const input = openInput(path, before);
  const read = (at: number, length: number) => {
    if (!Number.isSafeInteger(at) || !Number.isSafeInteger(length) || length <= 0 || length > indexLimit ||
        at < 0 || at > before.size - length) throw invalid();
    return input.read(at, length);
  };
  try {
    const trailer = read(before.size - trailerSize, trailerSize);
    if (!magic.equals(trailer.subarray(4))) throw invalid();
    const length = trailer.readUInt32LE();
    const bodyLength = before.size - trailerSize - length;
    if (bodyLength <= 0) throw invalid();
    let index: unknown;
    try { index = JSON.parse(read(bodyLength, length).toString("utf8")); }
    catch { throw invalid(); }
    input.check();
    return { index, bodyLength, read, check: input.check, close: input.close };
  } catch (error) { input.close(); throw error; }
}

export type Archive = ReturnType<typeof openArchive>;

// A sync client can upload a hidden .part before its writer closes it. Keep
// unfinished ciphertext private when a rename into the destination is possible.
// A separate volume still needs a sibling for atomic publication.
export function backupStageDirectory(destination: string, work?: string) {
  if (!work) return destination;
  const local = realpathSync(work);
  if (process.platform === "win32" && parse(local).root.toLowerCase() !== parse(destination).root.toLowerCase()) return destination;
  return lstatSync(local).dev === lstatSync(destination).dev ? local : destination;
}

export function writeArchive(parent: string, prepare: (append: (data: Buffer) => void) => {
  index: unknown; beforePublish: () => void;
}, guard: (publish: () => void) => void = publish => publish(), work?: string) {
  const id = randomUUID();
  const date = new Date().toISOString().slice(0, 10);
  const path = join(parent, "Tacit-" + date + "-" + id.slice(0, 12) + ".tacit-backup");
  const stage = backupStageDirectory(parent, work);
  const temp = join(stage, ".tacit-" + id + ".part");
  const fd = openSync(temp, "wx+", 0o600);
  let created: Stats | undefined;
  let published = false;
  try {
    let size = 0;
    let before: Stats;
    let expected: Buffer;
    let verify: () => void;
    try {
      created = fstatSync(fd);
      const hash = createHash("sha256");
      const append = (data: Buffer) => {
        writeFileSync(fd, data);
        hash.update(data);
        size += data.length;
      };
      const prepared = prepare(append);
      verify = prepared.beforePublish;
      const json = Buffer.from(JSON.stringify(prepared.index));
      if (json.length > indexLimit) throw invalid();
      const trailer = Buffer.alloc(trailerSize);
      trailer.writeUInt32LE(json.length);
      magic.copy(trailer, 4);
      append(json);
      append(trailer);
      fullSync(fd);
      before = fstatSync(fd);
      if (before.size !== size || !ownsFile(created, before)) throw changed();
      expected = hash.digest();
      verifyContents(fd, [{ at: 0, length: size }], expected);
    } finally { closeSync(fd); }
    let recheck = false;
    const publish = () => {
      verify();
      const file = lstatSync(temp);
      if (!sameStagedFile(before, file)) throw changed();
      if (before.ctimeMs !== file.ctimeMs) { recheck = true; return; }
      if (lstatSync(path, { throwIfNoEntry: false })) throw changed();
      replaceFile(temp, path);
      published = true;
    };
    guard(publish);
    if (!published && recheck) {
      // Never hold the history writer while hashing a large archive. Re-enter
      // the guard afterwards to check for a withdrawal during the read.
      const input = openSync(temp, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const reopened = fstatSync(input);
        if (!sameStagedFile(before, reopened)) throw changed();
        verifyContents(input, [{ at: 0, length: size }], expected);
        sameFile(reopened, fstatSync(input));
        before = reopened;
      } finally { closeSync(input); }
      guard(publish);
    }
    if (!published) throw changed();
    syncDirectory(parent);
    if (stage !== parent) syncDirectory(stage);
    return { path, written_bytes: size };
  } finally {
    if (!published && created) {
      const remaining = lstatSync(temp, { throwIfNoEntry: false });
      if (remaining && ownsFile(created, remaining)) removeFile(temp, { force: true });
    }
  }
}
