import { useEffect, useState } from "react";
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

export function useQuoteMarkVisibility(enabled: boolean) {
  const [state, setState] = useState({ visible: document.visibilityState !== "hidden", revision: 0 });
  useEffect(() => {
    if (!enabled) return;
    const show = () => setState(previous => ({ visible: document.visibilityState !== "hidden", revision: previous.revision + 1 }));
    const hide = () => setState(previous => ({ ...previous, visible: false }));
    window.addEventListener("focus", show);
    window.addEventListener("blur", hide);
    document.addEventListener("visibilitychange", show);
    return () => {
      window.removeEventListener("focus", show);
      window.removeEventListener("blur", hide);
      document.removeEventListener("visibilitychange", show);
    };
  }, [enabled]);
  return state;
}
