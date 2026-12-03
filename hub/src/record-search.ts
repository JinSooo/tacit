import type { HubDB } from "./db.ts";
import { InputError } from "./input-error.ts";
import { chatAliases } from "./chat-aliases.ts";
import { recordDeviceFilter, SCREEN_SOURCES, SKELETON_SOURCES, sourceList } from "./record-sources.ts";

/** 与存储实验一致：中文重叠两字，非中文原样交给 unicode61。 */
export function bigram(text: string): string {
  return text.replace(/[\u3400-\u9fff\uf900-\ufaff]+/g, run => {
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

// Structural indexes only. Existing v19 snapshots may omit them and use the same SQL.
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
const ftsProbeSize = 1024;
const orderedProbeSize = 512;
const sparseProbeLimit = 8192;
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
  const scopePredicates: Predicate[] = [];
  const datePredicates: Predicate[] = [];
  if (device !== null) scopePredicates.push((row, args) => {
    args.push(device);
    return recordDeviceFilter(device).replaceAll("r.device", `${row}.device`);
  });
  if (source !== null) scopePredicates.push((row, args) => { args.push(source); return `${row}.source=?`; });
  for (const [field, operator] of [["from", ">="], ["to", "<="]] as const) if (params.has(field)) {
    const time = Date.parse(params.get(field)!);
    if (!Number.isFinite(time)) throw new InputError(`${field} 必须是有效时间`);
    datePredicates.push((row, args) => { args.push(time); return `${row}.t_start_ms ${operator} ?`; });
  }
  scopePredicates.push(...datePredicates);
  const matchPredicates: Predicate[] = [];
  if (recordFilter) matchPredicates.push(row => row === "r" ? `(${recordFilter})` :
    `EXISTS (SELECT 1 FROM records r WHERE r.rowid=${row}.rowid AND (${recordFilter}))`);
  const terms = params.get("q")?.trim().split(/\s+/).filter(Boolean) ?? [];
  const words = terms.filter(term => !isSingleHan(term));
  const aliases = words.length ? chatAliases(hub) : null;
  const match = words.map(term => {
    const variants = aliases!.variants(term).filter(variant => Array.from(variant).length > 1);
    return `(${[term, ...variants].map(ftsPhrase).join(" OR ")})`;
  }).join(" AND ");
  for (const term of terms.filter(isSingleHan)) matchPredicates.push((row, args) => {
    args.push(`%${term}%`, `%${term}%`);
    return `(${row}.title LIKE ? ESCAPE '\\' OR ${row}.body LIKE ? ESCAPE '\\')`;
  });

  const keys: RecordPageKey[] = [];
  const sourceTier = source === null ? null : Number(SKELETON_SOURCES.has(source));
  const tiers = !prioritizeContent ? [0] : sourceTier === null ? [0, 1] : [sourceTier];
  if (tiers.at(-1)! < cursor.tier) return { keys, hasMore: false };

  // A small complete posting list can drive the query directly. Large lists usually
  // fill a page faster from the time index, with a postings fallback for sparse filters.
  const postings = match ? ftsPostings(hub).all(match, ftsProbeSize + 1) : [];
  if (match && postings.length === 0) return { keys, hasMore: false };
  const small = postings.length > 0 && postings.length <= ftsProbeSize;
  // This core block was assigned before Unicode 6.1. The broader legacy
  // single-character syntax also accepts symbols and unassigned code points.
  const han = terms.length === 1 && /^[\u4e00-\u9fa5]$/.test(terms[0]!) ? terms[0] : undefined;
  let hanPostings: number[] | undefined;
  let triedHanIndex = false;

  function collapse(args: unknown[]) {
    if (!collapseScreenMatches || (source !== null && !SCREEN_SOURCES.has(source))) return "";
    const representative = [...scopePredicates, ...matchPredicates].map(predicate => predicate("newer", args));
    if (match) { representative.push(ftsMatch("newer")); args.push(match); }
    // The representative must match every filter except the cursor, including access filtering.
    return `(NOT (${screenSource("r.")}) OR NOT EXISTS (
      SELECT 1 FROM records newer WHERE ${screenSource("newer.")} AND ${screenKey("newer.")}=${screenKey("r.")}
      AND ${timeKey("newer")} > ${timeKey("r")} ${representative.map(filter => `AND ${filter}`).join(" ")}))`;
  }

  for (const layer of tiers) {
    if (layer < cursor.tier || keys.length > limit) continue;
    const remaining = limit + 1 - keys.length;
    const scopeArgs: unknown[] = [];
    const scope = scopePredicates.map(predicate => predicate("r", scopeArgs));
    if (prioritizeContent && source === null) scope.push(tier(layer, "r."));
    if (layer === cursor.tier && cursor.position) {
      scope.push(`${timeKey("r")} < (?,?)`);
      scopeArgs.push(...cursor.position);
    }
    const args = [...scopeArgs];
    const where = [...scope, ...matchPredicates.map(predicate => predicate("r", args))];
    const condition = (parts: string[]) => parts.length ? `WHERE ${parts.join(" AND ")}` : "";
    const ordered = "ORDER BY r.t_start_ms DESC,r.id DESC";
    const columns = `r.rowid,r.t_start_ms,r.id,${layer} AS tier`;
    const canContainScreen = !prioritizeContent || layer === 1;
    const representativeArgs: unknown[] = [];
    const representative = canContainScreen ? collapse(representativeArgs) : "";
    const query = (sql: string, bindings: unknown[]) => hub.db.prepare<unknown[], RecordPageKey>(sql).all(...bindings);
    const fromSmallPostings = (rowids: number[]) => query(
      `SELECT ${columns} FROM json_each(?) f CROSS JOIN records r ON r.rowid=f.value
        ${condition([...where, representative].filter(Boolean))} ${ordered} LIMIT ?`,
      [JSON.stringify(rowids), ...args, ...representativeArgs, remaining]);
    if (!match) {
      if (han) {
        if (hanPostings === undefined) {
          // Probe the recent time slice before looking up possible pairs for a
          // common character. Match and collapse against the full query scope.
          const timeArgs: unknown[] = [];
          const recent = datePredicates.map(predicate => predicate("r", timeArgs));
          if (layer === cursor.tier && cursor.position) {
            recent.push(`${timeKey("r")} < (?,?)`);
            timeArgs.push(...cursor.position);
          }
          const timeBoundary = hub.db.prepare<unknown[], { t_start_ms: number; id: string }>(
            `SELECT r.t_start_ms,r.id FROM records r INDEXED BY records_time
              ${condition(recent)} ${ordered} LIMIT 1 OFFSET ?`,
          );
          const boundary = timeBoundary.get(...timeArgs, orderedProbeSize - 1);
          const withinProbe = boundary ? [`${timeKey("r")} >= (?,?)`] : [];
          const probe = query(`SELECT ${columns} FROM records r
            ${condition([...where, ...withinProbe, representative].filter(Boolean))} ${ordered} LIMIT ?`,
          [...args, ...(boundary ? [boundary.t_start_ms, boundary.id] : []), ...representativeArgs, remaining]);
          if (!boundary || probe.length === remaining) {
            keys.push(...probe);
            continue;
          }
          if (!triedHanIndex && timeBoundary.get(...timeArgs, hanScanLimit - 1)) {
            hanPostings = singleHanPostings(hub, han);
            triedHanIndex = true;
          }
        }
        if (hanPostings) {
          if (hanPostings.length) keys.push(...fromSmallPostings(hanPostings));
          continue;
        }
      }
      keys.push(...query(`SELECT ${columns} FROM records r ${condition([...where, representative].filter(Boolean))}
        ${ordered} LIMIT ?`, [...args, ...representativeArgs, remaining]));
    } else if (small) {
      keys.push(...fromSmallPostings(postings));
    } else {
      // Bound the part of the time index examined by the FTS probe. The time
      // ordering allows LIMIT to stop at the last match even within this bound.
      const estimatedRows = (postings.at(-1)! - postings[0]! + 1) / postings.length * remaining;
      const sparse = estimatedRows > orderedProbeSize;
      const probeSize = sparse ? Math.min(sparseProbeLimit, Math.ceil(estimatedRows * 2)) : Math.max(orderedProbeSize, remaining * 4);
      const boundary = hub.db.prepare<unknown[], { t_start_ms: number; id: string }>(
        `SELECT r.t_start_ms,r.id FROM records r ${condition(scope)} ${ordered} LIMIT 1 OFFSET ?`,
      ).get(...scopeArgs, probeSize - 1);
      const withinProbe = boundary ? [`${timeKey("r")} >= (?,?)`] : [];
      const boundaryArgs = boundary ? [boundary.t_start_ms, boundary.id] : [];
      const fromPostings = (rowidRange?: [number, number]) => {
        const fts = rowidRange ? "records_fts MATCH ? AND f.rowid BETWEEN ? AND ?" : "records_fts MATCH ?";
        const parts = [fts, ...where, ...(rowidRange ? withinProbe : []), representative].filter(Boolean);
        return query(`SELECT ${columns} FROM records_fts f CROSS JOIN records r ON r.rowid=f.rowid
          ${condition(parts)} ${ordered} LIMIT ?`,
        [match, ...rowidRange ?? [], ...args, ...(rowidRange ? boundaryArgs : []), ...representativeArgs, remaining]);
      };
      let matches: RecordPageKey[];
      if (sparse) {
        // The density estimate only picks a plan. The rowid bounds come from
        // actual records in the time slice, so late imports still match.
        const span = hub.db.prepare<unknown[], { lo: number | null; hi: number | null }>(
          `SELECT min(r.rowid) lo,max(r.rowid) hi FROM records r ${condition([...scope, ...withinProbe])}`,
        ).get(...scopeArgs, ...boundaryArgs)!;
        if (span.lo === null || span.hi === null) continue;
        if (span.hi - span.lo > probeSize * 32) {
          keys.push(...fromPostings());
          continue;
        }
        matches = fromPostings([span.lo, span.hi]);
      } else {
        matches = query(`SELECT ${columns} FROM records r
          ${condition([...where, ...withinProbe, ftsMatch("r"), representative].filter(Boolean))}
          ${ordered} LIMIT ?`, [...args, ...boundaryArgs, match, ...representativeArgs, remaining]);
      }
      keys.push(...(!boundary || matches.length === remaining ? matches : fromPostings()));
    }
  }
  return { keys: keys.slice(0, limit), hasMore: keys.length > limit };
}
