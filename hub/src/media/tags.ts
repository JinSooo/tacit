import type { HubDB } from "../db.ts";

// The redacted record holds the ordered tags. A secondary lookup in media_links
// avoids scanning the records table and keeps tags out of the quoted transcript.
export function indexMediaTags(hub:HubDB, id:string) {
  hub.db.prepare(`INSERT OR IGNORE INTO media_links(media_id,relation,target)
    SELECT r.id,'tag',t.value FROM records r, json_each(r.context,'$.extra.tags') t
    WHERE r.id=? AND r.source='manual.media' AND t.type='text' LIMIT 20`).run(id);
}

export function mediaTagHits(hub:HubDB, terms:string[], textMatches:(row:number,term:string) => boolean) {
  if (hub.frozen || !terms.length) return [];
  const folded = terms.map(term => term.toLowerCase());
  const rows = hub.db.prepare<[string], {rowid:number;target:string}>(`SELECT r.rowid,l.target
    FROM media_links l CROSS JOIN records r ON r.id=l.media_id
    WHERE l.relation='tag' AND EXISTS (SELECT 1 FROM json_each(?) t WHERE instr(lower(l.target),lower(t.value)))`)
    .all(JSON.stringify(terms));
  const hits = new Map<number, Set<number>>();
  for (const {rowid,target} of rows) {
    const tag = target.toLowerCase();
    for (let i=0; i<folded.length; i++) if (tag.includes(folded[i]!)) {
      if (!hits.has(rowid)) hits.set(rowid,new Set());
      hits.get(rowid)!.add(i);
    }
  }
  return Array.from(hits).filter(([row,matched]) => terms.every((term,i) => matched.has(i) || textMatches(row,term)))
    .map(([row]) => row);
}
