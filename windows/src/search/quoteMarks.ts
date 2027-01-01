import type { RecordQuote } from "../backendTypes";

export type QuoteSelection = { record_id: string; version_id: string; start: number; end: number };
export type QuoteMark = QuoteSelection & RecordQuote & { id: string; title: string };
export type QuoteMarkLink = { id: string; generation: number };
export type MarkFilter = { q: string; from?: string; to?: string; source?: string };
export type MarkPage = { marks: QuoteMark[]; next_cursor: string | null };

// Retain only the last known availability. Opening a record can replace the search probe before it returns.
let availability: { generation: number; exists: boolean } | undefined;
export const knownQuoteMarks = (generation: number) => availability?.generation === generation && availability.exists;
export function rememberQuoteMarks(generation: number, exists: boolean) {
  availability = { generation, exists };
}
