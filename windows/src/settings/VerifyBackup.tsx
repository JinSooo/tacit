import { useRef, useState } from "react";
import { api, native, type HistoryBackupKeyFormat, type HistoryBackupVerification } from "../api";
import { ConfirmDialog } from "../ConfirmDialog";
import { formatReadingDate } from "../dates";
import type { Lang } from "../i18n";
import { Row } from "./controls";
import { useSettings } from "./pages";
import { settingsWords } from "../words";

export function VerifyBackup() {
  const { lang } = useSettings();
  const [open, setOpen] = useState(false);
  const { l } = settingsWords(lang);
  return <>
    <Row title={l("验证文字备份", "Verify text backup")}>
      <button type="button" className="button" disabled={!native} onClick={() => setOpen(true)}>{l("核验…", "Verify…")}</button>
    </Row>
    {open && <HistoryBackupDialog lang={lang} close={() => setOpen(false)} />}
  </>;
}

function HistoryBackupDialog({ lang, close }: { lang: Lang; close: () => void }) {
  const { l } = settingsWords(lang);
  const [file, setFile] = useState<string>();
  const [format, setFormat] = useState<HistoryBackupKeyFormat>("sealed");
  const [result, setResult] = useState<HistoryBackupVerification>();
  const [busy, setBusy] = useState<"pick" | "verify">();
  const input = useRef<HTMLInputElement>(null);

  function clear() {
    if (input.current) input.current.value = "";
    setResult(undefined);
  }

  async function pick() {
    setBusy("pick");
    try {
      const picked = await api.pickHistoryBackup();
      if (picked) { setFile(picked); clear(); }
    } catch { setResult({ status: "unavailable" }); }
    finally { setBusy(undefined); }
  }

  async function verify() {
    if (busy || !file || !input.current?.value) return;
    const request = api.verifyHistoryBackup({ file, format, secret: input.current.value });
    clear();
    setBusy("verify");
    try { setResult(await request); }
    catch { setResult({ status: "unavailable" }); }
    finally { setBusy(undefined); }
  }

  return <ConfirmDialog title={l("验证文字备份", "Verify text backup")} close={close}>
    <p>{l("请选择停止旧后台后拷出的 history.db。只在本机核验库里的文字记录，原始音频需另外备份。",
      "Choose the history.db copy made after stopping the old background service. This checks the text records on this computer. Back up original audio separately.")}</p>
    <form onSubmit={event => { event.preventDefault(); void verify(); }}>
      <div className="backup-verification-fields">
        <div>
          <button type="button" className="button" disabled={!!busy} onClick={() => void pick()}>{l("选择备份…", "Choose backup…")}</button>
          {file && <span className="row-sub"> {file.split(/[\\/]/).at(-1)}</span>}
        </div>
        <label className="backup-verification-label">{l("密钥类型", "Key type")}
          <select disabled={!!busy} value={format} onChange={event => { setFormat(event.target.value as HistoryBackupKeyFormat); clear(); }}>
            <option value="sealed">{l("Windows 根密钥", "Windows master key")}</option>
            <option value="database">{l("Mac 数据库密钥", "Mac database key")}</option>
          </select>
        </label>
        <label className="backup-verification-label">{l("粘贴密钥", "Paste key")}
          <input ref={input} type="password" autoComplete="off" spellCheck={false} required disabled={!!busy}
            aria-describedby="history-backup-key-hint"
            onChange={() => setResult(undefined)}
            onPaste={event => {
              event.preventDefault();
              event.currentTarget.value = event.clipboardData.getData("text").replace(/[\r\n]+/g, " ").trim();
              setResult(undefined);
            }} />
        </label>
        <div id="history-backup-key-hint" className="row-sub">{format === "sealed"
          ? l("把同份备份的 secrets.enc 放在 history.db 旁，粘贴导出的完整密钥备份或旧版根密钥。",
            "Keep secrets.enc from the same backup beside history.db. Paste the full Windows key backup or an older master key.")
          : l("粘贴导出的 db-key 那一行，或其中的十六进制密钥。", "Paste the exported db-key line or its hexadecimal key.")}</div>
      </div>
      {busy === "verify" && <p role="status">{l("正在核验…", "Verifying…")}</p>}
      {result && <p role={result.status === "ok" ? "status" : "alert"} className={result.status === "ok" ? "" : "attention"}>
        {verificationMessage(result, lang)}
      </p>}
      <div className="dialog-actions">
        <button type="button" className="button" onClick={close}>{l("关闭", "Close")}</button>
        <button type="submit" className="button primary" disabled={!!busy || !file}>{l("核验", "Verify")}</button>
      </div>
    </form>
  </ConfirmDialog>;
}

function verificationMessage(result: HistoryBackupVerification, lang: Lang) {
  const { l } = settingsWords(lang);
  switch (result.status) {
    case "ok": {
      if (result.count === 0) return l("备份通过完整性检查。库里有 0 条记录。", "The backup passed the integrity check. It contains 0 records.");
      const start = new Date(result.first ?? ""), end = new Date(result.last ?? "");
      if (!Number.isFinite(+start) || !Number.isFinite(+end)) return verificationMessage({ status: "unavailable" }, lang);
      const first = formatReadingDate(start, lang), last = formatReadingDate(end, lang);
      return l(`备份通过完整性检查。${result.count} 条记录，最早 ${first}，最晚 ${last}。`,
        `The backup passed the integrity check. ${result.count.toLocaleString("en")} ${result.count === 1 ? "record" : "records"}, from ${first} to ${last}.`);
    }
    case "live_database": return l("选中了应用的本机库。请停止旧后台后，把库拷贝到别处再选副本。",
      "You selected the app’s local library. Stop the old background service, make a copy elsewhere, and select that copy.");
    case "incomplete": return l("备份不完整、已损坏或仍在使用。请在旧后台停止后重新拷贝。",
      "The backup is incomplete, damaged, or still in use. Copy it again after the old background service stops.");
    case "not_history": return l("这个文件不是 Tacit 文字库。请选择 history.db。", "This file is not a Tacit text library. Choose history.db.");
    case "missing_secrets": return l("缺少同份 Windows 备份的 secrets.enc，或文件里没有数据库密钥。",
      "The matching Windows secrets.enc file is missing or contains no database key.");
    case "invalid_key": return l("密钥格式不对。请核对密钥类型和导出内容。", "Check the key type and the format of the exported key.");
    case "wrong_key": return l("无法解密文字库。请核对密钥是否与备份配套；库的开头也可能已损坏。",
      "The library couldn’t be decrypted. Check that the key matches the backup. Its first page may also be damaged.");
    case "root_or_secrets": return l("根密钥无法打开 secrets.enc。请核对它们是否配套，文件也可能已损坏。",
      "The master key couldn’t decrypt secrets.enc. Check that they match. The file may also be damaged.");
    case "unreadable": return l("无法读取备份。请检查文件位置和读取权限。", "The backup couldn’t be read. Check the file location and read permissions.");
    case "unavailable": return l("本机核验工具不可用。请重新安装 Tacit 后再试。", "The local verification tool is unavailable. Reinstall Tacit and try again.");
  }
}
