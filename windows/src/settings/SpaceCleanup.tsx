import { useEffect, useState } from "react";
import { api, type LocalSpace, type LocalSpaceKind } from "../api";
import { ConfirmDialog } from "../ConfirmDialog";
import { formatBytes, type Lang } from "../i18n";
import { Row, Section } from "./controls";
import { useSettings } from "./pages";
import { useResource } from "../useResource";
import { settingsWords } from "../words";

const loadSpace = {
  viewerCache: () => api.localSpace("viewerCache"),
  originalAudio: () => api.localSpace("originalAudio"),
};

export function SpaceCleanup() {
  const { lang, resetReader } = useSettings();
  return <Section>
    <SpaceRow lang={lang} kind="viewerCache" onCleared={resetReader} />
    <SpaceRow lang={lang} kind="originalAudio" />
  </Section>;
}

function SpaceRow({ lang, kind, onCleared }: { lang: Lang; kind: LocalSpaceKind; onCleared?: () => void }) {
  const t = settingsWords(lang);
  const { l } = t;
  const audio = kind === "originalAudio";
  const [revision, refresh] = useState(0);
  const [poll, setPoll] = useState(0);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<LocalSpace>();
  const [failure, setFailure] = useState<string>();
  const [receipt, setReceipt] = useState<{ estimate?: LocalSpace; result: LocalSpace }>();
  const { data, error: readError } = useResource(`${kind}:${revision}`, loadSpace[kind], 0, true, poll);
  const result = receipt?.result;
  const preview = confirm ?? (receipt && receipt.estimate === data ? result : data);
  useEffect(() => {
    if (busy || confirm) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "hidden") setPoll(n => n + 1);
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [busy, confirm]);
  const bytes = preview?.bytes;
  const size = (value: number) => formatBytes(value, lang);
  const title = audio ? l("已保存转写的本机原始音频", "Original audio with saved transcripts") : l("时间线与项目缓存", "Timeline and project cache");
  const clearCache = l("清理缓存", "Clear cache");
  const deleteAudio = l("删除", "Delete");

  async function run(confirmed?: LocalSpace) {
    setConfirm(undefined);
    setBusy(true);
    setFailure(undefined);
    setReceipt(undefined);
    try {
      const result = confirmed ? await api.localSpace(kind, true, confirmed.selection) : await api.localSpace(kind, true);
      setReceipt({ estimate: data, result });
      onCleared?.();
    } catch (error) {
      setFailure(error === "local_space_busy"
        ? l("正在处理录音，请稍后再试。", "Tacit is processing recordings. Try again shortly.")
        : error === "local_space_changed" ? l("可清理的录音有变化，请重新核对。", "The recordings eligible for removal changed. Check them again.")
        : l("清理没有完成，请重新核对后再试。", "Cleanup couldn't finish. Check again before retrying."));
      refresh(value => value + 1);
    } finally {
      setBusy(false);
    }
  }

  const freed = result && (audio && !result.freedBytes && !result.incomplete
    ? result.bytes ? l("可清理的录音有变化，请重新核对。", "The recordings eligible for removal changed. Check them again.")
      : l("重新核对后，没有可以删除的录音。", "No recordings are currently eligible for removal.")
    : l(`已释放 ${size(result.freedBytes)}。`, `Freed ${size(result.freedBytes)}.`));
  return <>
    <Row title={title} detail={<>
      {audio
        ? l("只清理已保存转写文字的本机原音。", "Only original audio with a saved transcript can be removed.")
        : l("重新连接后台后会重新下载缓存。", "The cache downloads again when Tacit connects to the background service.")}
      {failure && <span className="settings-result attention" role="alert">{failure}</span>}
      {result && <span className={`settings-result${result.incomplete ? " attention" : ""}`} role={result.incomplete ? "alert" : "status"}>
        {freed}{result.incomplete && l(" 有些原音没能删掉，可以重试。", " Some original audio could not be deleted. You can retry.")}
      </span>}
    </>}>
      <span className="row-sub">{readError ? l("暂时无法核对可清理的文件。", "Can't check which files can be removed right now.")
        : bytes === undefined ? l("正在计算…", "Calculating…") : size(bytes)}</span>
      {readError
        ? <button type="button" className="button" onClick={() => refresh(value => value + 1)}>{l("重试", "Retry")}</button>
        : <button type="button" className={audio ? "button attention" : "button"} disabled={busy || !bytes}
          onClick={() => audio ? setConfirm(preview) : void run()}>{busy ? l("进行中…", "In progress…") : audio ? `${deleteAudio}…` : clearCache}</button>}
    </Row>
    {confirm && <ConfirmDialog title={l("删除这些本机录音？", "Delete these recordings from this computer?")} close={() => setConfirm(undefined)}>
      <p>{l(`将永久删除 ${size(confirm.bytes)} 的本机录音。已保存的文字会保留，删除后无法重新转写。`,
        `This will permanently delete ${size(confirm.bytes)} of local audio. Saved transcripts will remain available. These recordings cannot be transcribed again.`)}</p>
      <div className="dialog-actions">
        <button type="button" autoFocus className="button" onClick={() => setConfirm(undefined)}>{l("取消", "Cancel")}</button>
        <button type="button" className="button attention" onClick={() => void run(confirm)}>{deleteAudio}</button>
      </div>
    </ConfirmDialog>}
  </>;
}
