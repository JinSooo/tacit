import { createHash } from "node:crypto";
import { toLocalIso } from "../../../packages/record/index.ts";
import { MAC_BROWSER_SOURCE, WINDOWS_BROWSER_SOURCE } from "../../../packages/record/desktop-sources.ts";
import { recordedAppName } from "../../../packages/record/recorded-app-name.ts";
import type { HubDB } from "../db.ts";
import { unionSpans } from "../durations.ts";
import { readGeneral } from "../general-settings.ts";
import { newestCorrection, privateLineage } from "../record-catalog.ts";
import { SKELETON_SOURCES, sourceList } from "../record-sources.ts";
import { redactString } from "../redact.ts";
import { participatingSpans, reviewWindowArgs, type DraftItem, type ReviewItem, type StoredReviewItem } from "./day-review.ts";
import { eligibleDistillRoot } from "./segment-exclusion.ts";
import { timelineApps } from "./timeline-apps.ts";

type Span = [number, number];
type Capture = { id: string; source: string; device: string; title: string; app: string | null; url: string | null;
  t_start_ms: number; t_end: string | null; window: string | null };
type Block = { key: string; start: number; end: number; spans: Span[]; rows: Capture[]; titles: Map<string, Span[]> };
const frameKey = (row: Capture) => JSON.stringify([row.device, row.app, row.window]);
const minute = 60_000;
const milliseconds = (spans: Span[]) => spans.reduce((sum, [start, end]) => sum + end - start, 0);

function focusKey(row: Capture) {
  const url = row.url ? URL.parse(row.url) : null;
  if (url && (url.protocol === "http:" || url.protocol === "https:")) return `host:${url.host}`;
  if (row.source === MAC_BROWSER_SOURCE || row.source === WINDOWS_BROWSER_SOURCE) return null;
  const app = row.app?.trim().toLowerCase();
  return app && app !== "unknown" ? `app:${app}` : null;
}

export function focusBlocks(hub: HubDB, date: string, start: number, end: number,
  items: readonly (StoredReviewItem | DraftItem)[]): ReviewItem[] {
  // Visual events can enrich an existing focus block but never add foreground time.
  const frames = new Map<string, Capture[]>();
  const captures = hub.db.prepare<ReturnType<typeof reviewWindowArgs>, Capture>(`
    SELECT r.id,r.source,r.device,COALESCE(c.title,r.title) title,r.t_start_ms,r.t_end,
      json_extract(r.context,'$.app') app,json_extract(r.context,'$.url') url, json_extract(r.context,'$.window') AS window
    FROM records r LEFT JOIN records c ON c.id=${newestCorrection("r.id")}
    WHERE r.t_start_ms>=? AND r.t_start_ms<? AND (r.t_start_ms>=? OR julianday(r.t_end)>julianday(?))
      AND r.source IN (${sourceList(SKELETON_SOURCES)}) AND (r.t_end IS NOT NULL OR
        (r.source IN ('mac.screen','windows.screen') AND r.kind='event' AND json_extract(r.context,'$.extra.visual_frame')=1 AND c.id IS NULL))
      AND r.sensitivity<>'private' AND NOT ${privateLineage("c.id")} AND ${eligibleDistillRoot}
    ORDER BY r.t_start_ms,r.id`).iterate(...reviewWindowArgs(start, end));
  const blocks: Block[] = [], open = new Map<string, Block>();
  for (const row of captures) {
    if (!row.t_end) {
      if (row.t_start_ms >= start && row.app && row.window) {
        const key = frameKey(row);
        const seen = frames.get(key) ?? [];
        seen.push(row);
        frames.set(key, seen);
      }
      continue;
    }
    const key = focusKey(row), from = Math.max(start, row.t_start_ms), to = Math.min(end, Date.parse(row.t_end));
    if (!key || !(to > from)) continue;
    let block = open.get(key);
    if (!block || from - block.end > 5 * minute) {
      block = { key, start: from, end: to, spans: [], rows: [], titles: new Map() };
      open.set(key, block);
      blocks.push(block);
    }
    block.end = Math.max(block.end, to);
    block.spans.push([from, to]);
    block.rows.push(row);
    const spans = block.titles.get(row.title) ?? [];
    spans.push([from, to]);
    block.titles.set(row.title, spans);
  }
  const longBlocks = blocks.map(block => ({ ...block, spans: unionSpans(block.spans) }))
    .filter(block => milliseconds(block.spans) >= 20 * minute);
  if (!longBlocks.length) return [];
  const lang = readGeneral(hub).language;
  const intersecting = items.filter(item => longBlocks.some(block =>
    Date.parse(item.t_start) < block.end && Date.parse(item.t_end) > block.start));
  const participation = participatingSpans(hub, start, end, lang, intersecting);
  return longBlocks.flatMap(block => {
    const overlap = participation.reduce((ms, [from, to]) =>
      ms + Math.max(0, Math.min(to, block.end) - Math.max(from, block.start)), 0);
    if (overlap > 5 * minute) return [];
    const [title] = [...block.titles].map(([title, spans]) => ({ title, elapsed: milliseconds(unionSpans(spans)) }))
      .sort((a, b) => b.elapsed - a.elapsed);
    const elapsed = milliseconds(block.spans), minutes = Math.round(elapsed / minute);
    const apps = timelineApps(block.rows.map(({ source, app, title }) => {
      const name = recordedAppName(source, app, title);
      return { source, app: app && redactString(app).text, ...(name ? { name: redactString(name).text } : {}) };
    }));
    const matched = block.rows.flatMap(row => {
      if (!row.window || (row.source !== "mac.screen" && row.source !== "windows.screen")) return [];
      const until = Date.parse(row.t_end!);
      return (frames.get(frameKey(row)) ?? [])
        .filter(f => f.t_start_ms >= row.t_start_ms && f.t_start_ms < until);
    });
    const unique = [...new Map(matched.map(f => [f.id, f])).values()];
    const descriptions = unique.filter(f => / · (画面推测|Visual inference) · /.test(f.title));
    const duration = lang === "en" ? `In front for about ${minutes} min` : `在前台约 ${minutes} 分钟`;
    // An isolated observation remains searchable without becoming a timeline conclusion.
    const previous = new Map<string, Capture>();
    descriptions.sort((a, b) => a.t_start_ms - b.t_start_ms);
    const cue = descriptions.find(frame => {
      const key = frameKey(frame), last = previous.get(key);
      previous.set(key, frame);
      return last && frame.t_start_ms - last.t_start_ms <= 2 * minute && frame.title !== last.title;
    });
    return [{
      kind: "focus",
      id: `focus:${date}:${createHash("sha256").update(block.key).digest("hex").slice(0, 24)}:${block.start}`,
      t_start: toLocalIso(block.start), t_end: toLocalIso(block.end), active_seconds: Math.round(elapsed / 1000),
      active_intervals: block.spans.map(([from, to]) => ({ start: new Date(from).toISOString(), end: new Date(to).toISOString() })),
      title: redactString(title!.title).text,
      description: cue ? duration + " · " + redactString(cue.title).text : duration,
      sources: [...new Set(apps.map(app => app.source))], apps,
      record_ids: [...block.rows, ...unique].map(row => row.id), devices: [...new Set(block.rows.map(row => row.device))].sort(),
      project_id: null, evidence: [],
    }];
  });
}
