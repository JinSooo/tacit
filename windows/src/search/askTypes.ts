import type { Lang } from "../i18n";

export interface AskScope {
  from?: string;
  to?: string;
  source?: string;
  marked_only?: boolean;
  time_zone: string;
}

export interface AskInput {
  question: string;
  language: Lang;
  history: { question: string; answer: string }[];
  scope: AskScope;
}

export interface AskEvidence {
  n: number;
  record_id: string;
  version_id: string;
  title: string;
  source: string;
  quote?: string;
  t_start: string;
  mark_id?: string;
}

export interface AskQuery {
  keywords: string;
  from?: string | null;
  to?: string | null;
  source?: string | null;
}

export type AskReply =
  | { status: "answered"; sentences: { text: string; cites: number[] }[]; evidence: AskEvidence[]; queries: AskQuery[] }
  | { status: "not_found"; queries: AskQuery[] }
  | { status: "error"; error: string; until?: string; queries: AskQuery[] };
