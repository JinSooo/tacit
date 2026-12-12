import { object } from "./devices/envelope.ts";
import type { RecordV1 } from "../../packages/record/index.ts";
import type { HubDB } from "./db.ts";
import { AUDIO_SOURCES } from "./record-sources.ts";
import { redactString } from "./redact.ts";
import { foldSearchText } from "../../packages/record/search-snippet.ts";

export const participantAliasSchema = `
CREATE TABLE IF NOT EXISTS conversation_alias_roots(
  record_id TEXT PRIMARY KEY NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  scope TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS conversation_alias_scope ON conversation_alias_roots(scope,record_id);
CREATE TABLE IF NOT EXISTS conversation_participant_aliases(
  scope TEXT NOT NULL,
  participant TEXT NOT NULL,
  name TEXT,
  alias_revision TEXT NOT NULL UNIQUE,
  private INTEGER NOT NULL,
  PRIMARY KEY(scope,participant)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS conversation_alias_pending ON device_changes(record_id)
  WHERE kind='participant_alias';
CREATE TRIGGER IF NOT EXISTS conversation_alias_remove_pending AFTER DELETE ON conversation_participant_aliases BEGIN
  DELETE FROM device_changes WHERE kind='participant_alias' AND record_id=OLD.alias_revision;
END;
`;

export type ParticipantAlias = { participant: string; name: string | null; alias_revision: string };
export type AliasRow = ParticipantAlias & { scope: string; private: number };
type ScopeRoot = { id: string; device: string; source: string; body: string; private: boolean; revision: string };
const scenePattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const prefix = /^([ \t\u3000]*(?:\[\d\d:\d\d:\d\d\][ \t\u3000]*)?)对方[ \t\u3000]*([0-9]+)([：:])/u;

export function numberedParticipant(line: string): string | undefined {
  return prefix.exec(line)?.[2]?.replace(/^0+/, "") || undefined;
}

export function displayParticipantLine(line: string, name: string): string {
  return line.replace(prefix, (_, before: string, _number: string, colon: string) => before + name + colon);
}

export function normalizeParticipantName(input: string): string | undefined {
  if (/[\p{Cc}\p{Cs}\u2028\u2029：[\]:]/u.test(input)) return undefined;
  const name = input.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
  if ([...name].length > 32 || /^(?:我|对方(?:\p{White_Space}*[0-9]+)?|me|speaker\p{White_Space}*[0-9]+)$/iu.test(name) ||
      redactString(name).text !== name) return undefined;
  return name;
}

export const hasParticipantAliases = (hub: HubDB) => !hub.frozen || !!hub.db.prepare(
  "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='conversation_participant_aliases'").get();

/** Only the authenticated recording device can register a multi-root scope. */
export function registerParticipantRoot(hub: HubDB, record: RecordV1, android: boolean) {
  if (record.corrects || !AUDIO_SOURCES.has(record.source) || !hasParticipantAliases(hub)) return;
  const scene = android && record.source === "android.audio" && record.capture.method === "asr"
    ? record.context?.extra?.conversation_scene_id : undefined;
  let scope = "root:" + record.id;
  if (typeof scene === "string" && scenePattern.test(scene)) {
    const owner = hub.db.prepare<[string], { key: string }>(
      "SELECT lower(hex(key_hash)) key FROM android_audio_pairing_keys WHERE device=?").get(record.device)?.key ?? record.device;
    scope = `android:${owner}:${scene}`;
  }
  hub.db.prepare("INSERT INTO conversation_alias_roots VALUES (?,?)").run(record.id, scope);
}

export function participantScope(hub: HubDB, root: string): string {
  return (hasParticipantAliases(hub) && hub.db.prepare<[string], { scope: string }>(
    "SELECT scope FROM conversation_alias_roots WHERE record_id=?").get(root)?.scope) || "root:" + root;
}

export function scopeRoots(hub: HubDB, scope: string): ScopeRoot[] {
  const ids = scope.startsWith("root:") ? [scope.slice(5)] : hub.db.prepare<[string], { record_id: string }>(
    "SELECT record_id FROM conversation_alias_roots WHERE scope=? ORDER BY record_id").all(scope).map(row => row.record_id);
  return ids.flatMap(id => {
    const root = hub.stored(id), current = root && hub.effective(id);
    return root && current ? [{ id, device: root.device, source: root.source, body: current.body,
      private: current.sensitivity === "private", revision: current.id }] : [];
  });
}

export function participantLine(body: string, participant: string) {
  return body.split("\n").findIndex(line => numberedParticipant(line) === participant);
}

/** Names of participants in this body, plus [also]: those a changed line originally belonged to. */
export function participantAliases(hub: HubDB, root: string, body: string, allowPrivate = true,
                                   also: ReadonlySet<string> = new Set()): ParticipantAlias[] {
  if (!hasParticipantAliases(hub)) return [];
  const scope = participantScope(hub, root);
  const rows = hub.db.prepare<[string], AliasRow>(
    "SELECT * FROM conversation_participant_aliases WHERE scope=? ORDER BY participant").all(scope);
  if (!rows.length || !allowPrivate && scopeRoots(hub, scope).some(r => r.private)) return [];
  return rows.filter(row => (allowPrivate || !row.private) &&
      (also.has(row.participant) || participantLine(body, row.participant) !== -1))
    .map(({ participant, name, alias_revision }) => ({ participant, name, alias_revision }));
}

export function participantAliasRevisions(hub: HubDB, roots: readonly string[]) {
  const revisions: Record<string, string[]> = {};
  for (const root of roots) {
    const version = hub.effective(root);
    if (!version) continue;
    const aliases = participantAliases(hub, root, version.body, false);
    if (aliases.length) revisions[root] = aliases.map(alias => alias.alias_revision);
  }
  return revisions;
}

export function matchingAliasRevisions(current: Record<string, string[]>, input: unknown): boolean {
  const expected = input === undefined ? {} : object(input);
  return !!expected && Object.keys(current).length === Object.keys(expected).length &&
    Object.entries(current).every(([root, revisions]) => JSON.stringify(revisions) === JSON.stringify(expected[root]));
}

export function pruneParticipantAliases(hub: HubDB, scope: string) {
  if (!hasParticipantAliases(hub)) return;
  const roots = scopeRoots(hub, scope);
  const rows = hub.db.prepare<[string], AliasRow>("SELECT * FROM conversation_participant_aliases WHERE scope=?").all(scope);
  const remove = hub.db.prepare("DELETE FROM conversation_participant_aliases WHERE scope=? AND participant=?");
  for (const row of rows) {
    if (!roots.some(root => participantLine(root.body, row.participant) !== -1)) remove.run(scope, row.participant);
  }
}

export function participantAliasChange(hub: HubDB, revision: string, owners: ReadonlySet<string>) {
  if (!hasParticipantAliases(hub)) return null;
  const row = hub.db.prepare<[string], AliasRow>(
    "SELECT * FROM conversation_participant_aliases WHERE alias_revision=? AND private=0").get(revision);
  if (!row) return null;
  const roots = scopeRoots(hub, row.scope);
  if (roots.some(root => root.private)) return null;
  for (const root of roots) if (owners.has(root.device) && root.source === "android.audio") {
    const line_index = participantLine(root.body, row.participant);
    if (line_index >= 0) return { record_id: root.id, line_index, participant: row.participant, name: row.name, alias_revision: revision };
  }
  return null;
}

export const participantSearchFrom = "conversation_participant_aliases a CROSS JOIN conversation_alias_roots ar ON ar.scope=a.scope " +
  "CROSS JOIN records r ON r.id=ar.record_id";
export type ParticipantSearchHit = { revision_id: string; line_index: number; text: string };
export function participantSearchHits(hub: HubDB, terms: string[], allowPrivate: boolean,
  recordMatches: (rowid: number, term: string) => boolean) {
  const hits = new Map<number, ParticipantSearchHit>();
  if (!terms.length || !hasParticipantAliases(hub)) return hits;
  // Start from the few named participants. Left to itself SQLite walks every recording's alias root on each search.
  const rows = hub.db.prepare<[], AliasRow & { rowid: number; id: string }>(
    `SELECT a.*,r.rowid,r.id FROM ${participantSearchFrom} WHERE a.name IS NOT NULL ORDER BY a.participant`).iterate();
  const scopePrivacy = new Map<string, boolean>();
  const folded = terms.map(foldSearchText);
  for (const row of rows) {
    if (hits.has(row.rowid) || !allowPrivate && row.private) continue;
    const name = foldSearchText(row.name!);
    const matched = folded.map(term => name.includes(term));
    if (!matched.some(Boolean)) continue;
    if (!allowPrivate && !scopePrivacy.has(row.scope)) scopePrivacy.set(row.scope, scopeRoots(hub, row.scope).some(root => root.private));
    if (!allowPrivate && scopePrivacy.get(row.scope)) continue;
    const current = hub.effective(row.id);
    if (!current) continue;
    // Keep the recording's source and time for pagination, but match the same version we display.
    if (!matched.every(Boolean)) {
      const versionRow = current.id === row.id ? row.rowid
        : hub.db.prepare<[string], number>("SELECT rowid FROM records WHERE id=?").pluck().get(current.id);
      if (versionRow === undefined || !terms.every((term, i) => matched[i] || recordMatches(versionRow, term))) continue;
    }
    const lines = current.body.split("\n");
    const line_index = lines.findIndex(line => numberedParticipant(line) === row.participant);
    if (line_index >= 0) hits.set(row.rowid, {
      revision_id: current.id, line_index,
      text: [...displayParticipantLine(lines[line_index]!, row.name!)].slice(0, 400).join(""),
    });
  }
  return hits;
}
