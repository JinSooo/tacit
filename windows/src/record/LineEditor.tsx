import { cleanup, computed, signal } from "nsh";
import { onMac } from "../bridge";
import { VoiceEditor, voiceReview } from "./FamiliarVoices";
import { ulid } from "../../../packages/record/identity";
import {
  correctionKey,
  normalizedLineText,
  replaceLine,
  replaceSpeaker,
  speakerCorrectionKey,
  speakerParts,
} from "../../../packages/record/conversation-line";
import { normalizeParticipantName } from "../../../packages/record/conversation-participant";
import { api, RequestError } from "../api";
import type { HistoryRecord } from "../backendTypes";

import { canEdit, changed as refresh, dismiss, lang, t } from "../session";
import { action } from "../useResource";
import { Button, Copy, Failure, Field, Footer, Hint, Modal, Prose } from "../ui/Controls";
import { completeHint } from "../ui/hints";
import { originalRows, type TranscriptRow } from "./transcript";

import { recordWords } from "./words";

export interface LineEdit {
  mode: "text" | "name";
  row: TranscriptRow;
}

/** The same line in whatever version is shown now. */
export const sameLine = (a: TranscriptRow, b: TranscriptRow) =>
  a.record.id === b.record.id && a.source.line_index === b.source.line_index;

const changed = (error: unknown) => error instanceof RequestError && [404, 409].includes(error.status);
const newRevision = () => {
  const now = new Date();
  return { id: ulid(now.getTime()), at: now.toISOString() };
};

/** A changed sentence is stored as a correction of its whole record. */
async function correct(
  row: TranscriptRow,
  opening: HistoryRecord,
  body: string,
  extra: Record<string, unknown>,
  { id, at } = newRevision(),
) {
  const root = row.record.id === opening.id ? opening : await api.record(row.record.id);
  if (!root) throw new RequestError(404);
  const current = root.corrections?.at(-1) ?? root;
  await api.correctRecord({
    id,
    t_start: at,
    title: root.title,
    body,
    corrects: row.record.id,
    context: { extra },
    sensitivity: root.sensitivity === "private" ? "private" : (current.sensitivity ?? "normal"),
  });
  completeHint("conversation");
}

/** Changes only who said this line. Returns false when the line is no longer the one that was shown. */
export async function changeSpeaker(row: TranscriptRow, opening: HistoryRecord, speaker: string) {
  const meta = {
    expected_revision_id: row.source.revision_id,
    line_index: row.source.line_index,
    original_text: row.text,
    original_speaker: speakerParts(row.raw)?.label ?? "",
  };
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

export function LineEditor(p: { edit: LineEdit; opening: HistoryRecord }) {
  const l = recordWords(lang()),
    naming = p.edit.mode === "name";
  const target = signal(p.edit.row),
    input = signal(naming ? (p.edit.row.alias ?? "") : p.edit.row.text);
  const needsRefresh = signal(false),
    gone = signal(false),
    newer = signal(false),
    job = action();
  const normal = computed(() => (naming ? normalizeParticipantName(input()) : normalizedLineText(input())));
  const composing = signal(false);
  const local = () => naming && !p.opening.sync_copy && p.opening.sensitivity !== "private" &&
    !target().record.segment_cut && p.opening.source === (onMac() ? "mac.audio" : "windows.audio");
  const voice = voiceReview(target, () => local() && !gone() && !needsRefresh(), () => normal() ?? undefined);
  const failedVoice = signal(false);
  const written = signal<{ name: string; revision: string }>();
  cleanup(() => { if (written()) refresh(); });
  function change(value: string) {
    if (naming && normalizeParticipantName(value) !== normal()) voice.choose(false);
    failedVoice.set(false);
    input.set(value);
  }
  const disabled = () =>
    composing() ||
    !canEdit() ||
    job.busy() ||
    gone() ||
    (!needsRefresh() && (normal() == null || (!voice.selected() &&
      normal() === (naming ? (written()?.name ?? target().alias ?? "") : target().text.trim()))));
  let request: { key: string; id: string; at: string } | undefined;
  async function adopt() {
    const fresh = await api.conversation(p.opening.id);
    const row = fresh && originalRows(fresh.records).find((row) => sameLine(row, target()));
    needsRefresh.set(false);
    if (!row?.text.trim() || (naming && row.participant !== target().participant)) {
      gone.set(true);
      return false;
    }
    if (row.source.revision_id === request?.id) return true;
    target.set(row);
    written.set(undefined);
    failedVoice.set(false);
    voice.choose(false);
    request = undefined;
    newer.set(true);
    return false;
  }
  async function write() {
    if (needsRefresh()) return adopt();
    const row = target(),
      record = row.record,
      { line_index, revision_id } = row.source;
    const key = JSON.stringify([input(), revision_id, row.alias]);
    if (request?.key !== key) request = { key, ...newRevision() };
    try {
      if (naming) {
        const name = normal()!, teach = voice.selected();
        if (name !== (written()?.name ?? row.alias ?? "")) {
          await api.participantAlias(record.id, {
            v: 1,
            record_id: record.id,
            revision_id,
            line_index,
            alias_revision: request.id,
            name,
            expected_alias_revision: written()?.revision ??
              record.participant_aliases?.find((alias) => alias.participant === row.participant)?.alias_revision ?? null,
          });
          written.set({ name, revision: request.id });
          completeHint("conversation");
        }
        if (teach && !(await voice.remember(row, name).catch(() => false))) {
          failedVoice.set(true);
          return false;
        }
      } else {
        const meta = { expected_revision_id: revision_id, line_index, original_text: row.text };
        const result = replaceLine({ id: revision_id, body: record.body }, meta, input());
        if (result.status !== 200) throw new RequestError(422);
        await correct(row, p.opening, result.body, { [correctionKey]: meta }, request);
      }
      return true;
    } catch (error) {
      if (!changed(error)) throw error;
      needsRefresh.set(true);
      return adopt();
    }
  }
  function save() {
    if (!disabled())
      void job.run(write, (ok) => {
        if (ok) {
          written.set(undefined);
          dismiss();
          refresh();
        }
      });
  }
  const label = naming ? l.nameParticipant : l.editLine;
  return (
    <Modal
      id="line-editor"
      title={label}
      busy={job.busy()}
      footer={
        <Footer disabled={job.busy()}>
          <Button
            id="line-save"
            label={needsRefresh() ? l.retry : l.save}
            kind="primary"
            disabled={disabled()}
            onPress={save}
          />
        </Footer>
      }
    >
      {newer() ? <Hint>{naming ? l.nameChanged : l.currentVersion}</Hint> : null}
      <Prose>{target().text}</Prose>
      <Field
        id="line-input"
        composition={composing.set}
        autofocus
        label={label}
        value={input()}
        change={change}
        disabled={job.busy() || gone()}
        submit={save}
      />
      {local() && !gone() ? (
        <VoiceEditor review={voice} row={target()} name={normal() ?? undefined} use={change} disabled={job.busy()} />
      ) : null}
      {failedVoice() ? (
        <Hint danger>{t("名字已保存，但没有记住声音。可再次保存或取消。", "Name saved. The voice couldn’t be saved. Try saving again or cancel.")}</Hint>
      ) : null}
      {gone() ? (
        <>
          <Hint danger>{t("这句已经不在了，可以复制刚才的输入。", "This line is gone. You can copy your draft.")}</Hint>
          <Copy value={input()} />
        </>
      ) : null}
      <Failure error={job.error()} fallback={l.saveFailed} />
    </Modal>
  );
}
