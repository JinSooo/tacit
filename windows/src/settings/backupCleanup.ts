import type { BackupPruned, BackupSpace } from "../api";
import { formatBytes, type Lang } from "../i18n";
import { settingsWords } from "../words";

export const backupRetention = { defaultKeep: 3, minKeep: 1, maxKeep: 100_000 };
export function retentionCount(text: string) {
  const keep = Number(text);
  return /^\d+$/.test(text) && keep >= backupRetention.minKeep && keep <= backupRetention.maxKeep ? keep : undefined;
}

export function matchesRetention(preview: BackupSpace) {
  return retentionCount(String(preview.keep)) === preview.keep &&
    Number.isSafeInteger(preview.points) &&
    preview.points > 0 &&
    (preview.extra_archive_point === undefined || typeof preview.extra_archive_point === "boolean") &&
    preview.removable_points >= 0 &&
    preview.removable_points === Math.max(0, preview.points - preview.keep) - (preview.extra_archive_point ? 1 : 0);
}

export function cleanupPlan(keepText: string, preview?: BackupSpace) {
  const keep = retentionCount(keepText);
  return keep !== undefined &&
    preview?.keep === keep &&
    matchesRetention(preview) &&
    Number.isSafeInteger(preview.reclaimable_bytes) &&
    preview.reclaimable_bytes > 0 &&
    preview.plan &&
    /^[0-9a-f]{64}$/.test(preview.plan)
    ? preview.plan
    : undefined;
}

export function cleanupReceipt(receipt: BackupPruned, lang: Lang) {
  const { l } = settingsWords(lang),
    count = (value: number) => value.toLocaleString(lang === "zh" ? "zh-CN" : "en"),
    size = (bytes: number) => formatBytes(bytes, lang);
  const text =
    receipt.removed_points > 0
      ? l(
          `已删除 ${count(receipt.removed_points)} 份备份，共清理 ${size(receipt.removed_bytes)} 的备份文件。`,
          `Removed ${count(receipt.removed_points)} ${receipt.removed_points === 1 ? "backup" : "backups"} (${size(receipt.removed_bytes)} of files deleted).`,
        )
      : (!receipt.incomplete || receipt.removed_bytes > 0) &&
        l(
          `已清理 ${size(receipt.removed_bytes)} 的剩余文件。`,
          `Removed ${size(receipt.removed_bytes)} of leftover files.`,
        );
  return (
    (text || "") +
    (receipt.incomplete
      ? l(" 部分清理未完成，请重新检查备份空间。", " Cleanup was incomplete. Check backup space again.")
      : "")
  ).trim();
}
