import type { AudioRun, RemoteBackendSnapshot, SaveIssue, StatusSnapshot } from "./backendTypes";
import { dateTimeSecondsFormatter } from "./dates";
import { enabledSourceCount } from "./captureSources";
import { formatTime, type Lang } from "./i18n";
import { words } from "./words";

/** Only an authentication refusal freezes the pairing. A sleeping host or a failed switch needs different help. */
export function pairingExpired(remote?: RemoteBackendSnapshot) {
  return remote?.mode === "remote" && remote.frozen && !remote.binding_error && !remote.recovery && !remote.switching;
}

/** One state of recording for the sidebar, the toolbar and the tray panel (`CaptureSnapshot` on the Mac). */
export function captureStatus(snapshot: StatusSnapshot, lang: Lang) {
  const t = words(lang), l = (zh: string, en: string) => lang === "zh" ? zh : en;
  const { paused, pausedUntil, settings, delivery: { issue, waiting } } = snapshot;
  const sources = enabledSourceCount(settings, snapshot.extensionSources);
  if (snapshot.capture) return { ...snapshot.capture, sources };
  const recording = !paused && sources > 0;
  const interruption = recording && settings.audio ? audioInterruption(snapshot.audio, lang) : undefined;
  const issues: Record<SaveIssue, string> = {
    encrypted_on_disk: l("记录已加密暂存到磁盘，等待送达", "Encrypted records are on disk, awaiting delivery"),
    refused_on_disk: l("记录已加密暂存到磁盘，后台服务没有收下", "Encrypted records are on disk; the background service didn't accept them"),
    retrying_in_memory: l("有记录暂存在内存中，正在重试保存", "Some records are held in memory while saving is retried"),
    save_failed: l("有记录未能保存", "Some records couldn't be saved"),
    unavailable: l("暂时无法保存记录", "Records can't be saved right now"),
  };
  const until = paused ? formatTime(pausedUntil, lang) : "";
  return {
    recording, sources,
    title: paused ? t.paused : !sources ? t.notRecording
      : issue === "encrypted_on_disk" ? l("等待送达", "Awaiting delivery") : issue ? l("保存遇到问题", "Saving issue")
      : interruption?.headline ?? t.recording,
    detail: issue ? issues[issue] : until ? t.pausedUntil(until) : interruption?.guidance
      ?? (waiting ? l(`${waiting} 条记录等待保存`, `${waiting} ${waiting === 1 ? "record" : "records"} waiting to be saved`) : undefined),
    attention: Boolean(interruption || issue && issue !== "encrypted_on_disk"),
    /** Nothing to say about recording, so there is room for how often AI tools looked today. */
    settled: recording && !issue && !interruption && !waiting,
    listening: recording && settings.audio && !issue && !interruption
      && (snapshot.audio.micReport ? snapshot.audio.micReport.phase === "receiving" : snapshot.audio.state === "recording"),
  };
}

export function captureConnectionInterrupted(snapshot?: StatusSnapshot, statusError?: boolean) {
  return statusError || snapshot?.hub.state === "failed" || snapshot?.remote?.channel?.kind === "offline";
}

export function audioInterruption(audio: AudioRun | undefined, lang: Lang) {
  if (!audio || audio.state === "off" || audio.state === "paused") return;
  const l = (zh: string, en: string) => lang === "zh" ? zh : en;
  const mic = audio.micReport?.phase === "interrupted" || !!audio.micFailure || !!audio.micIssue && audio.micIssue !== "quiet";
  const sys = audio.sysReport?.phase === "interrupted" || !!audio.sysFailure;
  if (!mic && !sys) return;
  const reasons = [audio.micReport?.reason, audio.sysReport?.reason, audio.micIssue, audio.failure];
  const headline = mic && sys ? l("录音中断", "Recording interrupted") : mic
    ? l("麦克风中断", "Microphone interrupted") : l("系统声中断", "System audio interrupted");
  const guidance = reasons.includes("start_blocked")
    ? l("连续启动失败。关闭再打开录音可重试。", "Repeated start failures. Turn recording off and on to retry.")
    : reasons.includes("blocked")
      ? l("请在系统设置中允许 Tacit 使用麦克风。", "Allow Tacit to use the microphone in System Settings.")
      : reasons.includes("silent")
        ? l("麦克风没有声音，请检查静音和输入设备。", "No sound from the microphone. Check mute and input selection.")
        : reasons.includes("storage")
          ? l("录音处理失败。请检查可用空间，Tacit 会重试。", "Audio processing failed. Check free space. Tacit will retry.")
          : !mic && (audio.micReport?.phase === "receiving" || (!audio.micReport && audio.state === "recording"))
            ? l("麦克风仍在录音，正在恢复系统声。", "The microphone is still recording. Retrying system audio.")
            : l("正在自动重试。中断期间的声音可能没有录到。", "Retrying automatically. Some audio may be missing.");
  return { headline, guidance };
}

export function interruptionIntervals(audio: AudioRun | undefined, lang: Lang) {
  const l = (zh: string, en: string) => lang === "zh" ? zh : en;
  const full = dateTimeSecondsFormatter(lang), time = dateTimeSecondsFormatter(lang, true);
  const inputs = [[audio?.micReport, l("麦克风", "Microphone")], [audio?.sysReport, l("系统声", "System audio")]] as const;
  return inputs.flatMap(([report, name]) => {
    if (!report?.interruptedAt) return [];
    const since = new Date(report.interruptedAt);
    const start = full.format(since);
    if (!report.recoveredAt) return [l(`${name}从 ${start} 起中断。`, `${name} has been interrupted since ${start}.`)];
    const recovered = new Date(report.recoveredAt);
    const end = (since.toDateString() === recovered.toDateString() ? time : full).format(recovered);
    return [l(`${name}在 ${start} 至 ${end} 中断，已恢复。`, `${name} was interrupted from ${start} to ${end} and has recovered.`)];
  });
}
