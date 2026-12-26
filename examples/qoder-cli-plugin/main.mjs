import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { parseArgs } from "node:util";
import { timestamp, turns } from "./transcript.mjs";

const filename = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.jsonl$/;
const hashText = text => createHash("sha256").update(text).digest("hex").slice(0, 32);
const digest = (...parts) => hashText(JSON.stringify(parts));
const maxFile = 8 * 1024 * 1024;
const maxRead = 32 * 1024 * 1024;
const maxSessions = 512, maxTurns = 16_384;
const fileErrors = new Set(["ENOENT", "EACCES", "EPERM"]);

function ulid() {
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let time = Date.now(), prefix = "";
  for (let i = 0; i < 10; ++i, time = Math.floor(time / 32)) prefix = alphabet[time % 32] + prefix;
  return prefix + Array.from(randomBytes(16), n => alphabet[n % 32]).join("");
}

function checkpoint(path) {
  let state;
  try {
    const info = fs.lstatSync(path);
    if (!info.isFile() || info.size > 2 * 1024 * 1024) throw Error();
    state = JSON.parse(fs.readFileSync(path, "utf8"));
  }
  catch (e) {
    if (e.code === "ENOENT") return;
    throw e;
  }
  const hash = value => typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
  const index = (value, limit, valid) => value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length <= limit && Object.entries(value).every(([key, item]) => hash(key) && valid(item));
  // [owner, original start, original end, emitted]. A v1 owner alone can
  // suppress duplicates, but cannot prove the timestamps of any replay.
  const known = item => hash(item) || (state.version === 2 && Array.isArray(item) && item.length === 4
    && hash(item[0]) && Number.isSafeInteger(item[1]) && Number.isSafeInteger(item[2])
    && state.from <= item[1] && item[1] <= item[2] && item[2] <= 8.64e15 && typeof item[3] === "boolean");
  if (state?.version === 1 && state.paused === true) return;
  if (![1, 2].includes(state?.version) || !hash(state.scope) || !Number.isSafeInteger(state.from) || state.from < 0
    || !Array.isArray(state.excluded) || state.excluded.length > maxSessions || !state.excluded.every(hash)
    || !index(state.seen, maxTurns, known) || !index(state.files, maxSessions, hash)) throw Error();
  const { version, scope, from, excluded, seen, files } = state;
  // Old file stamps can mask complete turns that were still in the future.
  return { version: 2, scope, from, excluded, seen, files: version === 1 ? {} : files };
}

// Reject aliases even inside the directory. On Windows the broker performs
// the link checks and opens the file itself. QuickJS has no descriptor API.
function readSnapshot(path, info) {
  const same = next => next.isFile() && next.size === info.size && next.mtimeMs === info.mtimeMs
    && next.ctimeMs === info.ctimeMs && next.dev === info.dev && next.ino === info.ino && next.nlink === info.nlink;
  let bytes;
  if (process.platform === "win32") {
    bytes = fs.readFileSync(path);
  } else {
    const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      if (!same(fs.fstatSync(fd))) throw Error();
      bytes = new Uint8Array(info.size);
      let offset = 0;
      while (offset < info.size) {
        const read = fs.readSync(fd, bytes, offset, info.size - offset, offset);
        if (!read) throw Error();
        offset += read;
      }
    } finally { fs.closeSync(fd); }
  }
  if (bytes.length !== info.size || !same(fs.lstatSync(path))) throw Error();
  const end = bytes.lastIndexOf(10) + 1;
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end));
}

function scan() {
  const { values: { device, state, since } } = parseArgs({
    options: { device: { type: "string" }, state: { type: "string" }, since: { type: "string" } },
  });
  if (!device || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(device) || !state || !isAbsolute(state)) throw Error();
  const config = JSON.parse(process.env.RA_PLUGIN_CONFIG);
  if (!config || typeof config !== "object" || Array.isArray(config) || Object.keys(config).some(k => k !== "path")) throw Error();
  const { path } = config;
  if (path === undefined || path === "") return { records: [], state: { version: 1, paused: true } };
  if (typeof path !== "string" || !isAbsolute(path) || normalize(path) !== path
    || basename(dirname(path)) !== "projects" || basename(path).startsWith(".")) throw Error();
  const root = fs.lstatSync(path);
  if (!root.isDirectory() || (process.platform !== "win32" && fs.realpathSync(path) !== path)) throw Error();

  const now = Date.now();
  const scope = digest(path, root.dev, root.ino, root.birthtimeMs);
  const previous = checkpoint(state);
  const fresh = previous?.scope !== scope;
  const cursor = fresh ? { version: 2, scope, from: now, excluded: [], seen: {}, files: {} } : previous;
  const cutoff = since === undefined ? cursor.from : Math.max(cursor.from, timestamp(since));
  if (!Number.isFinite(cutoff) || now < cursor.from) throw Error();

  const files = fs.readdirSync(path).filter(name => filename.test(name)).sort();
  if (files.length > maxSessions) throw Error();
  let bytes = 0, count = Object.keys(cursor.seen).length;
  const records = [], candidates = new Map(), snapshots = {};
  for (const name of files) {
    const file = join(path, name);
    const session = name.slice(0, -6), key = digest(session);
    if (cursor.excluded.includes(key)) continue;
    const info = fs.lstatSync(file);
    // Never parse pre-existing transcripts, including an old partial line.
    if (fresh) {
      if (!info.isFile() || info.size) cursor.excluded.push(key);
      continue;
    }
    if (!info.size || !info.isFile() || (process.platform !== "win32" && info.nlink !== 1)) continue;
    const read = () => {
      if (info.size > maxFile || (bytes += info.size) > maxRead) throw Error();
      return readSnapshot(file, info);
    };
    // The Windows broker exposes only size and mtime. Hash the same bounded
    // snapshot we will parse, including every complete line but no partial UTF-8.
    const snapshot = process.platform === "win32" ? read() : undefined;
    const stamp = snapshot === undefined ? digest(info.dev, info.ino, info.ctimeMs, info.mtimeMs, info.size)
      : hashText(snapshot);
    snapshots[key] = stamp;
    if (since === undefined && cursor.files[key] === stamp) continue;
    for (const turn of turns((snapshot ?? read()).split("\n"), session, path, cursor.from)) {
      const id = digest(turn.promptId, turn.replyId, turn.body);
      const prior = cursor.seen[id];
      if (typeof prior === "string") continue;
      if (!prior && ++count > maxTurns) throw Error();
      const [, start, end, emitted] = prior ?? [];
      if (emitted && since === undefined) continue;
      // Copies can sort first, even across scans. Until the first emission,
      // prefer the earliest whole span. Afterwards keep its owner and times.
      const earlier = !prior || (!emitted && (turn.start < start || (turn.start === start && turn.end < end)));
      if (earlier) cursor.seen[id] = [key, turn.start, turn.end, false];
      // A writer may have finished after the scan clock was read. Keep the
      // span even if the next scan sees only a retimed copy, but retry the file.
      if (turn.end > now) {
        delete snapshots[key];
        continue;
      }
      if (earlier || !candidates.has(id)) candidates.set(id, turn);
    }
  }
  for (const [id, turn] of candidates) {
    // Apply --since to the original span, leaving skipped turns eligible for
    // automatic capture. The host checks both endpoints against its pauses.
    const entry = cursor.seen[id];
    const [owner, start, end] = entry;
    if (start < cutoff || end > now) continue;
    entry[3] = true;
    records.push({
      schema: 1, id: ulid(), device, source: "plugin.ext_qoder_cli", source_ref: `${owner}#${id}`,
      kind: "span", t_start: new Date(start).toISOString(), t_end: new Date(end).toISOString(),
      title: "Qoder CLI", body: turn.body, context: { cwd: turn.cwd, extra: { ai_session: 1 } },
      capture: { method: "file" }, sensitivity: "normal",
    });
  }
  // A later --since may have skipped unseen appends in the same file.
  if (since === undefined) cursor.files = snapshots;
  return { state: cursor, records };
}

let output;
try { output = scan(); }
catch (error) {
  // A path, malformed line or system exception can itself contain a secret.
  const code = fileErrors.has(error.code) ? error.code : "invalid input or limit";
  throw new Error(`Qoder CLI scan stopped (${code})`);
}
for (const record of output.records) console.log(JSON.stringify({ type: "record", record }));
console.log(JSON.stringify({ type: "checkpoint", state: output.state }));
