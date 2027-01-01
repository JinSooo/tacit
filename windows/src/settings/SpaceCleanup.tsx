import { effect, signal } from "nsh";
import { api, type LocalSpace, type LocalSpaceKind } from "../api";
import { formatBytes } from "../i18n";
import { changed, dismiss, lang, present, t } from "../session";
import { Button, Footer, Group, Hint, Label, Modal, Setting } from "../ui/Controls";
import { read, visible } from "../useResource";

export function SpaceCleanup() {
  return (
    <Group rows>
      <SpaceRow kind="viewerCache" />
      <SpaceRow kind="originalAudio" />
    </Group>
  );
}
function SpaceRow(p: { kind: LocalSpaceKind }) {
  const audio = p.kind === "originalAudio",
    size = (value: number) => formatBytes(value, lang());
  const data = read(() => api.localSpace(p.kind));
  const busy = signal(false),
    asking = signal(false),
    failure = signal("");
  const receipt = signal<{ estimate?: LocalSpace; result: LocalSpace }>();
  const result = () => receipt()?.result;
  const preview = () => (receipt() && receipt()?.estimate === data.value() ? result() : data.value());
  const blocked = () => busy() || asking() || !preview()?.bytes || (audio && !preview()?.selection);
  effect(() => {
    if (busy() || asking() || !visible()) return;
    const timer = setInterval(data.reload, 15000);
    return () => clearInterval(timer);
  });
  const changedText = t(
    "可清理的录音有变化，请重新核对。",
    "The recordings eligible for removal changed. Check them again.",
  );
  async function run(confirmed?: LocalSpace) {
    if (busy() || (audio && !confirmed?.selection)) return;
    const estimate = data.value();
    busy.set(true);
    failure.set("");
    receipt.set(undefined);
    try {
      const result = await api.localSpace(p.kind, true, confirmed?.selection);
      receipt.set({ estimate, result });
      if (!audio) changed(true);
    } catch (error) {
      failure.set(
        error === "local_space_busy"
          ? t("正在处理录音，请稍后再试。", "Tacit is processing recordings. Try again shortly.")
          : error === "local_space_changed"
            ? changedText
            : t("清理没有完成，请重新核对后再试。", "Cleanup couldn't finish. Check again before retrying."),
      );
      data.value.set(undefined);
      data.reload();
    } finally {
      busy.set(false);
    }
  }
  function submit() {
    if (blocked()) return;
    if (!audio) {
      void run();
      return;
    }
    const chosen = preview()!;
    asking.set(true);
    function close() {
      asking.set(false);
      dismiss();
    }
    present(() => (
      <Modal
        danger
        title={t("删除这些本机录音？", "Delete these recordings from this computer?")}
        close={close}
        footer={
          <Footer cancel={close}>
            <Button
              id="delete-audio"
              label={t("删除", "Delete")}
              kind="danger"
              onPress={() => {
                close();
                void run(chosen);
              }}
            />
          </Footer>
        }
      >
        <Label>
          {t(
            `将永久删除 ${size(chosen.bytes)} 的本机录音。已保存的文字会保留，删除后无法重新转写。`,
            `This will permanently delete ${size(chosen.bytes)} of local audio. Saved transcripts will remain available. These recordings cannot be transcribed again.`,
          )}
        </Label>
      </Modal>
    ));
  }
  function freed(value: LocalSpace) {
    if (audio && !value.freedBytes && !value.incomplete)
      return value.bytes
        ? changedText
        : t("重新核对后，没有可以删除的录音。", "No recordings are currently eligible for removal.");
    return (
      t(`已释放 ${size(value.freedBytes)}。`, `Freed ${size(value.freedBytes)}.`) +
      (value.incomplete
        ? t(" 有些原音没能删掉，可以重试。", " Some original audio could not be deleted. You can retry.")
        : "")
    );
  }
  const title = audio
    ? t("已保存转写的本机原始音频", "Original audio with saved transcripts")
    : t("时间线与项目缓存", "Timeline and project cache");
  return (
    <>
      <Setting
        title={title}
        detail={
          audio
            ? t("只清理已保存转写文字的本机原音。", "Only original audio with a saved transcript can be removed.")
            : t(
                "重新连接后台后会重新下载缓存。",
                "The cache downloads again when Tacit connects to the background service.",
              )
        }
      >
        <Hint>
          {data.error()
            ? t("暂时无法核对可清理的文件。", "Can't check which files can be removed right now.")
            : preview()
              ? size(preview()!.bytes)
              : t("正在计算…", "Calculating…")}
        </Hint>
        {data.error() ? (
          <Button label={t("重试", "Retry")} onPress={data.reload} />
        ) : (
          <Button
            id={"cleanup-" + p.kind}
            disabled={blocked()}
            kind={audio ? "danger" : "plain"}
            label={busy() ? t("进行中…", "In progress…") : audio ? t("删除…", "Delete…") : t("清理缓存", "Clear cache")}
            onPress={submit}
          />
        )}
      </Setting>
      {failure() ? (
        <Hint danger>{failure()}</Hint>
      ) : result() ? (
        <Hint danger={result()?.incomplete}>{freed(result()!)}</Hint>
      ) : null}
    </>
  );
}
