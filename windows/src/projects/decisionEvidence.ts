import type { Fact, RecordSummary, TaskEvidence } from "../backendTypes";

export interface DecisionAnchor { record: string; project?: string }
export interface DecisionTarget { id: string; previous: boolean }

export function readableEvidence(row: RecordSummary) {
  return !!row.id && !row.sync_copy && row.sensitivity !== "private";
}

// Only the selected task's live evidence index establishes a link. A shared title,
// an activity in the same task or a citation without a readable record cannot.
export function decisionTarget(anchor: DecisionAnchor, thread: string, project: string | null | undefined,
  live: Fact[], index: TaskEvidence, history: string[]): DecisionTarget | undefined {
  if (!thread || thread !== index.id || (project ?? null) !== (index.project_id ?? null)
    || (anchor.project != null && anchor.project !== project)
    || !index.records?.some(row => row.id === anchor.record && readableEvidence(row))) return;
  const owned = (fact: Fact) => fact.thread_id === thread && (fact.project_id ?? null) === (project ?? null);
  const facts = (index.facts ?? []).filter(owned);
  const decisions = live.filter(fact => owned(fact) && fact.kind === "decision" && !fact.invalid_at && !fact.superseded_by);
  const visible = new Set(decisions.map(row => row.id));
  const current = facts.filter(row => row.kind === "decision" && !row.invalid_at && !row.superseded_by && visible.has(row.id));
  const confirmed = new Set(current.map(row => row.id));
  const previous = facts.filter(row => row.invalid_at && row.superseded_by && row.id !== row.superseded_by
    && confirmed.has(row.superseded_by) && (row.kind === "decision" || row.kind === "rejected"));
  const matches = [...current, ...previous].filter(row => row.evidence.includes(anchor.record));
  if (matches.length !== 1) return;
  const match = matches[0];
  if (match.superseded_by) {
    const next = match.superseded_by;
    if (history.includes(next) && previous.filter(row => row.superseded_by === next).length === 1) return { id: next, previous: true };
  } else if (decisions.some(row => row.id === match.id && row.evidence.includes(anchor.record))) {
    return { id: match.id, previous: false };
  }
}

// Date.parse also accepts a bare date or a time in the reader's local zone.
// Neither can establish that one record followed another.
export function evidenceTime(row: RecordSummary) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(row.t_start)) return;
  const time = Date.parse(row.t_start);
  return Number.isFinite(time) ? time : undefined;
}

export function laterRecords(ids: string[], rows: RecordSummary[]): RecordSummary[] | undefined {
  const required = new Set(ids);
  const visible = rows.filter(readableEvidence);
  const supports = visible.filter(row => required.has(row.id));
  if (!required.size || supports.length !== required.size || new Set(supports.map(row => row.id)).size !== required.size) return;
  let since = -Infinity;
  for (const row of supports) {
    const time = evidenceTime(row);
    if (time === undefined) return;
    since = Math.max(since, time);
  }
  return visible.flatMap(row => {
    const at = evidenceTime(row);
    return at !== undefined && at > since ? [{ row, at }] : [];
  }).sort((a, b) => b.at - a.at || (a.row.id < b.row.id ? 1 : a.row.id === b.row.id ? 0 : -1)).map(item => item.row);
}
