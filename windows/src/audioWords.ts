import type { AudioRun } from "./backendTypes";
import { formatDateTime } from "./dates";
import type { Lang } from "./i18n";

export function speakerDisplayName(label: string, lang: Lang): string {
  if (lang === "zh") return label;
  if (label === "我") return "Me";
  if (label === "对方") return "Speaker";
  if (label === "其他人") return "Others";
  if (label === "说话人未确认") return "Unidentified speaker";
  const numbered = /^对方\s*([0-9]+)$/.exec(label);
  if (numbered) return `Speaker ${numbered[1]}`;
  return label.replace(/^说话人 ([A-Z]+)$/, "Speaker $1");
}

/** Wording for recording. Mirrors the Mac settings (`L10n+Settings.swift`) where the same thing is said. */
export function audioWords(lang: Lang) {
  const l = (zh: string, en: string) => lang === "zh" ? zh : en;
  const failures: Record<string, string> = {
    model_downloading: l("正在下载语音模型，约 280 MB，完成后自动开始录音。", "Downloading about 280 MB for the speech model before recording starts automatically."),
    model_failed: l("语音模型没能下载，稍后会自动重试", "Couldn't download the speech model. Tacit will retry shortly."),
    library_missing: l("录音组件缺失，请重新安装 Tacit。", "A recording component is missing. Reinstall Tacit."),
    vad_failed: l("语音模型加载失败，请关闭录音再打开重试。", "Couldn’t load the speech model. Turn recording off and on to retry."),
    start_blocked: l("连续启动失败。关闭再打开录音可重试。", "Repeated start failures. Turn recording off and on to retry."),
    start_failed: l("录音启动失败，请检查麦克风权限和输入设备。", "Recording couldn’t start. Check microphone access and input devices."),
    storage: l("音频存储不可用，请检查磁盘空间后重启 Tacit。", "Audio storage is unavailable. Check disk space and restart Tacit."),
    worker_launch_failed: l("转写程序启动失败，请重新安装 Tacit。", "Transcription couldn't start. Reinstall Tacit"),
    guard_clear_failed: l("无法解除录音启动保护，请重启 Tacit 再试。", "Restart Tacit and try enabling recording again."),
    device_watch_failed: l("无法监听麦克风设备的变化。", "Couldn't monitor changes to microphone devices."),
    sync_cleanup_failed: l("音频同步清理失败。", "Couldn't clear audio during sync."),
    inventory_failed: l("音频目录检查失败", "Couldn't check the audio folder."),
  };
  const modelErrors: Record<string, string> = {
    network: l("连不上下载地址，检查网络或代理后会自动重试", "Can't reach the download. Check your network or proxy. Tacit will retry automatically."),
    checksum: l("下载的文件不完整，会自动重新下载", "The downloaded file is incomplete. Tacit will download it again."),
    disk: l("磁盘空间不够，清理后会自动重试", "Free up disk space and Tacit will retry automatically."),
    extract: l("模型文件解压失败，会自动重试", "Couldn't unpack the model. Tacit will retry automatically."),
    missing_install: l("安装不完整，无法下载语音模型，请重新安装 Tacit", "Reinstall Tacit to download the speech model"),
  };
  const maintenanceProblems = (audio: AudioRun) => (audio.maintenanceFailures ?? []).flatMap(code => failures[code] ? [failures[code]] : []);
  const mic: Record<string, string> = {
    device_list: l("读不到麦克风设备列表。", "Couldn’t read the list of microphones."),
    no_device: l("没有可用的麦克风。", "No microphone is available."),
    start_failed: l("麦克风启动失败，请检查麦克风权限和输入设备。", "The microphone couldn’t start. Check microphone access and input devices."),
    behind: l("音频处理跟不上，已停止麦克风录音。", "Audio processing fell behind, so the microphone stopped."),
    stream: l("麦克风中断，正在重新连接。", "The microphone was interrupted. Reconnecting."),
    stalled: l("麦克风中断，正在重新连接。", "The microphone was interrupted. Reconnecting."),
    start_blocked: l("麦克风连续启动失败。关闭再打开录音可重试。", "The microphone repeatedly failed to start. Turn recording off and on to retry."),
    format: l("麦克风的音频格式不受支持。", "The microphone’s audio format isn’t supported."),
  };
  const sys: Record<string, string> = {
    start_failed: l("系统声音没能开始录制，稍后会自动重试。", "System sound couldn’t start. Tacit will retry automatically."),
    behind: l("音频处理跟不上，已停止系统声音录音。", "Audio processing fell behind, so system sound stopped."),
    stream: l("系统声音中断，正在重新连接。", "System sound was interrupted. Reconnecting."),
    stalled: l("系统声音中断，正在重新连接。", "System sound was interrupted. Reconnecting."),
    start_blocked: l("系统声音连续启动失败。关闭再打开录音可重试。", "System sound repeatedly failed to start. Turn recording off and on to retry."),
    format: l("系统声音的音频格式不受支持。", "The system sound format isn’t supported."),
  };
  const stamp = (iso: string) => formatDateTime(iso, lang);
  const speech = (seconds: number) => {
    const total = Math.max(1, Math.round(seconds));
    if (total < 60) return lang === "zh" ? `${total} 秒` : `${total} sec`;
    const minutes = Math.floor(total / 60);
    return lang === "zh" ? `${minutes} 分钟` : `${minutes} min`;
  };
  /** The one-time "is this your voice?" question. Mirrors the Mac pending card (`L10n+Timeline.swift`). */
  const voice = {
    question: l("这是你的声音吗？", "Is this your voice?"),
    me: l("是我", "It’s me"),
    notMe: l("不是我", "Not me"),
    ignoreHelp: l("以后不再问这个声音", "Stop asking about this voice"),
    spoke: (n: number, seconds: number) => lang === "zh"
      ? `${n} 段对话里说了 ${speech(seconds)}`
      : `Spoke for ${speech(seconds)} ${n === 1 ? "in 1 conversation" : `across ${n} conversations`}`,
    play: l("试听", "Play sample"),
    pause: l("暂停", "Pause"),
    samplePending: l("试听片段还在路上，录到它的设备连上后就能听。", "The sample will be available when the device that recorded it connects."),
    sampleExpired: l("录音已经过了保留期，听不到了。", "The recording expired and can no longer be played."),
    sampleFailed: l("取不到片段", "Couldn't load the sample"), samplePlayFailed: l("播放失败", "Couldn't play the sample"),
    note: (at: string | undefined, said: string | undefined) => {
      const when = at ? stamp(at) : "";
      const quote = said?.trim();
      if (!when) return "";
      return quote ? l(`${when}，当时说：${quote}`, `${when}, said: ${quote}`) : l(`${when} 录到的`, `Recorded at ${when}`);
    },
  };
  return {
    l,
    voice,
    firstSpeechModelDownload: l("首次录音会先下载约 280 MB 的语音模型，下载后自动开始录音。",
      "Recording will start automatically after a one-time speech model download of about 280 MB."),
    downloadingSpeechModel: failures.model_downloading,
    title: l("录音", "Recording"),
    note: l("有你说话的对话在本机转成文字，音频加密保存在本机。当面聊天前请先告诉对方。", "Conversations you take part in are transcribed and stored as encrypted audio on this PC. Tell people before recording in person."),
    inputDevice: l("输入设备", "Input device"),
    microphone: l("麦克风", "Microphone"),
    builtIn: l("自带麦克风（默认）", "Built-in microphone (default)"),
    automatic: l("自动（默认）", "Automatic (default)"),
    system: l("跟随系统默认", "Use system default"),
    cantListDevices: l("无法读取输入设备", "Couldn’t read input devices"),
    disconnected: l("所选设备已断开", "Selected device disconnected"),
    retention: l("音频保留", "Audio retention"),
    originalRetention: l("原始音频保留", "Original audio retention"),
    clearAfterDays: l("按天清除", "Clear after a set number of days"),
    never: l("不自动清除", "Never clear automatically"),
    days: l("保留天数", "Days to keep"),
    retentionNote: l("只清原始音频，转好的文字一直保留。", "Transcripts are kept when original audio is cleared."),
    revert: l("撤销修改", "Revert changes"),
    save: l("保存", "Save"),
    saving: l("正在保存…", "Saving…"),
    deleteAudio: l("删除全部原始音频…", "Delete all original audio…"),
    confirmDelete: l("删除全部原始音频？", "Delete all original audio?"),
    deleteNote: l("原声无法恢复，未转写的对话会丢失。已保存的文字和主动记住的熟人声纹会保留。正在录的这一段不受影响。",
      "Untranscribed conversations will be lost permanently. Transcripts, voices you chose to remember and the current recording will stay."),
    scheduled: l("已安排删除，各设备下次同步时清掉原始音频。", "Devices will delete original audio the next time they sync."),
    cancel: l("取消", "Cancel"),
    delete: l("删除", "Delete"),
    failed: l("操作未完成，请稍后重试。", "Couldn’t finish. Try again later."),
    micBlocked: l("Windows 隐私设置不允许桌面应用使用麦克风，录音里没有你的声音。", "Windows privacy settings don’t let desktop apps use the microphone, so your voice isn’t recorded."),
    openPrivacy: l("打开系统设置", "Open Settings"),
    /** Today's count and what awaits transcription, as on the Mac. Empty when both are zero. */
    summary: (audio: AudioRun): string => {
      const parts: string[] = [];
      if (audio.today > 0) parts.push(l(`今天 ${audio.today.toLocaleString("zh-CN")} 段对话`, `${audio.today.toLocaleString()} ${audio.today === 1 ? "conversation" : "conversations"} today`));
      if (audio.pending > 0) {
        const pending = audio.pending.toLocaleString(lang);
        parts.push(l(`待转写 ${pending} 段`, `${pending} ${audio.pending === 1 ? "conversation" : "conversations"} awaiting transcription`));
      }
      return parts.join(l("，", ", "));
    },
    maintenanceProblems,
    /** Problems worth showing, most important first. */
    problems: (audio: AudioRun): string[] => {
      const out: string[] = [];
      if (audio.failure) out.push(audio.failure === "model_failed"
        ? modelErrors[audio.modelError ?? ""] ?? failures.model_failed : failures[audio.failure] ?? failures.start_failed);
      out.push(...maintenanceProblems(audio));
      if (audio.micFailure) out.push(mic[audio.micFailure] ?? mic.start_failed);
      if (audio.sysFailure) out.push(sys[audio.sysFailure] ?? sys.start_failed);
      if (audio.micIssue) out.push(({ blocked: l("Windows 隐私设置不允许桌面应用使用麦克风。", "Windows privacy settings block the microphone."), silent: l("麦克风没有声音，请检查静音和输入设备。", "No sound from the microphone. Check mute and input selection."),
        quiet: l("麦克风已连续 10 分钟音量很低，请检查输入设备。", "Microphone volume has been very low for 10 minutes. Check your input device.") })[audio.micIssue]);
      if (audio.micNotice && !(audio.micNotice === "no_device" && audio.micFailure === "no_device")) out.push(({
        disconnected_using_builtin: l("所选麦克风已断开，暂用自带麦克风。", "The selected microphone is disconnected. Using the built-in microphone for now."),
        disconnected: l("所选麦克风已断开，暂时自动选择。", "The selected microphone is disconnected. Choosing one automatically for now."),
        no_device: l("找不到麦克风。", "No microphone found."),
      })[audio.micNotice]);
      return [...new Set(out)];
    },
  };
}
