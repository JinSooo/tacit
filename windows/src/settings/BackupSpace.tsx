import { useLayoutEffect, useRef, useState } from "react";
import { api, type BackupPruned, type BackupSpace as Space } from "../api";
import { ConfirmDialog } from "../ConfirmDialog";
import { formatBytes, type Lang } from "../i18n";
import { settingsWords } from "../words";
import { Message, Row } from "./controls";

export const backupRetention = { defaultKeep: 3, minKeep: 1, maxKeep: 100_000 };

type ErrorText = (error: unknown, lang: Lang) => string;

export function BackupEstimate({ lang, errorText, storageBytes = 0, monthlyUploadBytes = 0, disabled = false }: {
  lang: Lang;
  errorText: ErrorText;
  storageBytes?: number;
  monthlyUploadBytes?: number;
  disabled?: boolean;
}) {
  const { l } = settingsWords(lang);
  const [size, setSize] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  async function estimate() {
    setBusy(true);
    setFailure(undefined);
    setSize(undefined);
    try { setSize((await api.estimateBackup()).estimated_bytes); }
    catch (error) { setFailure(errorText(error, lang)); }
    finally { setBusy(false); }
  }
  const detail = size === undefined ? undefined : l(
    `当前库全量备份约需 ${formatBytes(size, lang)}。`,
    `A full backup of this library is estimated at ${formatBytes(size, lang)}.`,
  );
  const nearStorage = size !== undefined && storageBytes > 0 && size >= storageBytes * 0.9;
  const nearUpload = size !== undefined && monthlyUploadBytes > 0 && size >= monthlyUploadBytes * 0.9;
  return <>
    <Row title={l("备份大小", "Backup size")} detail={detail && <span role="status">{detail}</span>}>
      <button type="button" className="button" disabled={busy || disabled} onClick={() => void estimate()}>
        {busy ? l("正在估算…", "Estimating…") : l("估算本机库", "Estimate local library")}
      </button>
    </Row>
    {nearStorage && <Message attention>{l("这次全量备份可能接近或超过参考容量。", "This full backup may approach or exceed the reference storage limit.")}</Message>}
    {nearUpload && <Message attention>{l("这次全量备份可能接近或超过参考月上传额度。", "This full backup may approach or exceed the reference monthly upload limit.")}</Message>}
    {failure && <Message attention>{failure}</Message>}
  </>;
}

export function BackupSpace({ lang, path, disabled, errorText }: {
  lang: Lang; path: string; disabled: boolean; errorText: ErrorText;
}) {
  const { l } = settingsWords(lang);
  const [open, setOpen] = useState(false);
  return <>
    <Row title={l("备份空间", "Backup space")}>
      <button type="button" className="button" disabled={disabled} onClick={() => setOpen(true)}>
        {l("管理空间…", "Manage space…")}
      </button>
    </Row>
    {open && <BackupSpaceDialog lang={lang} path={path} close={() => setOpen(false)} errorText={errorText} />}
  </>;
}

function BackupSpaceDialog({ lang, path, close, errorText }: {
  lang: Lang; path: string; close: () => void; errorText: ErrorText;
}) {
  const { l } = settingsWords(lang);
  const size = (bytes: number) => formatBytes(bytes, lang);
  const count = (value: number) => value.toLocaleString(lang === "zh" ? "zh-CN" : "en");
  const { defaultKeep, minKeep, maxKeep } = backupRetention;
  const [keepText, setKeepText] = useState(String(defaultKeep));
  const [preview, setPreview] = useState<Space>();
  const [confirming, setConfirming] = useState(false);
  const [looking, setLooking] = useState(false);
  const [pruning, setPruning] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [receipt, setReceipt] = useState<BackupPruned>();
  const request = useRef(0);
  const deleting = useRef(false);
  useLayoutEffect(() => () => { request.current += 1; }, []);

  const keep = Number(keepText);
  const valid = /^\d+$/.test(keepText) && keep >= minKeep && keep <= maxKeep;
  const plan = valid && preview?.keep === keep && Number.isSafeInteger(preview.points) && preview.points > 0 &&
    preview.removable_points === Math.max(0, preview.points - keep) &&
    Number.isSafeInteger(preview.reclaimable_bytes) && preview.reclaimable_bytes >= 0 &&
    (preview.removable_points > 0 || preview.reclaimable_bytes > 0) &&
    preview.plan && /^[0-9a-f]{64}$/.test(preview.plan) ? preview.plan : undefined;

  async function checkSpace() {
    if (!valid || looking || deleting.current) return;
    const id = ++request.current;
    setPreview(undefined);
    setFailure(undefined);
    setReceipt(undefined);
    setLooking(true);
    try {
      const result = await api.backupSpace(keep);
      if (request.current === id) {
        if (result.keep !== keep) throw "backup_plan_changed";
        setPreview(result);
      }
    } catch (error) {
      if (request.current === id) setFailure(errorText(error, lang));
    } finally {
      if (request.current === id) setLooking(false);
    }
  }

  async function prune() {
    if (!confirming || !plan || deleting.current) return;
    deleting.current = true;
    const id = ++request.current;
    setPruning(true);
    setConfirming(false);
    setPreview(undefined);
    setFailure(undefined);
    try {
      const result = await api.pruneBackup(keep, plan);
      if (request.current === id) {
        setReceipt(result);
        if (!result.incomplete) setKeepText(String(defaultKeep));
      }
    } catch (error) {
      if (request.current === id) setFailure(errorText(error, lang));
    } finally {
      deleting.current = false;
      if (request.current === id) setPruning(false);
    }
  }

  const closeSpace = () => { if (!deleting.current) close(); };
  const keepLabel = l("保留最近份数", "Recent backups to keep");
  const impact = preview && (preview.removable_points > 0
    ? l(`将删除 ${count(preview.removable_points)} 份旧备份，预计释放 ${size(preview.reclaimable_bytes)}。`,
      `Delete ${count(preview.removable_points)} older backups. Estimated space freed is ${size(preview.reclaimable_bytes)}.`)
    : l(`将清理上次留下的文件（删除 0 份备份），预计释放 ${size(preview.reclaimable_bytes)}。`,
      `Remove files left over from the previous cleanup (0 backups). Estimated space freed is ${size(preview.reclaimable_bytes)}.`));
  const pendingFilesOnly = preview?.removable_points === 0 && !!plan;
  const deleteTitle = pendingFilesOnly ? l("清理剩余文件", "Remove leftover files") : l("删除旧备份", "Delete older backups");
  return <>
    <ConfirmDialog title={l("备份空间", "Backup space")} close={closeSpace}>
      <p className="row-path">{path}</p>
      <form onSubmit={event => { event.preventDefault(); void checkSpace(); }}>
        <Row title={keepLabel}>
          <input type="number" aria-label={keepLabel} min={minKeep} max={maxKeep} step={1} required
            disabled={pruning || confirming} value={keepText} onChange={event => {
              request.current += 1;
              setKeepText(event.target.value);
              setLooking(false);
              setPreview(undefined);
              setFailure(undefined);
              setReceipt(undefined);
            }} />
        </Row>
        {looking && <p role="status">{l("正在检查备份空间…", "Checking backup space…")}</p>}
        {pruning && <p role="status">{l("正在清理旧备份…", "Removing older backups…")}</p>}
        {failure && <Message attention>{failure}</Message>}
        {preview && <div role="status">
          <p>{l(`${count(preview.points)} 份备份共占用 ${size(preview.used_bytes)}。`,
            `${count(preview.points)} backups for this library use ${size(preview.used_bytes)}. `)}
            {preview.estimated_bytes === null ? l("暂时无法估算下次备份大小。", "The next backup size is unavailable.")
              : l(`下次预计新增 ${size(preview.estimated_bytes)}。`, `The next backup is estimated to add ${size(preview.estimated_bytes)}.`)}</p>
          {!!preview.limit_bytes && <p className="muted">{l(`服务商参考容量 ${size(preview.limit_bytes)}。`,
            `Provider storage reference · ${size(preview.limit_bytes)}.`)}</p>}
          {!!preview.monthly_upload_bytes && <p className="muted">{l(`服务商参考月上传额度 ${size(preview.monthly_upload_bytes)}。`,
            `Provider monthly upload reference · ${size(preview.monthly_upload_bytes)}.`)}</p>}
          {(preview.limit_bytes || preview.monthly_upload_bytes) ? <p className="muted">{l("请向服务商核对账号的实际剩余额度。",
            "Check your provider for the remaining quota on your account.")}</p> : null}
          {preview.warning && <p className="attention">{{
            storage: l("下次备份后，本库可能接近或超过参考容量。", "After the next backup, this library may approach or exceed the reference storage limit."),
            upload: l("下次备份可能接近或超过参考月上传额度。", "The next backup may approach or exceed the reference monthly upload limit."),
            disk: l("备份磁盘可能容不下下次备份。", "The backup drive may run low on space during the next backup."),
          }[preview.warning]}</p>}
          <p>{plan ? impact : preview.removable_points === 0 && preview.reclaimable_bytes === 0 ? l("没有可以清理的旧备份。", "There are no older backups to remove.")
            : errorText("backup_cleanup_unsafe", lang)}</p>
        </div>}
        {receipt && <Message attention={receipt.incomplete}>
          {receipt.removed_points > 0
            ? l(`已删除 ${count(receipt.removed_points)} 份备份，共清理 ${size(receipt.removed_bytes)} 的备份文件。`,
              `Removed ${count(receipt.removed_points)} backups totalling ${size(receipt.removed_bytes)}.`)
            : !receipt.incomplete && l(`已清理 ${size(receipt.removed_bytes)} 的剩余文件。`,
              `Removed ${size(receipt.removed_bytes)} of leftover files.`)}
          {receipt.incomplete && l(" 部分清理未完成，请重新检查备份空间。", " Cleanup was incomplete. Check backup space again.")}
        </Message>}
        <div className="dialog-actions">
          <button type="button" className="button" disabled={pruning} onClick={closeSpace}>{l("关闭", "Close")}</button>
          <button type="submit" className="button" disabled={!valid || looking || pruning}>{l("检查空间", "Check space")}</button>
          {plan && <button type="button" className="button attention" onClick={() => setConfirming(true)}>{deleteTitle}…</button>}
        </div>
      </form>
    </ConfirmDialog>
    {confirming && plan && <ConfirmDialog title={`${deleteTitle}${l("？", "?")}`} close={() => setConfirming(false)}>
      <p>{impact}</p>
      {!pendingFilesOnly && <p>{l("只存在于这些旧备份里的内容会永久丢失。", "Anything saved only in these older backups will be permanently lost.")}</p>}
      <div className="dialog-actions">
        <button type="button" className="button" autoFocus onClick={() => setConfirming(false)}>{l("取消", "Cancel")}</button>
        <button type="button" className="button attention" onClick={() => void prune()}>{deleteTitle}</button>
      </div>
    </ConfirmDialog>}
  </>;
}
