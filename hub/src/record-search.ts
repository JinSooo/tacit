import type { HubDB } from "./db.ts";
import { InputError } from "./input-error.ts";
import { chatAliases } from "./chat-aliases.ts";
import { recordDeviceFamily, recordDeviceFilter, SCREEN_SOURCES, SKELETON_SOURCES, sourceList } from "./record-sources.ts";
import { foldSearchText, originalSearchRange, type SearchHitRange } from "../../packages/record/search-snippet.ts";
import { participantSearchHits } from "./conversation-participant-alias.ts";
import { mediaTagHits } from "./media/tags.ts";

const hanRun = /[\u3400-\u9fff\uf900-\ufaff]+/g;

/** 与存储实验一致：中文重叠两字，非中文原样交给 unicode61。 */
export function bigram(text: string): string {
  return text.replace(hanRun, run => {
    if (run.length === 1) return ` ${run} `;
    const out = [];
    for (let i = 0; i < run.length - 1; i++) out.push(run.slice(i, i + 2));
    return ` ${out.join(" ")} `;
  });
}

export function recordListCursor(time: number, id: string, tier?: number) {
  return Buffer.from(JSON.stringify(tier === undefined ? [time, id] : [tier, time, id])).toString("base64url");
}

const screenSource = (prefix = "") => `${prefix}source IN (${sourceList(SCREEN_SOURCES)})`;
const tier = (value: number, prefix = "") => `${prefix}source ${value === 0 ? "NOT " : ""}IN (${sourceList(SKELETON_SOURCES)})`;
const screenKey = (prefix = "") => `json_array(${prefix}device,${prefix}title,
  json_extract(${prefix}context,'$.app'),json_extract(${prefix}context,'$.window'),
  json_extract(${prefix}context,'$.url'),${prefix}sensitivity='private')`;
const timeKey = (row: string) => `(${row}.t_start_ms,${row}.id)`;

// Structural indexes only. Frozen v19 snapshots may omit them.
export const recordSearchIndexes = `
  CREATE INDEX IF NOT EXISTS records_content_time ON records(t_start_ms DESC,id DESC) WHERE ${tier(0)};
  CREATE INDEX IF NOT EXISTS records_skeleton_time ON records(t_start_ms DESC,id DESC) WHERE ${tier(1)};
  CREATE INDEX IF NOT EXISTS records_source_time ON records(source,t_start_ms DESC,id DESC);
  CREATE INDEX IF NOT EXISTS records_device_time ON records(device,t_start_ms DESC,id DESC);
  CREATE INDEX IF NOT EXISTS records_screen_group_time ON records(${screenKey()},t_start_ms DESC,id DESC)
    WHERE ${screenSource()};
`;

type Position = [number, string];
export type RecordPageKey = { rowid: number; t_start_ms: number; id: string; tier: number };
export type RecordListOptions = {
  collapseScreenMatches?: boolean; prioritizeContent?: boolean; publicAliasesOnly?: boolean;
  recordFilter?: string; recordFilterArgs?: (string | number)[];
  /** Optional plan hint for the project constraint already enforced by recordFilter. */
  projectId?: string;
};
type Predicate = (row: string, args: unknown[]) => string;
type MatchedKey = RecordPageKey & { screen_group: string | null };

const position = (key: { t_start_ms: number; id: string }): Position => [key.t_start_ms, key.id];
const condition = (parts: string[]) => parts.filter(Boolean).map(part => `AND ${part}`).join(" ");
const ordered = "ORDER BY r.t_start_ms DESC,r.id DESC";

function familyDevices(hub: HubDB, family: NonNullable<ReturnType<typeof recordDeviceFamily>>) {
  // Seek once per distinct stored ID, including imported or unpaired devices.
  // DISTINCT over the same range would step over every record for those IDs.
  return hub.db.prepare<[string, string, string, string], string>(`
    WITH RECURSIVE devices(id) AS (
      SELECT (SELECT device FROM records INDEXED BY records_device_time
        WHERE device >= ? AND device < ? ORDER BY device LIMIT 1)
      UNION ALL
      SELECT (SELECT device FROM records INDEXED BY records_device_time
        WHERE device > devices.id AND device < ? ORDER BY device LIMIT 1)
      FROM devices WHERE id IS NOT NULL
    ) SELECT id FROM devices WHERE id GLOB ?
  `).pluck().all(family.start, family.end, family.end, family.glob);
}

function listCursor(cursor: string | null, prioritized: boolean): { tier: number; position?: Position } {
  if (!cursor) return { tier: 0 };
  try {
    const decoded = Buffer.from(cursor, "base64url");
    if (prioritized && decoded.toString("base64url") !== cursor) throw new Error();
    const parsed: unknown = JSON.parse(decoded.toString("utf8"));
    if (!Array.isArray(parsed) || parsed.length !== (prioritized ? 3 : 2)) throw new Error();
    const [tier, time, id] = prioritized ? parsed : [0, ...parsed];
    if (![0, 1].includes(tier) || !Number.isSafeInteger(time) || typeof id !== "string" || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) throw new Error();
    return { tier, position: [time, id] };
  } catch { throw new InputError("cursor 无效"); }
}

const isSingleHan = (term: string) => /^[\u3400-\u9fff\uf900-\ufaff]$/.test(term);
const ftsQuote = (text: string) => `"${text.replaceAll('"', '""')}"`;
const ftsPhrase = (word: string) => ftsQuote(bigram(word).trim().replace(/\s+/g, " "));
const ftsMatch = (row: string) => `EXISTS (SELECT 1 FROM records_fts WHERE records_fts MATCH ? AND rowid=${row}.rowid)`;

function indexedVariants(term: string, aliases: ReturnType<typeof chatAliases>) {
  return [term, ...aliases.variants(term).filter(variant => Array.from(variant).length > 1)];
}

function indexedPhrase(variants: string[]) {
  return `(${variants.map(ftsPhrase).join(" OR ")})`;
}

function recordTermMatch(term: string, row: string, args: unknown[], variants?: string[]) {
  if (variants) {
    args.push(indexedPhrase(variants));
    return ftsMatch(row);
  }
  args.push(`%${term}%`, `%${term}%`);
  return `(${row}.title LIKE ? ESCAPE '\\' OR ${row}.body LIKE ? ESCAPE '\\')`;
}

function recordDates(params: URLSearchParams) {
  const dates: { from?: number; to?: number } = {};
  for (const field of ["from", "to"] as const) if (params.has(field)) {
    const time = Date.parse(params.get(field)!);
    if (!Number.isFinite(time)) throw new InputError(`${field} 必须是有效时间`);
    dates[field] = time;
  }
  return dates;
}

// Mirror the Han split before applying unicode61's default letter/number/private-use token boundaries.
function* excerptTokens(text: string) {
  const runs = /[\u3400-\u9fff\uf900-\ufaff]+|(?:(?![\u3400-\u9fff\uf900-\ufaff])[\p{L}\p{N}\p{Co}])+/gu;
  for (const { 0: run, index } of text.matchAll(runs)) {
    if (run.length > 1 && isSingleHan(run[0]!)) {
      for (let i = 0; i + 1 < run.length; i++) yield { token: run.slice(i, i + 2), start: index + i, end: index + i + 2 };
    } else yield { token: run.toLowerCase(), start: index, end: index + run.length };
  }
}

interface ExcerptHit extends SearchHitRange { term: number }

function bestExcerptHit(hits: ExcerptHit[]) {
  hits.sort((a, b) => a.end - b.end || a.start - b.start);
  let best: SearchHitRange | undefined, distinct = 0;
  const latestStarts = new Map<number, number>();
  for (const hit of hits) {
    latestStarts.set(hit.term, Math.max(hit.start, latestStarts.get(hit.term) ?? 0));
    let count = 0, start = hit.end;
    for (const [term, index] of latestStarts) {
      if (hit.end - index > 120) latestStarts.delete(term);
      else { count++; start = Math.min(start, index); }
    }
    if (!count) { start = hit.start; count = 1; }
    if (!best || count > distinct || count === distinct && hit.end - start < best.end - best.start) {
      best = { start, end: hit.end };
      distinct = count;
    }
  }
  return best;
}

function excerpt(text: string, hit?: SearchHitRange) {
  if (!hit) {
    let lead = "", size = 0;
    for (const char of text) {
      if (size++ === 120) return lead + "…";
      lead += char;
    }
    return lead || undefined;
  }
  const points = Array.from(text);
  if (points.length <= 120) return text || undefined;
  const first = Array.from(text.slice(0, hit.start)).length, length = Array.from(text.slice(hit.start, hit.end)).length;
  const start = Math.max(0, Math.min(first - Math.min(40, Math.max(0, 120 - length)), points.length - 120));
  const end = start + 120;
  return (start ? "…" : "") + points.slice(start, end).join("") + (end < points.length ? "…" : "");
}

/** Prepare once per query. Excerpts display stored spellings, even when the index matched an alias or folded text. */
export function recordSearchExcerpt(hub: HubDB, terms: string[], scope: "raw" | "public" = "public") {
  if (!terms.length) return (title: string, body: string) => excerpt(body);
  const singles = new Set(terms.filter(isSingleHan));
  const words = [...new Set(terms)].filter(term => !isSingleHan(term));
  const starts = new Map<string, { term: number; tokens: string[] }[]>();
  const aliases = words.length ? chatAliases(hub, scope) : null;
  words.forEach((word, term) => {
    for (const variant of indexedVariants(word, aliases!)) {
      const tokens = [...excerptTokens(foldSearchText(variant))].map(token => token.token);
      const first = tokens[0];
      if (!first) continue;
      const sequences = starts.get(first) ?? [];
      sequences.push({ term, tokens });
      starts.set(first, sequences);
    }
  });
  function find(text: string) {
    const folded = foldSearchText(text);
    const hits: ExcerptHit[] = [];
    if (starts.size) {
      const tokens = [...excerptTokens(folded)];
      tokens.forEach(({ token, start }, i) => {
        for (const candidate of starts.get(token) ?? []) {
          if (candidate.tokens.every((part, offset) => part === tokens[i + offset]?.token)) {
            hits.push({ term: candidate.term, start, end: tokens[i + candidate.tokens.length - 1]!.end });
          }
        }
      });
    }
    [...singles].forEach((han, term) => {
      for (let start = folded.indexOf(han); start >= 0; start = folded.indexOf(han, start + 1)) {
        hits.push({ term: words.length + term, start, end: start + 1 });
      }
    });
    const hit = bestExcerptHit(hits);
    return hit && originalSearchRange(text, folded, hit);
  }
  return (title: string, body: string) => {
    const bodyHit = find(body);
    if (bodyHit) return excerpt(body, bodyHit);
    const titleHit = find(title), preview = excerpt(body);
    return titleHit ? `Title match: ${excerpt(title, titleHit)}${preview ? `\n${preview}` : ""}` : preview;
  };
}
const ftsProbeSize = 1024;
const orderedProbeSize = 512;
const orderedProbeLimit = 8192;
const projectBatchSize = 128;
const projectProbeLimit = 32_768;
const hanScanLimit = 32_768;
const hanProbeBlock = 256;
// A plan hint, never a result limit. In the million-row cold search replay,
// skipping vocabulary gaps can read more pages than probing every suffix.
const hanDirectProbeRowid = 800_000;
const hanBigramRanges = [[0x3400, 0xa000], [0xf900, 0xfb00]] as const;

function ftsPostings(hub: HubDB) {
  return hub.db.prepare<[string, number], number>(
    "SELECT rowid FROM records_fts WHERE records_fts MATCH ? ORDER BY rowid LIMIT ?",
  ).pluck();
}

function probePostings(hub: HubDB, variants: string[][], match: string) {
  if (!match) return [];
  const probe = ftsPostings(hub);
  // FTS5 can read most of a dense pair's postings even when intersecting
  // with a rare word. Only a single unaliased Han pair is equivalent to
  // literal containment in one field: longer phrases can span bigram runs.
  if (variants.length === 2 && !hub.frozen) {
    const i = variants.findIndex(v => v.length === 1 && /^[\u4e00-\u9fa5]{2}$/.test(v[0]!));
    if (i !== -1 && /^[a-z0-9]+$/i.test(variants[1 - i]![0]!)) {
      const pair = variants[i]![0]!;
      const candidates = probe.all(indexedPhrase(variants[1 - i]!), ftsProbeSize + 1);
      if (!candidates.length) return [];
      if (candidates.length <= ftsProbeSize) {
        return hub.db.prepare<[string, string, string], number>(
          `SELECT r.rowid FROM json_each(?) f CROSS JOIN records r ON r.rowid=f.value
            WHERE instr(r.title,?) OR instr(r.body,?)`,
        ).pluck().all(JSON.stringify(candidates), pair, pair);
      }
    }
  }
  return probe.all(match, ftsProbeSize + 1);
}

/** Only use a complete set. Project membership follows the root, even for nested corrections. */
function projectPostings(hub: HubDB, project: string): number[] | null {
  // The fast path must see the same membership as the scoped SQL filter, including
  // manually linked originals without a generated frame or task.
  if (!hub.frozen && hub.db.prepare("SELECT 1 FROM media_links WHERE relation='project' AND target=? LIMIT 1").get(project)) return null;
  const ids = hub.db.prepare<{ project: string; cap: number }, number | null>(`
    WITH RECURSIVE roots(id) AS (
      SELECT f.record_id FROM threads t CROSS JOIN assignments a ON a.thread_id=t.id
      CROSS JOIN frame_records f ON f.frame_id=a.frame_id
      WHERE t.project_id=@project AND t.domain IS NOT 'life' LIMIT @cap
    ), family(id) AS (
      SELECT id FROM roots
      UNION
      SELECT c.id FROM family p CROSS JOIN records c INDEXED BY records_corrects
      WHERE c.corrects=p.id AND c.source='manual.correction' LIMIT @cap
    ) SELECT r.rowid FROM family f LEFT JOIN records r ON r.id=f.id`,
  ).pluck().all({ project, cap: projectProbeLimit + 1 });
  if (ids.length > projectProbeLimit) return null;
  const rows = ids.filter(id => id !== null);
  // One batch can sort in the matched query. Broad projects use the time
  // index instead of fetching every encrypted record to sort it here.
  if (rows.length <= projectBatchSize || rows.length > orderedProbeLimit) return rows;
  return hub.db.prepare<[string], number>(
    `SELECT r.rowid FROM json_each(?) f CROSS JOIN records r ON r.rowid=f.value ${ordered}`,
  ).pluck().all(JSON.stringify(rows));
}

/** undefined means the index could not supply a small, complete candidate set. */
function singleHanPostings(hub: HubDB, han: string): number[] | undefined {
  const schema = hub.db.prepare<[], string>(
    "SELECT sql FROM main.sqlite_schema WHERE type='table' AND name='records_fts'",
  ).pluck().get();
  if (!schema || !/^CREATE VIRTUAL TABLE records_fts USING fts5\(title,\s*body,\s*tokenize='unicode61'(?:,\s*content='record_search_text',\s*content_rowid='rid')?\)$/i.test(schema)) return;

  try {
    // bigram() pads each Han run with spaces. A prefix lookup covers
    // standalone tokens and every pair starting with this character.
    const postings = ftsPostings(hub);
    const candidates = new Set(postings.all(ftsQuote(han) + "*", ftsProbeSize + 1));
    if (candidates.size > ftsProbeSize) return;

    // Only pairs ending with this character remain. For shorter histories
    // skip absent initials using the first occurrence in the live index.
    // With very long posting lists, bounded exact probes avoid walking them.
    const direct = hub.db.prepare("SELECT 1 FROM records WHERE rowid>=? LIMIT 1").get(hanDirectProbeRowid);
    if (!direct) hub.db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS temp.record_search_terms USING fts5vocab(main,records_fts,'instance')");
    const nextTerm = direct ? null : hub.db.prepare<[string, string], string>(
      "SELECT term FROM temp.record_search_terms WHERE term>=? AND term<? ORDER BY term LIMIT 1",
    ).pluck();
    for (const [start, end] of hanBigramRanges) {
      for (let base: number = start; base < end;) {
        const next = nextTerm ? nextTerm.get(String.fromCodePoint(base) + han, String.fromCodePoint(end)) : String.fromCodePoint(base);
        if (!next) break;
        // unicode61 does not fold these ranges. A non-token neighbor can
        // only split the pair, already covered by the prefix probe above.
        const first = next.charCodeAt(0);
        // After a whole missing block, try just this initial. In dense
        // ranges keep batching exact matches instead of seeking per letter.
        const stop = Math.min(end, first + (first - base >= hanProbeBlock ? 1 : hanProbeBlock));
        const terms: string[] = [];
        for (let code = first; code < stop; code++) {
          terms.push(ftsQuote(String.fromCodePoint(code) + han));
        }
        for (const rowid of postings.all(terms.join(" OR "), ftsProbeSize + 1)) candidates.add(rowid);
        if (candidates.size > ftsProbeSize) return;
        base = stop;
      }
    }
    return [...candidates];
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "SQLITE_ERROR" || code === "SQLITE_READONLY") return;
    throw error;
  }
}

function mediaFilter(params: URLSearchParams) {
  const media = params.get("media");
  if (media !== null && !["image","audio","video"].includes(media)) throw new InputError("media 无效");
  return media;
}

export function selectRecordPage(hub: HubDB, params: URLSearchParams, options: RecordListOptions) {
  const { collapseScreenMatches = false, prioritizeContent = false, recordFilter = "" } = options;
  const limit = Number(params.get("limit") ?? 50);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new InputError("limit 必须是 1–500 的整数");
  const cursor = listCursor(params.get("cursor"), prioritizeContent);
  const source = params.get("source");
  const device = params.get("device");
  const dates = recordDates(params);
  function timeFilter(row: string, args: unknown[], before?: Position, latest?: number) {
    const parts: string[] = [];
    if (dates.from !== undefined) { parts.push(`${row}.t_start_ms >= ?`); args.push(dates.from); }
    const end = latest === undefined ? dates.to : Math.min(dates.to ?? latest, latest);
    // A single upper bound lets SQLite seek straight to a deep page even when the request also has a date cap.
    if (before && (end === undefined || before[0] <= end)) { parts.push(`${timeKey(row)} < (?,?)`); args.push(...before); }
    else if (end !== undefined) { parts.push(`${row}.t_start_ms <= ?`); args.push(end); }
    return condition(parts);
  }
  const filters: Predicate[] = [];
  if (source !== null) filters.push((row, args) => { args.push(source); return `${row}.source=?`; });
  const media = mediaFilter(params);
  if (media) filters.push((row,args) => {
    args.push(media);
    return `${row}.source='manual.media' AND json_extract(${row}.context,'$.extra.media_kind')=?`;
  });
  const matchPredicates: Predicate[] = [];
  if (recordFilter) matchPredicates.push((row, args) => {
    args.push(...options.recordFilterArgs ?? []);
    return row === "r" ? `(${recordFilter})` :
      `EXISTS (SELECT 1 FROM records r WHERE r.rowid=${row}.rowid AND (${recordFilter}))`;
  });
  const terms = params.get("q")?.trim().split(/\s+/).filter(Boolean) ?? [];
  const words = terms.filter(term => !isSingleHan(term));
  const aliases = words.length ? chatAliases(hub, options.publicAliasesOnly ? "public" : "raw") : null;
  const variants = words.map(term => indexedVariants(term, aliases!));
  const match = variants.map(indexedPhrase).join(" AND ");
  function textMatches(rowid:number, term:string) {
    const args: unknown[] = [];
    const where = recordTermMatch(term, "r", args, isSingleHan(term) ? undefined : indexedVariants(term, aliases!));
    return !!hub.db.prepare(`SELECT 1 FROM records r WHERE r.rowid=? AND ${where}`).get(rowid, ...args);
  }
  const aliasHits = participantSearchHits(hub, terms, !options.publicAliasesOnly, textMatches);
  const namedRows = [...aliasHits.keys()];
  if (source === null || source === "manual.media") {
    for (const row of mediaTagHits(hub,terms,textMatches)) namedRows.push(row);
  }
  for (const term of terms.filter(isSingleHan)) matchPredicates.push((row, args) => recordTermMatch(term, row, args));

  const keys: RecordPageKey[] = [];
  const sourceTier = source === null ? null : Number(SKELETON_SOURCES.has(source));
  const tiers = !prioritizeContent ? [0] : sourceTier === null ? [0, 1] : [sourceTier];
  if (tiers.at(-1)! < cursor.tier) return { keys, hasMore: false, aliasHits };

  // The initial posting probe is global and bounded. Small complete lists
  // can drive the query directly, even when the time order differs from rowid.
  const postings = probePostings(hub, variants, match);
  if (match && postings.length === 0 && !namedRows.length) return { keys, hasMore: false, aliasHits };
  const small = !!match && postings.length <= ftsProbeSize;
  // Give recent hits the normal fast path. After one underfilled window, a
  // narrow project can drive every remaining tier and device in this snapshot.
  let projectRows: number[] | null | undefined;
  function tryProject() {
    if (options.projectId && projectRows === undefined) projectRows = projectPostings(hub, options.projectId);
    return projectRows;
  }
  // This core block was assigned before Unicode 6.1. The broader legacy
  // single-character syntax also accepts symbols and unassigned code points.
  const han = terms.length === 1 && /^[\u4e00-\u9fa5]$/.test(terms[0]!) ? terms[0] : undefined;
  let hanPostings: number[] | undefined;
  let triedHanIndex = false;

  const indexes = new Set(hub.db.prepare<[], string>(`
    SELECT name FROM main.sqlite_schema WHERE type='index' AND tbl_name='records'
  `).pluck().all());
  const family = recordDeviceFamily(device);
  let familyIds: string[] | undefined;
  const deviceIds = (id: string) => familyIds ??= family ? [id, ...familyDevices(hub, family)] : [id];
  function pageIndex(layer: number, remaining: number): { index: string; latest?: number } {
    const layerIndex = layer === 0 ? "records_content_time" : "records_skeleton_time";
    const scopeIndex = source !== null && indexes.has("records_source_time") ? "records_source_time"
      : source === null && prioritizeContent && indexes.has(layerIndex) ? layerIndex : null;
    if (device === null || small || !indexes.has("records_device_time")) return { index: scopeIndex ?? "records_time" };
    if (!scopeIndex) return { index: "records_device_time" };

    // Count at most one probe of covered device entries across the requested window.
    // Other devices can own every recent record while this device has years of older screens.
    const before = layer === cursor.tier ? cursor.position : undefined;
    const args: unknown[] = [];
    const sample = hub.db.prepare<unknown[], { n: number; last: number | null }>(`
      SELECT count(*) AS n,max(t_start_ms) AS last FROM (
        SELECT r.t_start_ms FROM records r INDEXED BY records_device_time
        WHERE r.device=? ${timeFilter("r", args, before)} ${ordered} LIMIT ?
      )`);
    let needed = Math.max(orderedProbeSize, remaining) + 1;
    let latest: number | undefined;
    for (const id of deviceIds(device)) {
      const { n, last } = sample.get(id, ...args, Math.max(1, needed))!;
      needed = Math.max(0, needed - n);
      if (last !== null && (latest === undefined || last > latest)) latest = last;
    }
    return needed ? { index: "records_device_time" } : { index: scopeIndex, latest };
  }

  function selectLayer(layer: number, scopedDevice: string | null, remaining: number, index: string, latest?: number) {
    const scoped = [...filters];
    if (scopedDevice !== null) scoped.push((row, args) => {
      args.push(scopedDevice);
      return index === "records_device_time" ? `${row}.device=?` : recordDeviceFilter(scopedDevice).replaceAll("r.device", `${row}.device`);
    });
    const scopeArgs: unknown[] = [];
    const scope = scoped.map(predicate => predicate("r", scopeArgs));
    if (prioritizeContent && source === null) scope.push(tier(layer, "r."));
    const table = `records r INDEXED BY ${index}`;
    const before = layer === cursor.tier ? cursor.position : undefined;
    const columns = `r.rowid,r.t_start_ms,r.id,${layer} AS tier`;
    const matchArgs: unknown[] = [];
    const predicates = matchPredicates.map(predicate => predicate("r", matchArgs));

    const collapse = collapseScreenMatches && (!prioritizeContent || layer === 1) &&
      (source === null || SCREEN_SOURCES.has(source));
    const groupTable = indexes.has("records_screen_group_time")
      ? "records newer INDEXED BY records_screen_group_time" : "records newer";
    const representativeArgs: unknown[] = [];
    const representativeTime = collapse ? timeFilter("newer", representativeArgs) : "";
    const representativeFilters = collapse ? [...scoped, ...matchPredicates]
      .map(predicate => predicate("newer", representativeArgs)) : [];
    if (collapse && match) { representativeFilters.push(ftsMatch("newer")); representativeArgs.push(match); }
    const newerScreen = `SELECT 1 FROM ${groupTable} WHERE ${screenSource("newer.")}`;
    const representative = collapse ? `(NOT (${screenSource("r.")}) OR NOT EXISTS (
      ${newerScreen} AND ${screenKey("newer.")}=${screenKey("r.")}
      AND ${timeKey("newer")} > ${timeKey("r")} ${representativeTime} ${condition(representativeFilters)}))` : "";

    const seekArgs = [...scopeArgs];
    const seek = `WHERE 1 ${condition(scope)} ${timeFilter("r", seekArgs, before, latest)}`;
    const fromPostings = (rowids: number[], project = false) => {
      if (!rowids.length) return [];
      const byTime = rowids.length > orderedProbeLimit;
      const input = byTime
        ? `${table} ${seek} AND r.rowid IN (SELECT value FROM json_each(?))`
        : `json_each(?) f CROSS JOIN records r ON r.rowid=f.value ${seek}`;
      const keyword = project && match ? ftsMatch("r") : "";
      const query = hub.db.prepare<unknown[], RecordPageKey>(
        `SELECT ${columns} FROM ${input}
          ${condition([keyword, ...predicates, representative])} ${ordered} LIMIT ?`,
      );
      const tail = [...(keyword ? [match] : []), ...matchArgs, ...representativeArgs];
      if (byTime) return query.all(...seekArgs, JSON.stringify(rowids), ...tail, remaining);
      if (!project) return query.all(JSON.stringify(rowids), ...seekArgs, ...tail, remaining);
      // Only project candidates are in event order across batches.
      const found: RecordPageKey[] = [];
      let take = Math.max(projectBatchSize, remaining * 2);
      for (let i = 0; i < rowids.length && found.length < remaining;) {
        found.push(...query.all(JSON.stringify(rowids.slice(i, i + take)), ...seekArgs, ...tail, remaining - found.length));
        i += take;
        take *= 2;
      }
      return found;
    };

    const aliasArgs: unknown[] = [];
    const aliasWhere = recordFilter ? matchPredicates[0]!("r", aliasArgs) : "";
    // Alias and tag candidates use the same time, source, device and access filters as FTS.
    const named = namedRows.length && layer === 0 ? hub.db.prepare<unknown[], RecordPageKey>(
      `SELECT ${columns} FROM json_each(?) f CROSS JOIN records r ON r.rowid=f.value
        ${seek} ${condition([aliasWhere])} ${ordered} LIMIT ?`,
    ).all(JSON.stringify(namedRows), ...seekArgs, ...aliasArgs, remaining) : [];
    const mergeNamed = (matches: RecordPageKey[]) => named.length ? [...new Map(
      [...matches, ...named].map(key => [key.rowid, key])).values()]
      .sort((a, b) => b.t_start_ms - a.t_start_ms || (a.id < b.id ? 1 : -1)).slice(0, remaining) : matches;

    if (small) return mergeNamed(fromPostings(postings));
    if (projectRows) return mergeNamed(fromPostings(projectRows, true));
    if (!match) {
      const fromTime = (boundary?: Position) => hub.db.prepare<unknown[], RecordPageKey>(
        `SELECT ${columns} FROM ${table} ${seek}
        ${boundary ? `AND ${timeKey("r")} >= (?,?)` : ""}
        ${condition([...predicates, representative])} ${ordered} LIMIT ?`,
      ).all(...seekArgs, ...boundary ?? [], ...matchArgs, ...representativeArgs, remaining);
      if (han || (options.projectId && projectRows === undefined)) {
        if (hanPostings === undefined) {
          const timeBoundary = hub.db.prepare<unknown[], RecordPageKey>(
            `SELECT r.t_start_ms,r.id FROM ${table} ${seek} ${ordered} LIMIT 1 OFFSET ?`,
          );
          const boundary = timeBoundary.get(...seekArgs, orderedProbeSize - 1);
          const probe = fromTime(boundary && position(boundary));
          if (!boundary || probe.length === remaining) return mergeNamed(probe);
          const rows = tryProject();
          if (rows) return mergeNamed(fromPostings(rows, true));
          if (han && !triedHanIndex) {
            // A complete Han candidate list is shared across tiers and
            // devices. Use the date window to decide when to build it.
            const dateArgs: unknown[] = [];
            // With no time bounds a single rowid seek avoids reading 32k
            // cold index entries. Gaps can only change the choice of plan.
            const window = timeFilter("r", dateArgs, before);
            const largeWindow = window
              ? hub.db.prepare<unknown[], number>(`
                  SELECT 1 FROM records r INDEXED BY records_time
                  WHERE 1 ${window} ${ordered} LIMIT 1 OFFSET ?
                `).pluck().get(...dateArgs, hanScanLimit - 1)
              : hub.db.prepare("SELECT 1 FROM records WHERE rowid>=? LIMIT 1").get(hanScanLimit);
            if (largeWindow) {
              hanPostings = singleHanPostings(hub, han);
              triedHanIndex = true;
            }
          }
        }
        if (hanPostings) return mergeNamed(hanPostings.length ? fromPostings(hanPostings) : []);
      }
      return mergeNamed(fromTime());
    }

    // Walk disjoint slices in event order. A sparse intersection (time,
    // source, access, Han or screen groups) must never restart at the
    // beginning of the global keyword posting list.
    const matches: RecordPageKey[] = [];
    const seen = new Set<string>();
    const priorMatch = collapse && before ? hub.db.prepare<unknown[], unknown>(
      `${newerScreen} AND ${screenKey("newer.")}=? AND ${timeKey("newer")} >= (?,?)
        ${representativeTime} ${condition(representativeFilters)} LIMIT 1`,
    ) : null;
    const matchedColumns = `${columns},${collapse ? `CASE WHEN ${screenSource("r.")} THEN ${screenKey("r.")} END` : "NULL"} AS screen_group`;
    let probeSize = Math.max(orderedProbeSize, remaining * 4);
    let upper = before;

    while (matches.length < remaining) {
      const windowArgs = [...scopeArgs];
      const window = `WHERE 1 ${condition(scope)} ${timeFilter("r", windowArgs, upper, latest)}`;
      const boundary = hub.db.prepare<unknown[], RecordPageKey>(
        `SELECT r.t_start_ms,r.id FROM ${table} ${window} ${ordered} LIMIT 1 OFFSET ?`,
      ).get(...windowArgs, probeSize - 1);
      const bounds = boundary ? `${window} AND ${timeKey("r")} >= (?,?)` : window;
      const boundArgs = [...windowArgs, ...(boundary ? position(boundary) : [])];
      const span = hub.db.prepare<unknown[], { lo: number | null; hi: number | null }>(
        `SELECT min(r.rowid) AS lo,max(r.rowid) AS hi FROM ${table} ${bounds}`,
      ).get(...boundArgs)!;
      if (span.lo === null || span.hi === null) break;

      // Use the rowid range as a membership check while walking the time
      // index. Late imports may widen the range, so fall back to FTS checks
      // for the individual records in that time slice.
      const boundedPostings = span.hi - span.lo <= probeSize * 32;
      const keyword = boundedPostings
        ? "r.rowid IN (SELECT rowid FROM records_fts WHERE records_fts MATCH ? AND rowid BETWEEN ? AND ?)"
        : ftsMatch("r");
      // JS numbers bind as REAL. FTS5 needs INTEGER bounds to seek within its posting list.
      const range = boundedPostings ? [BigInt(span.lo), BigInt(span.hi)] : [];
      const candidates = hub.db.prepare<unknown[], MatchedKey>(`SELECT ${matchedColumns} FROM ${table}
        ${bounds} AND ${keyword} ${condition(predicates)} ${ordered} LIMIT ?`,
      ).all(...boundArgs, match, ...range,
        ...matchArgs, collapse ? probeSize : remaining - matches.length);
      for (const candidate of candidates) {
        const group = candidate.screen_group;
        if (group !== null) {
          if (seen.has(group)) continue;
          // The scan already visited all newer matches below the page cursor.
          // Only a match on or above the original cursor can suppress the first
          // matching screen in this group.
          if (priorMatch?.get(group, ...before!, ...representativeArgs)) {
            if (seen.size < orderedProbeLimit) seen.add(group);
            continue;
          }
          seen.add(group);
        }
        matches.push(candidate);
        if (matches.length === remaining) break;
      }
      if (!boundary) break;
      if (matches.length < remaining && projectRows === undefined && options.projectId) {
        const rows = tryProject();
        if (rows) return mergeNamed(fromPostings(rows, true));
      }
      upper = position(boundary);
      probeSize = Math.min(orderedProbeLimit, probeSize * 2);
    }
    return mergeNamed(matches);
  }

  for (const layer of tiers) {
    if (layer < cursor.tier || keys.length > limit) continue;
    const remaining = limit + 1 - keys.length;
    const { index, latest } = pageIndex(layer, remaining);
    const devices = device !== null && index === "records_device_time" ? deviceIds(device) : [device];
    if (devices.length === 1) {
      keys.push(...selectLayer(layer, devices[0]!, remaining, index, latest));
      continue;
    }
    // Each ID contributes at most one page. Screen groups include device, so
    // selecting a representative within one ID has no effect on another.
    const top: RecordPageKey[] = [];
    for (const id of devices) {
      top.push(...selectLayer(layer, id, remaining, index, latest));
      top.sort((a, b) => b.t_start_ms - a.t_start_ms || (a.id === b.id ? 0 : a.id > b.id ? -1 : 1));
      if (top.length > remaining) top.length = remaining;
    }
    keys.push(...top);
  }
  return { keys: keys.slice(0, limit), hasMore: keys.length > limit, aliasHits };
}

export const approximateRecordLimits = {
  results: 5,
  rows: 256,
  recentRows: 128,
  postings: 128,
  postingProbes: 32,
  terms: 12,
  termChars: 64,
  scanChars: 262_144,
  recordChars: 8192,
  deadlineMs: 40,
} as const;

interface ApproximateRecordMatch {
  id: string;
  matched_terms: string[];
  missing_terms: string[];
  match_mode: "partial_terms" | "near_text";
  matched_text?: string;
  location?: SearchHitRange & { field: "body" | "title" };
}

interface ApproximateRow extends RecordPageKey {
  screen_group: string | null;
  match_flags: string;
}

const protectedCharacter = /[\p{N}不没沒別别未無无非勿否禁莫零〇一二三四五六七八九十百千万萬亿億两兩廿卅年月日时時分秒刻点點周週今昨明]/u;
const protectedTerm = /[\p{N}]|版本|星期|[年月日时時分秒周週]|[今昨明][天早晚]|[不没沒別别未無无非勿否禁莫]/u;
const nearPhrase = /^[\u3400-\u9fff\uf900-\ufaff]{6,}$/;

// Shorten only the form of a document, never an arbitrary qualifier such as
// the status of an order. The other term has to match in full, nearby or as the title.
const formName = /^[\u3400-\u9fff]{2}(?:许可证|通行证|出入证|清单|工单|申请单|申请表|登记表|联系表|安排表|登记卡|验证码|兑换券|邀请函|手册)$/;
function documentPlan(terms: string[]): NearPlan | undefined {
  if (terms.length !== 2) return;
  const term = terms.find(word => formName.test(word));
  if (!term) return;
  const subject = terms[0] === term ? terms[1]! : terms[0]!;
  const prefix = term.slice(0, 2);
  if (!/^[\u3400-\u9fff]{3,}$/.test(subject) || formName.test(subject) || subject.includes(prefix)) return;
  return { term, edits: term.length - 3, anchors: [{ text: prefix, offset: 0 }],
    document: { subject, short: prefix + term.slice(-1) } };
}

export function abbreviatedDocument(subject: string, term: string) {
  const plan = documentPlan([subject, term]);
  return plan?.term === term ? plan.document?.short : undefined;
}

export function approximateQueryTerms(q: string) {
  const distinct = new Map<string, string>();
  for (const term of q.trim().split(/\s+/).filter(Boolean)) {
    if (term.length > approximateRecordLimits.termChars) return [];
    const key = foldSearchText(term).toLowerCase();
    if (!distinct.has(key)) distinct.set(key, term);
    if (distinct.size > approximateRecordLimits.terms) return [];
  }
  const terms = [...distinct.values()];
  return terms.length >= 3 || terms.some(term => nearPhrase.test(term)) || documentPlan(terms) ? terms : [];
}

function nearAnchors(term: string) {
  const edits = term.length < 20 ? 1 : 2;
  const count = 2 * edits + 1;
  const anchors = Array.from({ length: count }, (_, i) => {
    const offset = Math.floor(i * (term.length - 2) / (count - 1));
    return { text: term.slice(offset, offset + 2), offset };
  });
  return { edits, anchors };
}

type NearPlan = ReturnType<typeof nearAnchors> & { term: string; document?: { subject: string; short: string } };

let wordBreaks: Intl.Segmenter | undefined;
// A word break alone can still turn 申领单人票 into 申领单. Require a
// natural pause or the start of a predicate after the shortened noun.
const afterDocument = /^(?:$|[\p{P}\s]|[的是已将可在到去请需须应要也都和给有留放还仍尚先再未没不]|[今昨明后前每][天早晚]|[你我他她咱]们|大家)/u;
const documentAction = /^(?:[装贴寄发交送存收挂夹放拿][在到给进好过了]|交至|只能)$/;
const locationAfterPut = /^放(?:[哪这那何]|[\p{Script=Han}]{1,5}[里上旁边处内外下])/u;
// The segmenter can join the result of a verb to the next noun, as
// in 保管 / 好配 / 货 / 单 or 带 / 上进 / 场 / 证.
const beforeDocument = /(?:[收备写填印拿带]好|保管好|保存好|整理好|带上)$/;
function nearWindow(text: string, plan: NearPlan, frequencies: Map<string, number[]>, expired: () => boolean, title: string) {
  if (plan.document) {
    const { short, subject } = plan.document;
    let words: Intl.Segments | undefined;
    for (let start = text.indexOf(short); start >= 0 && !expired(); start = text.indexOf(short, start + 1)) {
      const end = start + short.length;
      const next = text.slice(end, end + 2);
      const action = documentAction.test(next);
      if (!action && !afterDocument.test(next)) continue;
      if (short.endsWith("卡") && next.startsWith("在")) continue; // 卡在 can itself be a verb.
      // 码放 can mean to stack. A location distinguishes 取件码放哪儿 from 取件码放整齐.
      if (short.endsWith("码") && next.startsWith("放") && !action && !locationAfterPut.test(text.slice(end, end + 7))) continue;
      if (title.trim() !== subject) {
        const boundary = /[。！？!?；;\r\n]/;
        const before = text.slice(Math.max(0, start - 100), start).split(boundary).at(-1)!;
        const after = text.slice(end, end + 100).split(boundary, 1)[0]!;
        if (!before.includes(subject) && !after.includes(subject)) continue;
      }
      // “发货单价” is a price, not a “发货单”. Require both word boundaries.
      words ??= (wordBreaks ??= new Intl.Segmenter("zh-Hans", { granularity: "word" })).segment(text);
      const first = words.containing(start), last = words.containing(end - 1);
      const begins = first && (first.index === start ||
        first.index === start - 1 && beforeDocument.test(text.slice(Math.max(0, start - 3), start)));
      if (begins && last && (action || last.index + last.segment.length === end)) {
        return { start, end, edits: plan.edits, score: 1 };
      }
    }
    return;
  }
  const seen = new Set<number>();
  let best: (SearchHitRange & { edits: number; score: number }) | undefined;
  for (const { text: anchor, offset } of plan.anchors) {
    for (let at = text.indexOf(anchor); at >= 0 && !expired(); at = text.indexOf(anchor, at + 1)) {
      const start = at - offset, end = start + plan.term.length;
      if (start < 0 || end > text.length || seen.has(start)) continue;
      seen.add(start);
      let edits = 0;
      for (let j = 0; j < plan.term.length; j++) {
        const actual = text[start + j]!, expected = plan.term[j]!;
        if (actual === expected) continue;
        if (!isSingleHan(actual) || protectedCharacter.test(actual) || protectedCharacter.test(expected)) {
          edits = plan.edits + 1;
          break;
        }
        if (++edits > plan.edits) break;
      }
      if (!edits || edits > plan.edits) continue;
      const score = plan.anchors.reduce((sum, part) => {
        const frequency = frequencies.get(part.text)?.length ?? approximateRecordLimits.postings;
        return sum + (text.startsWith(part.text, start + part.offset) ? 1 / (1 + frequency) : 0);
      }, 0);
      if (!best || edits < best.edits || edits === best.edits && (score > best.score || score === best.score && start < best.start)) {
        best = { start, end, edits, score };
      }
    }
  }
  return best;
}

/** Optional first-page search. Callers supply the complete strict IDs when there are fewer than three. */
export function selectApproximateRecordMatches(hub: HubDB, params: URLSearchParams, options: RecordListOptions, strictIds: string[]) {
  const cap = approximateRecordLimits;
  if (params.has("cursor") || strictIds.length >= 3) return [];
  const terms = approximateQueryTerms(params.get("q") ?? "");
  if (!terms.length || terms.length === 1 && strictIds.length > 0) return [];
  const plans: NearPlan[] = terms.filter(term => nearPhrase.test(term)).map(term => ({ term, ...nearAnchors(term) }));
  const form = !strictIds.length ? documentPlan(terms) : undefined;
  if (form) plans.push(form);
  if (terms.length === 2 && !plans.length) return [];

  const deadline = performance.now() + cap.deadlineMs;
  const expired = () => performance.now() >= deadline;
  const source = params.get("source"), device = params.get("device"), dates = recordDates(params);
  const scopeArgs: unknown[] = [];
  const scope: string[] = [];
  if (source !== null) { scope.push("r.source=?"); scopeArgs.push(source); }
  const media = mediaFilter(params);
  if (media) { scope.push("r.source='manual.media' AND json_extract(r.context,'$.extra.media_kind')=?"); scopeArgs.push(media); }
  if (device !== null) { scope.push(recordDeviceFilter(device)); scopeArgs.push(device); }
  if (dates.from !== undefined) { scope.push("r.t_start_ms>=?"); scopeArgs.push(dates.from); }
  if (dates.to !== undefined) { scope.push("r.t_start_ms<=?"); scopeArgs.push(dates.to); }
  if (options.recordFilter) {
    scope.push(`(${options.recordFilter})`);
    scopeArgs.push(...options.recordFilterArgs ?? []);
  }

  // Pick an ordered prefilter. The complete scope, including visibility, is applied
  // during primary-key lookups so a sparse filter cannot scan the whole time index.
  const indexes = new Set(hub.db.prepare<[], string>(
    "SELECT name FROM main.sqlite_schema WHERE type='index' AND tbl_name='records'").pluck().all());
  const sampleArgs: unknown[] = [];
  const sampleScope: string[] = [];
  let index = "records_time";
  if (device !== null && !recordDeviceFamily(device) && indexes.has("records_device_time")) {
    index = "records_device_time"; sampleScope.push("r.device=?"); sampleArgs.push(device);
  } else if (source !== null && indexes.has("records_source_time")) {
    index = "records_source_time"; sampleScope.push("r.source=?"); sampleArgs.push(source);
  }
  if (dates.from !== undefined) { sampleScope.push("r.t_start_ms>=?"); sampleArgs.push(dates.from); }
  if (dates.to !== undefined) { sampleScope.push("r.t_start_ms<=?"); sampleArgs.push(dates.to); }
  const recent = hub.db.prepare<unknown[], number>(`
    SELECT r.rowid FROM records r INDEXED BY ${index} WHERE 1 ${condition(sampleScope)} ${ordered} LIMIT ?
  `).pluck().all(...sampleArgs, cap.recentRows + 1);
  const completeScope = recent.length <= cap.recentRows;
  const ids = new Set(recent.slice(0, cap.recentRows));
  const aliasIndex = terms.some(term => !isSingleHan(term)) ? chatAliases(hub, options.publicAliasesOnly ? "public" : "raw") : null;
  const variants = terms.map(term => isSingleHan(term) ? undefined : indexedVariants(term, aliasIndex!));

  // Probe one token per term spelling. Reading a single posting list can stop
  // at LIMIT even when the full multi-token phrase has no matches.
  const termAnchors = variants.map(spellings => spellings?.map(spelling => {
    let best = "";
    for (const { token } of excerptTokens(foldSearchText(spelling))) if (token.length > best.length) best = token;
    return best;
  }).filter(Boolean) ?? []);
  const postings = new Map<string, number[]>();
  if (!completeScope) {
    const tokens = new Set([...termAnchors.flat(), ...plans.flatMap(plan => plan.anchors.map(anchor => anchor.text))]);
    const post = hub.db.prepare<[string, number], number>(
      "SELECT rowid FROM records_fts WHERE records_fts MATCH ? ORDER BY rowid DESC LIMIT ?").pluck();
    for (const token of tokens) {
      if (postings.size === cap.postingProbes || expired()) break;
      postings.set(token, post.all(ftsQuote(token), cap.postings + 1));
    }
    for (const rows of [...postings.values()].sort((a, b) => a.length - b.length)) {
      // Dense terms already have a recent scoped sample. Let a few older
      // postings compete without using up all slots before the next token.
      for (const row of rows.slice(0, rows.length > cap.postings ? 8 : cap.postings)) {
        if (ids.size === cap.rows) break;
        ids.add(row);
      }
    }
  }

  const matchArgs: unknown[] = [];
  const matches = terms.map((term, i) => recordTermMatch(term, "r", matchArgs, variants[i]));
  const group = options.collapseScreenMatches ? `CASE WHEN ${screenSource("r.")} THEN ${screenKey("r.")} END` : "NULL";
  const inspect = hub.db.prepare<unknown[], ApproximateRow>(`
    SELECT r.rowid,r.id,r.t_start_ms,CASE WHEN ${tier(0, "r.")} THEN 0 ELSE 1 END AS tier,
      ${group} AS screen_group,json_array(${matches.join(",")}) AS match_flags
    FROM json_each(?) candidate CROSS JOIN records r ON r.rowid=candidate.value
    WHERE 1 ${condition(scope)}
  `);
  const checked = new Set<number>();
  const rows: { row: ApproximateRow; matched: string[]; missing: string[] }[] = [];
  const frequencies = new Map<string, number>();
  const singleHanCount = terms.filter(isSingleHan).length;
  const sizes = singleHanCount ? hub.db.prepare<[string, ...unknown[]], { rowid: number; bytes: number }>(`
    SELECT r.rowid,octet_length(r.title)+octet_length(r.body) AS bytes
    FROM json_each(?) candidate CROSS JOIN records r ON r.rowid=candidate.value WHERE 1 ${condition(scope)}
  `) : undefined;
  let chars: number = cap.scanChars;
  // With a single document plan every possible hit goes through readText
  // with this exact bigram. A complete posting list lets us skip unrelated
  // rows before the visibility and phrase checks. A truncated list cannot
  // exclude newer events inserted earlier, so retain the recent sample.
  const prefix = form && plans.length === 1 && variants.every(v => v?.length === 1)
    ? postings.get(form.anchors[0]!.text) : undefined;
  const candidates = prefix && prefix.length <= cap.postings ? new Set(prefix) : undefined;
  const shortlist = candidates ? [...ids].filter(id => candidates.has(id)) : [...ids];
  for (let i = 0; i < shortlist.length && !expired(); i += 8) {
    let batch = shortlist.slice(i, i + 8);
    if (sizes) {
      const costs = new Map(sizes.all(JSON.stringify(batch), ...scopeArgs).map(row => [row.rowid, row.bytes * singleHanCount]));
      batch = batch.filter(id => {
        const cost = costs.get(id) ?? 0;
        if (cost > chars) return false;
        chars -= cost;
        return true;
      });
    }
    for (const row of inspect.all(...matchArgs, JSON.stringify(batch), ...scopeArgs)) {
      const flags = JSON.parse(row.match_flags) as number[];
      const matched = terms.filter((_, i) => flags[i]), missing = terms.filter((_, i) => !flags[i]);
      for (const term of matched) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
      rows.push({ row, matched, missing });
    }
    for (const id of batch) checked.add(id);
  }
  const checkedScope = completeScope && checked.size === ids.size;
  const completeTerms = new Set(terms.filter((_, i) => checkedScope || termAnchors[i]!.length > 0 &&
    termAnchors[i]!.every(token => {
      const rows = postings.get(token);
      return rows && rows.length <= cap.postings && rows.every(id => checked.has(id));
    })));
  const rareThreshold = checkedScope ? Math.max(2, Math.min(16, Math.floor(rows.length / 5))) : 16;
  const rare = (term: string) => {
    const frequency = frequencies.get(term);
    return completeTerms.has(term) && frequency && frequency <= rareThreshold ? 1 / frequency : 0;
  };
  // A zero-result strict search proves the pair is absent. A different
  // project using the full form should not suppress this project's short form.
  const fuzzyPlans = plans.filter(({ term, document }) =>
    document || !frequencies.has(term) && (terms.length === 1 || completeTerms.has(term)));
  const anchorMatch = [...new Set(fuzzyPlans.flatMap(plan => plan.anchors.map(anchor => ftsQuote(anchor.text))))].join(" OR ");
  const strict = new Set(strictIds);
  const strictGroups = new Set(rows.filter(({ row, missing }) => strict.has(row.id) || missing.length === 0)
    .map(({ row }) => row.screen_group));
  // A strict screen can be outside the bounded shortlist but still own its group.
  if (options.collapseScreenMatches && strictIds.length) {
    const strictScreens = hub.db.prepare<[string], string>(`
      SELECT ${screenKey("r.")} FROM json_each(?) ids CROSS JOIN records r ON r.id=ids.value WHERE ${screenSource("r.")}
    `).pluck().all(JSON.stringify(strictIds));
    for (const group of strictScreens) strictGroups.add(group);
  }

  const readText = anchorMatch ? hub.db.prepare<[number, number, number, string], { title: string; body: string }>(
    `SELECT substr(r.title,1,?) AS title,substr(r.body,1,?) AS body FROM records r WHERE r.rowid=? AND ${ftsMatch("r")}`) : undefined;
  const ranked: { row: ApproximateRow; result: ApproximateRecordMatch; count: number; score: number }[] = [];
  for (const { row, matched, missing } of rows) {
    if (expired()) break;
    if (strict.has(row.id) || missing.length === 0 || row.screen_group !== null && strictGroups.has(row.screen_group)) continue;
    const common = { id: row.id, matched_terms: matched, missing_terms: missing };
    const score = matched.reduce((sum, term) => sum + rare(term), 0);
    let best: { location: NonNullable<ApproximateRecordMatch["location"]>; text: string; score: number; edits: number } | undefined;
    const eligiblePlans = fuzzyPlans.filter(plan => !(terms.length === 2 && matched.length === 0) &&
      !missing.some(term => term !== plan.term && protectedTerm.test(term)));
    if (eligiblePlans.length && chars > 0) {
      const textLimit = Math.min(chars, cap.recordChars);
      const texts = readText!.get(Math.min(textLimit, 512), textLimit, row.rowid, anchorMatch);
      for (const plan of texts ? eligiblePlans : []) {
        for (const field of ["title", "body"] as const) {
          if (!chars || expired()) break;
          const original = texts![field].slice(0, chars);
          chars -= original.length;
          const hit = nearWindow(original, plan, postings, expired, texts!.title);
          if (!hit || best && (hit.edits > best.edits || hit.edits === best.edits && hit.score < best.score)) continue;
          best = { location: { field, start: hit.start, end: hit.end }, text: original.slice(hit.start, hit.end),
            score: hit.score, edits: hit.edits };
        }
      }
    }
    if (best) ranked.push({ row, count: matched.length + 1, score: score + best.score,
      result: { ...common, match_mode: "near_text", matched_text: best.text, location: best.location } });
    else if (terms.length >= 3 && (matched.length >= Math.ceil(2 * terms.length / 3) || matched.length >= 2 && score > 0)) {
      ranked.push({ row, result: { ...common, match_mode: "partial_terms" }, count: matched.length, score });
    }
  }
  ranked.sort((a, b) => b.count - a.count || b.score - a.score ||
    (options.prioritizeContent ? a.row.tier - b.row.tier : 0) || b.row.t_start_ms - a.row.t_start_ms ||
    (a.row.id < b.row.id ? 1 : -1));
  const results: ApproximateRecordMatch[] = [];
  for (const { row, result } of ranked) {
    if (row.screen_group !== null) {
      if (strictGroups.has(row.screen_group)) continue;
      strictGroups.add(row.screen_group);
    }
    results.push(result);
    if (results.length === cap.results) break;
  }
  return results;
}

export function approximateRecordExcerpt(hub: HubDB, match: ApproximateRecordMatch, title: string, body: string, scope: "raw" | "public") {
  if (!match.location) return recordSearchExcerpt(hub, match.matched_terms, scope)(title, body);
  if (match.location.field === "body") return excerpt(body, match.location);
  const preview = excerpt(body);
  return `Title match: ${excerpt(title, match.location)}${preview ? `\n${preview}` : ""}`;
}
