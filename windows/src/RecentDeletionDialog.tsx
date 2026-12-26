import { useCallback, useState } from "react";
import { durationText } from "./ActivityRecords";
import { api, RequestError } from "./api";
import { ConfirmDialog } from "./ConfirmDialog";
import { regionalLocale, type Lang } from "./i18n";
import { noteDiagnosticButton } from "./report/actions";
import { Segmented } from "./ui/Segmented";
import { useResource } from "./useResource";
import { words } from "./words";

const ranges = [15, 60, 180];

export function deletionPeriod(from: string, to: string, lang: Lang, timeZone?: string) {
  const a = new Date(from), b = new Date(to);
  if (isNaN(+a) || isNaN(+b)) return from + " – " + to;
  const locale = regionalLocale(lang);
  const day = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", timeZone });
  const offset = new Intl.DateTimeFormat("en", { timeZone, timeZoneName: "longOffset" });
  const zone = (d: Date) => offset.formatToParts(d).find(p => p.type === "timeZoneName")?.value;
  const changed = zone(a) !== zone(b);
  const time = new Intl.DateTimeFormat(locale, {
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: lang === "zh" ? "h23" : undefined, timeZone,
  });
  const stamp = (d: Date) => time.format(d) + (changed ? " " + zone(d) : "");
  return day.format(a) + " " + stamp(a) + " – " + (day.format(a) === day.format(b) ? "" : day.format(b) + " ") + stamp(b);
}

/** Deletes what was recorded in the last minutes or hours. Opened from the pause menu. */
export function RecentDeletionDialog({ generation, lang, changed, close }: { generation: number; lang: Lang; changed: (count: number) => void; close: () => void }) {
  const zh = lang === "zh", t = words(lang);
  const [minutes, setMinutes] = useState(15);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const read = useCallback(() => api.previewRecentDeletion(minutes, generation), [minutes, generation]);
  const { data: preview, error } = useResource([minutes, generation, attempt].join("/"), read);
  const problem = failure || (error ? t.serviceUnavailable : undefined);

  async function remove() {
    if (!preview?.count || busy || problem) return;
    noteDiagnosticButton("recent_delete.confirm");
    setBusy(true);
    try {
      const { deleted } = await api.forgetRecent(preview, generation);
      changed(deleted);
      close();
    } catch (reason) {
      const status = reason instanceof RequestError ? reason.status : 0;
      setFailure(status === 409 ? (zh ? "记录已变化，请重新预览后确认。" : "The selection has changed. Refresh the preview before deleting.")
        : status === 429 ? (zh ? "一次能远程删除的记录有限，请选短一点的时间，或到保存记录的那台电脑上删除。"
          : "Too many records to delete remotely at once. Choose a shorter time, or delete them on the computer that stores them.")
        : t.serviceUnavailable);
      setBusy(false);
    }
  }

  function summary() {
    if (!preview) return zh ? "正在读取…" : "Loading…";
    const count = preview.count;
    if (!count) return zh ? "还没收到任何设备在这段时间的记录。" : "No records received from any device for this period.";
    if (zh) return `各设备已传来的 ${count.toLocaleString("zh")} 条记录会永久删除，相关摘要一起撤下。`;
    return count === 1 ? "Across all devices, 1 record will be permanently deleted and its summaries withdrawn."
      : `Across all devices, ${count.toLocaleString("en")} records will be permanently deleted and their summaries withdrawn.`;
  }

  return <ConfirmDialog title={zh ? "删除最近的记录" : "Delete recent records"} close={() => { if (!busy) close(); }}>
    <div className="dialog-field">
      <Segmented label={zh ? "最近" : "Last"} value={minutes} disabled={busy}
        options={ranges.map(value => ({ value, label: durationText(value * 60_000, lang) }))}
        change={next => { setFailure(undefined); setMinutes(next); }} />
    </div>
    {problem ? <>
      <p role="alert" className="attention">{problem}</p>
      <p><button type="button" className="button" onClick={() => {
        noteDiagnosticButton("retry");
        setFailure(undefined);
        setAttempt(n => n + 1);
      }}>{zh ? "重新预览" : "Refresh preview"}</button></p>
    </> : <div role="status">
      {preview && <p>{deletionPeriod(preview.from, preview.to, lang)}</p>}
      <p>{summary()}</p>
      {Boolean(preview?.count) && <p className="muted">{zh ? "跨过起止时间的记录会整条删除。未同步来的记录和已有备份不受影响。"
        : "Overlapping records are deleted in full. Unsynced records and existing backups are kept."}</p>}
    </div>}
    <div className="dialog-actions">
      <button type="button" autoFocus className="button" disabled={busy} onClick={close}>{t.cancel}</button>
      <button type="button" className="button attention" disabled={!preview?.count || busy || !!problem} onClick={() => void remove()}>
        {zh ? "永久删除" : "Delete permanently"}
      </button>
    </div>
  </ConfirmDialog>;
}
