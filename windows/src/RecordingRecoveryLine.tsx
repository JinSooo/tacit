import { useCallback, useEffect, useRef, useState } from "react";
import { CaretRightIcon, MicrophoneIcon } from "@phosphor-icons/react";
import { api, type RecoverableRecording, type RecoveryClip } from "./api";
import { ConfirmDialog } from "./ConfirmDialog";
import type { Lang } from "./i18n";
import { useResource } from "./useResource";

export function RecordingRecoveryLine({ day, lang, changed }: { day: string; lang: Lang; changed: () => void }) {
  const t = (zh: string, en: string) => lang === "zh" ? zh : en;
  const time = new Intl.DateTimeFormat(lang === "zh" ? "zh-CN" : "en", {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const range = (start: string, end: string) => `${time.format(new Date(start))} – ${time.format(new Date(end))}`;
  const [revision, setRevision] = useState(0);
  const load = useCallback(() => api.recoveryDay(day), [day]);
  const { data } = useResource(day, load, 30_000, typeof api.recoveryDay === "function", revision);
  const [selected, setSelected] = useState<Record<string, Set<string>>>({});
  const [confirmation, setConfirmation] = useState<{ scope: string; recording: RecoverableRecording; clips: RecoveryClip[] }>();
  const [working, setWorking] = useState<string>();
  const active = useRef(false);
  const [loadingClip, setLoadingClip] = useState(false);
  const loading = useRef(false);
  const playbackRequest = useRef(0);
  const [clipUrl, setClipUrl] = useState<string>();
  const [feedback, setFeedback] = useState<string>();
  const scope = data?.scope;
  const recordings = data?.recordings ?? [];
  const clipInventory = JSON.stringify(recordings.map(item => [item.version, item.clips.map(clip => clip.fingerprint)]));

  useEffect(() => () => { ++playbackRequest.current; }, []);
  useEffect(() => {
    stopPlayback();
  }, [scope, clipInventory]);
  useEffect(() => {
    if (clipUrl) return () => URL.revokeObjectURL(clipUrl);
  }, [clipUrl]);

  function stopPlayback() {
    ++playbackRequest.current;
    setClipUrl(undefined);
  }

  function errorMessage(error: unknown): string {
    switch (error) {
      case "recovery_expired": return t("录音已过期或片段已变化。", "This recording expired or its clips changed.");
      case "recovery_busy": return t("录音正在处理，请稍后再试。", "A recording is being processed. Try again shortly.");
      case "recovery_model_missing_install": return t("补转组件缺失，请重新安装 Tacit。", "Transcription components are missing. Reinstall Tacit.");
      case "recovery_model_network": return t("补转模型下载失败，请检查网络后重试。", "The transcription model couldn’t download. Check your connection and try again.");
      case "recovery_model_disk": return t("无法保存补转模型，请检查磁盘空间和权限后重试。", "The transcription model couldn’t be saved. Check disk space and permissions, then try again.");
      case "recovery_model_checksum":
      case "recovery_model_failed": return t("无法准备补转模型，请重试。", "The transcription model couldn’t be prepared. Try again.");
      case "recovery_no_speech": return t("所选片段没有可保存的文字。", "No transcript could be saved from the selection.");
      case "recovery_unconfirmed_selection": return t("后台已处理过这场录音。请到当天的原文里核对保存了哪些片段。",
        "The background service has already handled this recording. Check the original records for that day to see which clips were saved.");
      default: return t("暂时无法处理录音，请稍后再试。", "The recording couldn’t be processed. Try again shortly.");
    }
  }

  async function play(recording: RecoverableRecording, clip: RecoveryClip) {
    if (scope === undefined || active.current || loading.current) return;
    stopPlayback();
    const attempt = playbackRequest.current;
    loading.current = true;
    setLoadingClip(true);
    setFeedback(undefined);
    try {
      const { mime, data } = await api.playRecovery(scope, { ...recording, clips: [clip] });
      if (attempt !== playbackRequest.current) return;
      setClipUrl(URL.createObjectURL(new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))], { type: mime })));
    } catch (error) {
      if (attempt === playbackRequest.current) setFeedback(errorMessage(error));
      if (error === "recovery_expired") setRevision(n => n + 1);
    } finally {
      loading.current = false;
      setLoadingClip(false);
    }
  }

  async function retry() {
    if (!confirmation || active.current || loading.current) return;
    const { scope, recording, clips } = confirmation;
    active.current = true;
    setWorking(recording.id);
    setConfirmation(undefined);
    setFeedback(undefined);
    stopPlayback();
    try {
      await api.retryRecovery(scope, { ...recording, clips });
      setFeedback(t("已处理所选片段。", "The selected clips were processed."));
      changed();
    } catch (error) {
      setFeedback(errorMessage(error));
    } finally {
      active.current = false;
      setRevision(n => n + 1);
      setWorking(undefined);
    }
  }

  return <>
    {recordings.length > 0 && <details className="notice-line" onToggle={event => {
      if (!event.currentTarget.open) stopPlayback();
    }}>
      <summary className="notice-summary">
        <MicrophoneIcon size={16} aria-hidden />
        {t("本机有可补转的录音", "Recordings available to transcribe on this PC")}
        <CaretRightIcon className="notice-caret" size={12} aria-hidden />
      </summary>
      <div className="notice-content">
        {recordings.map(recording => {
          const key = JSON.stringify([scope, recording.version, recording.clips.map(clip => clip.fingerprint)]);
          const choices = selected[key];
          const clips = recording.clips.filter(clip => choices?.has(clip.segment.file));
          return <div key={recording.id} className="pending-row">
            <strong>{range(recording.start, recording.end)}</strong>
            <span className="muted">{recording.reason === "skipped"
              ? t("未认出你的声音", "Your voice wasn’t recognized")
              : t("转写多次失败", "Transcription failed after several attempts")}</span>
            {recording.clips.map(clip => {
              const segment = clip.segment;
              return <div key={segment.file} className="notice-actions">
                <label>
                  <input type="checkbox" disabled={!!working} checked={!!choices?.has(segment.file)} onChange={event => {
                    const checked = event.currentTarget.checked;
                    setSelected(previous => {
                      const next = new Set(previous[key]);
                      if (checked) next.add(segment.file);
                      else next.delete(segment.file);
                      return { ...previous, [key]: next };
                    });
                  }} />
                  {range(segment.t_start, segment.t_end)} · {segment.track === "mic" ? t("麦克风", "Microphone") : t("会议系统声音", "Meeting audio")}
                </label>
                <button className="text-button" disabled={!!working || loadingClip} onClick={() => void play(recording, clip)}>{t("试听", "Play")}</button>
              </div>;
            })}
            <button className="text-button" disabled={!!working || loadingClip || !clips.length}
              onClick={() => { if (scope !== undefined) setConfirmation({ scope, recording, clips }); }}>
              {working === recording.id ? t("正在补转…", "Transcribing…") : t("补转所选片段…", "Transcribe selected clips…")}
            </button>
          </div>;
        })}
        {clipUrl && <div className="notice-actions">
          <audio controls controlsList="nodownload noremoteplayback" autoPlay src={clipUrl} onEnded={stopPlayback} onError={() => { stopPlayback(); setFeedback(errorMessage(undefined)); }} />
          <button className="text-button" onClick={stopPlayback}>{t("停止试听", "Stop playback")}</button>
        </div>}
      </div>
    </details>}
    {feedback && <p className="muted" role="status">{feedback}</p>}
    {confirmation && <ConfirmDialog title={t("补转录音", "Transcribe recording")} close={() => setConfirmation(undefined)}>
      <p>{t("请一次选好这场录音要补转的片段。首次使用需下载约 574 MB 的 Whisper 模型。音频留在这台电脑上，转成的文字会合为一条原文，保存到当前后台。",
        "Choose all the clips you want from this recording. The first use requires a Whisper model download of about 574 MB. Audio stays on this PC. The transcript is saved as one record on the current background service.")}</p>
      <div className="dialog-actions">
        <button className="secondary" onClick={() => setConfirmation(undefined)}>{t("取消", "Cancel")}</button>
        <button className="primary" onClick={() => void retry()}>{t("补转所选", "Transcribe selection")}</button>
      </div>
    </ConfirmDialog>}
  </>;
}
