import type { HubDB } from "./db.ts";
import { InputError } from "./input-error.ts";
import { chatAliases } from "./chat-aliases.ts";
import { recordDeviceFamily, recordDeviceFilter, SCREEN_SOURCES, SKELETON_SOURCES, sourceList } from "./record-sources.ts";
import { foldSearchText, originalSearchRange, type SearchHitRange } from "../../packages/record/search-snippet.ts";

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
export type RecordListOptions = { collapseScreenMatches?: boolean; prioritizeContent?: boolean; recordFilter?: string };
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
export function recordSearchExcerpt(hub: HubDB, terms: string[]) {
  if (!terms.length) return (title: string, body: string) => excerpt(body);
  const singles = new Set(terms.filter(isSingleHan));
  const words = [...new Set(terms)].filter(term => !isSingleHan(term));
  const starts = new Map<string, { term: number; tokens: string[] }[]>();
  const aliases = words.length ? chatAliases(hub) : null;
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
const hanScanLimit = 32_768;
const hanBigramRanges = [[0x3400, 0xa000], [0xf900, 0xfb00]] as const;

function ftsPostings(hub: HubDB) {
  return hub.db.prepare<[string, number], number>(
    "SELECT rowid FROM records_fts WHERE records_fts MATCH ? ORDER BY rowid LIMIT ?",
  ).pluck();
}

/** undefined means the index could not supply a small, complete candidate set. */
function singleHanPostings(hub: HubDB, han: string): number[] | undefined {
  const schema = hub.db.prepare<[], string>(
    "SELECT sql FROM main.sqlite_schema WHERE type='table' AND name='records_fts'",
  ).pluck().get();
  if (!schema || !/^CREATE VIRTUAL TABLE records_fts USING fts5\(title,\s*body,\s*tokenize='unicode61'\)$/i.test(schema)) return;

  try {
    const postings = ftsPostings(hub);
    const candidates = new Set(postings.all(ftsQuote(han), ftsProbeSize + 1));
    if (candidates.size > ftsProbeSize) return;

    // bigram() pads the run with spaces. An indexed Han is either alone or
    // part of an adjacent pair. unicode61 doesn't fold these ranges; an
    // unassigned or symbol neighbor can only split the pair.
    // Use bounded exact OR queries. Vocabulary range seeks can read through
    // a frequent term's entire posting list just to find the next term.
    for (const [start, end] of hanBigramRanges) {
      for (let base = start; base < end; base += 128) {
        const terms: string[] = [];
        for (let code = base; code < Math.min(base + 128, end); code++) {
          const neighbor = String.fromCodePoint(code);
          terms.push(ftsQuote(neighbor + han), ftsQuote(han + neighbor));
        }
        for (const rowid of postings.all(terms.join(" OR "), ftsProbeSize + 1)) candidates.add(rowid);
        if (candidates.size > ftsProbeSize) return;
      }
    }
    return [...candidates];
  } catch (error) {
    if ((error as { code?: string }).code === "SQLITE_ERROR") return;
    throw error;
  }
}

export function selectRecordPage(hub: HubDB, params: URLSearchParams, options: RecordListOptions) {
  const { collapseScreenMatches = false, prioritizeContent = false, recordFilter = "" } = options;
  const limit = Number(params.get("limit") ?? 50);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new InputError("limit 必须是 1–500 的整数");
  const cursor = listCursor(params.get("cursor"), prioritizeContent);
  const source = params.get("source");
  const device = params.get("device");
  const dates: { from?: number; to?: number } = {};
  for (const field of ["from", "to"] as const) if (params.has(field)) {
    const time = Date.parse(params.get(field)!);
    if (!Number.isFinite(time)) throw new InputError(`${field} 必须是有效时间`);
    dates[field] = time;
  }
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
  const matchPredicates: Predicate[] = [];
  if (recordFilter) matchPredicates.push(row => row === "r" ? `(${recordFilter})` :
    `EXISTS (SELECT 1 FROM records r WHERE r.rowid=${row}.rowid AND (${recordFilter}))`);
  const terms = params.get("q")?.trim().split(/\s+/).filter(Boolean) ?? [];
  const words = terms.filter(term => !isSingleHan(term));
  const aliases = words.length ? chatAliases(hub) : null;
  const match = words.map(term => indexedPhrase(indexedVariants(term, aliases!))).join(" AND ");
  for (const term of terms.filter(isSingleHan)) matchPredicates.push((row, args) => {
    args.push(`%${term}%`, `%${term}%`);
    return `(${row}.title LIKE ? ESCAPE '\\' OR ${row}.body LIKE ? ESCAPE '\\')`;
  });

  const keys: RecordPageKey[] = [];
  const sourceTier = source === null ? null : Number(SKELETON_SOURCES.has(source));
  const tiers = !prioritizeContent ? [0] : sourceTier === null ? [0, 1] : [sourceTier];
  if (tiers.at(-1)! < cursor.tier) return { keys, hasMore: false };

  // The initial posting probe is global and bounded. Small complete lists
  // can drive the query directly, even when the time order differs from rowid.
  const postings = match ? ftsPostings(hub).all(match, ftsProbeSize + 1) : [];
  if (match && postings.length === 0) return { keys, hasMore: false };
  const small = postings.length > 0 && postings.length <= ftsProbeSize;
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
    const fromSmallPostings = (rowids: number[]) => hub.db.prepare<unknown[], RecordPageKey>(
      `SELECT ${columns} FROM json_each(?) f CROSS JOIN records r ON r.rowid=f.value
        ${seek} ${condition([...predicates, representative])} ${ordered} LIMIT ?`,
    ).all(JSON.stringify(rowids), ...seekArgs, ...matchArgs, ...representativeArgs, remaining);

    if (small) return fromSmallPostings(postings);
    if (!match) {
      const fromTime = (boundary?: Position) => hub.db.prepare<unknown[], RecordPageKey>(
        `SELECT ${columns} FROM ${table} ${seek}
        ${boundary ? `AND ${timeKey("r")} >= (?,?)` : ""}
        ${condition([...predicates, representative])} ${ordered} LIMIT ?`,
      ).all(...seekArgs, ...boundary ?? [], ...matchArgs, ...representativeArgs, remaining);
      if (han) {
        if (hanPostings === undefined) {
          const timeBoundary = hub.db.prepare<unknown[], RecordPageKey>(
            `SELECT r.t_start_ms,r.id FROM ${table} ${seek} ${ordered} LIMIT 1 OFFSET ?`,
          );
          const boundary = timeBoundary.get(...seekArgs, orderedProbeSize - 1);
          const probe = fromTime(boundary && position(boundary));
          if (!boundary || probe.length === remaining) return probe;
          if (!triedHanIndex) {
            // A complete Han candidate list is shared across tiers and
            // devices. Use the date window to decide when to build it.
            const dateArgs: unknown[] = [];
            const largeWindow = hub.db.prepare<unknown[], number>(`
              SELECT 1 FROM records r INDEXED BY records_time
              WHERE 1 ${timeFilter("r", dateArgs, before)} ${ordered} LIMIT 1 OFFSET ?
            `).pluck().get(...dateArgs, hanScanLimit - 1);
            if (largeWindow) {
              hanPostings = singleHanPostings(hub, han);
              triedHanIndex = true;
            }
          }
        }
        if (hanPostings) return hanPostings.length ? fromSmallPostings(hanPostings) : [];
      }
      return fromTime();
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
      const candidates = hub.db.prepare<unknown[], MatchedKey>(`SELECT ${matchedColumns} FROM ${table}
        ${bounds} AND ${keyword} ${condition(predicates)} ${ordered} LIMIT ?`,
      ).all(...boundArgs, match, ...boundedPostings ? [span.lo, span.hi] : [],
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
      upper = position(boundary);
      probeSize = Math.min(orderedProbeLimit, probeSize * 2);
    }
    return matches;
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
  return { keys: keys.slice(0, limit), hasMore: keys.length > limit };
}
