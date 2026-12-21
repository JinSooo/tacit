import { createHash } from "node:crypto";
import type { HubDB } from "../db.ts";
import { AGENT_SESSION_SOURCES } from "../../../packages/record/agent-tools.ts";
import type { DraftItem, ReviewItem } from "./day-review.ts";

type Part = ReviewItem | DraftItem;
const followUp = 10 * 60_000;

// Attach only to fresh viewer copies. Never send the source path or turn a reading link into a task assignment.
export function linkReadingGroups(hub: HubDB, date: string, parts: Part[]) {
  const candidates = parts.filter(p => !p.quiet && !p.kind && p.sources?.some(s => AGENT_SESSION_SOURCES.has(s)));
  if (candidates.length < 2) return;
  const ids = [...new Set(candidates.flatMap(p => p.record_ids ?? []))];
  const rows = hub.db.prepare<[string], { id: string; device: string; source: string; source_ref: string | null }>(`
    SELECT id,device,source,source_ref FROM records r WHERE id IN (SELECT value FROM json_each(?))
    AND r.sensitivity <> 'private' AND r.source GLOB '*.session'`).all(JSON.stringify(ids));
  const sessions = new Map(rows.map(r => {
    const ref = r.source_ref?.split("#", 1)[0];
    return [r.id, ref ? JSON.stringify([r.device, r.source, ref]) : null];
  }));
  const previous = new Map<string, { part: Part; end: number; answer: number; project: string | null }>();
  for (const part of candidates.sort((a, b) => Date.parse(a.t_start) - Date.parse(b.t_start))) {
    const keys = new Set(part.record_ids?.filter(id => sessions.has(id)).map(id => sessions.get(id)));
    const key = keys.size === 1 && [...keys][0];
    if (!key) continue;
    const start = Date.parse(part.t_start);
    const end = part.active_intervals?.reduce((last, span) => Math.max(last, Date.parse(span.end)), start)
      ?? (part.active_seconds > 0 ? Date.parse(part.t_end) : start);
    const answer = "evidence" in part ? part.evidence.reduce((last, ref) =>
      sessions.get(ref.id) === key ? Math.max(last, Date.parse(ref.at)) : last, start) : start;
    const prior = previous.get(key);
    let project = part.project_id;
    // A reply can anchor an immediate follow-up, never the waiting interval before that reply.
    if (prior && (!project || !prior.project || project === prior.project) &&
        (start - prior.end <= followUp || (start >= prior.answer && start - prior.answer <= followUp))) {
      const group = prior.part.reading_group ?? createHash("sha256")
        .update(JSON.stringify([date, prior.part.id, prior.part.t_start, key])).digest("hex").slice(0, 32);
      prior.part.reading_group = part.reading_group = group;
      project ??= prior.project;
    }
    previous.set(key, { part, end, answer, project });
  }
}
