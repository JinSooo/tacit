// Chromium's IndexedDB keys and Blink envelope, followed by a V8 structured
// clone (not Bun's JSCore serialization). Only decode plain data in chosen stores.
// https://chromium.googlesource.com/chromium/src/+/HEAD/content/browser/indexed_db/docs/leveldb_coding_scheme.md
// https://github.com/v8/v8/blob/main/src/objects/value-serializer.cc
import { Bytes, liveEntries, snappy } from "./leveldb.ts";

function decode(data: Buffer) {
  let b = new Bytes(data);
  b.varint(); // Record version.
  if (b.data.subarray(b.pos, b.pos + 3).equals(Buffer.from([255, 17, 2]))) {
    b.take(3);
    b = new Bytes(snappy(b));
  }
  if (b.byte() !== 255) throw new SyntaxError();
  const version = b.varint();
  if (version >= 16) {
    if (version >= 21) {
      if (b.byte() !== 254) throw new SyntaxError();
      b.take(12); // offset and size of the optional interface trailer
    }
    if (b.byte() !== 255) throw new SyntaxError();
    b.varint();
  }
  const refs: unknown[] = [];
  let remaining = 300_000;
  function tag() {
    while (b.data[b.pos] === 0) b.pos++;
    return b.byte();
  }
  function value(depth: number, t = tag()): unknown {
    if (depth > 64 || --remaining < 0) throw new RangeError();
    switch (String.fromCharCode(t)) {
      case "_": case "-": return undefined;
      case "0": return null;
      case "T": return true;
      case "F": return false;
      case "I": { const n = b.varint(); return (n >>> 1) ^ -(n & 1); }
      case "U": return b.varint();
      case "N": return b.take(8).readDoubleLE();
      case '"': return b.field().toString("latin1");
      case "S": return b.field().toString("utf8");
      case "c": return b.field().toString("utf16le");
      case "^": {
        const i = b.varint();
        if (i >= refs.length) throw new SyntaxError();
        return refs[i];
      }
      case "o": case "a": case "A": {
        const dense = t === 65, array = dense || t === 97;
        const end = dense ? 36 : array ? 64 : 123;
        const length = array ? b.varint() : 0;
        if (length > remaining) throw new RangeError();
        const obj = array ? [] : Object.create(null);
        refs.push(obj);
        if (dense) for (let i = 0; i < length; i++) obj.push(value(depth + 1));
        let count = 0;
        for (let keyTag = tag(); keyTag !== end; keyTag = tag()) {
          const key = value(depth + 1, keyTag);
          if (typeof key !== "number" && typeof key !== "string") throw new SyntaxError();
          if (array && (typeof key !== "number" || !Number.isInteger(key) || key < 0 || key >= length)) throw new SyntaxError();
          obj[key] = value(depth + 1);
          count++;
        }
        if (count !== b.varint() || array && length !== b.varint()) throw new SyntaxError();
        return obj;
      }
      default: throw new SyntaxError(); // No host objects, attachments or executable code.
    }
  }
  return value(0);
}

const utf16be = (buf: Buffer) => Buffer.from(buf).swap16().toString("utf16le");

export function* indexedValues(dir: string, database: RegExp, stores: Set<string>) {
  const dbs = new Map<number, string>();
  const allowed = new Set<string>();
  const records: { db: number; store: number; value: Buffer }[] = [];
  for (const { key, value } of liveEntries(dir)) {
    if (!value) continue;
    const b = new Bytes(key);
    const sizes = b.byte();
    const db = b.uint(1 + (sizes >> 5));
    const store = b.uint(1 + ((sizes >> 2) & 7));
    const index = b.uint(1 + (sizes & 3));
    if (!store && !index) {
      const meta = b.byte();
      if (!db && meta === 201) { // Global DatabaseNameKey (origin + name -> database id).
        b.take(b.varint() * 2);
        dbs.set(new Bytes(value).uint(value.length), utf16be(b.take(b.varint() * 2)));
      }
      if (db && meta === 1) dbs.set(db, utf16be(value));
      if (db && meta === 50) {
        const id = b.varint();
        if (!b.byte() && stores.has(utf16be(value))) allowed.add(`${db}:${id}`);
      }
    } else if (db && store && index === 1) records.push({ db, store, value });
  }
  for (const { db, store, value } of records) {
    const name = dbs.get(db);
    if (!name || !database.test(name) || !allowed.has(`${db}:${store}`)) continue;
    yield { name, data: decode(value) };
  }
}
