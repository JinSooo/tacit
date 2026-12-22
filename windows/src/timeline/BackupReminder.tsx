import { useState } from "react";
import { DatabaseIcon } from "@phosphor-icons/react";
import { api } from "../api";
import type { Lang } from "../i18n";
import { backupErrorText } from "../settings/AutomaticBackup";
import { useResource } from "../useResource";
import { backupDue, notBackedUp, snoozeUntil } from "./notice";

const key = "tacit.backupSnoozedUntil";
const read = () => { try { return Number(localStorage.getItem(key)) || 0; } catch { return 0; } };

/** Many records on this computer and no automatic copy of them. Starting one is the same step as on its settings page. */
export function BackupReminder({ records, lang, started }: { records?: number; lang: Lang; started: () => void }) {
  const l = (zh: string, en: string) => lang === "zh" ? zh : en;
  const [snoozed, setSnoozed] = useState(read);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const due = backupDue(records, snoozed);
  // Reading the backup state starts a program, so nobody asks before everything else already says yes.
  const { data: state } = useResource("incremental-backup", api.incrementalBackupStatus, 600_000, due);
  if (!due || state !== null) return null;

  async function start() {
    setBusy(true);
    setError(undefined);
    try {
      const folder = await api.pickBackupDestination();
      if (folder) {
        await api.saveIncrementalBackup(folder);
        started();
      }
    } catch (failure) {
      setError(backupErrorText(failure, lang));
    } finally {
      setBusy(false);
    }
  }
  return <>
    <div className="notice">
      <DatabaseIcon size={14} aria-hidden />
      <span>{notBackedUp(records!, lang)}{l("。将加密备份文字、录音和截图，包括私密记录。", ". Backups encrypt text, recordings and screenshots, including private records.")}</span>
      <span className="notice-actions">
        <button type="button" className="quiet" disabled={busy} onClick={() => {
          const until = snoozeUntil();
          try { localStorage.setItem(key, String(until)); } catch { /* asked again next time */ }
          setSnoozed(until);
        }}>{l("以后再说", "Not now")}</button>
        <button type="button" className="link" disabled={busy} onClick={() => void start()}>{busy ? l("正在备份…", "Backing up…") : l("开始备份", "Back up")}</button>
      </span>
    </div>
    {error && <p className="notice-problem" role="alert">{error}</p>}
  </>;
}
