import { createHash } from "node:crypto";
import { AGENT_SESSION_SOURCES } from "../../packages/record/agent-tools.ts";
import { clampTitle, toLocalIso, type RecordV1 } from "../../packages/record/index.ts";
import { appendTurnClock, recoverySessionName, turnBoundary } from "../../packages/record/session-delivery.ts";
import type { HubDB, StoredRecord } from "./db.ts";

// The index is in the encrypted history DB, not the disposable delivery ledger.
// It contains no message, title or unscoped text hash.
export const sessionDeletionSchema = "CREATE TABLE IF NOT EXISTS session_deleted_turns (" +
  "record_id TEXT PRIMARY KEY, first_ms INTEGER NOT NULL, last_ms INTEGER NOT NULL, hashes TEXT) WITHOUT ROWID";

interface Turn { at: number; text: string; key?: string }
const keyPattern = /^(?:-|[a-f0-9]{32}(?:(?::v:[a-f0-9]{32}(?::\d{1,16})?)?(?::c:[a-f0-9]{32})?|:[de]:[a-f0-9]{32}:\d{1,16}(?::[1-9]\d{0,9})?))$/;
const mayShift = (source: string) => source === "qwenwork.session" || source === "vscode_copilot.session";
interface Bucket { session: string; hour: number }
interface Marker { literal?: true; keys?: string[]; legacy?: string[] }
type SourceRecord = Pick<RecordV1, "t_start" | "t_end" | "context" | "body">;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function bucketOf(ref: string, literal = false): Bucket | undefined {
  const match = /^(.+)#(\d{4}-\d\d-\d\dT\d\d:00:00\.000Z)(?:#\d+)?$/s.exec(ref);
  if (!match) return;
  const hour = Date.parse(match[2]!);
  const name = literal ? match[1]! : match[1]!.replace(/#r[0-9a-f]{32}$/, "");
  if (name && Number.isFinite(hour)) return { session: recoverySessionName(name), hour };
}

function turnsOf(record: SourceRecord, hour: number): Turn[] | undefined {
  const { session_turn_ms: clock, session_turn_keys: tags } = record.context?.extra ?? {};
  if (typeof clock !== "string" || !/^\[(?:我|AI)\] /.test(record.body)) return;
  const parts = record.body.split(turnBoundary), times = clock.split(",");
  if (times.length !== parts.length) return;
  const keys = typeof tags === "string" ? tags.split(",") : undefined;
  const turns: Turn[] = [];
  for (const [index, part] of parts.entries()) {
    const raw = times[index]!;
    if (raw === "-1" && turns.length) {
      turns.at(-1)!.text += "\n\n" + part;
      continue;
    }
    if (!/^\d{1,7}$/.test(raw) || Number(raw) >= 3_600_000) return;
    const at = hour + Number(raw);
    if (turns.length && turns.at(-1)!.at > at) return;
    const key = keys?.[turns.length];
    if (keys && !keyPattern.test(key ?? "")) return;
    turns.push({ at, text: part, key: key === "-" ? undefined : key });
  }
  if (keys && keys.length !== turns.length) return;
  if (Math.floor(turns[0]!.at / 1000) !== Math.floor(Date.parse(record.t_start) / 1000) ||
      Math.floor(turns.at(-1)!.at / 1000) !== Math.floor(Date.parse(record.t_end ?? record.t_start) / 1000)) return;
  return turns;
}

// Use both the original receipt-derived identity and the displayed form. Adjacent
// turns can change redaction. Older checkpoints can lack pre-redaction receipts.
function tagIdentities(source: string, tag?: string): string[] {
  if (!tag || tag === "-") return [];
  const [primary, type, other, time, rank] = tag.split(":");
  const keys = [primary!];
  if (source === "vscode_copilot.session") {
    if (type === "v") keys.push(other!);
    const stable = tag.split(":c:")[1];
    if (stable) keys.push("c-" + stable);
  }
  if ((type === "d" || type === "e") && source === "qwenwork.session") {
    keys.push([type, other, time, rank ?? "1"].join(":"));
  }
  return keys;
}

function identities(source: string, session: string, turn: Turn) {
  return [digest([source, session, turn.at, turn.text]), ...tagIdentities(source, turn.key)];
}

// A legacy snapshot can only identify an alternate store's copy by the
// protected text. Scope every digest to its source and session.
function legacyKeys(source: string, session: string, body: string) {
  return body.split(turnBoundary).map(text => digest([source, session, text]));
}

function hasMarkers(hub: HubDB) {
  return !hub.frozen || !!hub.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_deleted_turns'").get();
}

export function rememberDeletedSession(hub: HubDB, record: RecordV1) {
  if (!record.source_ref || !AGENT_SESSION_SOURCES.has(record.source) || !hasMarkers(hub)) return;
  const literal = record.context?.extra?.session_ref_literal === true;
  const bucket = bucketOf(record.source_ref, literal);
  if (!bucket) return;
  const turns = turnsOf(record, bucket.hour);
  const marker: Marker = { ...(literal ? { literal: true } : {}),
    keys: turns?.flatMap(turn => identities(record.source, bucket.session, turn)),
    legacy: !turns && mayShift(record.source) ? legacyKeys(record.source, bucket.session, record.body) : undefined };
  hub.db.prepare("INSERT INTO session_deleted_turns VALUES(?,?,?,?)").run(record.id,
    Date.parse(record.t_start), Date.parse(record.t_end ?? record.t_start) + 999, JSON.stringify(marker));
}

type Deleted = { source_ref: string; deleted_at: string; first_ms: number | null; last_ms: number | null; hashes: string | null };
type Live = { source_ref: string; t_start: string; t_end: string | null; t_received: string; context: string | null; body: string | null };

// Old collectors timestamp a whole batch to the second. A size split can put
// the end of one batch in the same second as the start of the next. Use the
// ordinary sequence only for intact, unedited live rows with distinct turns.
function legacyPart(ref: string, context: RecordV1["context"], bucket: Bucket) {
  const extra = context?.extra;
  if (extra?.session_turn_ms !== undefined || extra?.session_turn_keys !== undefined ||
      /#r[0-9a-f]{32}$/.test(bucket.session)) return;
  const base = bucket.session + "#" + new Date(bucket.hour).toISOString();
  if (ref === base) return 1;
  if (!ref.startsWith(base + "#")) return;
  const n = Number(ref.slice(base.length + 1));
  if (Number.isSafeInteger(n) && n > 1 && ref === base + "#" + n) return n;
}

function distinctTurns(a: string, b: string) {
  if (!/^\[(?:我|AI)\] /.test(a) || !/^\[(?:我|AI)\] /.test(b)) return false;
  const seen = new Set(a.split(turnBoundary).map(text => text.trim()));
  return !b.split(turnBoundary).some(text => seen.has(text.trim()));
}

function rebuild(record: StoredRecord, bucket: Bucket, keep: Turn[], collision: boolean) {
  const clock: number[] = [];
  for (const turn of keep) appendTurnClock(clock, turn.at - bucket.hour, turn.text);
  const extra = { ...record.context?.extra, session_turn_ms: clock.join(",") } as Record<string, unknown>;
  if (extra.session_turn_keys !== undefined) extra.session_turn_keys = keep.map(t => t.key ?? "-").join(",");
  const body = keep.map(t => t.text).join("\n\n");
  let source_ref = record.source_ref;
  if (collision) {
    // The counter can start at 1 again when both the checkpoint and receipts
    // disappeared. Preserve the original ID for the sender's acknowledgement.
    const part = digest(keep.map(t => [t.at, t.key ?? t.text])).slice(0, 32);
    source_ref = bucket.session + "#r" + part + "#" + new Date(bucket.hour).toISOString();
    delete extra.session_ref_literal;
  }
  // A title generated before filtering can still quote a withdrawn message.
  const title = clampTitle((keep.find(t => t.text.startsWith("[我] ")) ?? keep[0]!).text);
  return { ...record, source_ref, t_start: toLocalIso(keep[0]!.at), t_end: toLocalIso(keep.at(-1)!.at),
    title, body, context: { ...record.context, extra } };
}

// Before the literal-name flag existed, a trailing #r suffix was ambiguous.
// Protect both possible interpretations for those old rows only.
function sameSession(ref: string, name: string, literal: boolean, legacy: boolean) {
  const prior = bucketOf(ref, literal);
  if (prior?.session === name) return prior;
  const raw = legacy && !literal ? bucketOf(ref, true) : undefined;
  return raw?.session === name ? raw : undefined;
}

function proofIndex(source: string, name: string) {
  return {
    source, name, through: 0, hashes: new Set<string>(),
    observations: new Map<string, number>(), legacy: new Map<string, number>(),
    legacySpans: [] as [number, number][],
  };
}

// Existing originals matter too. A private correction must not leave a
// public copy when the collection checkpoint and delivery receipts are lost.
export function sessionReplayFilter(hub: HubDB) {
  const deleted = hub.db.prepare<[string, string, string], Deleted>(hasMarkers(hub) ?
    "SELECT t.source_ref,t.deleted_at,d.first_ms,d.last_ms,d.hashes FROM tombstones t " +
    "LEFT JOIN session_deleted_turns d ON d.record_id=t.id WHERE t.source=? AND t.source_ref>=? AND t.source_ref<?" :
    "SELECT source_ref,deleted_at,NULL first_ms,NULL last_ms,NULL hashes FROM tombstones WHERE source=? AND source_ref>=? AND source_ref<?");
  const rangeSql = " FROM records WHERE source=? AND source_ref>=? AND source_ref<?";
  const live = hub.db.prepare<[string, string, string, number, number, number], Live & { id: string; sensitivity: string }>(
    "SELECT id,source_ref,t_start,t_end,t_received,context,body,sensitivity" + rangeSql +
    " AND t_start_ms BETWEEN ? AND ? AND unixepoch(coalesce(t_end,t_start))>=?");
  const corrected = hub.db.prepare("SELECT 1 FROM records WHERE corrects=? LIMIT 1");
  // Only Copilot and Qwen expose multiple clocks for one turn. Other hours
  // need only their existing tags, never the text of a long modern session.
  const shifted = hub.db.prepare<[string, string, string, number], Live & { cursor: number }>(
    "SELECT rowid AS cursor,source_ref,t_start,t_end,t_received,context,CASE WHEN " +
    "json_extract(context,'$.extra.session_turn_keys') IS NULL THEN body END AS body" + rangeSql + " AND rowid>?");
  // Lifetime is one synchronous ingest transaction. It only appends originals.
  // Keep at most one session and read rows inserted earlier in the same batch.
  let cached: ReturnType<typeof proofIndex> | undefined;

  return (record: StoredRecord, collision: boolean): StoredRecord | null => {
    const bucket = bucketOf(record.source_ref!, record.context?.extra?.session_ref_literal === true);
    if (!bucket) return collision ? null : record;
    const name = bucket.session, source = record.source;
    const abbreviated = /~[0-9a-f]{32}$/.test(name);
    const prefix = abbreviated ? name.slice(0, -33) : name;
    const range: [string, string, string] = [source, abbreviated ? prefix : name + "#", abbreviated ? prefix + "\u{10ffff}" : name + "$"];
    const first = Date.parse(record.t_start), end = Date.parse(record.t_end ?? record.t_start);
    const last = end + 999;
    const aliases = mayShift(source);
    const part = !collision && !aliases && record.sensitivity === "normal" &&
      legacyPart(record.source_ref!, record.context, bucket);
    const index = aliases && cached?.source === source && cached.name === name ? cached : proofIndex(source, name);
    const { hashes, observations, legacy } = index;
    const spans: [number, number][] = [];
    let overlap = false;
    function remember(keys: string[]) {
      for (const key of keys) {
        const [kind, content, time, ordinal] = key.split(":");
        if (content && time) {
          const otherStore = (kind === "d" ? "e:" : "d:") + content + ":" + ordinal;
          observations.set(otherStore, Math.max(Number(time), observations.get(otherStore) ?? -Infinity));
        } else hashes.add(key);
      }
    }
    const rememberLegacy = (keys: string[], through: number) => {
      for (const key of keys) legacy.set(key, Math.max(through, legacy.get(key) ?? -Infinity));
    };
    for (const row of deleted.iterate(...range)) {
      const marker: Marker = row.hashes ? JSON.parse(row.hashes) : {};
      const prior = sameSession(row.source_ref, name, !!marker.literal, !marker.keys);
      if (!prior) continue;
      // Old tombstones know only the hour and deletion time.
      const from = row.first_ms ?? prior.hour, to = row.last_ms ?? Math.min(prior.hour + 3599999, Date.parse(row.deleted_at));
      const adjacent = first <= to && last >= from;
      overlap ||= adjacent;
      if (marker.keys && (adjacent || aliases)) remember(marker.keys);
      if (!marker.keys && (adjacent || aliases)) spans.push([from, to]);
      if (marker.legacy) rememberLegacy(marker.legacy, Date.parse(row.deleted_at));
    }
    if (aliases) {
      cached = index;
      for (const row of shifted.iterate(...range, index.through)) {
        const context: RecordV1["context"] = row.context ? JSON.parse(row.context) : undefined;
        const extra = context?.extra;
        index.through = Math.max(index.through, row.cursor);
        if (!sameSession(row.source_ref, name, extra?.session_ref_literal === true, extra?.session_turn_ms == null)) continue;
        const tags = extra?.session_turn_keys;
        if (typeof tags === "string") {
          for (const tag of tags.split(",")) remember(tagIdentities(source, tag));
        } else if (row.body !== null && extra?.session_turn_ms == null) {
          index.legacySpans.push([Date.parse(row.t_start), Date.parse(row.t_end ?? row.t_start) + 999]);
          rememberLegacy(legacyKeys(source, name, row.body), Date.parse(row.t_received));
        }
      }
    }
    for (const row of live.iterate(...range, bucket.hour, last, Math.floor(first / 1000))) {
      const context: RecordV1["context"] = row.context ? JSON.parse(row.context) : undefined;
      const extra = context?.extra;
      const prior = sameSession(row.source_ref, name, extra?.session_ref_literal === true, extra?.session_turn_ms == null);
      if (!prior) continue;
      if (row.body === null) continue;
      const from = Date.parse(row.t_start), finish = Date.parse(row.t_end ?? row.t_start);
      const to = finish + 999;
      if (part && row.sensitivity === "normal" && prior.hour === bucket.hour) {
        const other = legacyPart(row.source_ref, context, bucket);
        const touching = other && (other < part
          ? Math.floor(finish / 1000) === Math.floor(first / 1000)
          : other > part && Math.floor(end / 1000) === Math.floor(from / 1000));
        if (touching && !corrected.get(row.id) && distinctTurns(record.body, row.body)) continue;
      }
      overlap ||= from <= last && to >= first;
      const turns = turnsOf({ ...row, body: row.body, context }, prior.hour);
      if (turns) for (const turn of turns) remember(identities(source, name, turn));
      else spans.push([from, to]);
    }
    if (!collision && !overlap && !aliases) return record;
    const turns = turnsOf(record, bucket.hour);
    // An old collector may retry an earlier, independent hour. Merely having
    // tagged records in another hour is not a reason to drop that retry.
    if (!turns) return collision || overlap ? null : record;
    const keep = turns.filter(turn => {
      const alt = turn.key?.split(":");
      const alternateTime = alt?.[1] === "v" ? Number(alt[3]) : NaN;
      if (Number.isFinite(alternateTime) && index.legacySpans.some(([start, end]) =>
        alternateTime >= start && alternateTime <= end)) return false;
      if (spans.some(([start, end]) => (turn.at >= start && turn.at <= end)
        || (alternateTime >= start && alternateTime <= end))) return false;
      if (legacy.size && turn.at <= (legacy.get(digest([source, name, turn.text])) ?? -Infinity)) return false;
      return !identities(source, name, turn).some(key => {
        if (hashes.has(key)) return true;
        const [kind, content, , ordinal] = key.split(":");
        return !!content && turn.at <= (observations.get(kind + ":" + content + ":" + ordinal) ?? -Infinity);
      });
    });
    if (!keep.length) return null;
    return !collision && keep.length === turns.length ? record : rebuild(record, bucket, keep, collision);
  };
}
