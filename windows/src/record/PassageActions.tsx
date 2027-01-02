import { signal, View } from "nsh";
import { ulid } from "../../../packages/record/identity";
import { api, RequestError } from "../api";
import { formatDateTime } from "../dates";
import { back, canManage, canQuote, changed, generation, lang, remote, revision, t } from "../session";
import { searchSourceName } from "../sources";
import { Button, Failure, Footer, Hint, Label, Loading, Modal, Prose, Stack } from "../ui/Controls";
import { action, read, visible } from "../useResource";
import { passages, type SelectionSource } from "./passages";

// Occlusion suspends the proof and hides the quote. Keep the user's
// in-memory draft until the binding or permission is actually lost.
export const localPassages = () => !remote() && canManage() && canQuote();
export const canSavePassage = () => visible() && localPassages();

export function previewSelection(selection: SelectionSource, scope: number) {
  const allowed = () => canSavePassage() && generation() === scope;
  const check = read(async () => {
    const { record_id, version_id, start, end, text } = selection;
    const row = await api.recordQuote(record_id, version_id, start, end, scope);
    return !("body_expired" in row && row.body_expired) && row.record_id === record_id &&
      row.version_id === version_id && row.text === text;
  }, { enabled: allowed, revision, interval: 30_000 });
  const verified = () => allowed() && check.value() === true && !check.error();
  const preview = () => verified() ? (
    <Stack gap={6}>
      <Hint>
        {[searchSourceName(selection.source, lang()), formatDateTime(selection.t_start, lang()),
          selection.version_id !== selection.record_id &&
            t("修正于 ", "Revised ") + formatDateTime(selection.version_time, lang())].filter(Boolean).join("  ·  ")}
      </Hint>
      <View selectable><Prose>{selection.text}</Prose></View>
    </Stack>
  ) : check.busy() ? <Loading /> : (
    <Hint danger>{t("暂时无法核对这句话，请重新选择。", "This selection could not be verified. Select it again.")}</Hint>
  );
  return { verified, preview };
}

export function SaveExcerpt(p: { selection: SelectionSource; scope: number; saved: () => void }) {
  const source = previewSelection(p.selection, p.scope), job = action(), id = ulid();
  const stale = signal(false);
  function save() {
    if (!source.verified() || stale()) return;
    void job.run(async () => {
      try {
        await passages.save(p.selection, id, p.scope);
      } catch (error) {
        if (error instanceof RequestError && [403, 404, 409].includes(error.status)) stale.set(true);
        throw error;
      }
    }, () => {
      if (!canSavePassage() || p.scope !== generation()) return;
      back();
      p.saved();
      changed();
    });
  }
  return (
    <Modal id="save-excerpt" width={488} title={t("另存这句话", "Save this excerpt")} busy={job.busy()}
      footer={
        <Footer disabled={job.busy()} cancel={back}>
          <Button id="confirm-excerpt" kind="primary" label={t("保存摘录", "Save excerpt")}
            disabled={!source.verified() || stale() || job.busy()} onPress={save} />
        </Footer>
      }
    >
      {!stale() ? source.preview() : null}
      <Hint>{t("正文到期后，仍可在本机的「搜索 › 摘录」找到这句话和出处。摘录会随记录库加密备份。删除原记录或改为私密时，摘录也会移除。",
        "After the screen text expires, find these words and their source in Search › Excerpts on this computer. Encrypted library backups include excerpts. Deleting the record or making it private also removes the excerpt.")}</Hint>
      {stale() ? <Label>{t("原文已过期或发生变化，请重新选择。", "The source expired or changed. Select it again.")}</Label>
        : <Failure error={job.error()} fallback={t("暂时无法保存摘录。", "Couldn’t save the excerpt.")} />}
    </Modal>
  );
}
