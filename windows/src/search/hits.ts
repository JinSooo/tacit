import type { Project } from "../backendTypes";
import { activityKey, type LocatedItem } from "../localTimeline";
import type { QuoteMark } from "./quoteMarks";
import type { SavedPassage } from "../record/passages";
import { searchGroups, type SearchResults } from "./results";
import type { SearchRecord } from "./snippet";

export type Hit =
  | { key: string; kind: "date"; date: string }
  | { key: string; kind: "item"; item: LocatedItem; date: string; project?: string; candidateProject?: string }
  | { key: string; kind: "record"; record: SearchRecord; excerpt: boolean }
  | { key: string; kind: "disclosure"; item: string; count: number; expanded: boolean }
  | { key: string; kind: "saved"; saved: SavedPassage }
  | { key: string; kind: "mark"; mark: QuoteMark };

// Keyboard navigation and the virtual list must see the same sequence, even
// when a match is in two overlapping segments or has only a title.
export function hits(results: SearchResults | undefined, projects: Project[], expanded: ReadonlySet<string>): Hit[] {
  const rows: Hit[] = [];
  const preview = 3;
  for (const [date, group] of searchGroups(results)) {
    rows.push({ key: "d" + date, kind: "date", date });
    const names = new Set(group.items.map((i) => i.project_id).filter(Boolean)).size > 1;
    const owners = new Map<string, LocatedItem>(),
      matches = new Map<LocatedItem, SearchRecord[]>();
    const rest: SearchRecord[] = [];
    for (const item of group.items) for (const id of item.record_ids ?? []) if (!owners.has(id)) owners.set(id, item);
    for (const record of group.records) {
      const owner = record.snippet?.length ? owners.get(record.id) : undefined;
      if (!owner) {
        rest.push(record);
        continue;
      }
      const excerpts = matches.get(owner) ?? [];
      excerpts.push(record);
      matches.set(owner, excerpts);
    }
    for (const item of group.items) {
      const segment = activityKey(item, item.canonicalDate);
      const project = item.project_id ? projects.find((p) => p.id === item.project_id)?.name : undefined;
      rows.push({
        key: "i" + segment,
        kind: "item",
        date,
        item,
        ...(names ? { project } : { candidateProject: project }),
      });
      const excerpts = matches.get(item);
      if (!excerpts) continue;
      const key = "e" + segment,
        all = expanded.has(key);
      for (const record of all ? excerpts : excerpts.slice(0, preview))
        rows.push({ key: "r" + record.id, kind: "record", record, excerpt: true });
      if (excerpts.length > preview)
        rows.push({ key, kind: "disclosure", item: item.id, expanded: all, count: excerpts.length - preview });
    }
    for (const record of rest) rows.push({ key: "r" + record.id, kind: "record", record, excerpt: false });
  }
  return rows;
}
