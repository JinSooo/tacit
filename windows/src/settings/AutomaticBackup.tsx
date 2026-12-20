import { useEffect, useRef, useState } from "react";
import { api, native, type BackupPoint, type HistoryBackupKeyFormat } from "../api";
import { ConfirmDialog } from "../ConfirmDialog";
import { formatTime, type Lang } from "../i18n";
import { EnsoMark } from "../ui/EnsoMark";
import { formatDateTime, formatDateTimeSeconds, formatReadingDate, toDayKey } from "../dates";
import { useResource } from "../useResource";
import { settingsWords } from "../words";
import { LinkRow, Message, Row, Section } from "./controls";
import { KeyBackup } from "./KeyBackup";
import { useSettings } from "./pages";
import "../panel/welcome.css";

export function backupErrorText(code: unknown, lang: Lang): string {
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


const useBackupStatus = (revision = 0) => useResource("incremental-backup", api.incrementalBackupStatus, 30_000, native, revision).data;

/** The first line in settings: whether a copy exists, and what is wrong with it. */
export function BackupLink() {
  const { lang, open } = useSettings();
  const { l } = settingsWords(lang);
  const state = useBackupStatus();
  const last = state?.last && new Date(state.last.created_at);
  const value = state === undefined || state?.error ? undefined : !state ? l("未开启", "Off") : !last ? l("已开启", "On")
    : toDayKey(last) === toDayKey() ? formatTime(last.toISOString(), lang) : formatReadingDate(last, lang);
  return <LinkRow title={l("自动备份", "Automatic backup")} value={value} open={() => open({ page: "backup" })}
    detail={state?.error ? backupErrorText(state.error, lang) : undefined} attention="detail" />;
}

/** General › Automatic backup: the daily copy, the key that opens it on another computer, and the way back. */
export function BackupPage() {
  const { remote, backupKeyHint, setBackupKeyHint } = useSettings();
  return <Section>
    {!remote && <AutomaticBackup keysNext={backupKeyHint} started={() => setBackupKeyHint(true)} />}
    <KeyBackup copied={() => setBackupKeyHint(false)} />
    {!remote && <RestoreBackup />}
  </Section>;
}

function RestoreBackup() {
  const { lang, resetReader } = useSettings();
  const { l } = settingsWords(lang);
  const [shown, show] = useState(false);
  return <>
    <Row title={l("从备份恢复", "Restore from backup")}>
      <button type="button" className="button" disabled={!native} onClick={() => show(true)}>{l("恢复…", "Restore…")}</button>
    </Row>
    {shown && <RestoreBackupDialog lang={lang} close={restored => {
      show(false);
      if (restored) resetReader();
    }} />}
  </>;
}

function AutomaticBackup({ keysNext, started }: { keysNext: boolean; started: () => void }) {
  const { lang } = useSettings();
  const { l } = settingsWords(lang);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [revision, refresh] = useState(0);
  const state = useBackupStatus(revision);
  const note = error ?? (state?.error && backupErrorText(state.error, lang));

  async function save(choose: boolean) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const parent = choose ? await api.pickBackupDestination() : undefined;
      if (choose && !parent) return;
      await api.saveIncrementalBackup(parent ?? undefined);
      if (!state) started();
    } catch (failure) {
      setError(backupErrorText(failure, lang));
    } finally {
      setBusy(false);
      refresh(n => n + 1);
    }
  }

  const records = state?.last?.records.toLocaleString(lang === "zh" ? "zh-CN" : "en-US");
  return <>
    <Row title={l("自动备份", "Automatic backup")} detail={<>
      {l("每天备份一次，已加密，旧的也留着。录音要另外备份。", "Backs up once a day, encrypted, and keeps earlier copies. Back up audio separately.")}
      {state && <div className="row-path" title={state.path}>{state.path}</div>}
      {state?.last && <div>{l(`最近一次备份于 ${formatDateTime(state.last.created_at, lang)}，保存了 ${records} 条记录。`,
        `The last backup saved ${records} ${state.last.records === 1 ? "record" : "records"} on ${formatDateTime(state.last.created_at, lang)}.`)}</div>}
    </>}>
      <button type="button" className="button" disabled={!native || busy} onClick={() => void save(true)}>{l("选择位置…", "Choose location…")}</button>
      {state && <button type="button" className="button" disabled={busy} onClick={() => void save(false)}>{l("备份", "Back up")}</button>}
    </Row>
    {busy ? <Message>{l("正在备份…", "Backing up…")}</Message> : note && <Message attention>{note}</Message>}
    {keysNext && state && <Message>{l("下一步：复制密钥备份，存进密码管理器。换电脑时要用它打开备份。",
      "Next: copy the key backup and save it in a password manager. You’ll need it to open the backup on a new computer.")}</Message>}
  </>;
}

export function RestoreBackupDialog({ lang, close, initial }: {
  lang: Lang;
  close: (restored: boolean) => void;
  initial?: { ready: boolean; speechDownload?: boolean; finish: () => Promise<void> };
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
  const welcome = useRef<HTMLDialogElement>(null);
  const welcoming = Boolean(initial && !point && restored === undefined);

  useEffect(() => {
    const dialog = welcome.current;
    if (welcoming && dialog) {
      if (!dialog.open) dialog.showModal();
      dialog.querySelector<HTMLButtonElement>('button[type="submit"]')?.focus();
    }
  }, [welcoming]);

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
  if (welcoming) {
    const title = l("欢迎使用 Tacit", "Welcome to Tacit");
    return <dialog ref={welcome} className="restore-welcome" aria-label={title} onCancel={event => event.preventDefault()}>
      <EnsoMark size={46} duration={1.1} delay={.26} />
      <h2>{title}</h2>
      <p className="muted">{initial?.speechDownload
        ? l("首次录音会先下载约 280 MB 的语音模型，下载后自动开始录音。",
          "Recording will start automatically after a one-time speech model download of about 280 MB.")
        : l("换了电脑的话，可以先把以前的记录恢复过来。",
          "If you’re moving from another computer, you can restore your earlier records first.")}</p>
      {busy === "list" && <p role="status">{l("正在读取恢复点…", "Reading restore points…")}</p>}
      {failure && <p className="settings-message attention" role="alert">{failure}</p>}
      <form className="dialog-actions" onSubmit={event => { event.preventDefault(); if (!busy) void finishInitial(); }}>
        <button type="button" className="button" disabled={disabled} onClick={() => void choose()}>
          {l("从备份恢复…", "Restore from backup…")}
        </button>
        <button type="submit" className="button primary" autoFocus disabled={disabled}>
          {l("开始记录", "Start recording")}
        </button>
      </form>
    </dialog>;
  }
  return <ConfirmDialog title={l("从备份恢复", "Restore from backup")} close={() => { if (!busy && !initial) close(finished); }}>
    {!finished && <p>{l("只能恢复到还没有记录的 Tacit。准备好旧电脑上单独保存的密钥。后来删掉的记录可能会跟着回来，录音要另外拷。",
      "You can only restore into a Tacit with no records yet. Have the key you saved from the old computer ready. Records deleted later may come back, and audio is copied separately.")}</p>}
    {!finished && <Row title={folder ?? l("备份文件夹", "Backup folder")}>
      <button type="button" autoFocus className="button" disabled={disabled} onClick={() => void choose()}>{l("选择备份文件夹…", "Choose backup folder…")}</button>
    </Row>}
    {point && <>
      <Row title={l("恢复点", "Restore point")}>
        <select aria-label={l("恢复点", "Restore point")} value={selected} disabled={disabled} onChange={event => {
          const next = Number(event.target.value);
          setSelected(next);
          setFormat(points[next]?.sealed ? "sealed" : "database");
          setSecret("");
          setFailure(undefined);
        }}>
          {points.map((saved, index) => <option key={saved.id ?? "legacy"} value={index}>{formatDateTimeSeconds(saved.created_at, lang)}</option>)}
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
    {finished && <p role="status">{l(`已恢复 ${restored.toLocaleString("zh-CN")} 条记录。`, `Restored ${restored.toLocaleString("en")} ${restored === 1 ? "record" : "records"}.`)}</p>}
    <div className="dialog-actions">
      {initial
        ? <button type="button" className={finished ? "button primary" : "button"} disabled={!!busy} onClick={() => void finishInitial()}>
          {finished ? l("开始记录", "Start recording") : l("不恢复，直接开始", "Start without restoring")}
        </button>
        : <button type="button" className="button" disabled={!!busy} onClick={() => close(finished)}>{l("关闭", "Close")}</button>}
      {!finished && <button type="button" className="button primary" disabled={!!busy || !point || !secret.trim() || initial?.ready === false} onClick={() => void restore()}>{l("恢复", "Restore")}</button>}
    </div>
  </ConfirmDialog>;
}
