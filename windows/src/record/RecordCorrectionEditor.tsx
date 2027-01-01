import { computed, signal } from "nsh";
import { ulid } from "../../../packages/record/identity";
import { api, RequestError, type RecordCorrection } from "../api";
import type { HistoryRecord } from "../backendTypes";
import { canEdit, changed, dismiss, lang } from "../session";
import { Button, Failure, Field, Footer, Hint, Modal, Prose } from "../ui/Controls";
import { action } from "../useResource";
import { recordWords } from "./words";

export function RecordCorrectionEditor(p: { original: HistoryRecord; current: HistoryRecord }) {
  const job = action(),
    l = recordWords(lang()),
    target = signal(p.current),
    value = signal(p.current.body ?? "");
  const review = signal(false),
    refresh = signal(false);
  const tooLong = computed(() => value().length > 200000 && Array.from(value()).length > 200000);
  const composing = signal(false);
  const disabled = () =>
    composing() || job.busy() || !canEdit() || (!refresh() && (tooLong() || value() === target().body));
  let pending: RecordCorrection | undefined;
  async function write() {
    if (!refresh()) {
      if (!pending || pending.body !== value() || pending.expected_version_id !== target().id) {
        const now = new Date();
        pending = {
          id: ulid(now.getTime()),
          t_start: now.toISOString(),
          title: target().title,
          body: value(),
          corrects: p.original.id,
          expected_version_id: target().id,
          sensitivity: p.original.sensitivity === "private" ? "private" : (target().sensitivity ?? "normal"),
        };
      }
      try {
        await api.correctRecord(pending);
        return true;
      } catch (error) {
        if (!(error instanceof RequestError) || error.status !== 409) throw error;
        refresh.set(true);
      }
    }
    const fresh = await api.record(p.original.id),
      latest = fresh?.corrections?.at(-1) ?? fresh;
    if (!latest) throw new RequestError(404);
    if (latest.id === pending?.id) return true;
    target.set(latest);
    review.set(true);
    pending = undefined;
    refresh.set(false);
    return false;
  }
  function save() {
    if (!disabled())
      void job.run(write, (ok) => {
        if (ok) {
          dismiss();
          changed();
        }
      });
  }
  const forbidden = () => {
    const error = job.error();
    return error instanceof RequestError && error.status === 403;
  };
  return (
    <Modal
      title={l.correctThisRecord}
      id="correction"
      width={630}
      busy={job.busy()}
      footer={
        <Footer disabled={job.busy()}>
          <Button
            kind="primary"
            id="save-correction"
            label={refresh() ? l.retry : l.save}
            disabled={disabled()}
            onPress={save}
          />
        </Footer>
      }
    >
      <Hint>{l.recordCorrectionExplanation}</Hint>
      {review() ? (
        <>
          <Hint danger>{l.recordChanged}</Hint>
          <Prose>{target().body}</Prose>
        </>
      ) : null}
      <Field
        label={l.correctedText}
        composition={composing.set}
        id="correction-text"
        multiline
        height={240}
        autofocus
        value={value()}
        change={value.set}
        disabled={job.busy()}
      />
      {tooLong() ? <Hint danger>{l.recordCorrectionTooLong}</Hint> : null}
      {forbidden() ? (
        <Hint danger>{l.recordCorrectionForbidden}</Hint>
      ) : (
        <Failure error={job.error()} fallback={l.recordCorrectionFailed} />
      )}
    </Modal>
  );
}
