import { cleanup, computed, signal } from "nsh";
import { invoke } from "../bridge";
import { formatDateTime, formatDateTimeSeconds, toDayKey } from "../dates";
import { formatTime } from "../i18n";
import { canEdit, dismiss, generation, lang, locked, present, t, withdrawal } from "../session";
import { Button, Footer, Hint, Modal, popup, Prose } from "../ui/Controls";
import { action, read, visible } from "../useResource";
import type { Paragraph } from "./transcript";

type Target = { id: string; revision: string; start: string; end: string };
type Status = { kept: boolean; days: number; version: string; remaining_end?: string };
type Choice = Target & Status;

// A playable span may run into another recording. Require a timed source
// line of this exact revision inside the span before offering its original.
function sources(paragraphs: Paragraph[]) {
  const byID = new Map<string, Target & { turns: Set<number> }>();
  paragraphs.forEach(({ rows, audio }, turn) => {
    for (const { source, record, clock } of rows) {
      if (!record.t_end || clock === undefined || !audio.some((part) =>
        part.id === source.record_id && part.revision === source.revision_id && part.from < clock + 1000 && clock < part.to,
      )) continue;
      const entry = byID.get(record.id) ?? {
        id: record.id, revision: source.revision_id, start: record.t_start, end: record.t_end, turns: new Set<number>(),
      };
      entry.turns.add(turn);
      byID.set(record.id, entry);
    }
  });
  return [...byID.values()];
}

function time({ start, end }: Target) {
  const sameDay = toDayKey(new Date(start)) === toDayKey(new Date(end));
  return formatDateTimeSeconds(start, lang()) + " – " +
    (sameDay ? formatTime(end, lang(), "seconds") : formatDateTimeSeconds(end, lang()));
}

function retentionLabel(choices: Choice[], multiple: boolean) {
  if (choices.length !== 1) return t("保留原声", "Keep audio");
  const item = choices[0]!;
  // A conversation can include other recordings without an accessible original.
  // Name the available one even after the action has succeeded.
  if (multiple) {
    const at = formatTime(item.start, lang(), "seconds");
    return item.kept ? t(`已保留 · ${at}`, `Kept · ${at}`) : t(`保留原声 · ${at}`, `Keep audio · ${at}`);
  }
  return item.kept ? t("原声已保留", "Audio kept") : t("保留这次原声", "Keep this recording");
}

function release({ end, days, remaining_end }: Choice) {
  if (!days) return t(
    "当前不自动清除录音。取消后，「清理空间」可以移除这次原声，转写文字会保留。",
    "Automatic removal is off. Free Up Space can remove this recording once you stop keeping it. The transcript stays.",
  );
  const deadline = Date.parse(remaining_end ?? end) + days * 86_400_000;
  return deadline < Date.now() ? t(
    `录音结束后已超过 ${days} 天。取消后将无法回听，下次清理会删除这次原声。转写文字会保留。`,
    `The ${days}-day period has passed. Playback will stop and the next cleanup will delete this recording. The transcript stays.`,
  ) : t(
    `恢复从录音结束算起的 ${days} 天期限，到 ${formatDateTime(deadline, lang())} 截止。到期或清理空间时可以删除这次原声，转写文字会保留。`,
    `The ${days}-day period runs from the end of the recording until ${formatDateTime(deadline, lang())}. Expiry or Free Up Space can remove it. The transcript stays.`,
  );
}

function Confirm(p: { choice: Choice; allowed: () => boolean }) {
  const selected = p.choice;
  const { id, revision, version, kept } = selected;
  const job = action();
  const busy = () => {
    const reason = job.error();
    return (reason instanceof Error ? reason.message : reason) === "busy";
  };
  async function save() {
    if (!p.allowed()) throw Error("retention_unavailable");
    const result = await invoke<Status | null>("set_recording_retention", { id, revision, version, keep: !kept });
    // No further choice remains after expiry or releasing a shortened recording.
    if (kept && result === null) return;
    if (!result || result.kept !== !kept) throw Error("retention_unavailable");
  }
  return (
    <Modal
      title={kept ? t("取消长期保留？", "Stop keeping this recording?") : t("保留这次原声？", "Keep this recording?")}
      id="retention-confirmation"
      busy={job.busy()}
      danger={kept}
      footer={
        <Footer disabled={job.busy()} label={kept ? t("继续保留", "Keep this audio") : undefined}>
          <Button id="retention-save" kind={kept ? "danger" : "primary"}
            label={kept ? t("取消保留", "Stop keeping") : t("长期保留", "Keep indefinitely")}
            disabled={!p.allowed() || job.busy() || (!!job.error() && !busy())}
            onPress={() => void job.run(save, dismiss)} />
        </Footer>
      }
    >
      <Prose medium>{time(selected)}</Prose>
      {selected.remaining_end ? <Prose medium>{t(
        "这段来自一份删减过的录音。取消保留会影响这份录音的所有剩余片段。",
        "This is part of an edited recording. Stopping applies to all remaining parts of that recording.",
      )}</Prose> : null}
      <Prose>
        {kept ? release(selected) : t(
          "这台电脑会长期保留上述时段的完整录音，其他录音不受影响。到期和「清理空间」都会跳过它。删掉一段后，其余部分继续保留。仍可删除整份录音或清除全部原声。",
          "Keep the entire recording shown above on this computer. Other recordings are unaffected. Expiry and Free Up Space will skip it. If you delete a section, the rest stays. You can still delete the recording or clear all audio.",
        )}
      </Prose>
      {!kept ? <Hint>{t("不会开启上传或更改转写权限。", "This does not enable uploads or change transcription permissions.")}</Hint> : null}
      {job.error() ? <Hint danger>{busy()
        ? t("正在处理录音，请稍后重试。", "Audio is being processed. Try again shortly.")
        : t("未能确认保留状态，请关闭后重新查看。", "Could not confirm the change. Close this window and check again.")}</Hint> : null}
    </Modal>
  );
}

export function RecordingRetention(p: {
  paragraphs: Paragraph[];
  multiple: boolean;
  playable: (turn: number) => boolean;
  disabled: boolean;
  stop: () => void;
}) {
  const targets = sources(p.paragraphs);
  const scope = generation(), epoch = withdrawal();
  const active = signal(true);
  cleanup(() => active.set(false));
  const allowed = () => active() && canEdit() && visible() && !locked() && generation() === scope && withdrawal() === epoch;
  const available = computed(() => targets.filter(({ turns }) => [...turns].some(p.playable)));
  const choices = read(async (signal) => {
    const results: Choice[] = [];
    for (const { id, revision, start, end } of available()) {
      signal.throwIfAborted();
      const state = await invoke<Status | null>("recording_retention", { id, revision }).catch(() => null);
      if (state) results.push({ id, revision, start, end, ...state });
    }
    return results;
  }, {
    enabled: () => allowed() && !p.disabled && available().length > 0,
    key: () => available().map((r) => r.id).join(),
  });
  const options = () => choices.value() ?? [];
  const select = (choice: Choice) => {
    if (!allowed() || p.disabled || !options().includes(choice)) return;
    p.stop();
    present(() => <Confirm choice={choice} allowed={allowed} />, allowed);
  };
  return (
    <>
      {options().length ? (
        <Button id="recording-retention" kind="quiet" disabled={p.disabled} dropdown={options().length > 1}
          tip={options().length === 1 && options()[0]!.kept ? t("取消长期保留…", "Stop keeping this recording…") : undefined}
          label={retentionLabel(options(), p.multiple)}
          onPress={(event) => {
            if (options().length === 1) select(options()[0]!);
            else popup(options().map((item) => ({
              label: time(item) + " · " + (item.kept ? t("已保留，取消…", "Kept · Stop keeping…") : t("保留这次原声", "Keep this recording")),
              onSelect: () => select(item),
            })), event);
          }}
        />
      ) : null}
    </>
  );
}
