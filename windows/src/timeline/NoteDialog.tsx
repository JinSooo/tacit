import { computed, effect, keymap, signal, View, type InputRef } from "nsh";
import { palette as c } from "../appearance";
import { toDayKey } from "../dates";
import { DateButton } from "./Calendar";
import { api } from "../api";
import { changeDay, back, canManage, changed, generation, lang, push, t } from "../session";
import { passages, type SelectionSource } from "../record/passages";
import { canSavePassage, previewSelection } from "../record/PassageActions";
import { Button, Failure, Field, Footer, Hint, Label, Modal, Row } from "../ui/Controls";
import { action } from "../useResource";
import { words } from "../words";
import {
  parseNoteClock,
  noteInstant,
  noteRecord,
  noteTimeProblem,
  noteTitle,
  noteTitleTooLong,
  type NoteDraft,
  type NoteMoment,
  type NoteRecord,
} from "./note";
import { timelineWords } from "./words";

export function Moment(p: {
  id?: string;
  label: string;
  value: NoteMoment;
  change: (v: NoteMoment) => void;
  busy: boolean;
  from?: string;
}) {
  const editing = signal(false);
  let input: InputRef | undefined,
    selection = { start: 0, end: 0 };
  function update(value: string) {
    const time = /^[0-9]{4}$/.test(value) ? (parseNoteClock(value) ?? value) : value;
    if (time !== p.value.time) p.change({ ...p.value, time });
  }
  function nudge(step: number) {
    const date = noteInstant(p.value);
    if (!Number.isFinite(date.getTime()) || p.busy) return;
    const value = p.value.time;
    const hours = selection.end - selection.start < value.length && selection.start <= value.indexOf(":");
    const moved = new Date(date.getTime() + (hours ? 3600000 : 60000) * step);
    if (toDayKey(moved) !== p.value.day) return;
    update(moved.toTimeString().slice(0, 5));
    requestAnimationFrame(() => {
      if (editing()) input?.setSelection(hours ? 0 : 3, hours ? 2 : 5);
    });
  }
  effect(() =>
    editing()
      ? keymap.bind({ up: () => nudge(1), down: () => nudge(-1) }, { when: "always", forFocus: true, repeat: true })
      : undefined,
  );
  return (
    <Row>
      <Label>{p.label}</Label>
      <DateButton
        id={p.id ? p.id + "-day" : p.from ? "note-end-day" : "note-start-day"}
        label={p.label + " " + t("日期", "date")}
        value={p.value.day}
        min={p.from}
        max={p.from ? "9999-12-31" : undefined}
        disabled={p.busy}
        change={(day) => p.change({ ...p.value, day })}
      />
      <Field
        id={p.id ?? (p.from ? "note-end" : "note-start")}
        label={p.label + " " + t("时间", "time")}
        value={p.value.time}
        width={90}
        disabled={p.busy}
        selectAll
        focus={(ref) => (input = ref)}
        selection={(v) => (selection = v)}
        editing={editing.set}
        change={update}
        blur={() => {
          const clock = parseNoteClock(p.value.time);
          if (clock) update(clock);
        }}
      />
    </Row>
  );
}

export function NoteDialog(p: { day: string; reference?: { selection: SelectionSource; scope: number } }) {
  const l = timelineWords(lang());
  const reference = p.reference;
  const source = reference && previewSelection(reference.selection, reference.scope);
  const linked = signal(!!reference);
  const draft = signal<NoteDraft>({
    title: "",
    text: "",
    start: { day: p.day, time: new Date().toTimeString().slice(0, 5) },
  });
  const job = action(),
    composing = signal(false);
  let sent: { draft: NoteDraft; record: NoteRecord } | undefined;
  const tooLong = computed(() => noteTitleTooLong(noteTitle(draft().title)));
  const problem = computed(() => noteTimeProblem(draft()));
  function change(patch: Partial<NoteDraft>) {
    job.clear();
    draft.update((value) => ({ ...value, ...patch }));
  }
  const allowed = () =>
    canManage() && !composing() && !job.busy() && !!noteTitle(draft().title) && !tooLong() && !problem() &&
    (!reference || (generation() === reference.scope && canSavePassage() && (!linked() || !!source?.verified())));
  function save() {
    if (!allowed() || noteTimeProblem(draft())) return;
    // Reuse the ID if the first write succeeded and only the receipt was lost.
    void job.run(
      async () => {
        if (sent?.draft !== draft()) sent = { draft: draft(), record: noteRecord(draft()) };
        if (linked() && reference) {
          await passages.writeNote(reference.selection, sent.record, reference.scope);
        } else {
          await api.addNote(sent.record);
        }
      },
      () => {
        if (reference && sent) {
          if (generation() !== reference.scope || !canSavePassage()) return;
          push({ page: "record", id: sent.record.id });
        } else {
          changeDay(draft().start.day);
          back();
        }
        changed();
      },
    );
  }
  return (
    <Modal
      id="note"
      width={520}
      title={linked() ? t("引用并补写", "Quote in a note") : t("补写一条记录", "Add a note")}
      busy={job.busy()}
      close={back}
      footer={
        <Footer disabled={job.busy()} cancel={back}>
          <Button id="save-note" label={words(lang()).save} kind="primary" disabled={!allowed()} onPress={save} />
        </Footer>
      }
    >
      {linked() && source ? (
        <View style={{ gap: 6 }}>
          {source.preview()}
          <Row wrap>
            <Hint>{t("原声保留期限不变。移除引用仍会保留你写的内容。", "Audio retention stays the same. Removing the link keeps your note.")}</Hint>
            <Button id="detach-quote" kind="quiet" label={t("移除引用", "Remove link")} disabled={job.busy()} onPress={() => linked.set(false)} />
          </Row>
        </View>
      ) : null}
      <View
        style={{
          borderWidth: 1,
          borderColor: c().border,
          borderRadius: 10,
          backgroundColor: c().field,
          paddingHorizontal: 12,
        }}
        focusWithinStyle={{ borderColor: c().accent }}
      >
        <Field
          embedded
          bold
          height={44}
          id="note-title"
          composition={composing.set}
          submit={save}
          label={l.noteName}
          placeholder={l.noteWhat}
          disabled={job.busy()}
          autofocus
          value={draft().title}
          change={(title) => change({ title })}
        />
        <View style={{ height: 1, backgroundColor: c().line }} />
        <Field
          embedded
          height={112}
          id="note-text"
          composition={composing.set}
          label={l.noteDetails}
          multiline
          disabled={job.busy()}
          value={draft().text}
          change={(text) => change({ text })}
        />
      </View>
      {tooLong() ? <Hint danger>{l.noteTooLong}</Hint> : null}
      <Moment label={linked() ? t("补写时间", "Note time") : l.noteStart}
        value={draft().start} change={(start) => change({ start })} busy={job.busy()} />
      <If when={draft().end}>
        <Moment
          from={draft().start.day}
          label={l.noteEnd}
          value={draft().end!}
          change={(end) => change({ end })}
          busy={job.busy()}
        />
      </If>
      <Row style={{ marginLeft: -6 }}>
        <Button
          id="toggle-end"
          kind="link"
          label={draft().end ? l.noteNoEnd : l.noteAddEnd}
          disabled={job.busy()}
          onPress={() => change({ end: draft().end ? undefined : { ...draft().start } })}
        />
      </Row>
      {problem() && problem() !== "incomplete" ? (
        <Hint danger>
          {problem() === "future" ? l.noteFuture : problem() === "backwards" ? l.noteBackwards : l.noteInvalidTime}
        </Hint>
      ) : null}
      <Failure error={job.error()} fallback={l.noteFailed} />
    </Modal>
  );
}
