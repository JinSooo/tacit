import type { HubDB } from "../db.ts";
import type { DraftItem } from "../distill/day-review.ts";
import { localDayStart, localDayStartAt } from "../local-date.ts";
import { newestCorrection, publicRecord } from "../record-catalog.ts";
import { MEDIA_SOURCE } from "./types.ts";

type MediaRow = {
  id:string; title:string; note:string; t_start:string; group_id:string; device:string;
  project_ids:string; hidden:number;
};

// Imports are point events. They don't occupy the running time of a movie, open an
// audio conversation, enter focus intervals or require a successful model summary.
export function importedActivity(hub:HubDB,date:string,privateLocal=false):DraftItem[] {
  const start = localDayStart(date);
  if (start === null || hub.frozen) return [];
  const rows = hub.db.prepare<[number,number], MediaRow>(`
    SELECT r.id,r.t_start,r.device,v.title,m.group_id,
      substr(CASE WHEN v.id=r.id THEN m.note ELSE v.body END,1,240) AS note,
      (SELECT json_group_array(target ORDER BY target) FROM media_links l WHERE l.relation='project' AND l.media_id=r.id) AS project_ids,
      ${privateLocal ? "NOT (" + publicRecord + ")" : "0"} AS hidden
    FROM records r JOIN imported_media m ON m.id=r.id
    JOIN records v ON v.id=coalesce(${newestCorrection("r.id")},r.id)
    WHERE r.source='manual.media' AND r.t_start_ms>=? AND r.t_start_ms<?
    ${privateLocal ? "" : "AND " + publicRecord}
    ORDER BY r.t_start_ms,r.id`).all(start,localDayStartAt(start,1));
  const groups = new Map<string, MediaRow[]>();
  for (const row of rows) {
    // A segment handle must not reveal siblings outside the project in which it was found.
    const key = JSON.stringify([row.group_id,row.device,row.project_ids,row.hidden]);
    const members = groups.get(key) ?? [];
    members.push(row);
    groups.set(key,members);
  }
  return [...groups.values()].map(members => {
    const first = members[0]!;
    const names = [...new Set(members.map(row => row.title))];
    return { id:first.id, title:first.title, t_start:first.t_start, t_end:first.t_start, active_seconds:0,
      excerpt:first.note || names.slice(1,4).join(" · "), record_ids:members.map(r => r.id),
      sources:[MEDIA_SOURCE], devices:[first.device], apps:[], project_id:first.hidden || !privateLocal ? null : JSON.parse(first.project_ids)[0] ?? null };
  });
}
