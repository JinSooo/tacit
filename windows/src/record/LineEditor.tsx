import { useEffect, useRef, useState, type FormEvent } from "react";
import { useCompositionGuard } from "../ui/useCompositionGuard";
import { ulid } from "../../../packages/record/identity";
import { correctionKey, normalizedLineText, replaceLine, replaceSpeaker, speakerCorrectionKey, speakerParts } from "../../../packages/record/conversation-line";
import { normalizeParticipantName } from "../../../packages/record/conversation-participant";
import { api, RequestError } from "../api";
import type { HistoryRecord } from "../backendTypes";
import type { Lang } from "../i18n";
import { completeHint } from "../ui/hints";
import { originalRows, type TranscriptRow } from "./transcript";
import { requestErrorMessage } from "../words";
import { recordWords } from "./words";

export interface LineEdit { mode: "text" | "name"; row: TranscriptRow }

/** The same line in whatever version is shown now. */
export const sameLine = (a: TranscriptRow, b: TranscriptRow) => a.record.id === b.record.id && a.source.line_index === b.source.line_index;

const changed = (error: unknown) => error instanceof RequestError && [404, 409].includes(error.status);
const newRevision = () => { const now = new Date(); return { id: ulid(now.getTime()), at: now.toISOString() }; };

/** A changed sentence is stored as a correction of its whole record. */
async function correct(row: TranscriptRow, opening: HistoryRecord, body: string, extra: Record<string, unknown>, { id, at } = newRevision()) {
  const root = row.record.id === opening.id ? opening : await api.record(row.record.id);
  if (!root) throw new RequestError(404);
  const current = root.corrections?.at(-1) ?? root;
  await api.correctRecord({
    id, t_start: at, title: root.title, body, corrects: row.record.id, context: { extra },
    sensitivity: root.sensitivity === "private" ? "private" : current.sensitivity ?? "normal",
  });
  completeHint("conversation");
}

/** Changes only who said this line. Returns false when the line is no longer the one that was shown. */
export async function changeSpeaker(row: TranscriptRow, opening: HistoryRecord, speaker: string) {
  const meta = { expected_revision_id: row.source.revision_id, line_index: row.source.line_index, original_text: row.text,
    original_speaker: speakerParts(row.raw)?.label ?? "" };
  const result = replaceSpeaker({ id: row.source.revision_id, body: row.record.body }, meta, speaker);
  if (result.status !== 200) return false;
  try {
    await correct(row, opening, result.body, { [speakerCorrectionKey]: meta });
    return true;
  } catch (error) {
    if (changed(error)) return false;
    throw error;
  }
}

/** Edits one sentence, or names its speaker, below the line itself. What was typed survives a failure and a newer version. */
export function LineEditor({ edit, opening, lang, typed, busyChanged, close, saved, gone }: {
  edit: LineEdit; opening: HistoryRecord; lang: Lang;
  /** The text as it is being typed, for when the line disappears under the editor. */ typed: (text: string) => void;
  busyChanged: (busy: boolean) => void; close: () => void; saved: () => void; gone: () => void;
}) {
  const t = recordWords(lang), naming = edit.mode === "name";
  const [target, setTarget] = useState(edit.row);
  const [input, setInput] = useState(naming ? edit.row.alias ?? "" : edit.row.text);
  const [newer, setNewer] = useState(false);
  const [error, setError] = useState<string>();
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [busy, setBusy] = useState(false);
  const composition = useCompositionGuard();
  const request = useRef<{ key: string; id: string; at: string }>(undefined);
  const field = useRef<HTMLInputElement>(null);
  const normal = naming ? normalizeParticipantName(input) : normalizedLineText(input);
  const ready = !busy && (needsRefresh || normal != null && normal !== (naming ? target.alias ?? "" : target.text.trim()));
  useEffect(() => { typed(input); }, [input]);
  useEffect(() => { if (!busy) field.current?.focus(); }, [busy]);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!ready || !composition.canSubmit()) return;
    const { record, source } = target, { line_index, revision_id } = source;
    // The same change sent twice is one change.
    const key = JSON.stringify([input, revision_id]);
    if (request.current?.key !== key) request.current = { key, ...newRevision() };
    setBusy(true);
    busyChanged(true);
    setError(undefined);
    try {
      if (needsRefresh) {
        if (!await adopt()) setError(t.nameChanged);
        return;
      }
      if (naming) {
        await api.participantAlias(record.id, {
          v: 1, record_id: record.id, revision_id, line_index, alias_revision: request.current.id, name: normal!,
          expected_alias_revision: record.participant_aliases?.find(alias => alias.participant === target.participant)?.alias_revision ?? null,
        });
        completeHint("conversation");
      } else {
        const meta = { expected_revision_id: revision_id, line_index, original_text: target.text };
        const result = replaceLine({ id: revision_id, body: record.body }, meta, input);
        if (result.status !== 200) throw new Error("not a sentence");
        await correct(target, opening, result.body, { [correctionKey]: meta }, request.current);
      }
      saved();
    } catch (problem) {
      if (!needsRefresh && changed(problem)) {
        setNeedsRefresh(true);
        try {
          if (await adopt()) return;
          setError(t.nameChanged);
          return;
        } catch { /* Keep the draft until the current line can be read. */ }
      }
      setError(requestErrorMessage(problem, lang, t.saveFailed));
    } finally {
      setBusy(false);
      busyChanged(false);
    }
  }

  /** Shows the newer version next to what was typed. True when nothing is left to say about the failure. */
  async function adopt() {
    const fresh = await api.conversation(opening.id);
    setNeedsRefresh(false);
    const row = fresh && originalRows(fresh.records).find(row => sameLine(row, target));
    if (!row?.text.trim() || naming && row.participant !== target.participant) { gone(); return true; }
    if (row.source.revision_id === request.current?.id) { saved(); return true; }
    setTarget(row);
    request.current = undefined;
    if (naming) return false;
    setNewer(true);
    return true;
  }

  const label = naming ? t.nameParticipant : t.editLine;
  return <form className="line-editor" onSubmit={save} onKeyDown={event => {
    if (event.key !== "Escape" || busy || !composition.canSubmit() || event.nativeEvent.isComposing) return;
    event.stopPropagation();
    close();
  }}>
    {newer && <p className="line-editor-newer"><span>{t.currentVersion}</span>{target.text}</p>}
    <input {...composition.inputEvents} ref={field} aria-label={label} placeholder={naming ? label : undefined} value={input} disabled={busy} onChange={event => setInput(event.target.value)} />
    {error && <p className="attention" role="alert">{error}</p>}
    <div className="line-editor-actions">
      <button type="button" className="button" disabled={busy} onClick={close}>{t.cancel}</button>
      <button type="submit" className="button primary" disabled={!ready || composition.composing}>{needsRefresh ? t.retry : t.save}</button>
    </div>
  </form>;
}
