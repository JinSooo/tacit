import { useCallback, useState } from "react";
import { api, RequestError } from "./api";
import { ConfirmDialog } from "./ConfirmDialog";
import { type Lang } from "./i18n";
import { useResource } from "./useResource";
import { words } from "./words";

type Props = { generation: number; lang: Lang; changed: () => void };

export function RecentDeletionButton(props: Props) {
  const [open, setOpen] = useState(false);
  const title = props.lang === "zh" ? "删除最近记录" : "Delete recent records";
  return <>
    <button className="text-button neutral" onClick={() => setOpen(true)}>{title}…</button>
    {open && <RecentDeletionDialog {...props} title={title} close={() => setOpen(false)} />}
  </>;
}

function RecentDeletionDialog({ generation, lang, changed, close, title }: Props & { close: () => void; title: string }) {
  const zh = lang === "zh", t = words(lang);
  const [minutes, setMinutes] = useState(15);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const read = useCallback(() => api.previewRecentDeletion(minutes, generation), [minutes, generation]);
  const { data: preview, error } = useResource([minutes, generation, attempt].join("/"), read);
  const stamp = (iso: string) => new Date(iso).toLocaleString(zh ? "zh-CN" : "en", { dateStyle: "medium", timeStyle: "medium" });
  const problem = failure || (error ? t.couldNotFinish : undefined);
  async function remove() {
    if (!preview?.count || busy || problem) return;
    setBusy(true);
    try {
      await api.forgetRecent(preview, generation);
      changed();
      close();
    } catch (reason) {
      const status = reason instanceof RequestError ? reason.status : 0;
      setFailure(status === 409 ? (zh ? "记录已变化，请重新预览后确认。" : "The selection has changed. Refresh the preview before deleting.")
        : status === 429 ? (zh ? "已达到远程删除限额，可缩短范围或在中枢本机处理。" : "Remote deletion limit reached. Shorten the range or use the hub computer.")
        : t.couldNotFinish);
      setBusy(false);
    }
  }
  return <ConfirmDialog title={title} close={() => { if (!busy) close(); }}>
    <label>{zh ? "最近 " : "Last "}<select value={minutes} disabled={busy} onChange={event => {
      setFailure(undefined);
      setMinutes(Number(event.target.value));
    }}>
      {[15, 60, 180].map(n => <option key={n} value={n}>{n} {zh ? "分钟" : "min"}</option>)}
    </select></label>
    {problem ? <p role="alert">{problem} <button className="text-button" onClick={() => {
      setFailure(undefined); setAttempt(n => n + 1);
    }}>{zh ? "重新预览" : "Refresh preview"}</button></p>
      : preview ? <p role="status">{stamp(preview.from)} – {stamp(preview.to)}<br/>
        {zh ? `共 ${preview.count} 条记录（含修正）。` : `${preview.count} records, including corrections.`}</p>
        : <p role="status">{zh ? "正在读取…" : "Loading…"}</p>}
    <p>{zh ? "按原始记录的发生时间选取，涵盖所有设备已上传的记录。跨过边界的记录会整条删除，相关摘要一并撤下。尚未上传的记录可能稍后出现，已有备份需单独处理。"
      : "Uses the time of the original record across all devices that have synced. Overlapping records are deleted in full and related summaries are withdrawn. Unsynced records may arrive later. Manage existing backups separately."}</p>
    <div className="dialog-actions">
      <button autoFocus className="text-button neutral" disabled={busy} onClick={close}>{t.cancel}</button>
      <button className="text-button attention" disabled={!preview?.count || busy || !!problem} onClick={() => void remove()}>
        {zh ? "永久删除" : "Delete permanently"}
      </button>
    </div>
  </ConfirmDialog>;
}
