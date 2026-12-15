// Read a Chromium origin in place. Opening LevelDB normally takes an exclusive
// lock and may repair/write files. Do not take that lock or make plaintext copies.
// Layout: https://github.com/google/leveldb/tree/main/doc
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { revision } from "./desktop.ts";

export class Bytes {
  pos = 0;
  constructor(readonly data: Buffer) {}
  get left() { return this.data.length - this.pos; }
  take(n: number) {
    if (!Number.isSafeInteger(n) || n < 0 || n > this.left) throw new RangeError();
    this.pos += n;
    return this.data.subarray(this.pos - n, this.pos);
  }
  byte() { return this.data.readUInt8(this.pos++); }
  uint(n: number) {
    const bytes = this.take(n);
    let v = 0;
    for (let i = n - 1; i >= 0; i--) v = v * 256 + bytes[i];
    if (!Number.isSafeInteger(v)) throw new RangeError();
    return v;
  }
  varint() {
    let v = 0;
    for (let scale = 1; scale <= 2 ** 49; scale *= 128) {
      const byte = this.byte();
      v += scale * (byte & 127);
      if (byte < 128 && Number.isSafeInteger(v)) return v;
    }
    throw new RangeError();
  }
  field() { return this.take(this.varint()); }
}

const MiB = 1024 * 1024;
export function snappy(bytes: Bytes) {
  const size = bytes.varint();
  if (size > 32 * MiB) throw new RangeError();
  const data = Buffer.alloc(size);
  let pos = 0;
  while (bytes.left > 0) {
    const tag = bytes.byte(), type = tag & 3, len = tag >> 2;
    if (!type) {
      const n = 1 + (len < 60 ? len : bytes.uint(len - 59));
      if (pos + n > size) throw new RangeError();
      bytes.take(n).copy(data, pos);
      pos += n;
    } else {
      const n = type === 1 ? 4 + (len & 7) : 1 + len;
      const distance = type === 1 ? ((tag & 224) << 3) + bytes.byte() : bytes.uint(type === 2 ? 2 : 4);
      if (!distance || distance > pos || pos + n > size) throw new RangeError();
      for (let end = pos + n; pos < end; pos++) data[pos] = data[pos - distance];
    }
  }
  if (pos !== size) throw new RangeError();
  return data;
}

const crc32c = Uint32Array.from({ length: 256 }, (_, v) => {
  for (let i = 0; i < 8; i++) v = (v >>> 1) ^ (v & 1 ? 0x82f63b78 : 0);
  return v;
});

function check(data: Buffer, checksum: number) {
  let crc = -1;
  for (let i = 0; i < data.length; i++) crc = crc32c[(crc ^ data[i]) & 255] ^ (crc >>> 8);
  crc = ~crc;
  if ((((crc >>> 15 | crc << 17) + 0xa282ead8) >>> 0) !== checksum) throw new Error("Incomplete LevelDB block");
}

// Both the manifest and database log use checksummed fragments in 32 KiB blocks.
function* log(data: Buffer) {
  const pieces: Buffer[] = [];
  for (let pos = 0; pos < data.length;) {
    const remaining = 32768 - pos % 32768;
    if (remaining < 7) { pos += remaining; continue; }
    const length = data.readUInt16LE(pos + 4), type = data.readUInt8(pos + 6);
    if (length + 7 > remaining || pos + length + 7 > data.length) throw new RangeError();
    check(data.subarray(pos + 6, pos + 7 + length), data.readUInt32LE(pos));
    if (type < 1 || type > 4 || (type <= 2) !== (pieces.length === 0)) throw new SyntaxError();
    pieces.push(data.subarray(pos + 7, pos + 7 + length));
    if (type === 1 || type === 4) {
      yield new Bytes(type === 1 ? pieces[0] : Buffer.concat(pieces));
      pieces.length = 0;
    }
    pos += length + 7;
  }
  if (pieces.length) throw new RangeError();
}

function manifest(data: Buffer) {
  const tables = new Set<number>();
  let current = 0, previous = 0;
  for (const edit of log(data)) while (edit.left) {
    switch (edit.byte()) {
      case 1: edit.field(); break; // comparator
      case 2: current = edit.varint(); break;
      case 3: case 4: edit.varint(); break; // next file, last sequence
      case 5: edit.varint(); edit.field(); break; // compact pointer
      case 6: edit.varint(); tables.delete(edit.varint()); break;
      case 7:
        edit.varint(); tables.add(edit.varint()); edit.varint();
        edit.field(); edit.field();
        break;
      case 9: previous = edit.varint(); break;
      default: throw new SyntaxError();
    }
  }
  if (!current) throw new RangeError();
  return { current, previous, tables };
}

function* entries(data: Buffer) {
  const count = data.readUInt32LE(data.length - 4);
  if (!count || 4 * (count + 1) > data.length) throw new SyntaxError();
  const bytes = new Bytes(data.subarray(0, data.length - 4 * (count + 1)));
  let key: Buffer = Buffer.alloc(0);
  while (bytes.left > 0) {
    const shared = bytes.varint(), extra = bytes.varint(), length = bytes.varint();
    if (shared > key.length || shared + extra > MiB) throw new SyntaxError();
    key = Buffer.concat([key.subarray(0, shared), bytes.take(extra)]);
    yield { key, value: bytes.take(length) };
  }
}

interface Entry { key: Buffer; value?: Buffer; seq: bigint }
const relevant = /^(?:CURRENT|MANIFEST-\d+|\d+\.(?:log|ldb|sst))$/;
export function levelRevision(dir: string) {
  const hash = createHash("sha256");
  for (const name of fs.readdirSync(dir).filter(n => relevant.test(n)).sort()) {
    hash.update(name + ":" + revision(path.join(dir, name)) + "\n");
  }
  return hash.digest("hex");
}

// Only live keys in the currently selected manifest. A tombstone beats every
// earlier copy, even if that copy is still present in an older sorted table.
export function liveEntries(dir: string) {
  const latest = new Map<string, Entry>();
  let budget = 192 * MiB;
  function spend(size: number) {
    if ((budget -= size) < 0) throw new RangeError();
  }
  function read(name: string, max = budget) {
    const file = path.join(dir, name);
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.size > max) throw new RangeError();
    spend(info.size);
    return fs.readFileSync(file);
  }
  function put(key: Buffer, value: Buffer | undefined, seq: bigint) {
    spend(key.length * 3 + 96);
    const id = key.toString("base64");
    const old = latest.get(id);
    if (!old || seq > old.seq) latest.set(id, { key, value, seq });
  }
  const name = read("CURRENT", 128).toString("utf8").trim();
  if (!/^MANIFEST-\d+$/.test(name)) throw new SyntaxError();
  const { tables, current, previous } = manifest(read(name));
  let foundLog = false;
  for (const file of fs.readdirSync(dir)) {
    if (!/^\d+\.(log|ldb|sst)$/.test(file)) continue;
    const number = Number.parseInt(file, 10);
    if (file.endsWith(".log")) {
      if (number < current && number !== previous) continue;
      if (number === current) foundLog = true;
      for (const batch of log(read(file))) {
        const seq = batch.take(8).readBigUInt64LE(), count = batch.uint(4);
        for (let i = 0; i < count; i++) {
          const op = batch.byte();
          if (op !== 0 && op !== 1) throw new SyntaxError();
          put(batch.field(), op ? batch.field() : undefined, seq + BigInt(i));
        }
        if (batch.left) throw new SyntaxError();
      }
    } else if (tables.delete(number)) {
      const data = read(file);
      if (data.length < 48 || data.readBigUInt64LE(data.length - 8) !== 0xdb4775248b80fb57n) throw new SyntaxError();
      const footer = new Bytes(data.subarray(-48));
      footer.varint(); footer.varint(); // Skip the metaindex handle.
      const block = (handle: Bytes) => {
        const pos = handle.varint(), end = pos + handle.varint();
        if (end + 5 > data.length - 48) throw new RangeError();
        check(data.subarray(pos, end + 1), data.readUInt32LE(end + 1));
        const raw = data.subarray(pos, end);
        if (data[end] === 0) return raw;
        if (data[end] !== 1) throw new SyntaxError();
        const decoded = snappy(new Bytes(raw));
        spend(decoded.length);
        return decoded;
      };
      for (const index of entries(block(footer))) {
        for (const { key, value } of entries(block(new Bytes(index.value)))) {
          const suffix = key.readBigUInt64LE(key.length - 8);
          if ((suffix & 255n) > 1n) throw new SyntaxError();
          put(key.subarray(0, -8), suffix & 1n ? value : undefined, suffix >> 8n);
        }
      }
    }
  }
  if (!foundLog || tables.size) throw new RangeError();
  return latest.values();
}
