import { ulid } from "../../packages/record/index.ts";
import type { HubDB } from "./db.ts";
import { WireError } from "./devices/envelope.ts";
import { InputError } from "./input-error.ts";
import { publicRecord, recordRoot } from "./record-catalog.ts";
import { quoteID, quoteText, readRecordQuote } from "./record-quote.ts";

export const quoteMarkReads = ["quote-marks.list", "quote-marks.get", "quote-marks.selection"] as const;
export const quoteMarkWrite = "quote-marks.set";
type Fields = Record<string, unknown>;
type MarkRow = { id: string; record_id: string; version_id: string; start: number; end: number };
type MarkedRow = MarkRow & {
  source: string; t_start: string; t_start_ms: number; title: string;
  version_source: string; version_time: string; body: string;
};

const hiddenVersion = `NOT EXISTS (SELECT 1 FROM records r WHERE r.id=quote_marks.version_id AND ${publicRecord})`;

export function ensureQuoteMarks(sql: HubDB["db"]) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS quote_marks(
      id TEXT PRIMARY KEY, record_id TEXT NOT NULL, version_id TEXT NOT NULL,
      start INTEGER NOT NULL, end INTEGER NOT NULL,
      UNIQUE(record_id, version_id, start, end)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS quote_marks_version ON quote_marks(version_id);
    CREATE TRIGGER IF NOT EXISTS quote_marks_delete AFTER DELETE ON records BEGIN
      DELETE FROM quote_marks WHERE record_id=OLD.id OR version_id=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS quote_marks_withdraw AFTER INSERT ON records
      WHEN NEW.source='manual.correction' BEGIN
      DELETE FROM quote_marks WHERE record_id=(${recordRoot("NEW")}) AND ${hiddenVersion};
    END;
  `);
}

export function withdrawPrivateQuoteMarks(sql: HubDB["db"], root: string) {
  sql.prepare(`DELETE FROM quote_marks WHERE record_id=? AND ${hiddenVersion}`).run(root);
}

const visibleMarks = `
  SELECT m.*, root.source, root.t_start, root.t_start_ms,
    COALESCE(NULLIF(r.title, ''), root.title) AS title, r.source AS version_source, r.t_start AS version_time, r.body
  FROM quote_marks m JOIN records root ON root.id=m.record_id JOIN records r ON r.id=m.version_id
  WHERE ${publicRecord} AND root.id=(${recordRoot("r")})`;

function present(row: MarkedRow) {
  const { body, t_start_ms, ...location } = row;
  return { ...location, text: quoteText(body, row.start, row.end) };
}

function filter(value: unknown, name: string, max: number) {
  if (value === undefined) return "";
  if (typeof value !== "string" || value.length > max) throw new InputError(`${name} 无效`);
  return value;
}

function dateBound(body: Fields, name: string) {
  const input = filter(body[name], name, 64);
  if (!input) return null;
  const time = Date.parse(input);
  if (!Number.isFinite(time)) throw new InputError(`${name} 无效`);
  return time;
}

function cursor(value: unknown): [number, string] | null {
  if (value === undefined) return null;
  const input = filter(value, "cursor", 128);
  let tuple: unknown;
  try { tuple = JSON.parse(Buffer.from(input, "base64url").toString()); } catch { throw new InputError("cursor 无效"); }
  if (!Array.isArray(tuple) || tuple.length !== 2 || !Number.isSafeInteger(tuple[0])
      || typeof tuple[1] !== "string" || !quoteID.test(tuple[1])) throw new InputError("cursor 无效");
  return [tuple[0], tuple[1]];
}

const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** Saved selections use the same date boundaries, term matching and stable cursor as marks. */
export function quoteFilter(fields: Fields) {
  const terms = filter(fields.q, "q", 4096).split(/\s+/u).map(fold).filter(Boolean);
  const source = filter(fields.source, "source", 96);
  const from = dateBound(fields, "from"), to = dateBound(fields, "to");
  if (from !== null && to !== null && from > to) throw new InputError("日期范围无效");
  const before = cursor(fields.cursor);
  return {
    where: `${from !== null ? "AND root.t_start_ms>=?" : ""}
      ${to !== null ? "AND root.t_start_ms<=?" : ""}
      ${source ? "AND root.source=?" : ""}
      ${before ? "AND (root.t_start_ms,m.id)<(?,?)" : ""}`,
    params: [...(from === null ? [] : [from]), ...(to === null ? [] : [to]), ...(source ? [source] : []), ...(before ?? [])],
    matches(text: string) {
      if (!terms.length) return true;
      const normalized = fold(text);
      return terms.every(term => normalized.includes(term));
    },
  };
}

export function quoteCursor(row: { t_start_ms: number; id: string }) {
  return Buffer.from(JSON.stringify([row.t_start_ms, row.id])).toString("base64url");
}

export class QuoteMarks {
  constructor(private readonly hub: HubDB) {}

  selection(fields: Fields, marked?: boolean) {
    const sql = this.hub.db;
    const work = sql.transaction(() => {
      const { quote, start, end } = readRecordQuote(this.hub, fields.record_id, fields);
      if (quote.body_expired) return { marked: false, can_mark: false, body_expired: true as const };
      const key = [quote.record_id, quote.version_id, start, end] as const;
      if (marked === true) {
        sql.prepare("INSERT INTO quote_marks VALUES (?,?,?,?,?) ON CONFLICT(record_id,version_id,start,end) DO NOTHING")
          .run(ulid(), ...key);
      } else if (marked === false) {
        sql.prepare("DELETE FROM quote_marks WHERE record_id=? AND version_id=? AND start=? AND end=?").run(...key);
      }
      return { marked: !!sql.prepare("SELECT 1 FROM quote_marks WHERE record_id=? AND version_id=? AND start=? AND end=?").get(...key) };
    });
    return marked === undefined ? work() : work.immediate();
  }

  set(fields: Fields) {
    if (typeof fields.marked !== "boolean") throw new InputError("marked 无效");
    return this.selection(fields, fields.marked);
  }

  get(id: unknown) {
    if (typeof id !== "string" || !quoteID.test(id)) throw new InputError("重点 ID 无效");
    const row = this.hub.db.prepare<[string], MarkedRow>(`${visibleMarks} AND m.id=?`).get(id);
    if (!row) throw new WireError(404, "重点原话已撤下");
    return present(row);
  }

  list(fields: Fields) {
    const filter = quoteFilter(fields);
    const rows = this.hub.db.prepare<unknown[], MarkedRow>(`${visibleMarks} ${filter.where}
      ORDER BY root.t_start_ms DESC,m.id DESC`).iterate(...filter.params);
    const marks: ReturnType<typeof present>[] = [];
    let next_cursor: string | null = null;
    let last: MarkedRow | undefined;
    for (const row of rows) {
      const mark = present(row);
      if (!filter.matches(mark.text)) continue;
      if (marks.length === 20 && last) {
        next_cursor = quoteCursor(last);
        break;
      }
      marks.push(mark);
      last = row;
    }
    return { marks, next_cursor };
  }
}

export function quoteMarkQuery(params: URLSearchParams) {
  const fields: Fields = Object.fromEntries(params);
  for (const key of ["start", "end"]) if (params.has(key)) fields[key] = Number(params.get(key) || NaN);
  return fields;
}
