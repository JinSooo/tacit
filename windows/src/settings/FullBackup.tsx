import { useRef, useState } from "react";
import { api, native } from "../api";
import { ConfirmDialog } from "../ConfirmDialog";
import { maintenanceErrorText } from "../maintenanceErrors";
import { settingsWords } from "../words";
import { Message, Row, Section, SettingsError } from "./controls";
import { KeyBackup } from "./KeyBackup";
import { useSettings } from "./pages";
import { VerifyBackup } from "./VerifyBackup";

/** Data & Maintenance › Full backup and verification. The automatic backup is under General. */
export function FullBackup() {
  const { remote } = useSettings();
  return <Section>
    {remote ? <KeyBackup /> : <DataBackup />}
    <VerifyBackup />
  </Section>;
}

function DataBackup() {
  const { lang } = useSettings();
  const { l } = settingsWords(lang);
  const opener = useRef<HTMLButtonElement>(null);
  const [showing, setShowing] = useState(false);
  const [parent, setParent] = useState<string>();
  const [choosing, setChoosing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<{ path: string; records: number }>();
  const [error, setError] = useState<string>();
  function close() {
    if (busy || choosing) return;
    setShowing(false);
    setParent(undefined);
    setSaved(undefined);
    setError(undefined);
    requestAnimationFrame(() => opener.current?.focus());
  }
  async function pickFolder() {
    setChoosing(true);
    try {
      const selected = await api.pickBackupDestination();
      if (selected) { setParent(selected); setSaved(undefined); setError(undefined); }
    } catch (failure) {
      setError(maintenanceErrorText(failure, lang));
    } finally { setChoosing(false); }
  }
  async function backUp() {
    if (!parent || busy || choosing) return;
    setBusy(true);
    setSaved(undefined);
    setError(undefined);
    try {
      setSaved(await api.createBackup(parent));
    } catch (failure) {
      setError(maintenanceErrorText(failure, lang));
    } finally { setBusy(false); }
  }
  return <>
    <Row title={l("完整备份", "Full data backup")} detail={l("另存完整的一份，搬到服务器时用。", "Saves one complete copy, for moving to a server.")}>
      <button ref={opener} type="button" className="button" disabled={!native} onClick={() => setShowing(true)}>{l("备份…", "Back up…")}</button>
    </Row>
    {showing && <ConfirmDialog title={l("完整备份", "Full data backup")} close={close}>
      <p>{l("包含全部文字记录和整理设置，已加密。录音和密钥不在里面，请分开保存。",
        "Includes all text records and summary settings, encrypted. Audio and keys aren’t included. Keep them separately.")}</p>
      <div className="settings-actions backup-destination">
        <button type="button" className="button" disabled={busy || choosing} onClick={() => void pickFolder()}>{l("选择保存位置…", "Choose save location…")}</button>
        {parent && <span className="row-path muted" title={parent}>{parent.split(/[\\/]/).filter(Boolean).at(-1) ?? parent}</span>}
      </div>
      {busy && <Message>{l("正在备份…", "Backing up…")}</Message>}
      {saved && <>
        <Message>{l(`备份完成，共 ${saved.records.toLocaleString(lang)} 条文字记录。`, `Backup finished with ${saved.records.toLocaleString(lang)} text records.`)}</Message>
        <p className="row-path">{saved.path}</p>
      </>}
      {error && <SettingsError lang={lang} message={error} />}
      <div className="dialog-actions">
        <button type="button" className="button" disabled={busy || choosing} onClick={close}>{l("关闭", "Close")}</button>
        <button type="button" className="button primary" disabled={!parent || busy || choosing} onClick={() => void backUp()}>{l("开始备份", "Back up")}</button>
      </div>
    </ConfirmDialog>}
  </>;
}
