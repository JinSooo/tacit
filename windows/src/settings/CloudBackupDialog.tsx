import { useState } from "react";
import type { CloudBackup } from "../api";
import { ConfirmDialog } from "../ConfirmDialog";
import type { Lang } from "../i18n";
import { settingsWords } from "../words";
import { Row } from "./controls";

const empty = (provider: CloudBackup["provider"]): CloudBackup => ({
  provider, endpoint: "", bucket: "", region: "us-east-1", username: "", password: "",
});

export function CloudBackupDialog({ lang, restoring, close, submit, errorText }: {
  lang: Lang;
  restoring: boolean;
  close: () => void;
  submit: (target: CloudBackup) => Promise<void>;
  errorText: (error: unknown, lang: Lang) => string;
}) {
  const { l } = settingsWords(lang);
  const [target, set] = useState(() => empty("s3"));
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const s3 = target.provider === "s3";
  const title = restoring ? l("从云端恢复", "Restore from cloud") : l("备份到自己的云存储", "Back up to your storage");
  const field = (key: Exclude<keyof CloudBackup, "provider">, label: string, placeholder?: string) => (
    <Row title={label}>
      <input type={key === "password" || (key === "username" && s3) ? "password" : key === "endpoint" ? "url" : "text"}
        aria-label={label} required disabled={busy} autoComplete="off" spellCheck={false} placeholder={placeholder}
        value={target[key]} onChange={e => set({ ...target, [key]: e.target.value })} />
    </Row>
  );
  async function save() {
    if (busy) return;
    setBusy(true);
    setFailure(undefined);
    try { await submit(target); close(); }
    catch (error) { setFailure(errorText(error, lang)); }
    finally { setBusy(false); }
  }

  return <ConfirmDialog title={title} close={() => { if (!busy) close(); }}>
    <form autoComplete="off" onSubmit={e => { e.preventDefault(); void save(); }}>
      <Row title={l("服务", "Service")}>
        <select aria-label={l("服务", "Service")} autoFocus value={target.provider} disabled={busy}
          onChange={e => { set(empty(e.target.value === "s3" ? "s3" : "webdav")); setFailure(undefined); }}>
          <option value="s3">S3</option>
          <option value="webdav">WebDAV</option>
        </select>
      </Row>
      {field("endpoint", s3 ? l("服务地址", "Endpoint") : l("文件夹地址", "Folder URL"),
        s3 ? "https://s3.us-east-1.amazonaws.com" : "https://example.com/dav/")}
      {s3 && field("bucket", l("存储桶", "Bucket"))}
      {s3 && field("region", l("区域", "Region"))}
      {field("username", s3 ? "Access Key ID" : l("用户名", "Username"))}
      {field("password", s3 ? "Secret Access Key" : l("应用密码", "App password"))}
      <p className="muted">{restoring ? l("填写备份时用的存储地址和账号，再选择要恢复的日期。", "Enter the original storage address and account, then choose a backup by date.") :
        l("文字、录音和截图会先加密再上传，包括私密记录。云存储可能收费。请把密钥备份另存到密码管理器。",
          "Tacit encrypts text, recordings and screenshots before upload, including private records. Storage charges may apply. Keep the key backup in a password manager.")}</p>
      {failure && <p className="settings-message attention" role="alert">{failure}</p>}
      {busy && <p role="status">{restoring ? l("正在读取恢复点…", "Reading restore points…") : l("正在备份…", "Backing up…")}</p>}
      <div className="dialog-actions">
        <button type="button" className="button" disabled={busy} onClick={close}>{l("取消", "Cancel")}</button>
        <button type="submit" className="button primary" disabled={busy}>
          {restoring ? l("读取恢复点", "List restore points") : l("开启并备份", "Enable and back up")}
        </button>
      </div>
    </form>
  </ConfirmDialog>;
}
