import { cleanup, computed, nativeComponent, Scroll, signal, View } from "nsh";
import { invoke, listen } from "../bridge";
import { changed, dismiss, lang, present, push, t } from "../session";
import { Moment } from "../timeline/NoteDialog";
import { noteInstant, noteTimeProblem } from "../timeline/note";
import { timelineWords } from "../timeline/words";
import { Button, Field, Hint, Label, Modal, Row, Space, Toggle, Tool } from "../ui/Controls";

type MediaControl = {
  page: "mediaPreview" | "mediaFile" | "mediaAttachment";
  id?: string;
  seek?: number;
  jump?: number;
};
const Control = nativeComponent<{ content: MediaControl }>("tacit.system", { props: ["content"] });

export function MacMedia(p: MediaControl & { height: number; width?: number }) {
  return <Control
    style={{ height: p.height, ...(p.width ? { width: p.width } : { alignSelf: "stretch" as const }) }}
    content={{ page: p.page, id: p.id, seek: p.seek, jump: p.jump }}
  />;
}

type FileState = {
  id: string; name: string; message?: string; progress?: number;
  checking?: boolean; problem?: boolean; record?: string;
};
type ImportState = {
  batch: string; files: FileState[]; required: boolean; attached?: string;
  canSubmit: boolean; phase: "edit" | "saving" | "done"; day: string; time: string;
};

// NSOpenPanel, Finder drops, the menu bar and attachment buttons all produce
// the same Swift-owned batch. Keep its text fields live through progress updates.
export function observeImports() {
  const state = signal<ImportState>();
  cleanup(listen<ImportState | null>("mac-media", next => {
    const alreadyOpen = state()?.batch === next?.batch;
    state.set(next ?? undefined);
    if (next && !alreadyOpen) {
      const current = () => state() ?? next;
      present(() => <MacImport read={current} />, () => state()?.batch === next.batch);
    }
  }));
}

function MacImport(p: { read: () => ImportState }) {
  const batch = p.read().batch, name = signal(""), body = signal(""), secret = signal(false);
  const start = signal({ day: p.read().day, time: p.read().time });
  const edit = () => p.read().phase === "edit", saving = () => p.read().phase === "saving";
  const failed = signal(false), waiting = signal(false);
  const problem = computed(() => noteTimeProblem({ title: name(), text: body(), start: start() }));
  const locked = () => saving() || waiting();
  async function send(action: string, more?: Record<string, unknown>) {
    if (waiting()) return;
    waiting.set(true);
    failed.set(false);
    try { await invoke("mac_media_action", { batch, action, ...more }); }
    catch { failed.set(true); }
    finally { waiting.set(false); }
  }
  cleanup(() => { void invoke("mac_media_action", { batch, action: "cancel" }).catch(() => {}); });
  const save = () => {
    if (!locked() && !problem() && p.read().canSubmit) {
      void send("submit", {
        title: name().trim(), body: body().trim(), private: secret() || p.read().required,
        when: noteInstant(start()).toISOString(),
      });
    }
  };
  const finish = (id?: string) => {
    if (locked()) return;
    dismiss();
    if (p.read().phase === "done") changed();
    if (id) push({ page: "record", id });
  };
  return <Modal id="media-import" title={t("导入", "Import")} width={528} busy={locked()}
    close={() => finish()}
    footer={<Row>
      {edit() ? <Button kind="link" icon="plus" label={t("添加文件", "Add files")} onPress={() => void send("add")} /> : null}
      <Space />
      {saving() ? <Button label={t("停止导入", "Stop import")} onPress={() => void send("cancel")} /> :
        edit() ? <>
          <Button label={t("取消", "Cancel")} onPress={() => finish()} />
          <Button kind="primary" id="media-save" label={t("存入", "Save")} onPress={save}
            disabled={locked() || !p.read().canSubmit || !!problem() || body().length > 200000} />
        </> : <>
          {p.read().canSubmit ? <Button label={t("重试未完成的文件", "Retry unfinished files")} onPress={save} /> : null}
          <Button kind="primary" label={t("完成", "Done")} onPress={() => finish()} />
        </>}
    </Row>}>
    <Scroll style={{ maxHeight: 204 }} contentStyle={{ gap: 8 }}>
      <Each of={p.read().files} key={row => row.id}>{row =>
        <Row gap={10}>
          <MacMedia page="mediaFile" id={row().id} height={42} width={48} />
          <ImportEntry item={row()} />
          {edit() ? <Tool icon="x" label={t("移除", "Remove") + " " + row().name} onPress={() => void send("remove", { file: row().id })} />
            : row().record && !saving() ? <Button kind="link" label={t("查看原件", "View original")} onPress={() => finish(row().record)} /> : null}
        </Row>}
      </Each>
    </Scroll>
    {!p.read().files.length ? <Hint>{t("将图片、音频或视频拖到这里。", "Drop images, audio or videos here.")}</Hint> : null}
    {edit() ? <>
      <Field id="media-title" label={t("标题", "Title")} value={name()} limit={200} change={name.set}
        placeholder={t("不填则使用文件名", "Defaults to the file name")} />
      <Field id="media-body" label={t("说明", "Note")} value={body()} change={body.set} multiline height={68}
        placeholder={t("补充说明（选填）", "Add a note (optional)")} />
      <Row>
        <Moment id="media-time" label={t("时间", "Time")} value={start()} change={start.set} busy={locked()} />
        <Space />
        <Label>{t("私密", "Private")}</Label>
        <Toggle id="media-private" label={t("私密", "Private")} value={p.read().required || secret()} disabled={p.read().required} change={secret.set} />
      </Row>
      {problem() && problem() !== "incomplete" ?
        <Hint danger>{problem() === "future" ? timelineWords(lang()).noteFuture : timelineWords(lang()).noteInvalidTime}</Hint> : null}
      {body().length > 200000 ? <Hint danger>{t("说明不能超过 20 万字。", "Limit the note to 200,000 characters.")}</Hint> : null}
      <Row>
        <MacMedia page="mediaAttachment" width={400} height={34} />
        {p.read().attached ? <Tool icon="x" label={t("取消关联", "Remove link")} onPress={() => void send("detach")} /> : null}
      </Row>
      <Hint>{p.read().required || secret() ? t("仅在本机加密保存，AI 工具无法读取。", "Encrypted on this Mac. Hidden from AI tools.")
        : t("原件加密保存在本机，直到你删除。", "Originals stay encrypted on this Mac until deleted.")}</Hint>
    </> : null}
    {failed() ? <Hint danger>{t("无法完成操作，请检查文件后重试。", "Check the files and try again.")}</Hint> : null}
  </Modal>;
}

function ImportEntry(p: { item: FileState }) {
  return <View style={{ flex: 1, gap: 3 }}>
    <Label lines={1}>{p.item.name}</Label>
    <Hint danger={p.item.problem}>{p.item.checking ? t("检查中…", "Checking…")
      : p.item.progress != null ? p.item.progress + "%" : p.item.message ?? ""}</Hint>
  </View>;
}
