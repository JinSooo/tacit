import type { Lang } from "../i18n";
import { maintenanceErrorText } from "../maintenanceErrors";
import { settingsWords } from "../words";

export function backupErrorText(code: unknown, lang: Lang, source?: "drive" | "folder" | "file"): string {
  const { l } = settingsWords(lang);
  const reason = code instanceof Error ? code.message : code;
  if (source === "drive" && reason === "backup_file_changed") return l(
    "备份期间有文件变动，请等同步完成后重试。",
    "Files changed during backup. Wait for syncing to finish and try again.",
  );
  switch (reason) {
    case "backup_revocation_unverified":
      return l(
        "这份备份无法核对后来删除、转为私密或撤下的内容。请使用最新备份和密钥。",
        "Changes to deleted, private or withdrawn items could not be checked. Use your latest backup and key.",
      );
    case "backup_output_invalid":
    case "backup_bundle_exists":
      return maintenanceErrorText(reason, lang);
    case "backup_media_missing":
      return l(
        "这个恢复点没有录音或截图，请选择其他恢复点。",
        "This restore point has no recordings or screenshots. Choose another point.",
      );
    case "backup_media_unavailable":
      return l(
        "无法读取本机录音或截图，请稍后再试。",
        "Couldn’t read local recordings or screenshots. Try again later.",
      );
    case "backup_cloud_config":
      return l("请检查 HTTPS 地址、存储桶或文件夹。", "Check the HTTPS endpoint and bucket or folder.");
    case "backup_cloud_access":
      return l(
        "无法访问云存储。请核对账号、密码或访问密钥，以及读写权限。",
        "Check your storage credentials and permissions.",
      );
    case "backup_cloud_quota":
      return l("云存储空间或上传额度不足。", "Storage or upload quota exceeded.");
    case "backup_cloud_network":
      return l("云存储连接中断，请重试。", "Storage connection interrupted. Try again.");
    case "backup_cloud_rate_limited":
      return l("网盘暂时限制了请求次数，请稍后重试。", "The storage provider is limiting requests. Try again later.");
    case "backup_not_configured":
      return l("请先设置备份位置。", "Set a backup destination first.");
    case "backup_selection_changed":
      return l("备份位置或范围已有变化，请重新核对。", "Review the backup destination and contents again. They may have changed.");
    case "backup_plan_changed":
      return l("备份或位置已有变化，请重新检查空间。", "The backups or destination changed. Check backup space again.");
    case "backup_cleanup_unsafe":
      return l(
        "无法安全清理旧备份。若保存失败，请保留原文件，换个空位置备份。",
        "Tacit can’t safely clean up old backups. If saving fails, keep the original files and back up to an empty location.",
      );
    case "backup_cut_unverified":
      return l(
        "无法核对已删除的片段。请选择最新备份，并粘贴最近一次删除片段后复制的完整密钥备份。",
        "Cannot verify deleted segments. Choose the latest backup and paste the full key backup copied after your most recent deletion.",
      );
    case "backup_key_invalid":
      return l(
        "密钥与备份不匹配。请核对密钥类型，并完整粘贴密钥备份。",
        "This key cannot open the backup. Check the type and the key you saved.",
      );
    case "backup_target_not_empty":
      return l(
        "这台电脑已有历史、删除记录或配对的设备。只能恢复到空的本机库。",
        "This computer already has history, deletions, or paired devices. Restore into an empty local library.",
      );
    case "backup_destination_unavailable":
      if (source === "file") return l(
        "请确认备份文件已下载到本机，且所选位置可用。",
        "Make sure the backup file is downloaded and the selected location is available.",
      );
      if (source === "drive") return l(
        "备份位置不可用。请确认文件夹可离线使用，并允许写入。",
        "The backup folder is unavailable. Make sure it’s available offline and writable.",
      );
      return l(
        "备份位置不可用。请重新连接硬盘，或选择另一个文件夹。",
        "The backup location is unavailable. Reconnect the drive or choose another folder.",
      );
    case "backup_destination_other_library":
      return l(
        "这个位置存的是另一份库的备份。请选择另一个文件夹。",
        "This location holds a backup for a different library. Choose another folder.",
      );
    case "backup_database_in_use":
    case "backup_source_sidecar":
      return l("记录库正在使用，请稍后再试。", "The library is in use. Try again shortly.");
    case "backup_file_changed":
    case "backup_file_missing":
    case "backup_bundle_invalid":
    case "backup_database_invalid":
      if (source === "file") return l(
        "备份文件不完整或已损坏。请重新下载，或选择其他备份文件。",
        "The backup file is incomplete or damaged. Download it again or choose another backup file.",
      );
      return l(
        "备份中有文件缺失或损坏。可以另选一个恢复点。",
        "The backup has missing or damaged files. You can choose another restore point.",
      );
    case "backup_target_is_source":
      return l("请选择 Tacit 数据目录之外的备份位置。", "Choose a backup location outside the Tacit data folder.");
    case "backup_restart_failed":
      return l(
        "历史已恢复，但后台没能启动。请重新打开 Tacit。",
        "History was restored, but the background service didn’t start. Reopen Tacit.",
      );
    case "backup_source_unsafe":
      return l("请在使用本机后台时重试。", "Try again while using the local background service.");
    default:
      return l(
        "操作没有完成，请检查磁盘空间和文件夹权限。",
        "The operation didn’t finish. Check disk space and folder permissions.",
      );
  }
}
