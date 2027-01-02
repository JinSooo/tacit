import { screenTextDeadline } from "../../../packages/record/desktop-sources";
import { hubRequest, RequestError } from "../api";
import type { HistoryRecord, RecordQuote } from "../backendTypes";
import type { QuoteSelection } from "../search/quoteMarks";
import type { NoteRecord } from "../timeline/note";

export type Selection = QuoteSelection & { current_version_id: string; text: string };
export type SelectionSource = Selection & { source: string; t_start: string; version_time: string };
export type SavedPassage = QuoteSelection & RecordQuote & {
  id: string;
  note_id: string | null;
  current_version_id?: string;
  cue?: { from_us: number; to_us: number; line: number };
};
export type PassagePage = { passages: SavedPassage[]; next_cursor: string | null };

export function screenDeadline(row: HistoryRecord) {
  return row.context?.extra?.body_expired_at || !row.body ? undefined : screenTextDeadline(row);
}

export function selectedSource(root: HistoryRecord, version: HistoryRecord, range: QuoteSelection): SelectionSource {
  return {
    ...range, source: root.source, t_start: root.t_start, version_time: version.t_start,
    text: version.body.slice(range.start, range.end), current_version_id: root.corrections?.at(-1)?.id ?? root.id,
  };
}

const base = "/v1/saved-passages";
const binding = (scope: number) => ({ backend_generation: String(scope) });
const path = (id: string) => {
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) throw new RequestError(400);
  return base + "/" + id;
};

export function sameSelection(anchor: QuoteSelection & { text: string }, other: QuoteSelection & { text: string }) {
  return anchor.record_id === other.record_id && anchor.version_id === other.version_id &&
    anchor.start === other.start && anchor.end === other.end && anchor.text === other.text;
}

function selectionFields({ record_id, version_id, current_version_id, start, end, text }: Selection) {
  return { record_id, version_id, current_version_id, start, end, text };
}

export const passages = {
  status: (scope: number) => hubRequest<{ excerpts: boolean; pending: boolean }>(base + "/status", { query: binding(scope) }),
  list: (filter: { q?: string; source?: string; from?: string; to?: string; record_id?: string; note_id?: string }, scope: number, cursor?: string) =>
    hubRequest<PassagePage>(base, { query: { ...filter, ...(cursor && { cursor }), ...binding(scope) } }),
  get: async (id: string, scope: number) => {
    const result = await hubRequest<SavedPassage>(path(id), { query: binding(scope) });
    if (result?.id !== id || !result.text) throw new RequestError(404);
    return result;
  },
  save: async (selection: Selection, id: string, scope: number) => {
    const result = await hubRequest<SavedPassage>(base, { method: "POST", query: binding(scope), body: { ...selectionFields(selection), id } });
    if (!result?.id || result.note_id !== null || !sameSelection(result, selection)) throw new RequestError(409);
    return result;
  },
  writeNote: async (selection: Selection, note: NoteRecord, scope: number) => {
    const result = await hubRequest<SavedPassage>(base + "/note", {
      method: "POST", query: binding(scope), body: { ...selectionFields(selection), note },
    });
    if (!result?.id || result.note_id !== note.id || !sameSelection(result, selection)) throw new RequestError(409);
    return result;
  },
  remove: (id: string, scope: number) => hubRequest(path(id), { method: "DELETE", query: binding(scope) }),
};
