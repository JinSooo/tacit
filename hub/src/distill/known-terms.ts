import { posix, win32 } from "node:path";
import { chatKey } from "../chat.ts";
import type { HubDB } from "../db.ts";
import { projectPathsWhere, publicRecord } from "../record-catalog.ts";
import { agentSessionSql, AUDIO_SOURCES, audioDeviceGroup, sourceList } from "../record-sources.ts";
import { redactString } from "../redact.ts";
import { publicEvidenceRecord } from "./decision-evidence.ts";
import { distillExclusionPrefix, eligibleDistillRoot } from "./segment-exclusion.ts";
import { DistillStore, type Project, type ProjectKeys } from "./store.ts";

// A name is a few words at most. Project names can come from any repo folder, so a whole sentence never qualifies.
const MAX_TERMS = 40, MAX_CHARS = 400, MAX_TERM_CHARS = 32, MAX_TERM_WORDS = 4, RECENT_MS = 30 * 86_400_000;
const stopWords = new Set(["项目", "测试", "仓库", "示例", "对方", "其他人", "未知说话人", "我",
  "project", "test", "repo", "repository", "example", "other", "others", "me"]);
const termShape = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._’'+&-]*$/u;
const collator = new Intl.Collator("zh-Hans-u-co-pinyin");
const compareSpelling = (a: string, b: string) => collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
type Add = (name: string, at: number, repoAlias?: boolean) => void;

function pathIdentity(path: string) {
  if (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(path)) return win32.normalize(path).replace(/[\\/]+$/, "").toLowerCase().replaceAll("\\", "/");
  return posix.normalize(path).replace(/\/+$/, "");
}

function ignoredProject(keys: ProjectKeys, ignored: ProjectKeys) {
  return keys.repos.some(repo => ignored.repos.some(key => pathIdentity(repo) === pathIdentity(key))) ||
    keys.hosts.some(host => ignored.hosts.some(key => host.toLowerCase() === key.toLowerCase())) ||
    keys.chats.some(chat => ignored.chats.some(key => chatKey(chat) === chatKey(key))) ||
    keys.remotes?.some(remote => ignored.remotes?.includes(remote));
}

function addProjects(hub: HubDB, now: number, add: Add) {
  const store = new DistillStore(hub);
  const ignored = store.ignoredProjectKeys();
  // A hint counts only until the thread is classified; a thread judged outside the project keeps its stale hint.
  const archived = new Set(hub.db.prepare<[], { id: string }>(`SELECT COALESCE(project_id,CASE WHEN domain IS NULL THEN project_hint END) id
    FROM threads GROUP BY 1 HAVING id IS NOT NULL AND MIN(status IN ('archived','abandoned'))=1`).all().map(row => row.id));
  const projects = store.projects().filter(p => !archived.has(p.id) && !ignoredProject(p.keys, ignored));
  if (!projects.length) return;

  const recent = addRepositoryTerms(hub, now, projects, add);
  if (recent.size === projects.length) return;
  const activity = hub.db.prepare<[string], { at: number | null }>(`SELECT MAX(r.t_start_ms) at
    FROM threads t JOIN assignments a ON a.thread_id=t.id JOIN frame_records fr ON fr.frame_id=a.frame_id
    JOIN records r ON r.id=fr.record_id
    WHERE t.project_id=? AND t.status NOT IN ('archived','abandoned') AND ${eligibleDistillRoot} AND ${publicRecord}
    AND NOT EXISTS (SELECT 1 FROM frame_rejections x WHERE x.frame_id=a.frame_id AND x.thread_id=t.id)`);
  for (const project of projects) {
    if (recent.has(project.id)) continue;
    const at = activity.get(project.id)?.at;
    if (at != null) add(project.name, at);
  }
}

function addRepositoryTerms(hub: HubDB, now: number, projects: Project[], add: Add) {
  const repos = projects.flatMap(project => project.keys.repos.map(path => ({ identity: pathIdentity(path), project })))
    .filter(repo => repo.identity).sort((a, b) => b.identity.length - a.identity.length);
  const recent = new Set<string>();
  if (!repos.length) return recent;

  const rejected = hub.db.prepare<[string, string, string], { denied: number }>(`SELECT 1 denied
    FROM frame_rejections x JOIN threads t ON t.id=x.thread_id
    WHERE x.frame_id=? AND (t.project_id=? OR t.project_hint=?) LIMIT 1`);
  // The narrow path list comes from records_project_paths ("+rowid" keeps SQLite from preferring a
  // full table walk that merely avoids the sort). Matching and the recent-project skip
  // run first, so only rows that can still add a term pay for the agent, frame and visibility
  // checks. Those are the same checks, in the same row order, as one fully filtered scan.
  const agentSession = hub.db.prepare<[number], { agent: number }>(`SELECT ${agentSessionSql("r")} agent FROM records r WHERE r.rowid=?`);
  const frameOf = hub.db.prepare<[string], { frame: string }>("SELECT frame_id frame FROM frame_records WHERE record_id=?");
  const visible = hub.db.prepare<[number], { ok: number }>(`SELECT 1 ok FROM records r
    WHERE r.rowid=? AND ${eligibleDistillRoot} AND ${publicRecord}`);
  // A recent main-repository hit supplies both possible spellings at the highest
  // rank. Walk in reverse insertion order for locality, never assuming event order.
  const projectCount = new Set(repos.map(repo => repo.project.id)).size;
  const matches = new Map<string, (typeof repos)[number] | undefined>();
  const paths = hub.db.prepare<[], { rowid: number; id: string; at: number; repo: string | null; cwd: string | null }>(`SELECT
      rowid,id,t_start_ms at,json_extract(context,'$.repo') repo,json_extract(context,'$.cwd') cwd
    FROM records WHERE ${projectPathsWhere} ORDER BY +rowid DESC`).iterate();
  for (const { rowid, id, at, repo, cwd: anyCwd } of paths) {
    const path = repo ?? anyCwd;
    if (!path) continue;
    // A busy repository can appear in thousands of separate records. Keep the
    // decision about each record's own eligibility outside the path cache.
    const key = (repo ? "repo:" : "cwd:") + path;
    if (!matches.has(key)) {
      const identity = pathIdentity(path);
      matches.set(key, repos.find(alias => identity === alias.identity || (!repo && identity.startsWith(alias.identity + "/"))));
    }
    const match = matches.get(key);
    if (!match || recent.has(match.project.id)) continue;
    // Only an AI session's working directory names a project.
    if (repo === null && !agentSession.get(rowid)?.agent) continue;
    if (!visible.get(rowid)) continue;
    const frame = frameOf.get(id)?.frame;
    if (frame && rejected.get(frame, match.project.id, match.project.id)) continue;
    add(match.project.name, at);
    // The first stored path is the main repo. Later aliases can be worktree directories.
    const main = match.project.keys.repos[0]!;
    if (match.identity === pathIdentity(main)) {
      add(win32.basename(main), at, true);
      if (at <= now && at >= now - RECENT_MS) {
        recent.add(match.project.id);
        if (recent.size === projectCount) break;
      }
    }
  }
  return recent;
}

function addSpeakers(hub: HubDB, add: Add) {
  const deviceGroup = audioDeviceGroup(hub);
  // Start with named speakers, then find their samples by ID. Starting with the
  // source index checks every recording's lineage even when nobody is named.
  const speakers = hub.db.prepare<[], { name: string; at: number; recordDevice: string; embeddingDevice: string }>(`SELECT
      s.name,r.t_start_ms at,r.device recordDevice,e.device embeddingDevice
    FROM speakers s CROSS JOIN voice_embeddings e ON e.speaker_id=s.id
    CROSS JOIN records r ON r.source_ref=e.conversation_ref AND r.source IN (${sourceList(AUDIO_SOURCES)})
    WHERE s.status='confirmed' AND s.is_me=0 AND s.name IS NOT NULL AND ${eligibleDistillRoot} AND ${publicRecord}`).iterate();
  for (const { name, at, recordDevice, embeddingDevice } of speakers) {
    if (!/^(?:对方|speaker) *\p{N}+$/iu.test(name.trim()) && deviceGroup(recordDevice) === deviceGroup(embeddingDevice)) add(name, at);
  }
}

// Keep punctuation and whitespace in the alignment so distinct edits cannot collapse into one replacement.
const correctionTokens = /[\p{Script=Latin}\p{M}\p{N}]+(?:[._'-][\p{Script=Latin}\p{M}\p{N}]+)*|\p{Script=Han}+|\s+|./gu;
const latinTerm = /^\p{Script=Latin}[\p{Script=Latin}\p{M}\p{N}._'-]+$/u;
const hanTerm = /^\p{Script=Han}{2,8}$/u;
const quotePair = new Map([["“", "”"], ["\"", "\""], ["「", "」"], ["『", "』"], ["《", "》"], ["`", "`"]]);

function replacementTerm(previous: string, next: string) {
  const oldWords: string[] = previous.match(correctionTokens) ?? [], newWords: string[] = next.match(correctionTokens) ?? [];
  if (oldWords.length !== newWords.length) return;
  const edits = newWords.flatMap((word, i) => word === oldWords[i] ? [] : [i]);
  if (edits.length !== 1) return;
  const i = edits[0]!, term = newWords[i]!, old = oldWords[i]!;
  if (oldWords.includes(term) || !(latinTerm.test(old) || hanTerm.test(old))) return;
  const quote = quotePair.get(newWords[i - 1] ?? "");
  const quoted = quote !== undefined && quote === newWords[i + 1];
  if (quoted && (hanTerm.test(term) || latinTerm.test(term))) return term;
  // Require two name-shaped Latin tokens. Sentence-initial capitalization alone is not evidence of a name.
  const before = newWords.slice(0, i).join("").trimEnd();
  const nameShape = before && !/[.!?。！？]$/u.test(before) ? /[A-Z0-9-]/ : /.[A-Z]|[0-9-]/;
  if (latinTerm.test(old) && latinTerm.test(term) && nameShape.test(old) && nameShape.test(term)) return term;
}

function addCorrections(hub: HubDB, add: Add) {
  const rejected = hub.db.prepare<[string, string], { denied: number }>(`SELECT 1 denied FROM frame_records fr
    JOIN frame_rejections x ON x.frame_id=fr.frame_id WHERE fr.record_id=? AND x.thread_id=? LIMIT 1`);
  const corrected = hub.db.prepare<[], { previous: string; next: string; evidence: string; thread: string | null; at: string }>(`SELECT
      old.text previous,f.text next,f.evidence,f.thread_id thread,f.created_at at
    FROM facts f CROSS JOIN facts old ON old.superseded_by=f.id LEFT JOIN threads t ON t.id=f.thread_id
    WHERE f.origin='user' AND f.invalid_at IS NULL AND old.invalid_at IS NOT NULL
    AND f.kind=old.kind AND f.thread_id IS old.thread_id AND f.project_id IS old.project_id AND f.evidence=old.evidence
    AND (f.thread_id IS NULL OR t.status NOT IN ('archived','abandoned'))`).iterate();
  for (const { previous, next, evidence, thread, at } of corrected) {
    const term = replacementTerm(previous, next);
    if (!term || redactString(next).text !== next) continue;
    const ids: string[] = JSON.parse(evidence);
    if (ids.length && ids.every(id => publicEvidenceRecord(hub, id) && (!thread || !rejected.get(hub.rootId(id) ?? id, thread)))) {
      add(term, Date.parse(at));
    }
  }
}

function collectTerms(hub: HubDB, now: number) {
  let until = Infinity;
  const names = new Map<string, { name: string; recent: boolean; repoAlias: boolean }>();
  const add: Add = (raw, at, repoAlias = false) => {
    if (at > now) { until = Math.min(until, at); return; }
    const name = raw.trim().normalize("NFC"), key = name.toLowerCase();
    const recent = at >= now - RECENT_MS;
    if (recent) until = Math.min(until, at + RECENT_MS + 1);
    const existing = names.get(key);
    // The same repository can occur thousands of times. Its exact spelling already passed validation.
    if (existing?.name === name) {
      existing.recent ||= recent;
      existing.repoAlias &&= repoAlias;
      return;
    }
    const length = Array.from(name).length;
    if (length < 2 || length > MAX_TERM_CHARS || name.split(/\s+/u).length > MAX_TERM_WORDS ||
        !termShape.test(name) || !/\p{L}/u.test(name) ||
        stopWords.has(key) || redactString(name).text !== name) return;
    // A display name is the spelling the user sees when a repo alias differs only in case.
    if (!existing || (Number(repoAlias) - Number(existing.repoAlias) || compareSpelling(name, existing.name)) < 0) {
      names.set(key, { name, recent: recent || !!existing?.recent, repoAlias });
    } else if (recent) existing.recent = true;
  };
  addProjects(hub, now, add);
  addSpeakers(hub, add);
  addCorrections(hub, add);

  const sorted = [...names.values()].sort((a, b) => Number(b.recent) - Number(a.recent) || compareSpelling(a.name, b.name));
  const terms: string[] = [];
  let remaining = MAX_CHARS;
  for (const { name } of sorted) {
    const length = Array.from(name).length;
    if (terms.length === MAX_TERMS || length > remaining) break;
    terms.push(name);
    remaining -= length;
  }
  return { terms, until };
}

/** Rebuild from live structured sources in a single read snapshot. */
export function knownTerms(hub: HubDB, now: number): string[] {
  return hub.db.transaction(() => collectTerms(hub, now).terms)();
}

// A device poll writes receipts, cursors and audit rows itself. total_changes() would
// therefore never hit. Watch only the inputs read above on this connection and use
// data_version to invalidate on any commit from another connection.
const snapshots = new WeakMap<HubDB["db"], {
  token: string; version: unknown; since: number; until: number; terms: string[];
}>();

function snapshotToken(sql: HubDB["db"]) {
  if (!sql.prepare("SELECT 1 FROM sqlite_temp_master WHERE type='table' AND name='known_terms_token'").get()) {
    // Keep only a random marker in SQLite. A savepoint rollback restores its old
    // value, so a result computed inside an aborted transaction cannot be reused.
    sql.exec("CREATE TEMP TABLE known_terms_token (id INTEGER PRIMARY KEY, token TEXT NOT NULL)");
    for (const table of ["records", "projects", "threads", "assignments", "frame_records", "frame_rejections",
      "facts", "distill_state", "devices", "speakers", "voice_embeddings"]) {
      for (const event of ["INSERT", "UPDATE", "DELETE"]) {
        const rows = event === "INSERT" ? ["NEW"] : event === "DELETE" ? ["OLD"] : ["OLD", "NEW"];
        const when = table === "distill_state" ? "WHEN " + rows.map(row =>
          `${row}.k = 'ignored_project_keys' OR ${row}.k GLOB '${distillExclusionPrefix}*'`).join(" OR ") : "";
        const update = table === "devices" && event === "UPDATE" ? " OF id,platform,local_only" : "";
        sql.exec(`CREATE TEMP TRIGGER known_terms_${table}_${event} AFTER ${event}${update} ON main.${table}
          ${when} BEGIN DELETE FROM known_terms_token; END`);
      }
    }
  }
  return sql.prepare<[], { token: string }>("SELECT token FROM temp.known_terms_token WHERE id=1").get()?.token;
}

/** Only call after authenticating the device and checking its current opt-in. */
export function deviceKnownTerms(hub: HubDB, now: number): string[] {
  const sql = hub.db;
  return sql.transaction(() => {
    const version = sql.pragma("data_version", { simple: true });
    const token = snapshotToken(sql), cached = snapshots.get(sql);
    if (cached && cached.token === token && cached.version === version && now >= cached.since && now < cached.until) {
      return cached.terms.slice();
    }
    const result = collectTerms(hub, now);
    const row = sql.prepare<[], { token: string }>(`INSERT OR REPLACE INTO temp.known_terms_token(id,token)
      VALUES(1,hex(randomblob(16))) RETURNING token`).get()!;
    snapshots.set(sql, { ...result, since: now, version, token: row.token });
    return result.terms.slice();
  })();
}

/** Optional spelling context must never block audio retention/deletion sync. Local Mac only. */
export function localTranscriptionTerms(hub: HubDB, now: number): string[] {
  try { return deviceKnownTerms(hub, now).slice(0, 24); }
  catch { return []; }
}
