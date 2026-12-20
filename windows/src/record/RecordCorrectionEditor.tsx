import { useRef, useState } from "react";
import { useCompositionGuard } from "../ui/useCompositionGuard";
import { ulid } from "../../../packages/record/identity";
import { api, RequestError, type RecordCorrection } from "../api";
import type { HistoryRecord } from "../backendTypes";
import { ConfirmDialog } from "../ConfirmDialog";
import type { Lang } from "../i18n";
import { requestErrorMessage } from "../words";
import { recordWords as words } from "./words";

export function RecordCorrectionEditor({ original, current, lang, close, saved }: {
  original: HistoryRecord; current: HistoryRecord; lang: Lang; close: () => void; saved: () => void;
}) {
  const t = words(lang);
  const [target, setTarget] = useState(current);
  const [review, setReview] = useState(false);
  const [text, setText] = useState(current.body ?? "");
  const currentText = target.body ?? "";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const composition = useCompositionGuard();
  const inFlight = useRef(false);
  const pending = useRef<RecordCorrection | undefined>(undefined);
  const tooLong = text.length > 200_000 && Array.from(text).length > 200_000;

  function cancel() {
    if (!inFlight.current) close();
  }

  async function save() {
    if (inFlight.current || text === currentText || tooLong) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      // Reuse the ID if the write was sent but its acknowledgement was lost.
      if (pending.current?.body !== text) {
        const now = new Date();
        pending.current = {
          id: ulid(now.getTime()), t_start: now.toISOString(), title: target.title, body: text,
          corrects: original.id, expected_version_id: target.id, sensitivity: original.sensitivity === "private" ? "private" : target.sensitivity ?? "normal",
        };
      }
      await api.correctRecord(pending.current);
      saved();
    } catch (error) {
      if (error instanceof RequestError && error.status === 409) {
        const fresh = await api.record(original.id).catch(() => null);
        const latest = fresh?.corrections?.at(-1) ?? fresh;
        if (latest?.id === pending.current?.id) { saved(); return; }
        if (latest) {
          setTarget(latest);
          setReview(true);
          pending.current = undefined;
        }
        setError(t.recordChanged);
      } else setError(error instanceof RequestError && error.status === 403 ? t.recordCorrectionForbidden : requestErrorMessage(error, lang, t.recordCorrectionFailed));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return <ConfirmDialog title={t.correctThisRecord} close={cancel}>
    <form className="record-correction-editor" onSubmit={event => { event.preventDefault(); if (composition.canSubmit()) void save(); }}>
      <p className="muted">{t.recordCorrectionExplanation}</p>
      {review && <div className="record-current-version"><strong>{t.currentVersion}</strong><p>{currentText}</p></div>}
      <textarea {...composition.inputEvents} aria-label={t.correctedText} autoFocus rows={10} readOnly={busy} value={text}
        onChange={event => setText(event.target.value)} />
      {(tooLong || error) && <p className="attention" role="alert">{tooLong ? t.recordCorrectionTooLong : error}</p>}
      <div className="dialog-actions">
        <button type="button" className="button" disabled={busy} onClick={cancel}>{t.cancel}</button>
        <button type="submit" className="button primary" disabled={busy || tooLong || text === currentText || composition.composing}>
          {busy ? t.correctingRecord : t.correctRecord}
        </button>
      </div>
    </form>
  </ConfirmDialog>;
}
