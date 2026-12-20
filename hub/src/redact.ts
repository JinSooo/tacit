import { isClipboardPassword, redactString } from "../../packages/record/redaction.ts";
export { entropy, redactString } from "../../packages/record/redaction.ts";
import type { RecordV1 } from "../../packages/record/index.ts";

const privateKeyBoundary = /-----(?:BEGIN|END) (?:[A-Z0-9]+ )*PRIVATE KEY-----/u;
const privateKeyWord = /(?<!\P{White_Space})[A-Za-z0-9+/=]{16,}(?!\P{White_Space})/gu;
const privateKeyMarker = "[已脱敏:私钥]";
const adjacentPrivateKeyMarkers = /\[已脱敏:私钥\](?:\p{White_Space}*\[已脱敏:私钥\])+/gu;

/** Apply to fields from the same screen read, before joining reads into a record. */
export function redactScreenRead(fields: string[][]): string[][] {
  if (!fields.some(rows => rows.some(row => privateKeyBoundary.test(row)))) return fields;
  return fields.map(rows => {
    const clean: string[] = [];
    for (const row of rows.flatMap(text => text.split(/\r?\n/u))) {
      const masked = row.split(privateKeyBoundary)
        .map(part => part.replace(privateKeyWord, privateKeyMarker))
        .join(privateKeyMarker)
        .replace(adjacentPrivateKeyMarkers, privateKeyMarker);
      if (masked.includes(privateKeyMarker) && !/\P{White_Space}/u.test(masked.replaceAll(privateKeyMarker, ""))) {
        if (clean.at(-1) !== privateKeyMarker) clean.push(privateKeyMarker);
      } else {
        clean.push(masked);
      }
    }
    return clean;
  });
}

export function redactRecord(record: RecordV1): RecordV1 {
  let count = 0;
  const candidate = record.source === "mac.clipboard" ? record.body.trim() : "";
  const password = isClipboardPassword(candidate) ? candidate : null;
  const redactClipboard = (text: string): string => {
    if (!password) return text;
    const parts = text.split(password);
    count += parts.length - 1;
    return parts.join("[已脱敏:密码]");
  };
  const visit = (value: unknown): unknown => {
    if (typeof value === "string") {
      const result = redactString(value);
      count += result.count;
      return result.text;
    }
    if (Array.isArray(value)) return value.map(visit);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, visit(v)]));
    return value;
  };
  const title = redactClipboard(visit(record.title) as string);
  const body = redactClipboard(visit(record.body) as string);
  const context = record.context === undefined ? undefined : visit(record.context) as RecordV1["context"];
  const people = record.people === undefined ? undefined : visit(record.people) as RecordV1["people"];
  const media = record.media === undefined ? undefined : visit(record.media) as RecordV1["media"];
  return {
    ...record, title, body, ...(record.source_ref == null ? {} : { source_ref: visit(record.source_ref) as string }), ...(people === undefined ? {} : { people }), ...(media === undefined ? {} : { media }), ...(context === undefined ? {} : { context }),
    redactions: (record.redactions ?? 0) + count,
    sensitivity: count && record.sensitivity === "normal" ? "redacted" : record.sensitivity,
  };
}
