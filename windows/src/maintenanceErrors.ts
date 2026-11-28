import type { Lang } from "./i18n";
import { settingsWords } from "./words";

/**
 * The native side rejects maintenance commands with a short code. Each one gets a plain sentence,
 * so "nothing was read" and "a source failed" are never reported as a finished run.
 */
export function maintenanceErrorText(error: unknown, lang: Lang): string {
  const { l, failed } = settingsWords(lang);
  switch (error) {
    case "source_inactive": return l(
      "没有读到任何数据源。请确认没有暂停记录，并在“数据源”里开启 AI 会话或浏览器。",
      "No source was read. Make sure recording isn’t paused and AI sessions or the browser are turned on in Sources.");
    case "source_failed": return l("有数据源没有读完，请稍后再试。", "A source didn’t finish reading. Try again later.");
    case "background_unavailable": return l("后台服务还没准备好，请稍后再试。", "The background service isn’t ready yet. Try again shortly.");
    case "upload_unavailable": return l("记录还没能送到后台服务，Tacit 会继续重试。", "Records couldn’t be sent to the background service yet. Tacit will keep retrying.");
    default: return failed;
  }
}
