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
      "请确认记录已开启，并在「记录」里开启要读取的来源。",
      "Check that recording is active and the source you want to read is on in Sources.");
    case "bundle_incomplete": return l("安装不完整，请重新安装 Tacit 再试。", "Reinstall Tacit and try again.");
    case "source_failed": return l("有数据源没有读完，请稍后再试。", "A source didn’t finish reading. Try again later.");
    case "background_unavailable": return l("后台服务还没准备好，请稍后再试。", "The background service isn’t ready yet. Try again shortly.");
    case "upload_unavailable": return l("记录还没能送到后台服务，Tacit 会继续重试。", "Records couldn’t be sent to the background service yet. Tacit will keep retrying.");
    case "backup_output_invalid": return l("保存位置不可用，请选择一个已有且可写的文件夹。", "Choose an existing writable folder for the backup.");
    case "backup_bundle_exists": return l("目标位置已经有同名备份，请换一个文件夹后再试。", "A backup with the same name already exists there. Choose another folder and try again.");
    case "backup_file_changed": return l("备份时记录库仍在写入，请稍后再试。", "The record library changed during backup. Try again shortly.");
    case "backup_timeout": return l("备份时间过长，尚未完成。请稍后再试。", "The backup took too long and did not finish. Try again shortly.");
    case "backup_unavailable":
    case "backup_failed": return l("备份没有完成，请检查磁盘空间和数据目录权限。", "The backup did not finish. Check disk space and data-folder permissions.");
    default: return failed;
  }
}
