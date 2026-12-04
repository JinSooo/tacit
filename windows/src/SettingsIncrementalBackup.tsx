import { useState } from "react";
import { api, native, type BackupPoint, type HistoryBackupKeyFormat } from "./api";
import { ConfirmDialog } from "./ConfirmDialog";
import type { Lang } from "./i18n";
import { Row } from "./SettingsControls";
import { useResource } from "./useResource";
import { settingsWords } from "./words";

function backupErrorText(code: unknown, lang: Lang): string {
  const { l } = settingsWords(lang);
  switch (code) {
    case "backup_key_invalid":
      return l("密钥打不开这份备份，请核对类型和保存的密钥。", "This key cannot open the backup. Check the type and the key you saved.");
    case "backup_target_not_empty":
      return l("这台电脑已有历史、删除记录或配对的设备。只能恢复到空的本机库。", "This computer already has history, deletions, or paired devices. Restore into an empty local library.");
    case "backup_destination_unavailable":
      return l("备份位置不可用。请重新连接硬盘，或选择另一个文件夹。", "The backup location is unavailable. Reconnect the drive or choose another folder.");
    case "backup_destination_other_library":
      return l("这个位置存的是另一份库的备份。请选择另一个文件夹。", "This location holds a backup for a different library. Choose another folder.");
    case "backup_database_in_use":
    case "backup_source_sidecar":
      return l("记录库正在使用，请稍后再试。", "The library is in use. Try again shortly.");
    case "backup_file_changed":
    case "backup_file_missing":
    case "backup_bundle_invalid":
    case "backup_database_invalid":
      return l("备份中有文件缺失或损坏。可以另选一个恢复点。", "The backup has missing or damaged files. You can choose another restore point.");
    case "backup_target_is_source":
      return l("请选择 Tacit 数据目录之外的备份位置。", "Choose a backup location outside the Tacit data folder.");
    case "backup_restart_failed":
      return l("历史已恢复，但后台没能启动。请重新打开 Tacit。", "History was restored, but the background service didn’t start. Reopen Tacit.");
    case "backup_source_unsafe":
      return l("请在使用本机后台时重试。", "Try again while using the local background service.");
    default:
      return l("操作没有完成，请检查磁盘空间和文件夹权限。", "The operation didn’t finish. Check disk space and folder permissions.");
  }
}

function backupDate(stamp: string, lang: Lang) {
  return new Date(stamp).toLocaleString(lang === "zh" ? "zh-CN" : "en-US");
}

export function SettingsIncrementalBackup({ lang, completed }: { lang: Lang; completed: () => void }) {
  const { l } = settingsWords(lang);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [showRestore, setShowRestore] = useState(false);
  const [revision, update] = useState(0);
  const { data: state } = useResource("incremental-backup", api.incrementalBackupStatus, 30_000, native, revision);
  const note = error ?? (state?.error && backupErrorText(state.error, lang));

  async function save(choose: boolean) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const parent = choose ? await api.pickBackupDestination() : undefined;
      if (choose && !parent) return;
      await api.saveIncrementalBackup(parent ?? undefined);
    } catch (failure) {
      setError(backupErrorText(failure, lang));
    } finally {
      setBusy(false);
      update(number => number + 1);
    }
  }

  return <>
    <Row title={l("加密增量备份", "Encrypted incremental backup")} detail={<>
      {l("Tacit 运行时每天备份。旧恢复点会保留，原始录音需要另行备份。", "Tacit backs up daily while running. Earlier restore points are kept. Back up original audio separately.")}
      {state && <><br /><span className="row-sub">{state.path}</span></>}
      {state?.last && <><br /><span className="row-sub">{l("最近备份", "Last backup")} {backupDate(state.last.created_at, lang)} · {state.last.records} {l("条记录", "records")}</span></>}
    </>}>
      <button type="button" className="text-button" disabled={!native || busy} onClick={() => void save(true)}>{l("选择位置…", "Choose location…")}</button>
      {state && <button type="button" className="text-button" disabled={busy} onClick={() => void save(false)}>{l("立即备份", "Back up now")}</button>}
    </Row>
    {busy && <p className="settings-message" role="status">{l("正在备份…", "Backing up…")}</p>}
    {note && <p className="settings-message attention" role="alert">{note}</p>}
    <Row title={l("从备份恢复", "Restore from backup")}>
      <button type="button" className="text-button" disabled={!native || busy} onClick={() => setShowRestore(true)}>{l("恢复…", "Restore…")}</button>
    </Row>
    {showRestore && <RestoreBackupDialog lang={lang} close={didRestore => {
      setShowRestore(false);
      if (didRestore) completed();
    }} />}
  </>;
}

export function RestoreBackupDialog({ lang, close, initial }: {
  lang: Lang;
  close: (restored: boolean) => void;
  initial?: { ready: boolean; finish: () => Promise<void> };
}) {
  const { l } = settingsWords(lang);
  const [folder, setFolder] = useState<string>();
  const [points, setPoints] = useState<BackupPoint[]>([]);
  const [selected, setSelected] = useState(0);
  const point = points[selected];
  const [format, setFormat] = useState<HistoryBackupKeyFormat>("database");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState<"list" | "restore" | "finish">();
  const [failure, setFailure] = useState<string>();
  const [restored, setRestored] = useState<number>();

  async function choose() {
    setBusy("list");
    setFailure(undefined);
    try {
      const path = await api.pickBackupDestination();
      if (!path) return;
      setFolder(path);
      setPoints([]);
      const saved = await api.listBackupPoints(path);
      setPoints(saved);
      setSelected(0);
      setFormat(saved[0]?.sealed ? "sealed" : "database");
      setSecret("");
      if (!saved.length) setFailure(l("这个文件夹里还没有恢复点。", "This folder has no restore points yet."));
    } catch (error) {
      setFailure(backupErrorText(error, lang));
    } finally {
      setBusy(undefined);
    }
  }

  async function restore() {
    if (!folder || !point || !secret.trim()) return;
    setBusy("restore");
    setFailure(undefined);
    const request = api.restoreLocalBackup({ folder, point: point.id, format, secret });
    setSecret("");
    try { setRestored((await request).database.records); }
    catch (error) { setFailure(backupErrorText(error, lang)); }
    finally { setBusy(undefined); }
  }

  async function finishInitial() {
    setBusy("finish");
    try {
      await initial?.finish();
      close(restored !== undefined);
    } catch (error) {
      setFailure(backupErrorText(error, lang));
      setBusy(undefined);
    }
  }

  const finished = restored !== undefined;
  const disabled = !!busy || finished;
  const title = initial ? l("准备历史库", "Set up your history") : l("从备份恢复", "Restore from backup");
  return <ConfirmDialog title={title} close={() => { if (!busy && !initial) close(finished); }}>
    {initial && !finished && <p>{l("可以从旧设备恢复，或从空库开始记录。",
      "Restore your history from a previous device or start recording with an empty library.")}</p>}
    {(!initial || point) && <p>{l("只能恢复到空的本机历史库。选中的版本可能包含后来删除的原文。请准备从旧设备单独保存的密钥，原始录音另行恢复。",
      "Restore into an empty local library. The selected point may contain records deleted afterward. Have the key you saved from the old device ready. Restore original audio separately.")}</p>}
    <Row title={folder ?? l("备份文件夹", "Backup folder")}>
      <button type="button" autoFocus className="text-button" disabled={disabled} onClick={() => void choose()}>{l("选择备份文件夹…", "Choose backup folder…")}</button>
    </Row>
    {point && <>
      <Row title={l("恢复点", "Restore point")}>
        <select aria-label={l("恢复点", "Restore point")} value={selected} disabled={disabled} onChange={event => {
          const next = Number(event.target.value);
          setSelected(next);
          setFormat(points[next]?.sealed ? "sealed" : "database");
          setSecret("");
          setFailure(undefined);
        }}>
          {points.map((saved, index) => <option key={saved.id ?? "legacy"} value={index}>{backupDate(saved.created_at, lang)}</option>)}
        </select>
      </Row>
      <Row title={l("密钥类型", "Key type")}>
        <select aria-label={l("密钥类型", "Key type")} value={format} disabled={disabled} onChange={event => {
          setFormat(event.target.value === "sealed" ? "sealed" : "database");
          setSecret("");
        }}>
          <option value="database">{l("数据库密钥", "Database key")}</option>
          {point.sealed && <option value="sealed">{l("根密钥", "Master key")}</option>}
        </select>
      </Row>
      <Row title={l("粘贴密钥", "Paste key")}>
        <input type="password" autoComplete="off" spellCheck={false} aria-label={l("粘贴密钥", "Paste key")}
          disabled={disabled} value={secret} onChange={event => setSecret(event.target.value)} />
      </Row>
    </>}
    {busy && <p role="status">{busy === "list" ? l("正在读取恢复点…", "Reading restore points…")
      : busy === "restore" ? l("正在恢复…", "Restoring…") : l("正在准备…", "Preparing…")}</p>}
    {initial && !initial.ready && point && !busy && !finished && <p role="status">{l("正在准备后台…", "Preparing the background service…")}</p>}
    {failure && <p className="settings-message attention" role="alert">{failure}</p>}
    {finished && <p role="status">{l(`已恢复 ${restored} 条记录。`, `Restored ${restored} records.`)}</p>}
    <div className="dialog-actions">
      {initial
        ? <button type="button" className="text-button neutral" disabled={!!busy} onClick={() => void finishInitial()}>
          {finished ? l("开始记录", "Start recording") : l("从空库开始", "Start with an empty library")}
        </button>
        : <button type="button" className="text-button neutral" disabled={!!busy} onClick={() => close(finished)}>{l("关闭", "Close")}</button>}
      {!finished && <button type="button" className="text-button" disabled={!!busy || !point || !secret.trim() || initial?.ready === false} onClick={() => void restore()}>{l("恢复", "Restore")}</button>}
    </div>
  </ConfirmDialog>;
}
