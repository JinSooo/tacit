import { displayParticipantLine, numberedParticipant } from "../../packages/record/conversation-participant.ts";
export { displayParticipantLine, numberedParticipant, normalizeParticipantName } from "../../packages/record/conversation-participant.ts";
import { object } from "./devices/envelope.ts";
import type { RecordV1 } from "../../packages/record/index.ts";
import type { HubDB } from "./db.ts";
import { AUDIO_SOURCES } from "./record-sources.ts";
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
export const hasParticipantAliases = (hub: HubDB) => !hub.frozen || !!hub.db.prepare(
  "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='conversation_participant_aliases'").get();

/** Only the authenticated recording device can register a multi-root scope. */
export function registerParticipantRoot(hub: HubDB, record: RecordV1, android: boolean, watch = false) {
  if (record.corrects || !AUDIO_SOURCES.has(record.source) || !hasParticipantAliases(hub)) return;
  const wrist = watch && record.source === "watch.audio";
  const scene = (wrist || (android && record.source === "android.audio")) && record.capture.method === "asr"
    ? record.context?.extra?.conversation_scene_id : undefined;
  let scope = "root:" + record.id;
  if (wrist && typeof scene === "string" && scenePattern.test(scene)) {
    scope = `watch:${record.device}:${scene}`;
  } else if (typeof scene === "string" && scenePattern.test(scene)) {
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

/** One reader per snapshot and privacy policy. A named scope can extend beyond the current group. */
export function participantAliasReader(hub: HubDB, allowPrivate: boolean) {
  const enabled = hasParticipantAliases(hub);
  const lookup = enabled && hub.db.prepare<[string], string>(
    "SELECT scope FROM conversation_alias_roots WHERE record_id=?").pluck();
  const query = enabled && hub.db.prepare<[string], AliasRow>(
    "SELECT * FROM conversation_participant_aliases WHERE scope=? ORDER BY participant");
  const scopes = new Map<string, ParticipantAlias[]>();
  return (root: string, body: string, also?: ReadonlySet<string>) => {
    const scope = (lookup && lookup.get(root)) || "root:" + root;
    let visible = scopes.get(scope);
    if (!visible) {
      const rows = query ? query.all(scope) : [];
      visible = !rows.length || (!allowPrivate && scopeRoots(hub, scope).some(r => r.private)) ? []
        : rows.filter(row => allowPrivate || !row.private)
          .map(({ participant, name, alias_revision }) => ({ participant, name, alias_revision }));
      scopes.set(scope, visible);
    }
    return { scope, aliases: visible.filter(a => also?.has(a.participant) || participantLine(body, a.participant) !== -1) };
  };
}

/** Names of participants in this body, plus those a changed line originally belonged to. */
export function participantAliases(hub: HubDB, root: string, body: string, allowPrivate = true, also?: ReadonlySet<string>) {
  return participantAliasReader(hub, allowPrivate)(root, body, also).aliases;
}

export function participantAliasRevisions(hub: HubDB, roots: readonly string[]) {
  const revisions: Record<string, string[]> = {};
  if (!roots.length || !hasParticipantAliases(hub) ||
      !hub.db.prepare("SELECT 1 FROM conversation_participant_aliases LIMIT 1").get()) return revisions;
  // One Android scene can have hundreds of roots. Check every member of a
  // named scope for privacy once, not once for every line in that scope.
  const scopes = hub.db.prepare<[string], { scope: string }>(`
    SELECT DISTINCT a.scope FROM json_each(?) ids
    LEFT JOIN conversation_alias_roots r ON r.record_id=ids.value
    CROSS JOIN conversation_participant_aliases a ON a.scope=coalesce(r.scope,'root:'||ids.value)
    WHERE a.private=0`).all(JSON.stringify(roots));
  const requested = new Set(roots);
  const read = hub.db.prepare<[string], AliasRow>(
    "SELECT * FROM conversation_participant_aliases WHERE scope=? AND private=0 ORDER BY participant");
  for (const { scope } of scopes) {
    const members = scopeRoots(hub, scope);
    if (members.some(r => r.private)) continue;
    const aliases = read.all(scope);
    for (const member of members) {
      if (!requested.has(member.id)) continue;
      const present = aliases.filter(a => participantLine(member.body, a.participant) !== -1);
      if (present.length) revisions[member.id] = present.map(a => a.alias_revision);
    }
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
