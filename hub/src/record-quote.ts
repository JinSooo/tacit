import type { RecordV1 } from "../../packages/record/index.ts";
import type { HubDB } from "./db.ts";
import { WireError } from "./devices/envelope.ts";
import { InputError } from "./input-error.ts";
import { publicRecord } from "./record-catalog.ts";
import { screenTextExpired } from "./screen-text-retention.ts";

export const quoteID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export function quoteRecordID(value: unknown) {
  if (typeof value !== "string" || !quoteID.test(value)) throw new InputError("记录 ID 无效");
  return value;
}

export function quoteRange(start: unknown, end: unknown) {
  if (typeof start !== "number" || !Number.isSafeInteger(start) || start < 0 || start > 400_000) {
    throw new InputError("start 无效");
  }
  if (typeof end !== "number" || !Number.isSafeInteger(end) || end > Math.min(400_000, start + 4096) || end <= start) {
    throw new InputError("end 无效");
  }
  return { start, end };
}

export function quoteText(body: string, start: number, end: number) {
  // Both NSTextView and HTML text controls report UTF-16 offsets.
  const splitsPair = (offset: number) => /[\uD800-\uDBFF]/.test(body[offset - 1] ?? "") &&
    /[\uDC00-\uDFFF]/.test(body[offset] ?? "");
  const text = body.slice(start, end);
  if (end > body.length || splitsPair(start) || splitsPair(end) || !text.trim()) throw new InputError("原话选区无效");
  return text;
}

export function readRecordQuote(hub: HubDB, id: unknown, fields: Record<string, unknown>, requireProject?: (root: string) => void) {
  const recordID = quoteRecordID(id);
  const versionID = quoteRecordID(fields.version_id);
  const { start, end } = quoteRange(fields.start, fields.end);
  const sql = hub.db;
  return sql.transaction(() => {
    const read = sql.prepare<[string], { body: string; source: string; t_start: string; title: string; context: string | null }>(
      `SELECT body,source,t_start,title,context FROM records r WHERE id=? AND ${publicRecord}`);
    const record = read.get(recordID);
    const version = recordID === versionID ? record : read.get(versionID);
    const rootID = record && hub.rootId(recordID);
    if (!rootID || !version || hub.rootId(versionID) !== rootID) throw new WireError(404, "记录不存在");
    const root = recordID === rootID ? record : read.get(rootID);
    if (!root) throw new WireError(404, "记录不存在");
    requireProject?.(rootID);
    const expired = version.body === "" && screenTextExpired({ ...version,
      context: version.context ? JSON.parse(version.context) as RecordV1["context"] : undefined,
    });
    return {
      quote: { record_id: rootID, version_id: versionID, text: expired ? "" : quoteText(version.body, start, end),
        ...(expired ? { body_expired: true as const } : {}),
        source: root.source, t_start: root.t_start, version_source: version.source, version_time: version.t_start },
      title: version.title || root.title, start, end,
    };
  })();
}
