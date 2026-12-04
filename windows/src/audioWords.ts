import type { AudioRun } from "./backendTypes";
import type { Lang } from "./i18n";

export function speakerDisplayName(label: string, lang: Lang): string {
  if (lang === "zh") return label;
  if (label === "我") return "Me";
  if (label === "对方") return "Speaker";
  if (label === "其他人") return "Others";
  const numbered = /^对方\s*([0-9]+)$/.exec(label);
  if (numbered) return `Speaker ${numbered[1]}`;
  return label.replace(/^说话人 ([A-Z]+)$/, "Speaker $1");
}

/** Wording for recording. Mirrors the Mac settings (`L10n+Settings.swift`) where the same thing is said. */
export function audioWords(lang: Lang) {
  const l = (zh: string, en: string) => lang === "zh" ? zh : en;
  const failures: Record<string, string> = {
    model_downloading: l("正在下载语音模型（约 270 MB），完成后自动开始录音。", "Downloading the speech model (about 270 MB). Recording starts when it finishes."),
    model_failed: l("语音模型下载失败。请检查网络，稍后会自动重试。", "Couldn’t download the speech model. Check your network. Tacit will retry automatically."),
    library_missing: l("录音组件缺失，请重新安装 Tacit。", "A recording component is missing. Reinstall Tacit."),
    vad_failed: l("语音模型加载失败，请关闭录音再打开重试。", "Couldn’t load the speech model. Turn recording off and on to retry."),
    start_blocked: l("上次开启录音时崩溃，已暂停录音。重新打开录音即可重试。", "Recording crashed the last time it started and is paused. Turn it off and on to retry."),
    start_failed: l("录音启动失败，请检查麦克风权限和输入设备。", "Recording couldn’t start. Check microphone access and input devices."),
    storage: l("音频存储不可用，请检查磁盘空间。", "Audio storage isn’t available. Check your disk space."),
  };
  const mic: Record<string, string> = {
    device_list: l("读不到麦克风设备列表。", "Couldn’t read the list of microphones."),
    no_device: l("没有可用的麦克风。", "No microphone is available."),
    start_failed: l("麦克风启动失败，请检查麦克风权限和输入设备。", "The microphone couldn’t start. Check microphone access and input devices."),
    behind: l("音频处理跟不上，已停止麦克风录音。", "Audio processing fell behind, so the microphone stopped."),
    stream: l("麦克风中断，正在重新连接。", "The microphone was interrupted. Reconnecting."),
    format: l("麦克风的音频格式不受支持。", "The microphone’s audio format isn’t supported."),
  };
  const sys: Record<string, string> = {
    start_failed: l("系统声音没能开始录制，稍后会自动重试。", "System sound couldn’t start. Tacit will retry automatically."),
    behind: l("音频处理跟不上，已停止系统声音录音。", "Audio processing fell behind, so system sound stopped."),
    stream: l("系统声音中断，正在重新连接。", "System sound was interrupted. Reconnecting."),
    format: l("系统声音的音频格式不受支持。", "The system sound format isn’t supported."),
  };
  const stamp = (iso: string) => {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return "";
    const locale = lang === "zh" ? "zh-CN" : navigator.language.startsWith("en") ? navigator.language : "en";
    return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: lang === "zh" ? false : undefined }).format(date);
  };
  const speech = (seconds: number) => {
    const total = Math.max(1, Math.round(seconds));
    if (total < 60) return lang === "zh" ? `${total} 秒` : `${total} sec`;
    const minutes = Math.floor(total / 60);
    return lang === "zh" ? `${minutes} 分钟` : `${minutes} min`;
  };
  /** The one-time "is this your voice?" question. Mirrors the Mac pending card (`L10n+Timeline.swift`). */
  const voice = {
    newVoice: l("新的声音", "New voice"),
    spoke: (n: number, seconds: number) => lang === "zh"
      ? `${n} 段对话里说了 ${speech(seconds)}`
      : `Spoke for ${speech(seconds)} ${n === 1 ? "in 1 conversation" : `across ${n} conversations`}`,
    play: l("试听", "Play sample"),
    pause: l("暂停", "Pause"),
    samplePending: l("试听片段还在准备，稍后就能听。", "The sample will be ready shortly."),
    sampleExpired: l("录音已经过了保留期，听不到了。", "The recording expired and can no longer be played."),
    sampleFailed: l("试听片段没能加载。", "Couldn’t load the sample."),
    note: (at: string | undefined, said: string | undefined) => {
      const when = at ? stamp(at) : "";
      const quote = said?.trim();
      if (!when) return "";
      return quote ? l(`${when}，当时说：${quote}`, `${when}, said: ${quote}`) : l(`${when} 录到的`, `Recorded at ${when}`);
    },
    enterName: l("填名字", "Enter a name"),
    enterNameHelp: l("这是别人，填上他的名字", "Enter this person’s name"),
    whoIsThis: l("这是谁？", "Who is this?"),
    name: l("名字", "Name"),
    matchExisting: l("是已有的人", "Match an existing person"),
    matchHelp: l("这个声音和已有的某个人是同一个人", "Match this voice to someone already listed"),
    unconfirmed: l("还没确认的声音", "Unconfirmed voices"),
    ignoreHelp: l("以后不再问这个声音", "Stop asking about this voice"),
    conversations: (n: number) => lang === "zh" ? `${n} 段对话` : n === 1 ? "1 conversation" : `${n} conversations`,
  };
  return {
    l,
    voice,
    title: l("录音", "Recording"),
    note: l("有你说话的对话在本机转成文字，音频加密留在这台电脑上，当面聊天前请先告诉对方。", "Transcribes conversations you took part in locally and keeps the encrypted audio on this PC. Tell people before recording in-person conversations."),
    inputDevice: l("输入设备", "Input device"),
    microphone: l("麦克风", "Microphone"),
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
    revert: l("还原", "Revert"),
    save: l("保存", "Save"),
    saving: l("正在保存…", "Saving…"),
    deleteAudio: l("删除全部原始音频…", "Delete all original audio…"),
    confirmDelete: l("删除全部原始音频？", "Delete all original audio?"),
    deleteNote: l("删除后不能恢复。转好的文字会保留，还没转成文字的对话会丢失；正在录的这一段不受影响。",
      "Deleting original audio permanently removes conversations that have yet to be transcribed. Transcripts and the current recording are kept."),
    scheduled: l("已安排删除，稍后会清掉原始音频。", "Original audio will be deleted shortly."),
    cancel: l("取消", "Cancel"),
    delete: l("删除", "Delete"),
    failed: l("操作未完成，请稍后重试。", "Couldn’t finish. Try again later."),
    micIssue: {
      blocked: l("Windows 隐私设置不允许桌面应用使用麦克风，录音里没有你的声音。", "Windows privacy settings don’t let desktop apps use the microphone, so your voice isn’t recorded."),
      silent: l("麦克风已连续 10 分钟没有声音，可能没有权限。", "The microphone has been silent for 10 minutes. Check microphone access."),
    } as Record<string, string>,
    openPrivacy: l("打开系统设置", "Open Settings"),
    /** One line for the source list while recording works. */
    summary: (audio: AudioRun): string => {
      if (audio.state !== "recording") return l("正在准备录音…", "Getting ready to record…");
      const parts = [l("正在录音", "Recording")];
      if (audio.today > 0) parts.push(l(`今天 ${audio.today.toLocaleString("zh-CN")} 段对话`, `${audio.today.toLocaleString()} ${audio.today === 1 ? "conversation" : "conversations"} today`));
      return parts.join(l("，", ", "));
    },
    /** Problems worth showing, most important first. */
    problems: (audio: AudioRun): string[] => {
      const out: string[] = [];
      if (audio.failure) out.push(failures[audio.failure] ?? failures.start_failed);
      if (audio.micFailure) out.push(mic[audio.micFailure] ?? mic.start_failed);
      if (audio.sysFailure) out.push(sys[audio.sysFailure] ?? sys.start_failed);
      if (audio.micIssue) out.push(({ blocked: l("Windows 隐私设置不允许桌面应用使用麦克风。", "Windows privacy settings block the microphone."), silent: l("麦克风可能没有权限。", "Check microphone access.") })[audio.micIssue]);
      if (audio.micNotice && !(audio.micNotice === "no_device" && audio.micFailure === "no_device")) out.push(({ disconnected: l("所选麦克风已断开，暂时自动选择。", "The selected microphone is disconnected. Choosing one automatically for now."), no_device: l("找不到麦克风。", "No microphone found.") })[audio.micNotice]);
      return [...new Set(out)];
    },
  };
}
