import { useRef, useState } from "react";
import { ClockIcon, PlusIcon, XIcon } from "@phosphor-icons/react";
import { api, RequestError } from "../api";
import { ConfirmDialog } from "../ConfirmDialog";
import { formatReadingDate, localDay, toDayKey } from "../dates";
import { formatTime, type Lang } from "../i18n";
import { useCompositionGuard } from "../ui/useCompositionGuard";
import { requestErrorMessage, words } from "../words";
import { noteInstant, noteRecord, parseNoteClock, noteTimeProblem, noteTitle, noteTitleTooLong, type NoteDraft, type NoteMoment, type NoteRecord } from "./note";
import { DateButton } from "./Calendar";
import { timelineWords } from "./words";

/** Adds something that no source recorded. `day` is the day on screen: a note written there is about that day. */
export function NoteDialog({ day, lang, close, saved }: { day: string; lang: Lang; close: () => void; saved: () => void }) {
  const t = timelineWords(lang), common = words(lang);
  const [draft, setDraft] = useState<NoteDraft>(() => ({ title: "", text: "", start: { day, time: new Date().toTimeString().slice(0, 5) } }));
  const composition = useCompositionGuard();
  const [editingClock, setEditingClock] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // The same ID again when the answer to the first attempt was lost, so that a retry cannot add the note twice.
  const sent = useRef<{ draft: NoteDraft; record: NoteRecord }>(undefined);
  const title = noteTitle(draft.title), tooLong = noteTitleTooLong(title), problem = noteTimeProblem(draft);
  const change = (next: Partial<NoteDraft>) => { setDraft(previous => ({ ...previous, ...next })); setError(undefined); };
  const dismiss = () => { if (!busy) close(); };

  async function save() {
    if (busy || !title || tooLong || problem || !composition.canSubmit()) return;
    setBusy(true);
    setError(undefined);
    if (sent.current?.draft !== draft) sent.current = { draft, record: noteRecord(draft) };
    try {
      await api.addNote(sent.current.record);
      saved();
      close();
    } catch (failure) {
      setError(requestErrorMessage(failure, lang, failure instanceof RequestError && failure.reason === "note_rejected" ? t.noteFailed : common.serviceUnavailable));
      setBusy(false);
    }
  }

  const today = toDayKey();
  const moment = (label: string, value: NoteMoment, set: (next: NoteMoment) => void, from?: string) => <>
    <span>{label}</span>
    <DateButton className="button note-date" day={value.day} today={today} min={from} max={from ? "9999-12-31" : today}
      ready={false} lang={lang} label={`${label} ${t.date}`} disabled={busy} pick={day => set({ ...value, day })}>
      {formatReadingDate(localDay(value.day), lang)}
    </DateButton>
    <NoteClockField label={`${label} ${t.time}`} lang={lang} value={value} set={set} disabled={busy} onEditing={setEditingClock} />
  </>;

  return <ConfirmDialog title={t.noteTitle} close={dismiss}>
    <form className="note" aria-busy={busy} onSubmit={event => { event.preventDefault(); void save(); }}>
      <div className="note-text">
        <input autoFocus aria-label={t.noteName} placeholder={t.noteWhat} value={draft.title} readOnly={busy} {...composition.inputEvents} onChange={event => change({ title: event.target.value })} />
        <textarea rows={5} aria-label={t.noteDetails} placeholder={t.noteDetails} value={draft.text} readOnly={busy} {...composition.inputEvents} onChange={event => change({ text: event.target.value })} />
      </div>
      <div className="note-times">
        {moment(t.noteStart, draft.start, start => change({ start }))}
        {draft.end
          ? <>
            <span />{moment(t.noteEnd, draft.end, end => change({ end }), draft.start.day)}
            <button type="button" className="icon-button" disabled={busy} title={t.noteNoEnd} aria-label={t.noteNoEnd} onClick={() => change({ end: undefined })}><XIcon size={12} aria-hidden /></button>
          </>
          : <button type="button" className="quiet" disabled={busy} onClick={() => change({ end: draft.start })}><PlusIcon size={14} aria-hidden />{t.noteAddEnd}</button>}
      </div>
      {(error || problem && (problem !== "incomplete" || !editingClock) || tooLong) && <p className="attention" role="alert">
        {error ?? (problem === "future" ? t.noteFuture : problem === "backwards" ? t.noteBackwards : problem ? t.noteInvalidTime : t.noteTooLong)}</p>}
      <div className="dialog-actions">
        <button type="button" className="button" disabled={busy} onClick={dismiss}>{common.cancel}</button>
        <button type="submit" className="button primary" disabled={busy || !title || tooLong || !!problem || composition.composing}>{busy ? t.saving : common.save}</button>
      </div>
    </form>
  </ConfirmDialog>;
}


function NoteClockField({ label, lang, value, set, disabled, onEditing }: {
  label: string; lang: Lang; value: NoteMoment; set: (next: NoteMoment) => void; disabled: boolean; onEditing: (editing: boolean) => void;
}) {
  const [editing, setEditing] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const clock = parseNoteClock(value.time);
  const date = noteInstant(value);
  const display = editing || !clock || Number.isNaN(date.getTime()) ? value.time : formatTime(date.toISOString(), lang);
  const select = (start?: number, end?: number) => requestAnimationFrame(() => {
    if (document.activeElement !== input.current) return;
    if (start === undefined || end === undefined) input.current?.select();
    else input.current?.setSelectionRange(start, end);
  });
  return <label className="note-clock">
    <ClockIcon size={15} aria-hidden />
    <input ref={input} aria-label={label} lang={lang} type="text" value={display} disabled={disabled}
      onFocus={event => { setEditing(true); onEditing(true); event.currentTarget.select(); select(); }}
      onBlur={() => { setEditing(false); onEditing(false); if (clock && clock !== value.time) set({ ...value, time: clock }); }}
      onChange={event => {
        const time = event.target.value;
        set({ ...value, time: /^[0-9]{4}$/.test(time) ? parseNoteClock(time) ?? time : time });
      }}
      onKeyDown={event => {
        if ((event.key !== "ArrowUp" && event.key !== "ArrowDown") || !Number.isFinite(date.getTime())) return;
        event.preventDefault();
        const field = event.currentTarget;
        const from = field.selectionStart ?? 0;
        const hours = (field.selectionEnd ?? 0) - from < field.value.length && from <= field.value.indexOf(":");
        const moved = new Date(date.getTime() + (hours ? 3_600_000 : 60_000) * (event.key === "ArrowUp" ? 1 : -1));
        if (toDayKey(moved) !== value.day) return;
        set({ ...value, time: moved.toTimeString().slice(0, 5) });
        select(hours ? 0 : 3, hours ? 2 : 5);
      }} />
  </label>;
}
