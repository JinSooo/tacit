import { useEffect, useRef, useState } from "react";
import { CaretDownIcon, ClockClockwiseIcon } from "@phosphor-icons/react";
import { api, native, type BackupPoint, type BackupRecovery, type CloudBackup, type HistoryBackupKeyFormat } from "../api";
import type { StatusSnapshot } from "../backendTypes";
import { ConfirmDialog } from "../ConfirmDialog";
import { formatTime, type Lang } from "../i18n";
import { noteDiagnosticButton } from "../report/actions";
import { EnsoMark } from "../ui/EnsoMark";
import { MenuButton, MenuItem } from "../ui/Menu";
import { canAnimate } from "../ui/motion";
import { formatDateTime, formatDateTimeSeconds, formatReadingDate, toDayKey } from "../dates";
import { useResource } from "../useResource";
import { settingsWords } from "../words";
import { Actions, LinkRow, Message, Row, Section } from "./controls";
import { CloudBackupDialog } from "./CloudBackupDialog";
import { BackupEstimate, BackupSpace } from "./BackupSpace";
import { BackupRecoveryResult } from "./BackupRecoveryResult";
import { KeyBackup } from "./KeyBackup";
import { useSettings } from "./pages";
import "../panel/welcome.css";

export function backupErrorText(code: unknown, lang: Lang): string {
  const { l } = settingsWords(lang);
  switch (code) {
    case "backup_media_missing":
      return l("这个恢复点没有录音或截图，请选择其他恢复点。", "This restore point has no recordings or screenshots. Choose another point.");
    case "backup_media_unavailable":
      return l("无法读取本机录音或截图，请稍后再试。", "Couldn’t read local recordings or screenshots. Try again later.");
    case "backup_cloud_config":
      return l("请检查 HTTPS 地址、存储桶或文件夹。", "Check the HTTPS endpoint and bucket or folder.");
    case "backup_cloud_access":
      return l("无法访问云存储。请核对账号、密码或访问密钥，以及读写权限。", "Check your storage credentials and permissions.");
    case "backup_cloud_quota":
      return l("云存储空间或上传额度不足。", "Storage or upload quota exceeded.");
    case "backup_cloud_network":
      return l("云存储连接中断，请重试。", "Storage connection interrupted. Try again.");
    case "backup_not_configured":
      return l("请先设置备份位置。", "Set a backup destination first.");
    case "backup_plan_changed":
      return l("备份或位置已有变化，请重新检查空间。", "The backups or destination changed. Check backup space again.");
    case "backup_cleanup_unsafe":
      return l("无法安全清理旧备份。若保存失败，请保留原文件，换个空位置备份。", "Tacit can’t safely clean up old backups. If saving fails, keep the original files and back up to an empty location.");
    case "backup_cut_unverified":
      return l("无法核对已删除的片段。请选择最新备份，并粘贴首次删除片段后重新复制的完整密钥备份。", "Cannot verify deleted segments. Choose the latest restore point and paste the full key backup copied after your first deletion.");
    case "backup_key_invalid":
      return l("密钥与备份不匹配。请核对密钥类型，并完整粘贴密钥备份。", "This key cannot open the backup. Check the type and the key you saved.");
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


const useBackupStatus = (revision = 0) => useResource("incremental-backup", api.incrementalBackupStatus, 30_000, native, revision);

/** The first line in settings: whether a copy exists, and what is wrong with it. */
export function BackupLink() {
  const { lang, open } = useSettings();
  const { l } = settingsWords(lang);
  const { data: state } = useBackupStatus();
  const last = state?.last && new Date(state.last.created_at);
  const value = state === undefined || state?.error ? undefined : !state ? l("未开启", "Off") : !last ? l("已开启", "On")
    : toDayKey(last) === toDayKey() ? formatTime(last.toISOString(), lang) : formatReadingDate(last, lang);
  return <LinkRow icon={<ClockClockwiseIcon size={19} />} title={l("自动备份", "Automatic backup")} value={value} open={() => open({ page: "backup" })}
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
  const [action, show] = useState<"verify" | "restore">();
  return <>
    <Row title={l("验证与恢复", "Verify and restore")}>
      <button type="button" className="button" disabled={!native} onClick={() => show("verify")}>{l("验证…", "Verify…")}</button>
      <button type="button" className="button" disabled={!native} onClick={() => show("restore")}>{l("恢复…", "Restore…")}</button>
    </Row>
    {action && <RestoreBackupDialog lang={lang} verifyOnly={action === "verify"} close={restored => {
      show(undefined);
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
  const [connecting, connect] = useState(false);
  const { data: state, error: statusError } = useBackupStatus(revision);
  const media = state?.last?.media;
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

  async function disconnect() {
    setBusy(true);
    setError(undefined);
    try { await api.disconnectCloudBackup(); }
    catch (err) { setError(backupErrorText(err, lang)); }
    finally { setBusy(false); refresh(n => n + 1); }
  }

  const records = state?.last?.records.toLocaleString(lang === "zh" ? "zh-CN" : "en-US");
  return <>
    <Row title={l("自动备份", "Automatic backup")} detail={<>
      <div>{l("选好位置或点「立即备份」就会开始。首次成功后每天自动备份。", "Choose a location or click “Back up now” to start. After the first backup, Tacit backs up daily.")}</div>
      <div>{l("文字、录音和截图都会加密备份，也包括私密记录。", "Each backup encrypts text, recordings and screenshots, including private records.")}</div>
      {state && <div className="row-path" title={state.path}>{state.path}</div>}
      {state?.last && <div>{l(`上次备份于 ${formatDateTime(state.last.created_at, lang)}，共 ${records} 条记录。`,
        `The last backup saved ${records} ${state.last.records === 1 ? "record" : "records"} on ${formatDateTime(state.last.created_at, lang)}.`)}</div>}
      {media && <div>{l(`含 ${media.recordings} 段录音、${media.frames} 张截图。`,
        `Includes ${media.recordings} recordings and ${media.frames} screenshots.`)}</div>}
      {!!media?.pending && <div>{l(`还有 ${media.pending} 段录音未备份完整，下次会自动重试。`, `${media.pending} incomplete recordings will be retried.`)}</div>}
    </>}>
      <button type="button" className="button" disabled={!native || busy} onClick={() => void save(true)}>{l("本地文件夹…", "Local folder…")}</button>
      <button type="button" className="button" disabled={!native || busy} onClick={() => connect(true)}>S3 / WebDAV…</button>
      {state?.cloud && <button type="button" className="text-button" disabled={busy} onClick={() => void disconnect()}>{l("停止云备份", "Stop cloud backups")}</button>}
      {state && <button type="button" className="button" disabled={busy} onClick={() => void save(false)}>{l("立即备份", "Back up now")}</button>}
    </Row>
    {busy ? <Message>{l("正在备份…", "Backing up…")}</Message> : note && <Message attention>{note}</Message>}
    {native && state === null && !statusError && <BackupEstimate lang={lang} errorText={backupErrorText} disabled={busy || connecting} />}
    {native && state && !statusError && <BackupSpace key={`${state.cloud ?? false}:${state.path}:${revision}`}
      lang={lang} path={state.path} disabled={busy || connecting} errorText={backupErrorText} />}
    {connecting && <CloudBackupDialog lang={lang} restoring={false} close={() => connect(false)} errorText={backupErrorText}
      submit={async config => {
        await api.saveIncrementalBackup(undefined, config);
        setError(undefined);
        refresh(n => n + 1);
        started();
      }} />}
    {state?.requires_cut_key ? <Message>{l("你删过谈话片段。换机恢复时，请用首次删除后重新复制的完整密钥备份。",
      "To verify deleted conversation segments on a new computer, use the full key backup you copied after the first deletion.")}</Message> : keysNext && state && <Message>{l("请复制密钥备份并存入密码管理器。换电脑时需要用它恢复记录。",
      "Next: copy the key backup and save it in a password manager. You’ll need it to open the backup on a new computer.")}</Message>}
  </>;
}

export function RestoreBackupDialog({ lang, close, initial, verifyOnly = false }: {
  lang: Lang;
  close: (restored: boolean) => void;
  verifyOnly?: boolean;
  initial?: { hub: StatusSnapshot["hub"]; speechDownload?: boolean; finish: () => Promise<void> };
}) {
  const { l } = settingsWords(lang);
  const [folder, setFolder] = useState<string>();
  const [connecting, connect] = useState(false);
  const [cloud, setCloud] = useState<CloudBackup>();
  const [points, setPoints] = useState<BackupPoint[]>([]);
  const [selected, setSelected] = useState(0);
  const point = points[selected];
  const [format, setFormat] = useState<HistoryBackupKeyFormat>("database");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState<"list" | "restore" | "finish" | "extract" | "verify">();
  const [verification, setVerification] = useState<BackupRecovery>();
  const [extracted, setExtracted] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const [restored, setRestored] = useState<number>();
  const welcome = useRef<HTMLDialogElement>(null);
  const [intro, setIntro] = useState(() => Boolean(initial) && canAnimate());
  const welcoming = Boolean(initial && !point && restored === undefined);

  function changeKey(value: string) {
    setSecret(value);
    setVerification(undefined);
    setFailure(undefined);
  }

  function backToWelcome() {
    changeKey("");
    setCloud(undefined);
    setFolder(undefined);
    setPoints([]);
    setExtracted(undefined);
  }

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
      setCloud(undefined);
      setFolder(path);
      setPoints([]);
      changeKey("");
      const saved = await api.listBackupPoints(path);
      setPoints(saved);
      setSelected(0);
      setFormat(saved[0]?.sealed ? "sealed" : "database");
      if (!saved.length) setFailure(l("这个文件夹里还没有恢复点。", "This folder has no restore points yet."));
    } catch (error) {
      setFailure(backupErrorText(error, lang));
    } finally {
      setBusy(undefined);
    }
  }

  useEffect(() => setExtracted(undefined), [point]);
  async function verify() {
    if (!verifyOnly || busy || (!folder && !cloud) || !point || !secret.trim()) return;
    setBusy("verify");
    changeKey("");
    try {
      const result = await api.verifyBackupRecovery({ folder, cloud, point: point.id, format, secret });
      if (result.key_verified !== true) throw "backup_key_invalid";
      if (!Number.isSafeInteger(result.database?.records) || result.database.records < 0 ||
          !["matched", "none", "unknown"].includes(result.deletions) ||
          !["verified", "index_only", "none", "failed"].includes(result.media_check)) throw "backup_bundle_invalid";
      if ((result.media_check === "verified" || result.media_check === "index_only") &&
          (!result.media || ![result.media.recordings, result.media.frames, result.media.pending]
            .every(count => Number.isSafeInteger(count) && count >= 0))) throw "backup_bundle_invalid";
      setVerification(result);
    } catch (error) { setFailure(backupErrorText(error, lang)); }
    finally { setBusy(undefined); }
  }

  async function extract() {
    if ((!folder && !cloud) || !point?.id || !secret.trim()) return;
    setBusy("extract");
    setFailure(undefined);
    setExtracted(undefined);
    try {
      const output = await api.pickBackupDestination();
      if (!output) return;
      const request = api.extractBackupMedia({ folder, cloud, output, point: point.id, format, secret });
      setSecret("");
      setExtracted((await request).folder);
    } catch (error) { setFailure(backupErrorText(error, lang)); }
    finally { setBusy(undefined); }
  }

  async function restore() {
    if ((!folder && !cloud) || !point || !secret.trim()) return;
    setBusy("restore");
    setFailure(undefined);
    const request = api.restoreLocalBackup({ folder, ...(cloud && { cloud }), point: point.id, format, secret });
    setSecret("");
    try { setRestored((await request).database.records); setCloud(undefined); }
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
  const cloudDialog = connecting && <CloudBackupDialog lang={lang} restoring verifyOnly={verifyOnly} close={() => connect(false)} errorText={backupErrorText}
    submit={async config => {
      const saved = await api.listBackupPoints(undefined, config);
      if (!saved.length) throw "backup_file_missing";
      setFolder(undefined);
      setCloud(config);
      setPoints(saved);
      setSelected(0);
      setFormat(saved[0]!.sealed ? "sealed" : "database");
      changeKey("");
    }} />;
  if (welcoming) {
    const title = l("欢迎使用 Tacit", "Welcome to Tacit");
    const restore = l("从备份恢复…", "Restore from backup…");
    return <dialog ref={welcome} className="restore-welcome" aria-label={title} closedby="none" onCancel={event => event.preventDefault()}
      onClickCapture={() => setIntro(false)} onKeyDown={() => setIntro(false)}>
      <EnsoMark size={56} duration={intro ? .9 : undefined} delay={.26} join />
      <WelcomeSignal />
      <h2>{title}</h2>
      <p className="welcome-purpose">{l("录音和 AI 对话按时间排列。搜几个字，找回原话。",
        "Recordings and AI chats share a timeline. Search a few words to find the original conversation.")}</p>
      <p className="muted">{initial?.speechDownload
        ? l("首次录音会先下载约 280 MB 的语音模型，下载后自动开始录音。",
          "Recording will start automatically after a one-time speech model download of about 280 MB.")
        : l("换了电脑？可以先恢复以前的记录。", "New computer? You can restore your previous records first.")}</p>
      {busy === "list" && <p role="status">{l("正在读取恢复点…", "Reading restore points…")}</p>}
      {failure && <p className="settings-message attention" role="alert">{failure}</p>}
      <form className="dialog-actions" onSubmit={event => { event.preventDefault(); setIntro(false); if (!busy) void finishInitial(); }}>
        <MenuButton className="button" align="start" disabled={disabled} label={restore}
          icon={<>{restore}<CaretDownIcon size={12} aria-hidden /></>}>
          <MenuItem onSelect={() => void choose()}>{l("选择备份文件夹…", "Choose backup folder…")}</MenuItem>
          <MenuItem onSelect={() => connect(true)}>{l("我的云存储（S3 / WebDAV）…", "My cloud storage (S3 / WebDAV)…")}</MenuItem>
        </MenuButton>
        <button type="submit" className="button primary" autoFocus disabled={disabled}>
          {intro && <svg className="welcome-trace" aria-hidden focusable="false">
            <rect width="100%" height="100%" rx="7" pathLength={100} />
          </svg>}
          {l("开始记录", "Start recording")}
        </button>
      </form>
      {cloudDialog}
    </dialog>;
  }
  const title = verifyOnly ? l("验证备份", "Verify backup") : l("从备份恢复", "Restore from backup");
  const waiting = initial && initial.hub.state !== "running" && !finished;
  return <ConfirmDialog title={title} close={busy || initial ? undefined : () => close(finished)}
    titleAction={initial && !finished && <button type="button" className="button" disabled={!!busy}
      onClick={backToWelcome}>{l("返回欢迎页", "Back to welcome")}</button>}>
    {!finished && <p>{verifyOnly ? l("粘贴单独保存的完整密钥备份，试着在临时库恢复文字，不会改动现有记录。",
      "Paste the full key backup you saved separately. Tacit tests text recovery in a temporary library without changing your records.") :
      l("请粘贴旧电脑的完整密钥备份。文字只能恢复到空库，可能包含备份后删除的记录。录音和截图可另存为未加密文件。",
      "Paste the full key backup from your old computer. Restoring text requires an empty library and may bring back records deleted later. You can save recordings and screenshots separately as unencrypted files.")}</p>}
    {cloudDialog}
    {!finished && <Row title={cloud ? cloud.provider === "s3" ? "S3" : "WebDAV" : folder ?? l("备份文件夹", "Backup folder")}>
      <button type="button" className="button" disabled={disabled} onClick={() => connect(true)}>S3 / WebDAV…</button>
      <button type="button" autoFocus className="button" disabled={disabled} onClick={() => void choose()}>{l("选择备份文件夹…", "Choose backup folder…")}</button>
    </Row>}
    {point && <>
      <Row title={l("恢复点", "Restore point")}>
        <select aria-label={l("恢复点", "Restore point")} value={selected} disabled={disabled} onChange={event => {
          const next = Number(event.target.value);
          setSelected(next);
          setFormat(points[next]?.sealed ? "sealed" : "database");
          changeKey("");
        }}>
          {points.map((saved, index) => <option key={saved.id ?? "legacy"} value={index}>{formatDateTimeSeconds(saved.created_at, lang)}</option>)}
        </select>
      </Row>
      <Row title={l("密钥类型", "Key type")}>
        <select aria-label={l("密钥类型", "Key type")} value={format} disabled={disabled} onChange={event => {
          setFormat(event.target.value === "sealed" ? "sealed" : "database");
          changeKey("");
        }}>
          <option value="database">{l("数据库密钥", "Database key")}</option>
          {point.sealed && <option value="sealed">{l("根密钥", "Master key")}</option>}
        </select>
      </Row>
      <Row title={l("粘贴密钥", "Paste key")}>
        <input type="password" autoComplete="off" spellCheck={false} aria-label={l("粘贴密钥", "Paste key")}
          disabled={disabled} value={secret} onChange={event => changeKey(event.target.value)}
          onPaste={event => {
            event.preventDefault();
            changeKey(event.clipboardData.getData("text").replace(/[\r\n]+/g, " ").trim());
          }} />
      </Row>
    </>}
    {verifyOnly && cloud && !verification && <p className="muted">{l(
      "点「验证」会下载这份备份的完整文字库、清单和删除记录，可能产生流量费。不会下载录音和截图。",
      "Verify downloads the full text library, index and deletion log for this backup. Data charges may apply. Media files stay in cloud storage.")}</p>}
    {verifyOnly && folder && point?.id && !verification && <p className="muted">{l(
      "验证会逐个读取备份中的录音和截图。若文件夹由网盘同步，下载文件可能产生流量费。",
      "Verification reads every backed-up recording and screenshot. A synced folder may download files and incur data charges.")}</p>}
    {verification && <BackupRecoveryResult lang={lang} result={verification} />}
    {extracted && <p className="row-path" role="status">{l(`录音和截图已另存到 ${extracted}`, `Media saved to ${extracted}`)}</p>}
    {busy && <p role="status">{busy === "verify" ? l("正在验证备份…", "Verifying backup…")
      : busy === "extract" ? l("正在另存素材…", "Saving media…") : busy === "list" ? l("正在读取恢复点…", "Reading restore points…")
      : busy === "restore" ? l("正在恢复…", "Restoring…") : l("正在准备…", "Preparing…")}</p>}
    {waiting && initial.hub.state === "starting" && !busy && <p role="status">{l("正在准备后台…", "Preparing the background service…")}</p>}
    {failure && <p className="settings-message attention" role="alert">{failure}</p>}
    {finished && <p role="status">{l(`已恢复 ${restored.toLocaleString("zh-CN")} 条记录。`, `Restored ${restored.toLocaleString("en")} ${restored === 1 ? "record" : "records"}.`)}</p>}
    {waiting && initial.hub.state === "failed" && !busy ? <RestoreStartupFailure lang={lang} message={initial.hub.message} /> : <div className="dialog-actions">
      {initial
        ? <button type="button" className={finished ? "button primary" : "button"} disabled={!!busy || waiting} onClick={() => void finishInitial()}>
          {finished ? l("开始记录", "Start recording") : l("不恢复，直接开始", "Start without restoring")}
        </button>
        : <button type="button" className="button" disabled={!!busy} onClick={() => close(finished)}>{l("关闭", "Close")}</button>}
      {!verifyOnly && !finished && point?.id && <button type="button" className="button" disabled={!!busy || !secret.trim() || waiting}
        onClick={() => void extract()}>{l("另存录音和截图…", "Save media as…")}</button>}
      {!finished && <button type="button" className="button primary" disabled={!!busy || !point || !secret.trim() || waiting}
        onClick={() => verifyOnly ? void verify() : void restore()}>{verifyOnly ? l("验证", "Verify") : l("恢复", "Restore")}</button>}
    </div>}
  </ConfirmDialog>;
}

function RestoreStartupFailure({ lang, message }: { lang: Lang; message: string }) {
  const { l } = settingsWords(lang);
  return <>
    <Message attention>{message || l("后台服务没能启动。", "The background service couldn't start.")}</Message>
    <Actions lang={lang}>{(run, busy) => <div className="dialog-actions">
      <button type="button" className="button" disabled={busy} onClick={() => void run(api.logs)}>{l("打开日志文件夹", "Open log folder")}</button>
      <button type="button" className="button primary" disabled={busy} onClick={() => {
        noteDiagnosticButton("retry");
        void run(api.prepareBackendAgain);
      }}>{l("重新准备", "Prepare again")}</button>
    </div>}</Actions>
  </>;
}

/** The first-run dialog sits on a quiet sheet while there is no history to display. */
export function WelcomeSurface() {
  return <div className="welcome-surface" aria-hidden>
    <svg viewBox="0 0 1340 640" fill="none" preserveAspectRatio="none" focusable="false">
      <defs>
        <linearGradient id="welcome-fold" gradientUnits="userSpaceOnUse" x2="1340">
          <stop stopColor="#ff942a" stopOpacity=".18" />
          <stop offset=".14" stopColor="#ff5e26" stopOpacity=".75" />
          <stop offset=".41" stopColor="#f32e14" stopOpacity=".16" />
          <stop offset=".6" stopColor="#ff2b00" stopOpacity=".13" />
          <stop offset=".85" stopColor="#ff531c" stopOpacity=".79" />
          <stop offset="1" stopColor="#ff8335" stopOpacity=".31" />
        </linearGradient>
      </defs>
      <g stroke="url(#welcome-fold)" strokeWidth=".96">
        {Array.from({ length: 39 }, (_, i) => {
          const t = i / 38;
          return <path key={i} d={`M0 ${290 - 56 * t} C112 ${460 - 320 * t} 178 ${394 - 56 * t} 302 ${282 + 42 * t}
            C566 ${104 + 211 * t} 743 ${504 - 111 * t} 964 ${316 + 24 * t}
            C1120 ${178 + 128 * t} 1204 ${261 + 306 * t} 1340 ${342 + 148 * t}`} />;
        })}
      </g>
    </svg>
  </div>;
}

/** The same static opening trace as WelcomeSignal on Mac. */
function WelcomeSignal() {
  const bars = Array.from({ length: 101 }, (_, index) => {
    const t = index / 100;
    const bell = (center: number, radius: number) => Math.exp(-(((t - center) / radius) ** 2));
    const level = 9 * bell(.23, .075) + 15 * bell(.47, .074) + 7 * bell(.58, .046)
      + 25 * bell(.78, .084) + 12 * bell(.94, .032);
    const gain = .68 + .18 * Math.sin(t * 157) + .14 * Math.cos(t * 71);
    const y = 34 + Math.sin(10 * t - 1.6) * 3;
    const half = 1.1 + level * gain;
    return `M${t*320} ${y-half}V${y+half}`;
  });
  return <svg className="welcome-signal" viewBox="0 0 320 68" preserveAspectRatio="none" aria-hidden focusable="false">
    <path d={bars.join("")} />
  </svg>;
}
