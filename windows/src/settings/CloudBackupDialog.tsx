import { useState } from "react";
import type { CloudBackup } from "../api";
import { ConfirmDialog } from "../ConfirmDialog";
import { formatBytes, type Lang } from "../i18n";
import { settingsWords } from "../words";
import { BackupEstimate } from "./BackupSpace";
import { backupPresets, buildCloudBackup, emptyBackupFields, type BackupFields, type BackupPreset } from "./backupProviders";
import { Row } from "./controls";

export function CloudBackupDialog({ lang, restoring, verifyOnly, close, submit, errorText }: {
  lang: Lang;
  restoring: boolean;
  verifyOnly?: boolean;
  close: () => void;
  submit: (target: CloudBackup) => Promise<void>;
  errorText: (error: unknown, lang: Lang) => string;
}) {
  const { l } = settingsWords(lang);
  const [preset, setPreset] = useState<BackupPreset>("s3");
  const [fields, setFields] = useState(() => emptyBackupFields("s3"));
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const { provider, storageBytes, monthlyUploadBytes } = backupPresets[preset];
  const s3 = provider === "s3";
  const title = verifyOnly ? l("选择云端备份", "Choose cloud backup")
    : restoring ? l("从云端恢复", "Restore from cloud") : l("备份到自己的云存储", "Back up to your storage");
  const field = (key: keyof BackupFields, label: string, placeholder?: string) => (
    <Row title={label}>
      <input type={key === "password" || (key === "username" && s3) ? "password" : key === "endpoint" ? "url" : "text"}
        aria-label={label} required disabled={busy} autoComplete="off" spellCheck={false} placeholder={placeholder}
        value={fields[key]} onChange={event => {
          setFields({ ...fields, [key]: event.target.value });
          setFailure(undefined);
        }} />
    </Row>
  );
  async function save() {
    if (busy) return;
    const target = buildCloudBackup(preset, fields);
    if (typeof target === "string") {
      setFailure({
        account: l("请输入 32 位十六进制 Cloudflare 账号 ID。", "Enter the 32-character hexadecimal Cloudflare account ID."),
        region: l("请输入有效的区域，例如 us-west-004。", "Enter a valid region, such as us-west-004."),
        endpoint: preset === "jianguoyun"
          ? l("请输入坚果云的 WebDAV 地址或其子文件夹地址。", "Enter the Jianguoyun WebDAV URL or a folder under it.")
          : preset === "infinicloud"
            ? l("请输入完整的个人 InfiniCLOUD WebDAV 地址。", "Enter your full personal InfiniCLOUD WebDAV URL.")
            : errorText("backup_cloud_config", lang),
        bucket: l("请输入有效的 S3 存储桶名称。", "Enter a valid S3 bucket name."),
        credentials: l("请检查账号和密码或访问密钥。", "Check the username and password or access keys."),
      }[target]);
      return;
    }
    setBusy(true);
    setFailure(undefined);
    try { await submit(target); close(); }
    catch (error) { setFailure(errorText(error, lang)); }
    finally { setBusy(false); }
  }

  return <ConfirmDialog title={title} close={() => { if (!busy) close(); }}>
    <form autoComplete="off" noValidate onSubmit={event => { event.preventDefault(); void save(); }}>
      <Row title={l("服务", "Service")}>
        <select aria-label={l("服务", "Service")} autoFocus value={preset} disabled={busy}
          onChange={event => {
            const next = event.target.value as BackupPreset;
            setPreset(next);
            setFields(emptyBackupFields(next));
            setFailure(undefined);
          }}>
          <option value="r2">Cloudflare R2</option>
          <option value="b2">Backblaze B2</option>
          <option value="infinicloud">InfiniCLOUD</option>
          <option value="jianguoyun">{l("坚果云", "Jianguoyun")}</option>
          <option value="s3">{l("自定义 S3", "Custom S3")}</option>
          <option value="webdav">{l("自定义 WebDAV", "Custom WebDAV")}</option>
        </select>
      </Row>
      {preset === "r2" && field("account", l("Cloudflare 账号 ID", "Cloudflare account ID"))}
      {preset !== "r2" && preset !== "b2" && field("endpoint",
        s3 ? l("服务地址", "Endpoint") : preset === "infinicloud" ? l("个人 WebDAV 地址", "Personal WebDAV URL") : l("文件夹地址", "Folder URL"),
        s3 ? "https://s3.us-east-1.amazonaws.com" : "https://example.com/dav/")}
      {s3 && field("bucket", l("存储桶", "Bucket"))}
      {s3 && preset !== "r2" && field("region", l("区域", "Region"), preset === "b2" ? "us-west-004" : undefined)}
      {field("username", s3 ? "Access Key ID" : l("用户名", "Username"))}
      {field("password", s3 ? "Secret Access Key" : l("应用密码", "App password"))}
      {!restoring && storageBytes > 0 && <p className="muted">{l(
        `参考容量 ${formatBytes(storageBytes, lang)}，请以服务商显示的额度为准。`,
        `Storage reference · ${formatBytes(storageBytes, lang)}. Check your provider for your account quota.`,
      )}</p>}
      {!restoring && monthlyUploadBytes > 0 && <p className="muted">{l(
        `参考月上传额度 ${formatBytes(monthlyUploadBytes, lang)}，请以服务商显示的额度为准。`,
        `Monthly upload reference · ${formatBytes(monthlyUploadBytes, lang)}. Check your provider for your account quota.`,
      )}</p>}
      {!restoring && <BackupEstimate key={preset} lang={lang} errorText={errorText}
        storageBytes={storageBytes} monthlyUploadBytes={monthlyUploadBytes} disabled={busy} />}
      <p className="muted">{verifyOnly ? l("先从云端读取恢复点列表，验证时才下载完整文字库，可能产生流量费。",
        "This lists cloud backups. The full text library downloads only when you choose Verify. Data charges may apply.") :
        restoring ? l("填写备份时用的存储地址和账号，再选择要恢复的日期。", "Enter the original storage address and account, then choose a backup by date.") :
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
