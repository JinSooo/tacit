import { useState } from "react";
import { api, type LocalSpace, type LocalSpaceKind } from "./api";
import { ConfirmDialog } from "./ConfirmDialog";
import { formatBytes, type Lang } from "./i18n";
import { Row, Section } from "./SettingsControls";
import { useResource } from "./useResource";
import { settingsWords } from "./words";

const loadSpace = {
  viewerCache: () => api.localSpace("viewerCache"),
  originalAudio: () => api.localSpace("originalAudio"),
};

export function SettingsFreeSpace({ lang }: { lang: Lang }) {
  const { l } = settingsWords(lang);
  return <Section title={l("清理空间", "Free up space")}>
    <SpaceRow lang={lang} kind="viewerCache" />
    <SpaceRow lang={lang} kind="originalAudio" />
  </Section>;
}

function SpaceRow({ lang, kind }: { lang: Lang; kind: LocalSpaceKind }) {
  const t = settingsWords(lang);
  const { l } = t;
  const audio = kind === "originalAudio";
  const [revision, refresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [result, setResult] = useState<LocalSpace>();
  const { data, error: readError } = useResource(kind, loadSpace[kind], 0, true, revision);
  const bytes = result?.bytes ?? data?.bytes;
  const size = (value: number) => formatBytes(value, lang);
  const title = audio ? l("本机录音原音", "Original audio on this PC") : l("时间线和项目缓存", "Timeline and project cache");
  const clearCache = l("清除缓存", "Clear cache");
  const deleteAudio = l("删除原音", "Delete originals");

  async function run() {
    setConfirm(false);
    setBusy(true);
    setFailure(undefined);
    setResult(undefined);
    try {
      setResult(await api.localSpace(kind, true));
    } catch (error) {
      setFailure(error === "local_space_busy"
        ? l("录音正在处理，请稍后再试。", "Recording files are being processed. Try again shortly.")
        : l("清理未完成，请重试。", "Cleanup did not finish. Try again."));
      refresh(value => value + 1);
    } finally {
      setBusy(false);
    }
  }

  const freed = result && l(`已释放 ${size(result.freedBytes)}。`, `Freed ${size(result.freedBytes)}.`);
  return <>
    <Row title={title} detail={<>
      {audio
        ? l("只清理已保存转写文字的本机原音。", "Only original audio with a saved transcript can be removed.")
        : l("重新连上后台后，时间线和项目会自动下载。", "The timeline and projects download again when the background service is reachable.")}
      {failure && <span className="settings-result attention" role="alert">{failure}</span>}
      {result && <span className={`settings-result${result.incomplete ? " attention" : ""}`} role={result.incomplete ? "alert" : "status"}>
        {freed}{result.incomplete && l(" 有些原音没能删掉，可以重试。", " Some original audio could not be deleted. You can retry.")}
      </span>}
    </>}>
      <span className="row-sub">{busy ? t.working
        : readError ? l("无法读取大小", "Size unavailable")
        : bytes === undefined ? l("正在计算…", "Calculating…") : size(bytes)}</span>
      {readError
        ? <button type="button" className="text-button" onClick={() => refresh(value => value + 1)}>{l("重试", "Retry")}</button>
        : <button type="button" className={`text-button${audio ? " attention" : ""}`} disabled={busy || !bytes}
          onClick={() => audio ? setConfirm(true) : void run()}>{audio ? `${deleteAudio}…` : clearCache}</button>}
    </Row>
    {confirm && <ConfirmDialog title={l("删除这台电脑上的录音原音？", "Delete original audio from this PC?")} close={() => setConfirm(false)}>
      <p>{l("删除后无法恢复原音。已保存的转写文字会保留。", "The original audio will be permanently deleted. Saved transcripts will remain.")}</p>
      <div className="dialog-actions">
        <button type="button" autoFocus className="text-button neutral" onClick={() => setConfirm(false)}>{l("取消", "Cancel")}</button>
        <button type="button" className="text-button attention" onClick={() => void run()}>{deleteAudio}</button>
      </div>
    </ConfirmDialog>}
  </>;
}
