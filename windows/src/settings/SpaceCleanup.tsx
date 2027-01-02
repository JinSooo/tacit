import { batch, signal } from "nsh";
import { api, type IdleModel, type LocalSpace, type LocalSpaceKind, type LocalUsage } from "../api";
import { formatBytes } from "../i18n";
import { changed, dismiss, lang, present, t } from "../session";
import { transcriptionQuality } from "../transcriptionQuality";
import { Button, Footer, Group, Hint, Label, Modal, Setting } from "../ui/Controls";
import { read } from "../useResource";
import { errorCode } from "./remoteWords";

// A cleanup may finish after its page has closed. Refresh the current page,
// including a newly opened one, and retire any pre-cleanup totals immediately.
const cleanupRevision = signal(0);
const cleanupKey = () => String(cleanupRevision());
const refreshUsage = () => cleanupRevision.update((n) => n + 1);

export function SpaceCleanup() {
  const inventory = read(api.localUsage, { key: cleanupKey, interval: 60_000 });
  const expanded = signal(false);
  const categories: [keyof LocalUsage["groups"], string, string][] = [
    ["models", "本机模型", "Local models"],
    ["history", "历史记录与索引", "History and indexes"],
    ["audio", "录音", "Recordings"],
    ["remoteAudio", "连接其他电脑时的录音", "Recordings made while connected to another computer"],
    ["frames", "窗口截图", "Window screenshots"],
    ["imports", "导入的文件", "Imported files"],
    ["other", "其他数据", "Other data"],
  ];
  const usage = () => inventory.error() ? undefined : inventory.value();
  const size = (bytes: number) => formatBytes(bytes, lang());
  return (
    <>
      <Group rows>
        <Setting
          title={t("本机数据占用", "Data on this computer")}
          id="local-usage"
          expanded={expanded()}
          onPress={usage()?.total ? () => expanded.update((value) => !value) : undefined}
        >
          {inventory.error() ? (
            <Button label={t("重试", "Retry")} onPress={inventory.reload} />
          ) : (
            <Hint>{usage() ? size(usage()!.total) : t("正在计算…", "Calculating…")}</Hint>
          )}
        </Setting>
        {expanded() ? categories.map(([key, zh, en]) => (
          usage()?.groups[key] ? (
            <Setting
              title={t(zh, en)}
              detail={key === "remoteAudio" ? t("不包含在这台电脑的自动备份中", "Excluded from automatic backups on this computer") : undefined}
            >
              <Hint>{size(usage()!.groups[key]!)}</Hint>
            </Setting>
          ) : null
        )) : null}
      </Group>
      <Group rows>
        <SpaceRow kind="viewerCache" />
        <IdleModelRows />
        <SpaceRow kind="originalAudio" />
      </Group>
    </>
  );
}

const removingModel = signal<IdleModel["quality"]>();

function IdleModelRows() {
  const models = read(api.idleModels, { key: cleanupKey, interval: 15_000 });
  const failure = signal("");
  async function remove(chosen: IdleModel) {
    if (removingModel()) return;
    removingModel.set(chosen.quality);
    failure.set("");
    try {
      await api.removeIdleModel(chosen);
    } catch (error) {
      const code = errorCode(error);
      failure.set(
        code === "local_space_busy"
          ? t("正在使用模型，请稍后再试。", "A model is in use. Try again shortly.")
          : code === "local_space_changed"
            ? t("模型或转写设置有变化，请重新核对。", "The model or transcription settings changed. Check again.")
            : t("未能完成移除，请重新核对。", "Removal couldn't finish. Check again."),
      );
    } finally {
      removingModel.set(undefined);
      refreshUsage();
    }
  }
  function confirm(chosen: IdleModel) {
    const { model } = transcriptionQuality(chosen.quality, lang());
    const size = formatBytes(chosen.bytes, lang());
    present(() => (
      <Modal
        title={chosen.incomplete ? t(`移除 ${model} 残留文件？`, `Remove leftover files for ${model}?`) : t(`移除 ${model}？`, `Remove ${model}?`)}
        footer={
          <Footer>
            <Button id="remove-model" label={t("移除", "Remove")} onPress={() => {
              dismiss();
              void remove(chosen);
            }} />
          </Footer>
        }
      >
        <Label>{chosen.incomplete ? t(
          `只移除未完成下载或上次移除时留下的文件（${size}）。录音和文字会保留。`,
          `Only files left by an interrupted download or removal (${size}) will be removed. Recordings and transcripts stay intact.`,
        ) : t(
          `只移除这台电脑上的模型文件（${size}）。录音和文字会保留。下次使用时需要重新下载。`,
          `Only the model files on this computer (${size}) will be removed. Recordings and transcripts stay. You'll need to download the model again to use it.`,
        )}</Label>
      </Modal>
    ));
  }
  return (
    <>
      {models.error() ? (
        <Setting title={t("暂时无法核对本机模型", "Can't check local models right now")}>
          <Button label={t("重试", "Retry")} onPress={models.reload} />
        </Setting>
      ) : models.value()?.map((item) => {
        const details = transcriptionQuality(item.quality, lang());
        return (
          <Setting
            title={t(`${details.title}转写模型`, `${details.title} transcription model`)}
            detail={item.incomplete ? t(`${details.model} 残留文件`, `Leftover files for ${details.model}`) : details.model}
          >
            <Hint>{formatBytes(item.bytes, lang())}</Hint>
            <Button
              id={"cleanup-model-" + item.quality}
              disabled={!!removingModel()}
              label={removingModel() === item.quality ? t("正在移除…", "Removing…") : t("移除…", "Remove…")}
              onPress={() => confirm(item)}
            />
          </Setting>
        );
      })}
      {failure() ? <Hint danger>{failure()}</Hint> : null}
    </>
  );
}

function cleanupState() {
  return { busy: signal(false), failure: signal(""), result: signal<LocalSpace>() };
}

// A reopened page joins the running cleanup, without retaining past selections
// or receipts after the page and the operation have both gone away.
const running = new Map<LocalSpaceKind, ReturnType<typeof cleanupState>>();

function SpaceRow(p: { kind: LocalSpaceKind }) {
  const audio = p.kind === "originalAudio",
    size = (value: number) => formatBytes(value, lang());
  const state = running.get(p.kind) ?? cleanupState();
  const { busy, failure, result } = state;
  const asking = signal<LocalSpace>();
  const checked = signal<LocalSpace>();
  async function check() {
    if (busy() || !audio) return;
    busy.set(true);
    failure.set("");
    try {
      checked.set(await api.localSpace(p.kind, false, undefined, true));
    } catch {
      failure.set(t("暂时无法核对可清理的文件。", "Can't check which files can be removed right now."));
    } finally {
      busy.set(false);
    }
  }
  // Disable the reader to retire its pending reply and old file selection.
  // Native cleanup already checked the remaining files. Use that result once
  // and resume normal polling without an immediate second scan.
  let applied: LocalSpace | undefined;
  const data = read(
    async () => {
      const checked = result();
      if (checked && checked !== applied) {
        applied = checked;
        return checked;
      }
      return api.localSpace(p.kind);
    },
    { enabled: () => !busy() && !asking() && !checked(), interval: 15_000 },
  );
  const preview = () => asking() ?? checked() ?? data.value();
  const blocked = () => busy() || !!asking() || !preview()?.bytes || (audio && !preview()?.selection);
  const changedText = t(
    "可清理的录音有变化，请重新核对。",
    "The recordings eligible for removal changed. Check them again.",
  );
  async function run(confirmed?: LocalSpace) {
    if (busy() || (audio && !confirmed?.selection)) return;
    running.set(p.kind, state);
    busy.set(true);
    failure.set("");
    result.set(undefined);
    try {
      result.set(await api.localSpace(p.kind, true, confirmed?.selection));
    } catch (error) {
      const code = errorCode(error);
      failure.set(
        code === "local_space_busy"
          ? t("正在处理录音，请稍后再试。", "Tacit is processing recordings. Try again shortly.")
          : code === "local_space_changed"
            ? changedText
            : t("清理没有完成，请重新核对后再试。", "Cleanup couldn't finish. Check again before retrying."),
      );
    } finally {
      checked.set(undefined);
      running.delete(p.kind);
      // Clearing the viewer cache already invalidates every reader.
      batch(() => {
        busy.set(false);
        if (!audio && result()) changed(true);
        else refreshUsage();
      });
    }
  }
  function submit() {
    if (blocked()) return;
    if (!audio) {
      void run();
      return;
    }
    const chosen = preview()!;
    asking.set(chosen);
    function close() {
      asking.set(undefined);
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
              onPress={() => batch(() => {
                close();
                void run(chosen);
              })}
            />
          </Footer>
        }
      >
        <Label>
          {t(
            `将永久删除 ${size(chosen.bytes)} 的本机录音，删除后无法重新转写。已保存的文字和主动记住的熟人声纹会保留。`,
            `This will permanently delete ${size(chosen.bytes)} of local audio. These recordings cannot be transcribed again. Transcripts and voices you chose to remember will stay.`,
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
          {data.error() && !checked()
            ? t("暂时无法核对可清理的文件。", "Can't check which files can be removed right now.")
            : preview()
              ? size(preview()!.bytes)
              : t("正在计算…", "Calculating…")}
        </Hint>
        {audio && preview()?.needsCheck ? (
          <Button label={t("核对已保存的转写", "Check saved transcripts")} disabled={busy()} onPress={() => void check()} />
        ) : null}
        {data.error() && !checked() ? (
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
