import { lineMetadata, onlyLineChanged } from "./conversation-line-correction.ts";
import type { HubDB, StoredRecord } from "./db.ts";
import { isLocalAudio } from "./record-sources.ts";
import { checkRegisteredLine } from "./segment-cut-registry.ts";

type Cue = { from_us: number; to_us: number; line: number; manifest: string; generation: number; origin: string };
type Registration = { lines: string; manifest: string; epoch: string; generation: number; origin: string;
  start_us: number; end_us: number; tracks: string };

// Free-form corrections can change line boundaries. Follow only the checked,
// immutable chain of single-line edits back to the registered recording.
function originalFor(hub: HubDB, record: string, version: string) {
  const seen = new Set<string>();
  let row: StoredRecord | null = hub.stored(version);
  while (row && row.id !== record) {
    if (seen.has(row.id) || row.sensitivity === "private") return;
    seen.add(row.id);
    const edit = lineMetadata(row);
    if (!edit) return;
    const previous = hub.stored(edit.expected_revision_id);
    if (!previous || !onlyLineChanged(previous, edit, row.body)) return;
    row = previous;
  }
  return row;
}

/** Single utterance only. Neither displayed clocks nor a best text match
 * can locate an original. Registration validated the sample-clock coverage. */
export function passageCue(hub: HubDB, record: string, version: string, start: number, end: number): Cue | undefined {
  const current = hub.effective(record);
  if (current?.id !== version || current.sensitivity === "private" || !isLocalAudio(hub, [record])) return;
  const text = current.body;
  if (text.slice(start, end).includes("\n")) return;
  const line = text.slice(0, start).split("\n").length - 1;
  const original = originalFor(hub, record, version);
  if (!original?.t_end || !original.source_ref || original.sensitivity === "private") return;
  const before = original.body.split("\n")[line], now = text.split("\n")[line];
  if (!before?.trim() || !now?.trim() || /\[(?:已脱敏|redacted)/iu.test(before + "\n" + now)) return;
  // Registration is installed by the recording service, not by every DB reader.
  if (!hub.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='cut_tracks'").get()) return;
  const row = hub.db.prepare<[string, string], Registration>(`
    SELECT c.lines,t.manifest,o.epoch,o.generation,c.origin,c.start_us,c.end_us,t.tracks FROM cut_roots c
    JOIN cut_origins o USING(owner,origin) JOIN cut_tracks t ON t.root=c.root
    WHERE c.root=? AND c.owner=? AND NOT EXISTS (
      SELECT 1 FROM cut_locks l WHERE l.owner=c.owner AND l.origin=c.origin
    )`).get(record, original.device);
  if (!row) return;
  // A damaged or legacy mapping doesn't make the text unreadable.
  try {
    const lines: { line: number; span: [number, number] }[] = JSON.parse(row.lines);
    const matches = lines.filter(item => item.line === line);
    if (matches.length !== 1) return;
    const [from, to] = matches[0].span;
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from >= to ||
        lines.some(other => other.line !== line && other.span[0] < to && other.span[1] > from)) return;
    checkRegisteredLine(original, row, [from, to]);
    const from_us = Number(BigInt(row.epoch) + BigInt(from)), to_us = Number(BigInt(row.epoch) + BigInt(to));
    if (!Number.isSafeInteger(from_us) || !Number.isSafeInteger(to_us)) return;
    return { from_us, to_us, line, manifest: row.manifest, generation: row.generation, origin: row.origin };
  } catch { return; }
}

export function verifiedCue(hub: HubDB, saved: {
  record_id: string; version_id: string; start: number; end: number; cue: string | null;
}) {
  if (!saved.cue) return;
  const live = passageCue(hub, saved.record_id, saved.version_id, saved.start, saved.end);
  if (!live || JSON.stringify(live) !== saved.cue) return;
  return { from_us: live.from_us, to_us: live.to_us, line: live.line };
}
