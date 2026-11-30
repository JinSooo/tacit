import { useRef, useState } from "react";
import { ulid } from "../../packages/record/identity";
import { api, RequestError, type RecordCorrection } from "./api";
import type { HistoryRecord } from "./backendTypes";
import { ConfirmDialog } from "./ConfirmDialog";
import type { Lang } from "./i18n";
import { words } from "./words";

export function RecordCorrectionEditor({ original, current, lang, close, saved }: {
  original: HistoryRecord; current: HistoryRecord; lang: Lang; close: () => void; saved: () => void;
}) {
  const t = words(lang);
  const currentText = current.body ?? "";
  const [text, setText] = useState(currentText);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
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
          id: ulid(now.getTime()), t_start: now.toISOString(), title: current.title, body: text,
          corrects: original.id, sensitivity: original.sensitivity === "private" ? "private" : current.sensitivity ?? "normal",
        };
      }
      await api.correctRecord(pending.current);
      saved();
    } catch (error) {
      setError(error instanceof RequestError && error.status === 403 ? t.recordCorrectionForbidden : t.recordCorrectionFailed);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return <ConfirmDialog title={t.correctThisRecord} close={cancel}>
    <form className="record-correction-editor" onSubmit={event => { event.preventDefault(); void save(); }}>
      <p className="muted">{t.recordCorrectionExplanation}</p>
      <textarea aria-label={t.correctedText} autoFocus rows={10} readOnly={busy} value={text}
        onChange={event => setText(event.target.value)} />
      {(tooLong || error) && <p className="attention" role="alert">{tooLong ? t.recordCorrectionTooLong : error}</p>}
      <div className="dialog-actions">
        <button type="button" className="text-button neutral" disabled={busy} onClick={cancel}>{t.cancel}</button>
        <button type="submit" className="text-button" disabled={busy || tooLong || text === currentText}>
          {busy ? t.correctingRecord : t.correctRecord}
        </button>
      </div>
    </form>
  </ConfirmDialog>;
}
