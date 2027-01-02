import { Hint, Label, Stack } from "../ui/Controls";
import type { BackupRecovery } from "../api";
import { formatDateTime, formatReadingDate } from "../dates";
import type { Lang } from "../i18n";
import { settingsWords } from "../words";

function recoveryScope(result: BackupRecovery, lang: Lang) {
  const r = result.recording_review;
  if (!r || !Number.isFinite(Date.parse(r.checked_at)) || r.eligible !== 0 ||
      r.inspected !== result.media?.recordings || !Number.isSafeInteger(r.days) || r.days < 1 || r.days > r.inspected) return;
  const { l } = settingsWords(lang);
  const at = formatDateTime(r.checked_at, lang);
  const place = r.source === "cloud" ? l("云端清单", "Cloud index") :
    r.source === "folder" ? l("所选文件夹", "Selected folder") : l("所选文件", "Selected file");
  if (r.source === "cloud"
    ? result.media_check !== "index_only" || r.checked !== 0
    : result.media_check !== "verified" || r.checked !== r.inspected) return;
  return l(
    `${at} 核对了${place}，涉及 ${r.days} 天的录音。尚未核实两处独立备份，请保留原声。`,
    `${place} checked on ${at} · ${r.days} ${r.days === 1 ? "day" : "days"} of recordings. Keep the originals until you have two independently verified backups.`,
  );
}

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
  const platforms = result.records_by_platform;
  const sources: [string, number][] = platforms ? [
    ["Mac", platforms.mac], ["Windows", platforms.windows], [l("Android 手机", "Android"), platforms.android],
    ["Apple Watch", platforms.watch], [l("AI 工具", "AI tools"), platforms.agent], [l("其他", "Other"), platforms.other],
  ] : [];
  const sourceSummary = records > 0 && sources.every(([, n]) => Number.isSafeInteger(n) && n >= 0) &&
    sources.reduce((sum, [, n]) => sum + n, 0) === records
    ? sources.filter(([, n]) => n > 0).map(([name, n]) => l(
        `${name} ${n.toLocaleString("zh-CN")} 条`, `${name} ${n.toLocaleString("en")}`,
      )).join(" · ")
    : undefined;
  const pending = media?.pending ?? 0;
  const scope = recoveryScope(result, lang);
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
        {result.recordings_only ? l("录音恢复密钥可用。这份文件不含文字记录。", "Recording key verified. This file contains no text records.") : l(
          `密钥可用，已在临时库恢复 ${records.toLocaleString("zh-CN")} 条文字记录。`,
          `Key verified. Restored ${records.toLocaleString("en")} ${records === 1 ? "record" : "records"} in a temporary library.`,
        )}
      </Label>
      {range ? <Hint>{range}</Hint> : null}
      {sourceSummary ? <Hint>{sourceSummary}</Hint> : null}
      {records > 0 ? (
        <Hint>
          {l(
            "手机和其他电脑的原声不会随文字存入这份备份，请到原设备或其备份中找回。",
            "Recordings from a phone or another computer aren’t backed up here with the text. Check that device or its backup.",
          )}
        </Hint>
      ) : null}
      <Hint danger={deletions === "unknown"}>{deletionNote}</Hint>
      {result.warning || result.database.warning ? <Hint danger>{result.warning || result.database.warning}</Hint> : null}
      <Hint danger={media_check === "failed"}>{mediaNote}</Hint>
      {scope ? <Hint>{scope}</Hint> : null}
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
