import { speakerParts } from "../../../packages/record/conversation-line";
import { RequestError } from "../api";
import type { DayView } from "../backendTypes";
import type { TranscriptRow } from "../record/transcript";

export interface CutPoint { root: string; revision: string; line: number }
export interface CutSelection { first: CutPoint; last: CutPoint }
export interface CutScope { date: string; segment: string; start: string; members: string[] }
export interface CutRequest extends CutSelection, CutScope { op: string; scope: "shared" }
type Interval = [number, number];
export interface CutCommit { v: 1; request: CutRequest; planMac: string; cut: Interval }
export interface CutDevice { target: string; role: string }
export interface CutDelivery extends CutDevice { phase: string; error_code?: string }
export interface CutStatusReply {
  op: string;
  state: string;
  ready?: boolean;
  delivery?: CutDelivery[];
  devices?: Record<string, string>;
}
export interface CutPreviewReply extends CutStatusReply {
  planMac: string;
  cut: Interval;
  copies: CutDevice[];
  targets: { root: string; revision: string; owner: string; audio: string; removed: { line: number; span: Interval }[] }[];
}
interface CutLine {
  id: CutPoint;
  text: string;
  speaker: string;
  span?: Interval;
  removed: boolean;
}
export interface CutPlan {
  commit: CutCommit;
  recordings: { device: CutDevice; context: CutLine[]; expired: boolean }[];
  copies: CutDevice[];
  names?: Record<string, string>;
  removed: CutLine[];
  known: boolean;
  ready: boolean;
}

const point = (row: TranscriptRow): CutPoint => ({ root: row.source.record_id, revision: row.source.revision_id, line: row.source.line_index });
const pointKey = ({ root, revision, line }: CutPoint) => JSON.stringify([root, revision, line]);

export function selectionPoints(rows: TranscriptRow[]): CutSelection | undefined {
  if (rows.some(row => row.record.segment_cut !== true)) return;
  const spoken = rows.filter(row => row.text.trim());
  if (spoken.length) return { first: point(spoken[0]!), last: point(spoken.at(-1)!) };
}

/** A DOM selection intersects the displayed text only. An empty LF line has no selectable characters. */
export function transcriptSelection(transcript: HTMLElement, rows: TranscriptRow[], selection: Selection | null) {
  if (!selection?.rangeCount || selection.isCollapsed) return;
  const selected = selection.getRangeAt(0);
  if (!transcript.contains(selected.startContainer) || !transcript.contains(selected.endContainer)) return;
  const spans = [...transcript.querySelectorAll(".transcript-text")];
  const touched = rows.filter((row, index) => {
    const node = spans[index]?.firstChild;
    if (!row.raw || !node?.textContent || !selected.intersectsNode(node)) return false;
    const start = selected.startContainer === node ? selected.startOffset : 0;
    const end = selected.endContainer === node ? selected.endOffset : node.textContent.length;
    return start < end;
  });
  return selectionPoints(touched);
}

export function resolveCutScope(location: { date: string; segment_id: string | null }, diary: DayView | null, root: string): CutScope {
  const items = [...diary?.drafts ?? [], ...diary?.detail?.items ?? []];
  const candidates = location.segment_id ? items.filter(item => item.id === location.segment_id).slice(0, 1)
    : items.filter(item => item.record_ids?.includes(root));
  const valid = candidates.filter(item => Number.isFinite(Date.parse(item.t_start)) && item.record_ids?.length
    && new Set(item.record_ids).size === item.record_ids.length);
  if (diary?.date !== location.date || valid.length !== 1) throw new RequestError(404);
  const item = valid[0]!;
  return { date: location.date, segment: item.id, start: item.t_start, members: item.record_ids! };
}

export function buildCutPlan(reply: CutPreviewReply, request: CutRequest, rows: TranscriptRow[]): CutPlan {
  const removed: CutLine[] = [];
  let known = true;
  const recordings = reply.targets.map(target => {
    const selected = new Map<number, Interval>();
    for (const entry of target.removed) if (!selected.has(entry.line)) selected.set(entry.line, entry.span);
    const visible = new Set<number>();
    const lines = rows.filter(row => row.source.record_id === target.root && row.source.revision_id === target.revision && row.text.trim())
      .map((row, index): CutLine => {
        const hit = selected.has(row.source.line_index);
        const span = selected.get(row.source.line_index);
        const line = { id: point(row), text: row.text, speaker: speakerParts(row.raw)?.label ?? "",
          span: span?.length === 2 && span[0] < span[1] ? span : undefined, removed: hit };
        if (hit) {
          visible.add(index - 1);
          visible.add(index);
          visible.add(index + 1);
          removed.push(line);
        }
        return line;
      });
    if ([...selected.keys()].some(index => !lines.some(line => line.id.line === index))) known = false;
    return { device: { target: target.owner, role: "recorder" }, context: lines.filter((_, index) => visible.has(index)), expired: target.audio === "expired" };
  });
  const ids = new Set(removed.map(line => pointKey(line.id)));
  return {
    commit: { v: 1, request, planMac: reply.planMac, cut: reply.cut },
    recordings, copies: reply.copies, names: reply.devices, removed, ready: reply.ready === true,
    known: known && ids.size === removed.length && ids.has(pointKey(request.first)) && ids.has(pointKey(request.last)),
  };
}

export function changedLines(previous: CutPlan, next: CutPlan) {
  return new Set(next.removed.filter(line => !previous.removed.some(old =>
    old.id.root === line.id.root && old.id.line === line.id.line && old.text === line.text && old.speaker === line.speaker
    && old.span?.[0] === line.span?.[0] && old.span?.[1] === line.span?.[1])).map(line => pointKey(line.id)));
}

export const cutLineKey = pointKey;
export const sameDevice = (a: CutDevice, b: CutDevice) => a.target === b.target && a.role === b.role;

export function cutInterval(cut: Interval) {
  return cut.map(us => {
    const tenths = Math.floor((us + 50_000) / 100_000);
    return `${String(Math.floor(tenths / 600)).padStart(2, "0")}:${String(Math.floor(tenths / 10) % 60).padStart(2, "0")}.${tenths % 10}`;
  }).join(" – ");
}

export function overlaps(line: CutLine, removed: CutLine[]) {
  const span = line.span;
  return span && removed.some(other => other !== line && other.speaker !== line.speaker && other.span
    && span[0] < other.span[1] && other.span[0] < span[1]);
}

export function deliveryLabel(item: CutDelivery) {
  switch (item.error_code) {
    case "upgrade_required": return "upgrade";
    case "needs_review": return "review";
    case "storage":
    case "key_unavailable": return "failed";
    case undefined:
    case "busy":
      if (item.phase === "cleaned") return "cleaned";
      if (["pending", "blocked", "switched"].includes(item.phase)) return "waiting";
  }
  return "review";
}

export function cutFailure(error: unknown) {
  if (!(error instanceof RequestError)) return "unavailable";
  const { status, serviceCode: code } = error;
  if (code === "接口不存在" || code === "设备操作无效" || code === "upgrade_required") return "unsupported";
  if (code === "needs_review") return "timing";
  if (code === "whole_preview_required") return "whole";
  if (code === "busy" || status === 503 || code === "not_found" || status === 404) return "organizing";
  if (status === 429) return "limit";
  if (code === "changed") return "selectAgain";
  return "unavailable";
}
