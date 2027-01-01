import { Hint, Label, Stack } from "../ui/Controls";
import type { BackupRecovery } from "../api";
import { formatReadingDate } from "../dates";
import type { Lang } from "../i18n";
import { settingsWords } from "../words";

export function BackupRecoveryResult(p: { lang: Lang; result: BackupRecovery }) {
  const { lang, result } = p;
  const { l } = settingsWords(lang);
  const {
    database: { records, first, last },
    deletions,
    media_check,
    media,
  } = result;
  const start = first && formatReadingDate(new Date(first), lang);
  const end = last && formatReadingDate(new Date(last), lang);
  const range = start && end && (start === end ? start : l(`${start} 至 ${end}`, `${start} to ${end}`));
  const pending = media?.pending ?? 0;
  const recordings = media?.recordings ?? 0,
    frames = media?.frames ?? 0;
  const counts = l(
    `${recordings.toLocaleString("zh-CN")} 段录音、${frames.toLocaleString("zh-CN")} 张截图`,
    `${recordings.toLocaleString("en")} ${recordings === 1 ? "recording" : "recordings"}, ${frames.toLocaleString("en")} ${frames === 1 ? "screenshot" : "screenshots"}`,
  );
  const deletionNote = {
    matched: l("已核对谈话片段的删除记录。", "Deleted conversation segments match the backup’s deletion log."),
    none: l("云端没有已同步的片段删除记录。", "No segment deletions are recorded in cloud storage."),
    unknown: l(
      "无法确认备份后是否删过谈话片段。",
      "Can’t confirm whether any segments were deleted after this backup.",
    ),
  }[deletions];
  const mediaNote = {
    verified: l(`已逐个验证清单中的文件（${counts}）。`, `Verified every listed file (${counts}).`),
    index_only: l(
      `仅核对清单（${counts}），未下载或验证素材文件。`,
      `Only the index was checked (${counts}). Media files were not downloaded or verified.`,
    ),
    none: l("这份备份不含录音或截图。", "This backup contains no recordings or screenshots."),
    failed: l(
      "素材未通过验证，请保留原录音和截图。",
      "Media verification failed. Keep the original recordings and screenshots.",
    ),
  }[media_check];
  return (
    <Stack>
      <Label>
        {l(
          `密钥可用，已在临时库恢复 ${records.toLocaleString("zh-CN")} 条文字记录。`,
          `Key verified. Restored ${records.toLocaleString("en")} ${records === 1 ? "record" : "records"} in a temporary library.`,
        )}{" "}
        {range}
      </Label>
      <Hint danger={deletions === "unknown"}>{deletionNote}</Hint>
      <Hint danger={media_check === "failed"}>{mediaNote}</Hint>
      {pending > 0 && (
        <Hint danger>
          {l(
            `有 ${pending.toLocaleString("zh-CN")} 段录音未完整备份。`,
            pending === 1
              ? "1 recording wasn’t fully backed up."
              : `${pending.toLocaleString("en")} recordings weren’t fully backed up.`,
          )}
        </Hint>
      )}
    </Stack>
  );
}
