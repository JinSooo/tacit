import { signal } from "nsh";
import { api, type PackedBackup } from "../api";
import { formatBytes } from "../i18n";
import { dismiss, lang, t as l } from "../session";
import { Button, Footer, Hint, Label, Line, Modal, Setting } from "../ui/Controls";
import { action } from "../useResource";
import { backupErrorText } from "./backupError";

export function DriveBackupDialog(p: {
  scope: string;
  configured: boolean;
  save: (parent: string) => Promise<void>;
}) {
  const job = action(),
    saved = signal<PackedBackup>();
  function sync() {
    void job.run(async () => {
      const folder = await api.pickBackupFolder("drive", {
        confirm: l("在此自动备份", "Back up here daily"),
        note: p.scope,
      });
      if (!folder) return;
      await p.save(folder.path);
      return true;
    }, (done) => { if (done) dismiss(); });
  }
  function pack() {
    void job.run(async () => {
      const folder = await api.pickBackupFolder("file", {
        confirm: l("保存加密文件", "Save encrypted file"),
        note: p.scope,
      });
      if (folder) return api.packBackup(folder.path);
    }, saved.set);
  }
  return (
    <Modal
      id="drive-dialog"
      title={l("网盘备份", "Cloud drive backup")}
      width={568}
      busy={job.busy()}
      footer={<Footer disabled={job.busy()} label={l("关闭", "Close")} />}
    >
      {saved() ? (
        <PackedFile result={saved()!} />
      ) : (
        <>
          <Label>{l(
            "可使用 Google Drive、百度网盘、OneDrive、阿里云盘等。",
            "Use Google Drive, Baidu Netdisk, OneDrive, Aliyun Drive or another drive.",
          )}</Label>
          <Setting
            title={l("每日增量备份", "Daily incremental backup")}
            detail={l(
              "选择独立、离线可用的同步文件夹。镜像占用本机空间，请在网盘客户端查看同步状态。",
              "Choose a dedicated synced folder available offline. Mirrored files use local space. Check sync status in your drive app.",
            )}
          >
            <Button
              kind="primary"
              id="drive-folder"
              label={l("选择同步文件夹…", "Choose synced folder…")}
              disabled={job.busy()}
              onPress={sync}
            />
          </Setting>
          {p.configured ? (
            <Hint>{l(
              "首次备份成功后才更换自动备份位置，原有文件会保留。",
              "The location changes after the first successful backup. Existing files stay in place.",
            )}</Hint>
          ) : null}
          <Line />
          <Setting
            title={l("一次性备份", "One-time backup")}
            detail={l(
              "没有同步文件夹时，自行上传 .tacit-backup 文件，不影响自动备份。",
              "Without a synced folder, save a .tacit-backup file and upload it yourself. Automatic backups stay unchanged.",
            )}
          >
            <Button
              id="drive-pack"
              label={l("保存加密文件…", "Save encrypted file…")}
              disabled={job.busy()}
              onPress={pack}
            />
          </Setting>
          <Hint>{p.scope}</Hint>
        </>
      )}
      <Hint>{l(
        "请将当前密钥备份单独存入密码管理器，恢复时需要用它。",
        "Keep your current key backup separately in a password manager. You’ll need it to restore.",
      )}</Hint>
      {job.busy() ? <Hint>{l("正在备份…", "Backing up…")}</Hint> : null}
      {job.error() ? <Hint danger>{backupErrorText(job.error(), lang(), "drive")}</Hint> : null}
    </Modal>
  );
}

function PackedFile(p: { result: PackedBackup }) {
  const { path, records, written_bytes, media } = p.result;
  const count = records.toLocaleString(lang()), size = formatBytes(written_bytes, lang());
  return (
    <>
      <Label>{l("已保存加密文件，请自行上传到网盘。", "Encrypted file saved. Upload it to your drive.")}</Label>
      <Hint>{l(
        "旧文件不会更新。删除记录或片段、改为私密、撤下摘录或引用后，请另存新文件并再次复制完整密钥备份。",
        "Old files stay unchanged. After deleting a record or segment, making it private or removing an excerpt or link, save a new file and copy the full key backup again.",
      )}</Hint>
      <Label>{path}</Label>
      <Hint>{l(`共 ${count} 条记录，${size}。`, `${count} ${records === 1 ? "record" : "records"}, ${size}.`)}</Hint>
      {media.pending > 0 ? (
        <Hint danger>{l(
          `有 ${media.pending} 段录音未备份完整，请保留原录音，稍后重新保存文件。`,
          `${media.pending} ${media.pending === 1 ? "recording is" : "recordings are"} incomplete. Keep the originals and save a new file later.`,
        )}</Hint>
      ) : null}
    </>
  );
}
