import { useCallback, useState } from "react";
import { durationText } from "./ActivityRecords";
import { api, RequestError } from "./api";
import { ConfirmDialog } from "./ConfirmDialog";
import { formatTime, type Lang } from "./i18n";
import { noteDiagnosticButton } from "./report/actions";
import { Segmented } from "./ui/Segmented";
import { useResource } from "./useResource";
import { words } from "./words";

const ranges = [15, 60, 180];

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
    const from = formatTime(preview.from, lang), count = preview.count;
    if (!count) return zh ? `从 ${from} 到现在没有记录。` : `Nothing was recorded from ${from} until now.`;
    if (zh) return `从 ${from} 到现在的 ${count} 条记录会永久删除，相关摘要一起撤下。`;
    return count === 1 ? `1 record from ${from} until now will be permanently deleted, along with its summaries.`
      : `${count.toLocaleString("en")} records from ${from} until now will be permanently deleted, along with their summaries.`;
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
      <p>{summary()}</p>
      {Boolean(preview?.count) && <p className="muted">{zh ? "跨过这个时刻的会整条删除，备份和还没同步来的记录不会删。"
        : "Records that overlap this time are deleted in full. Backups and records that haven’t synced yet are kept."}</p>}
    </div>}
    <div className="dialog-actions">
      <button type="button" autoFocus className="button" disabled={busy} onClick={close}>{t.cancel}</button>
      <button type="button" className="button attention" disabled={!preview?.count || busy || !!problem} onClick={() => void remove()}>
        {zh ? "永久删除" : "Delete permanently"}
      </button>
    </div>
  </ConfirmDialog>;
}
