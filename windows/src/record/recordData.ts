import { api, RequestError } from "../api";
import type { HistoryRecord } from "../backendTypes";
import type { QuoteMark } from "../search/quoteMarks";
import type { Route } from "../session";

export type RecordRoute = Extract<Route, { page: "record" }>;
export type SourceRecord = { record: HistoryRecord; mark?: QuoteMark };
export const evidence = (page: RecordRoute) => (page.origin === "project-evidence" ? page.project : undefined);
export const restricted = (record: HistoryRecord) =>
  record.sensitivity === "private" || record.corrections?.at(-1)?.sensitivity === "private";

export async function loadRecord(page: RecordRoute, signal: AbortSignal): Promise<SourceRecord | null> {
  const { id, mark: marked, passage } = page,
    project = evidence(page);
  if (project) {
    const record = await api.projectEvidenceRecord(project, id);
    signal.throwIfAborted();
    return record ? { record } : null;
  }
  let record = await api.record(id),
    mark: QuoteMark | undefined;
  signal.throwIfAborted();
  if (marked) {
    // Always verify the live mark after reading the source, including its exact boundaries.
    mark = await api.quoteMark(marked.id, marked.generation);
    signal.throwIfAborted();
    const row = record && [record, ...(record.corrections ?? [])].find((v) => v.id === mark!.version_id);
    if (
      !record ||
      record.id !== id ||
      mark.id !== marked.id ||
      mark.record_id !== id ||
      restricted(record) ||
      !row ||
      row.sensitivity === "private" ||
      row.context?.extra?.body_expired_at ||
      !mark.text ||
      mark.start < 0 ||
      mark.end > row.body.length ||
      row.body.slice(mark.start, mark.end) !== mark.text
    )
      throw new RequestError(404);
  }
  if (!record) return null;
  if (passage?.kind === "citation") {
    const cited = [record, ...(record.corrections ?? [])].find((r) => r.id === passage.version);
    if (
      record.id !== id ||
      restricted(record) ||
      !cited ||
      cited.sensitivity === "private" ||
      cited.context?.extra?.body_expired_at
    )
      return null;
  }
  if (!marked && record.source === "manual.correction" && record.corrects) record = await api.record(record.corrects);
  if (!record) return null;
  signal.throwIfAborted();
  return { record, mark };
}
