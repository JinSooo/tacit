import type { Lang } from "../i18n";
import { words } from "../words";

export function recordWords(lang: Lang) {
  const l = (zh: string, en: string) => lang === "zh" ? zh : en;
  return {
    ...words(lang), l,
    recordingContext: l("记录时的情况", "Recording context"),
    more: l("更多", "More"),
    correctMenu: l("修正…", "Correct…"),
    thisRecordHasNoText: l("这条没有正文", "This record has no text"),
    screenTextExpired: l("屏幕文字只保留 2 天，应用、标题和时长仍在。", "Screen text is kept for 2 days. The app, title and duration remain."),
    deleteThisRecord: l("删除这条记录？", "Delete this record?"),
    recordDeletionExplanation: l("删除后不能恢复。已经交给云端 AI 的内容收不回来。", "Deletion is permanent. Any content already sent to cloud AI services stays there."),
    deleteMenu: l("删除…", "Delete…"),
    conversation: l("对话", "Conversation"),
    conversationContent: l("对话内容", "Conversation"),
    copyTranscript: l("复制转写原文", "Copy original transcript"),
    correctedAt: (time: string) => {
      const date = Date.parse(time);
      if (!Number.isFinite(date)) return l("修正过", "Corrected");
      const minutes = Math.max(0, Math.floor((Date.now() - date) / 60_000));
      const hours = Math.floor(minutes / 60), days = Math.floor(hours / 24);
      const age = !minutes ? l("刚刚", "just now") : minutes < 60 ? l(`${minutes} 分钟前`, `${minutes.toLocaleString("en")} min ago`)
        : hours < 24 ? l(`${hours} 小时前`, `${hours} hr ago`) : l(`${days} 天前`, `${days.toLocaleString("en")} ${days === 1 ? "day" : "days"} ago`);
      return l(age + "修正过", "Corrected " + age);
    },
    transcript: l("转写原文", "Transcript"),
    noReadable: l("没有转出能读的内容", "No readable transcript"),
    originalLines: l("查看原句", "Show original lines"),
    corrected: l("已修正", "Corrected"),
    lineBefore: l("改前原句", "Before correction"),
    speakerBefore: l("原来的说话人", "Original speaker"),
    restoreSpeaker: (name: string) => l(`恢复原来的说话人（${name}）`, `Restore original speaker (${name})`),
    speakerChanged: l("这句已经更新，请再选一次说话人。", "This line changed. Choose the speaker again."),
    lineGoneCopied: l("这句已经不在了，你输入的文字已复制", "This line is gone. Your text was copied."),
    recordChanged: l("记录已更新或已删除。请重新查看后再操作。", "This record changed or was deleted. Review it before trying again."),
    nameChanged: l("转写或名字已更新，请核对后再保存。", "The transcript or name changed. Review it and save again."),
    originalSpelling: (original: string) => l(`原字：${original}`, `Original: ${original}`),
    editHint: (canName: boolean) => canName
      ? l("右键点对方的话可起名，改字请先看转写原文。", "Right-click a speaker’s words to name them. Open the original transcript to edit a line.")
      : l("改字请先看转写原文。", "Open the original transcript to edit a line."),
    editLine: l("改这句…", "Edit this line…"),
    editSpeaker: l("改说话人", "Change speaker"),
    nameParticipant: l("这是谁…", "Who is this…"),
    currentVersion: l("新的版本", "Current version"),
    retry: l("重试", "Retry"),
    saveFailed: l("记录未写入，请重试", "Couldn't save the record. Try again."),
    share: l("分享…", "Share…"),
    sharePreview: l("分享预览", "Share preview"),
    shareChanged: l("对话已变化或暂时无法核对，请重新打开。", "The conversation changed or couldn't be verified. Reopen it to try again."),
    shareContent: l("分享内容", "Content"),
    summaryOnly: l("仅摘要", "Summary"),
    firstParagraph: l("仅第一段", "First paragraph"),
    fullConversation: l("整场对话", "Full conversation"),
    shareSystem: l("分享…", "Share…"),
    shareUnavailable: l("无法打开系统分享，你仍可复制这段文字。", "Windows couldn’t open Share. You can still copy this text."),
    refine: l("重新转写", "Transcribe again"),
    jump: l("跳到…", "Jump to…"),
    playPart: l("听这段", "Play this part"),
    stopPart: l("停止播放", "Stop playback"),
    fullSummary: l("展开摘要", "Full summary"),
    points: (n: number, full: boolean) => l(full ? `完整摘要与 ${n} 条要点` : `${n} 条要点`,
      `${full ? "Full summary and " : ""}${n} key ${n === 1 ? "point" : "points"}`),
    pointSource: (point: string) => l(`查看“${point}”的原文依据`, `Go to the transcript for “${point}”`),
    turns: (n: number) => l(`展开全部 ${n.toLocaleString("zh-CN")} 段`, n === 1 ? "Show 1 turn" : `Show all ${n.toLocaleString("en")} turns`),
    summaryLater: l("总结稍后生成", "The summary will appear later"),
    privateConversation: l("私密内容不生成总结", "Private content is excluded from summaries"),
    wrongChat: l("不是这个聊天…", "Wrong Chat…"),
    wrongChatTitle: l("不是这个聊天？", "Wrong chat?"),
    separate: l("分开", "Separate"),
    unlinkNote: (chat: string, target: string) => l(`转发存下的“${chat}”不再算作“${target}”，记录不删。`,
      `Forwards saved as “${chat}” will be separated from “${target}”. All records are kept.`),
    taskHistory: l("这件事的经过", "Task history"),
    evidence: l("决定与依据", "Decisions and evidence"),
  };
}
