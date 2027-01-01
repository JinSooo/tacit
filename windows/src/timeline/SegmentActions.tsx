import { batch, computed, signal, type JSX } from "nsh";
import type { TimelineItem } from "../backendTypes";
import { api, RequestError } from "../api";
import {
  canEdit,
  changed,
  dismiss,
  generation,
  lang,
  locked,
  notice,
  overlays,
  present,
  push,
  t,
  withdrawal,
} from "../session";
import { Button, Failure, Field, Footer, Hint, Label, Modal, Row, Space, type Items } from "../ui/Controls";
import { completeHint } from "../ui/hints";
import { action } from "../useResource";
import { requestErrorMessage, words } from "../words";
import { type SegmentTarget, updatedTarget } from "./segmentTarget";
import { timelineWords } from "./words";

type Edit = "rewrite" | "withdraw" | "delete";
const removingKeys = signal(new Set<string>());
const keyOf = (date: string, item: Pick<TimelineItem, "id" | "t_start" | "record_ids">, gen: number) =>
  JSON.stringify([gen, date, item.id, item.t_start, item.record_ids]);
export function beingDeleted(item: Pick<TimelineItem, "id" | "t_start" | "record_ids">, date: string) {
  return removingKeys().size > 0 && removingKeys().has(keyOf(date, item, generation()));
}
function editSegment(edit: Edit, target: SegmentTarget) {
  if (locked() || !canEdit() || target.generation !== generation() || beingDeleted(target, target.date)) return;
  notice.set("");
  if (edit !== "withdraw")
    void api.noteDiagnosticButton(edit === "rewrite" ? "segment.rewrite.open" : "segment.delete.open");
  present(() => <EditSegment initial={target} edit={edit} />, canEdit);
}
export function segmentItems(target: SegmentTarget | undefined): Items {
  if (!canEdit() || !target || target.generation !== generation()) return [];
  const l = timelineWords(lang());
  const open = (edit: Edit) => editSegment(edit, target);
  return [
    { label: l.rewrite, onSelect: () => open("rewrite") },
    { label: l.withdraw, onSelect: () => open("withdraw") },
    { type: "separator" },
    { label: l.remove, destructive: true, onSelect: () => open("delete") },
  ];
}

export function SegmentActionRow(p: { target?: SegmentTarget; thread?: string; children?: JSX.Element }) {
  const l = timelineWords(lang());
  const allowed = () => canEdit() && p.target?.generation === generation();
  return (
    <Row wrap gap={7}>
      {p.thread ? (
        <Button kind="link" label={words(lang()).taskHistory} onPress={() => push({ page: "task", id: p.thread! })} />
      ) : null}
      {p.children}
      {allowed() ? (
        <>
          <Button
            kind="quiet"
            id={"rewrite-" + p.target!.id}
            label={l.rewrite}
            onPress={() => editSegment("rewrite", p.target!)}
          />
          <Button
            kind="quiet"
            id={"withdraw-" + p.target!.id}
            label={l.withdraw}
            onPress={() => editSegment("withdraw", p.target!)}
          />
          <Space />
          <Button
            kind="danger"
            id={"delete-" + p.target!.id}
            label={l.remove}
            onPress={() => editSegment("delete", p.target!)}
          />
        </>
      ) : null}
    </Row>
  );
}

// The write can wait for the organizer. Hide the confirmed version on all
// surfaces first. A 409 requires a new preview and a second explicit click.
async function remove(target: SegmentTarget) {
  const key = keyOf(target.date, target, target.generation),
    epoch = withdrawal();
  const sameBackend = () => target.generation === generation();
  if (removingKeys().has(key) || !canEdit() || !sameBackend()) return;
  batch(() => {
    removingKeys.update((keys) => new Set(keys).add(key));
    dismiss();
  });
  try {
    const receipt = await api.deleteSegment(target);
    if (!sameBackend()) return;
    if (!Number.isInteger(receipt?.deleted) || receipt.deleted < 1) throw new RequestError(0);
    completeHint("timeline");
    changed(true);
  } catch (error) {
    if (!sameBackend()) return;
    const l = timelineWords(lang());
    const code = error instanceof RequestError ? error.status : 0;
    if (code === 404) {
      changed(true);
      notice.set(l.gone);
    } else if (code === 409) {
      try {
        const next = updatedTarget(target, await api.day(target.date, false, target.generation));
        if (!sameBackend() || epoch !== withdrawal() || locked()) return;
        changed();
        if (next && canEdit() && !overlays().length)
          present(() => <EditSegment initial={next} edit="delete" changed />, canEdit);
        else notice.set(next ? l.changed : l.changedAndGone);
      } catch (e) {
        if (sameBackend() && epoch === withdrawal()) notice.set(requestErrorMessage(e, lang()));
      }
    } else if (epoch === withdrawal()) {
      notice.set(code === 403 ? l.denied : code === 429 ? l.deleteLimit : requestErrorMessage(error, lang()));
    }
  } finally {
    removingKeys.update((keys) => {
      const next = new Set(keys);
      next.delete(key);
      return next;
    });
  }
}
export function EditSegment(p: { initial: SegmentTarget; edit: Edit; changed?: boolean }) {
  const l = timelineWords(lang()),
    common = words(lang());
  const target = signal(p.initial),
    description = signal(p.initial.description);
  const editing = p.edit === "rewrite",
    removing = p.edit === "delete";
  const job = action(),
    reload = signal(false),
    reviewed = signal(!!p.changed);
  const allowed = computed(() => canEdit() && generation() === target().generation);
  const invalid = computed(
    () => editing && (Array.from(description().trim()).length > 160 || /[\x00-\x1f\x7f]/u.test(description().trim())),
  );
  const composing = signal(false);
  const disabled = () =>
    composing() ||
    job.busy() ||
    !allowed() ||
    (!reload() && editing && (!description().trim() || invalid() || description().trim() === target().description));
  async function apply() {
    const current = target();
    if (!reload()) {
      try {
        if (editing) await api.correctSegment(current, description().trim());
        else await api.excludeSegment(current);
        return "saved" as const;
      } catch (error) {
        if (!(error instanceof RequestError)) throw error;
        if (error.status === 404) return "gone" as const;
        if (error.status !== 409) throw error;
        // A failed refresh must never turn the next click into a stale write.
        reload.set(true);
      }
    }
    return updatedTarget(current, await api.day(current.date, false, current.generation));
  }
  function submit() {
    if (disabled()) return;
    if (removing) return void remove(target());
    void job.run(apply, (result) => {
      if (!allowed()) return;
      if (result === "saved" || result === "gone" || !result) {
        dismiss();
        if (result === "saved") completeHint("timeline");
        changed(!editing || result !== "saved");
        if (result !== "saved") notice.set(result === "gone" ? l.gone : l.changedAndGone);
      } else {
        changed();
        target.set(result);
        reload.set(false);
        reviewed.set(true);
      }
    });
  }
  const code = () => {
    const error = job.error();
    return error instanceof RequestError ? error.status : undefined;
  };
  return (
    <Modal
      title={editing ? l.rewriteTitle : removing ? l.removeTitle : l.withdrawTitle}
      id="edit-segment"
      busy={job.busy()}
      danger={removing}
      footer={
        <Footer disabled={job.busy()}>
          <Button
            label={reload() ? common.retry : editing ? common.save : removing ? common.delete : l.withdrawConfirm}
            id="segment-confirm"
            kind={removing && !reload() ? "danger" : "primary"}
            disabled={disabled()}
            onPress={submit}
          />
        </Footer>
      }
    >
      {!allowed() ? <Hint danger>{l.connectionChanged}</Hint> : reviewed() ? <Hint>{l.changed}</Hint> : null}
      <Label bold>{target().title}</Label>
      {!editing || reviewed() ? <Hint>{target().description}</Hint> : null}
      {editing ? (
        <Field
          label={l.description}
          composition={composing.set}
          id="description"
          multiline
          value={description()}
          change={description.set}
          autofocus
          disabled={job.busy()}
        />
      ) : (
        <Label>{removing ? l.removeCount(target().record_ids.length) : l.withdrawExplanation}</Label>
      )}
      {invalid() ? (
        <Hint danger>
          {t("请写一句不超过 160 字的描述", "Write a single-line description of up to 160 characters.")}
        </Hint>
      ) : null}
      {code() === 403 || code() === 429 ? (
        <Hint danger>{code() === 403 ? l.denied : l.deleteLimit}</Hint>
      ) : (
        <Failure error={job.error()} />
      )}
    </Modal>
  );
}
